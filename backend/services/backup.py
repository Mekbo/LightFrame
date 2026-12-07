# -*- coding: utf-8 -*-
"""一键备份与恢复：空间 + 配置 + 任务记录打包，zip + SHA256SUMS 校验。

设计要点（复用更新引擎的成熟模式）：
- 备份包 LightFrame_Backup_<时间戳>.zip 内含：
    manifest.json      格式版本、时间、条目清单（路径 / 大小 / SHA256）
    payload/           config/config.json + config/users/*.json + config/tasks.json +
                       config/accounts.json（身份快照，恢复时按用户名合并，不直接覆盖）+
                       config/notify_log.json + config/retry_context/ +
                       data/materials/ + data/projects/ +
                       space/<uid>/** + backend/templates|video_templates|prompt_templates/
    SHA256SUMS.txt     整包校验（包外另存，供下载时一并保存）
- 模型密钥 config/secrets.json **不进主包**，单独导出为独立文件（附带模型定义与
  身份提示，不含密钥值以外的敏感信息），导入时按当前账号重建 personal 归属。
- 恢复：校验 manifest 逐文件 SHA256 → 先把当前数据自动备份（回滚点）→ 再覆盖；
  任何校验失败在覆盖前中止，绝不写坏现有数据。
- 跨机/全新安装：manifest 记录账号身份提示；包内旧 owner_id 只作为待迁移键，
  **目标身份一律取当前账号表**（按用户名匹配，缺失账号仅在恢复成功后补建）。
  同机恢复 old==new 时逐字节还原，不做任何改写。
- 仅管理员可执行（路由层强校验）；路径白名单只允许包内 payload/ 下的固定前缀。

进度上报（v1.0.8 体验修复）：
- create(op) / apply(data, op) 接受可选 op id，按阶段调用 report()，
  路由层后台执行并暴露 /api/backup/progress 供前端轮询真实百分比。
- 导出完成后 zip 落盘到 data/_backup_exports/<op>.zip，前端凭 op 下载；
  op 绑定 owner_id，非发起者不能查询或下载。
"""
from __future__ import annotations

import hashlib
import io
import json
import os
import re
import shutil
import threading
import time
import zipfile
from datetime import datetime, timedelta
from pathlib import Path

from ..core.config import BASE_DIR, CONFIG_DIR, USERS_DIR

FORMAT = "lightframe-backup"
VERSION = 1
ACCOUNTS_ARC = "payload/config/accounts.json"   # 恢复时特殊合并，不直接写盘
SECRETS_META_KEY = "_lf_meta"                    # 密钥导出包内的模型/身份提示（不含密钥值）
MAX_BUNDLE = 10 * 1024 ** 3   # 10GB 上限，防误打包异常大文件
EXPORT_DIR = BASE_DIR / "data" / "_backup_exports"

# 完全备份统一命名：backup_full_<整包 MD5>.zip（32 位十六进制）。
# 旧版 <op>.zip（同样是 32 位 hex）仍可识别，由 migrate_legacy_names() 就地统一。
BACKUP_NAME_FULL = re.compile(r"^backup_full_([0-9a-f]{32})\.zip$")
BACKUP_NAME_LEGACY = re.compile(r"^([0-9a-f]{32})\.zip$")

# 备份文件回收站：删除到回收站只是移动文件 + 记索引，物理删除只在回收站里发生。
BACKUP_RECYCLE_DIR = BASE_DIR / "data" / "_backup_recycle"
BACKUP_RECYCLE_INDEX = CONFIG_DIR / "backup_recycle.json"
_BACKUP_RE_LOCK = threading.RLock()

# 恢复预检暂存区：只放待确认的上传副本，不碰任何业务数据。
# 预检通过 → 恢复受理时直接取走并清理；用户取消 / 超时由 stage_cleanup() 回收。
PLAN_DIR = BASE_DIR / "data" / "_backup_plan"
PLAN_TTL = 3600


def valid_backup_name(name) -> bool:
    """文件名合法性：新格式或旧格式，杜绝任意路径穿越。"""
    n = str(name or "")
    return bool(BACKUP_NAME_FULL.match(n) or BACKUP_NAME_LEGACY.match(n))


def backup_md5_of_name(name) -> str:
    m = BACKUP_NAME_FULL.match(str(name or ""))
    return m.group(1) if m else ""

# ---------------- 进度状态（内存中，绑定 op id） ----------------
_PROGRESS: dict[str, dict] = {}
_LOCK = threading.RLock()


def begin(op: str, owner_id: str):
    """开启一次导出/恢复操作：初始化进度，并清理该用户此前的导出文件。"""
    if not op:
        return
    with _LOCK:
        _PROGRESS[str(op)] = {
            "stage": "准备中", "percent": 0, "done": False, "error": "",
            "owner_id": str(owner_id or ""), "result": None, "file": "",
            "at": time.time(), "updated_at": time.time(),
        }
    _trace(op, "START owner=%s" % owner_id)
    try:
        EXPORT_DIR.mkdir(parents=True, exist_ok=True)
        # 只清理 1 小时前的 .zip.part 半成品（打包中断残留）。
        # 已完成的 *.zip 是「备份文件」列表里的正式资产，只有用户删除到回收站
        # 并在回收站彻底删除时才会消失，绝不因再次导出而被自动清掉。
        cutoff = time.time() - 3600
        for p in EXPORT_DIR.glob("*.zip.part"):
            try:
                if p.stat().st_mtime < cutoff:
                    p.unlink()
            except Exception:
                pass
    except Exception:
        pass


def _trace(op: str, line: str):
    """关键节点落盘日志：即使进程被重启/杀掉，也能从日志追到最后阶段。"""
    try:
        p = CONFIG_DIR / "backup_ops.log"
        p.parent.mkdir(parents=True, exist_ok=True)
        with p.open("a", encoding="utf-8") as f:
            f.write("%s\t%s\t%s\n" % (datetime.now().isoformat(timespec="seconds"), op, line))
    except Exception:
        pass


def report(op: str, stage: str, percent: int, trace: bool = True):
    """上报阶段进度；已完成/失败的操作不再回退状态。

    大文件处理中可 trace=False 高频刷新阶段文字，不写日志、不改变百分比。
    """
    if not op:
        return
    with _LOCK:
        cur = _PROGRESS.get(str(op))
        if cur is not None and not cur["done"]:
            cur["stage"] = str(stage)
            cur["percent"] = max(0, min(100, int(percent)))
            cur["updated_at"] = time.time()
            # 每 10% 或一个阶段切换落盘一次，避免高频写盘
            if trace and (int(percent) % 10 == 0 or "完成" in str(stage) or "中止" in str(stage)):
                _trace(op, "%3d%%  %s" % (int(percent), stage))


def finish(op: str, result: dict | None = None, file: str = ""):
    if not op:
        return
    with _LOCK:
        cur = _PROGRESS.get(str(op))
        if cur is not None:
            cur["stage"] = "已完成"
            cur["percent"] = 100
            cur["done"] = True
            cur["result"] = result
            cur["file"] = str(file)
    _trace(op, "FINISH %s" % (result or {}))


def fail(op: str, error: str):
    if not op:
        return
    with _LOCK:
        cur = _PROGRESS.get(str(op))
        if cur is not None:
            cur["stage"] = "失败"
            cur["done"] = True
            cur["error"] = str(error)
    _trace(op, "FAIL %s" % error)


def get(op: str) -> dict | None:
    """读取进度快照（路由层须先校验管理员与 owner_id）。"""
    if not op:
        return None
    with _LOCK:
        cur = _PROGRESS.get(str(op))
        return dict(cur) if cur is not None else None


def discard(op: str):
    """操作结束后释放状态。导出文件是正式备份资产，不随状态回收删除。"""
    if not op:
        return
    with _LOCK:
        _PROGRESS.pop(str(op), None)


def running_count() -> int:
    """正在执行的备份导出/恢复数（供更新守护的忙闲探针使用）。

    begin 即计入、finish/fail/discard 才释放：不留任何"看起来空闲"的窗口，
    否则更新守护可能在备份途中判定空闲并重启，直接杀掉备份操作。
    """
    with _LOCK:
        return sum(1 for cur in _PROGRESS.values() if not cur.get("done"))


def export_path(op: str) -> Path:
    EXPORT_DIR.mkdir(parents=True, exist_ok=True)
    return EXPORT_DIR / ("%s.zip" % str(op))


# ---------------- 备份包生成 / 校验 / 恢复 ----------------

# (磁盘相对路径, 包内前缀) —— 只备份这些明确路径，杜绝整盘扫描
SOURCES = [
    (CONFIG_DIR / "config.json", "config/config.json"),
    (CONFIG_DIR / "tasks.json", "config/tasks.json"),
    (CONFIG_DIR / "space_usage.json", "config/space_usage.json"),
    # 身份快照：恢复时按用户名合并，绝不直接覆盖当前账号（见 apply / build_owner_map）。
    (CONFIG_DIR / "accounts.json", "config/accounts.json"),
    # 通知历史与失败重试快照：原备份遗漏，跨机后按同一套 owner 规则迁移。
    (CONFIG_DIR / "notify_log.json", "config/notify_log.json"),
    (CONFIG_DIR / "retry_context", "config/retry_context"),
    (USERS_DIR, "config/users"),
    (BASE_DIR / "data" / "presets", "data/presets"),
    (BASE_DIR / "data" / "materials", "data/materials"),
    (BASE_DIR / "data" / "projects", "data/projects"),
    (BASE_DIR / "space", "space"),
    (BASE_DIR / "backend" / "templates", "templates"),
    (BASE_DIR / "backend" / "video_templates", "video_templates"),
    (BASE_DIR / "backend" / "prompt_templates", "prompt_templates"),
]


def _sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _iter_files(src: Path, prefix: str):
    """产出 (磁盘路径, 包内路径)。跳过 .tmp / 备份残留。"""
    if src.is_file():
        yield src, prefix
        return
    if not src.is_dir():
        return
    for root, dirs, files in os.walk(str(src)):
        dirs[:] = [d for d in dirs if not d.startswith("_backup") and not d.startswith("_rebuild")]
        for name in files:
            if name.endswith((".tmp", ".pyc")) or name.startswith("._"):
                continue
            p = Path(root) / name
            rel = p.relative_to(src).as_posix()
            yield p, (prefix + "/" + rel).strip("/")


def owner_hints() -> list[dict]:
    """账号身份提示（仅 id/用户名/角色，绝不含密码哈希或会话）。

    payload 里的 owner 只作为"待迁移的键"，目标身份一律由恢复端当前账号表决定；
    这里记录提示是为了按用户名匹配，以及让预检能提前告知用户差异。
    """
    try:
        from ..core import auth
        return [{"id": str(u.get("id") or ""),
                 "username": str(u.get("username") or ""),
                 "role": str(u.get("role") or "")}
                for u in auth.load_accounts().get("users", []) if isinstance(u, dict)]
    except Exception:
        return []


def create(op: str = "") -> tuple[bytes, str, str]:
    """生成备份包。返回 (zip 字节, 整包 SHA256, 整包 MD5)。

    MD5 用于统一文件命名 backup_full_<md5>.zip；SHA256 仍用于下载时的整包校验。
    op 非空时分阶段上报进度。
    """
    report(op, "扫描待备份文件", 3)
    entries = []
    for src, prefix in SOURCES:
        for disk, arc in _iter_files(src, "payload/" + prefix):
            entries.append((disk, arc))
    total = max(1, len(entries))
    total_bytes = 0
    buf = io.BytesIO()
    files = []
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        for i, (disk, arc) in enumerate(entries):
            try:
                data = disk.read_bytes()
            except Exception:
                continue
            total_bytes += len(data)
            if total_bytes > MAX_BUNDLE:
                report(op, "备份内容超过上限，已中止", 98)
                break
            z.writestr(arc, data)
            files.append({"path": arc, "size": len(data), "sha256": _sha(data)})
            if i % 3 == 0 or i == total - 1:
                report(op, "正在打包文件 %d/%d" % (i + 1, total),
                       8 + int(68 * (i + 1) / total))
        report(op, "写入校验清单", 80)
        manifest = {
            "format": FORMAT, "version": VERSION,
            "created_at": datetime.now().isoformat(timespec="seconds"),
            # 记录导出机安装根，仅供恢复时把内容里的绝对路径重映射到新机器；
            # 包内所有文件路径本身仍是 payload/ 下的相对路径。
            "base_dir": str(BASE_DIR.resolve()),
            "base_dir_posix": Path(BASE_DIR).as_posix(),
            "owner_hints": owner_hints(),
            "files": files,
        }
        mb = json.dumps(manifest, ensure_ascii=False, indent=2).encode("utf-8")
        z.writestr("manifest.json", mb)
    report(op, "计算整包校验和", 92)
    raw = buf.getvalue()
    digest = _sha(raw)
    md5 = hashlib.md5(raw).hexdigest()
    if op:
        try:
            EXPORT_DIR.mkdir(parents=True, exist_ok=True)
            (EXPORT_DIR / ("backup_full_%s.zip" % md5)).write_bytes(raw)
        except Exception:
            pass
    report(op, "备份已生成", 99)
    return raw, digest, md5


# 这些格式本身已经压缩，再 DEFLATE 只会浪费 CPU，并让 10% 停留很久。
_STORED_EXTS = {
    ".mp4", ".mov", ".mkv", ".webm", ".avi", ".m4v",
    ".jpg", ".jpeg", ".png", ".gif", ".webp", ".avif",
    ".mp3", ".wav", ".m4a", ".aac", ".flac", ".ogg",
    ".zip", ".7z", ".rar", ".gz", ".pdf",
}


def _zip_info(disk: Path, arc: str) -> zipfile.ZipInfo:
    """媒体/压缩包直接存储；文本类用低级别压缩，兼顾速度与体积。"""
    st = disk.stat()
    dt = time.localtime(st.st_mtime)[:6]
    if dt[0] < 1980:
        dt = (1980, 1, 1, 0, 0, 0)
    elif dt[0] > 2107:
        dt = (2107, 12, 31, 23, 59, 58)
    info = zipfile.ZipInfo(arc, date_time=dt)
    info.compress_type = zipfile.ZIP_STORED if disk.suffix.lower() in _STORED_EXTS else zipfile.ZIP_DEFLATED
    info._compresslevel = 1
    info.external_attr = (st.st_mode & 0xFFFF) << 16
    return info


def create_stream(op: str) -> tuple[Path, int, str, str]:
    """流式生成备份包（服务路由用）：zip 直接落盘、分块计算摘要。

    全程内存占用恒定（约数 MB）；已压缩媒体使用 ZIP_STORED，文本使用
    DEFLATED level=1，避免对数百 MB 视频做低收益压缩。
    返回 (路径, 字节数, SHA256, MD5)，落盘文件名统一为 backup_full_<md5>.zip，
    即整包内容 MD5 就是文件名的一部分，拿到文件即可自行核对。
    """
    report(op, "扫描待备份文件", 3)
    entries = []
    for src, prefix in SOURCES:
        for disk, arc in _iter_files(src, "payload/" + prefix):
            entries.append((disk, arc))
    total = max(1, len(entries))
    EXPORT_DIR.mkdir(parents=True, exist_ok=True)
    part = EXPORT_DIR / (str(op) + ".zip.part")
    out = None
    total_bytes = 0
    files = []
    try:
        with zipfile.ZipFile(str(part), "w") as z:
            for i, (disk, arc) in enumerate(entries):
                try:
                    size = disk.stat().st_size
                except Exception as e:
                    raise RuntimeError("无法读取待备份文件：%s（%s）" % (disk, e)) from e
                total_bytes += size
                if total_bytes > MAX_BUNDLE:
                    raise RuntimeError("备份内容超过 %d GB 上限" % (MAX_BUNDLE // 1024 ** 3))
                h = hashlib.sha256()
                # 大文件开始/结束都留痕，便于定位某个特别慢的文件。
                if size >= 32 * 1024 ** 2:
                    _trace(op, "FILE START %s %.1fMB" % (arc, size / 1048576))
                try:
                    done_bytes = 0
                    last_beat = time.monotonic()
                    with z.open(_zip_info(disk, arc), "w") as dst, disk.open("rb") as fh:
                        while True:
                            chunk = fh.read(1024 * 1024)
                            if not chunk:
                                break
                            dst.write(chunk)
                            h.update(chunk)
                            done_bytes += len(chunk)
                            now = time.monotonic()
                            if size >= 32 * 1024 ** 2 and now - last_beat >= 3:
                                report(op, "正在打包大文件 %s（%.0f/%.0f MB）" %
                                       (disk.name, done_bytes / 1048576, size / 1048576),
                                       8 + int(68 * i / total), trace=False)
                                last_beat = now
                except Exception as e:
                    raise RuntimeError("打包文件失败：%s（%s）" % (disk, e)) from e
                if size >= 32 * 1024 ** 2:
                    _trace(op, "FILE DONE  %s" % arc)
                files.append({"path": arc, "size": size, "sha256": h.hexdigest()})
                if i % 3 == 0 or i == total - 1:
                    report(op, "正在打包文件 %d/%d" % (i + 1, total),
                           8 + int(68 * (i + 1) / total))
            report(op, "写入校验清单", 80)
            manifest = {
                "format": FORMAT, "version": VERSION,
                "created_at": datetime.now().isoformat(timespec="seconds"),
                # 记录导出机安装根，仅供恢复时把内容里的绝对路径重映射到新机器；
                # 包内所有文件路径本身仍是 payload/ 下的相对路径。
                "base_dir": str(BASE_DIR.resolve()),
                "base_dir_posix": Path(BASE_DIR).as_posix(),
                "owner_hints": owner_hints(),
                "files": files,
            }
            z.writestr("manifest.json", json.dumps(manifest, ensure_ascii=False, indent=2).encode("utf-8"))
        report(op, "计算整包校验和", 92)
        digest, md5 = _file_digests(part)
        out = EXPORT_DIR / ("backup_full_%s.zip" % md5)
        try:
            part.replace(out)      # 同盘原子改名，目标存在则覆盖（内容相同）
        except Exception:
            # Windows 上若同名文件正被下载占用，内容既然一致就直接复用，清掉半成品。
            if out.exists():
                part.unlink(missing_ok=True)
            else:
                raise
    except Exception:
        # 不把半成品伪装成完整备份；失败时保留明确错误并清理临时文件。
        try:
            part.unlink(missing_ok=True)
        except Exception:
            pass
        raise
    report(op, "备份已生成", 99)
    return out, out.stat().st_size, digest, md5


def _file_digests(path: Path) -> tuple[str, str]:
    """一次遍历同时算 SHA256（下载校验）与 MD5（文件命名），避免重复读大文件。"""
    h_sha = hashlib.sha256()
    h_md5 = hashlib.md5()
    with path.open("rb") as fh:
        while True:
            chunk = fh.read(4 * 1024 * 1024)
            if not chunk:
                break
            h_sha.update(chunk)
            h_md5.update(chunk)
    return h_sha.hexdigest(), h_md5.hexdigest()


def parse(data: bytes, op: str = "") -> tuple[dict, dict[str, bytes]] | None:
    """校验备份包：清单逐文件 SHA256；任何不符返回 None（在覆盖前中止）。"""
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as z:
            names = set(z.namelist())
            if "manifest.json" not in names:
                return None
            for n in names:
                if n.startswith("/") or ".." in n.split("/") or "\\" in n:
                    return None
                if n != "manifest.json" and not n.startswith("payload/"):
                    return None
            report(op, "读取校验清单", 8)
            manifest = json.loads(z.read("manifest.json").decode("utf-8"))
            if manifest.get("format") != FORMAT or int(manifest.get("version") or 0) != VERSION:
                return None
            blobs = {}
            flist = manifest.get("files") or []
            ftotal = max(1, len(flist))
            for i, f in enumerate(flist):
                path = f.get("path") or ""
                if path not in names:
                    return None
                raw = z.read(path)
                if len(raw) != int(f.get("size") or -1) or _sha(raw) != f.get("sha256"):
                    return None
                blobs[path] = raw
                if i % 5 == 0 or i == ftotal - 1:
                    report(op, "校验备份文件 %d/%d" % (i + 1, ftotal),
                           10 + int(35 * (i + 1) / ftotal))
            return manifest, blobs
    except Exception:
        return None


# ---------------- 恢复预检（只读，零写入业务数据） ----------------
#
# 预检回答三个问题：包里有什么、会覆盖什么、旧机路径怎么映射。
# 全程只读取上传副本与现有文件是否存在，不创建 / 修改 / 删除任何业务文件。

def _plan_target(arc: str) -> Path:
    return BASE_DIR / _restore_rel(arc)


def _plan_safe(target: Path) -> bool:
    try:
        target.resolve().relative_to(BASE_DIR.resolve())
        return True
    except Exception:
        return False


def inspect(data) -> dict | None:
    """只解析 manifest 与 zip 目录，逐文件 SHA256 校验留给真正恢复阶段。"""
    try:
        zf = zipfile.ZipFile(data if isinstance(data, (str, Path)) else io.BytesIO(data))
    except Exception:
        return None
    with zf:
        try:
            names = zf.namelist()
            if "manifest.json" not in names:
                return None
            for n in names:
                if n.startswith("/") or ".." in n.split("/") or "\\" in n:
                    return None
                if n != "manifest.json" and not n.startswith("payload/"):
                    return None
            mf = json.loads(zf.read("manifest.json").decode("utf-8"))
            if mf.get("format") != FORMAT or int(mf.get("version") or 0) != VERSION:
                return None
            listed = [f for f in (mf.get("files") or []) if isinstance(f, dict)]
        except Exception:
            return None

        entries = []
        groups: dict[str, dict] = {}
        conflicts = []
        unsafe = []
        total_bytes = 0
        for f in listed:
            arc = str(f.get("path") or "")
            if not arc.startswith("payload/"):
                continue
            size = int(f.get("size") or 0)
            target = _plan_target(arc)
            safe = _plan_safe(target)
            total_bytes += size
            entries.append({"path": arc, "size": size, "target": str(target), "safe": safe})
            top = arc[len("payload/"):].split("/", 1)[0] or "其它"
            g = groups.setdefault(top, {"files": 0, "bytes": 0})
            g["files"] += 1
            g["bytes"] += size
            if not safe:
                unsafe.append(arc)
            else:
                try:
                    if target.is_file():
                        conflicts.append({"path": arc, "size": size, "target": str(target)})
                except Exception:
                    pass

        old_base = str(mf.get("base_dir") or "")
        old_posix = str(mf.get("base_dir_posix") or "")
        new_win = str(BASE_DIR.resolve())
        new_posix = Path(BASE_DIR).as_posix()
        need_remap = bool((old_base and old_base != new_win) or
                          (old_posix and old_posix != new_posix))
        remap_count = 0
        if need_remap:
            for e in entries:
                if Path(e["path"]).suffix.lower() not in _TEXT_EXTS:
                    continue
                try:
                    raw = zf.read(e["path"])
                except Exception:
                    continue
                if _remap_paths(raw, e["path"], old_base, old_posix) != raw:
                    remap_count += 1

        conflicts.sort(key=lambda x: x.get("size") or 0, reverse=True)
        warnings = [
            "模型密钥不包含在主备份包内，迁移后请用「导出 / 导入模型密钥」单独处理",
            "备份含账号身份快照（含密码哈希，不含模型密钥），请妥善保管备份文件",
            "恢复完成后需重启服务使配置与任务记录生效",
        ]
        if need_remap:
            warnings.append("检测到导出机安装目录与当前不同，文本内容中的绝对路径将按新目录重映射")
        elif not old_base:
            warnings.append("早期备份包无安装目录记录，将按 space / data / config 锚点兜底重映射")
        else:
            warnings.append("同机恢复：文本内容按字节还原，不做路径改写")
        if unsafe:
            warnings.append("有 %d 个越界条目将被跳过（不会写到安装目录之外）" % len(unsafe))

        # 身份差异预检：只读，不创建账号。目标身份一律取当前账号表。
        owner_plan = build_owner_map(data)
        warnings.extend(owner_plan.get("warnings") or [])
        if owner_plan.get("owner_map"):
            warnings.append("检测到备份账号 ID 与当前不同，恢复后将按用户名迁移"
                            "任务 / 模板 / 模型 / 个人空间的归属（当前数据不会被覆盖）")
        owner_view = {
            "has_snapshot": bool(owner_plan.get("has_snapshot")),
            "entries": [{"old_id": k, "new_id": v,
                         "username": (owner_plan.get("id_names") or {}).get(k, "")}
                        for k, v in (owner_plan.get("owner_map") or {}).items()
                        if k != v],
            "missing_accounts": [str((x.get("account") or {}).get("username") or "")
                                 for x in (owner_plan.get("missing") or [])],
            "temp_passwords": {str((x.get("account") or {}).get("username") or ""):
                               str(x.get("temp_password") or "")
                               for x in (owner_plan.get("missing") or [])
                               if x.get("temp_password")},
        }

        return {
            "ok": True,
            "created_at": str(mf.get("created_at") or ""),
            "old_base": old_base,
            "old_base_posix": old_posix,
            "target_base": new_win,
            "target_base_posix": new_posix,
            "need_remap": need_remap,
            "file_count": len(entries),
            "bytes": total_bytes,
            "groups": [{"name": k, **v} for k, v in
                       sorted(groups.items(), key=lambda kv: kv[1]["bytes"], reverse=True)],
            "conflict_count": len(conflicts),
            "conflict_bytes": sum(int(x.get("size") or 0) for x in conflicts),
            "conflict_sample": conflicts[:8],
            "unsafe_count": len(unsafe),
            "unsafe_sample": unsafe[:8],
            "remap_count": remap_count,
            "owner_plan": owner_view,
            "warnings": warnings,
        }


def stage_plan(token: str, fh) -> Path:
    """把上传副本落到暂存区；预检与正式恢复共用，避免重复上传。"""
    if not re.fullmatch(r"[0-9a-f]{32}", str(token or "")):
        raise ValueError("预检令牌不合法")
    PLAN_DIR.mkdir(parents=True, exist_ok=True)
    p = PLAN_DIR / ("%s.zip" % token)
    with p.open("wb") as out:
        shutil.copyfileobj(fh, out, length=1024 * 1024)
    return p


def staged_path(token: str) -> Path | None:
    if not re.fullmatch(r"[0-9a-f]{32}", str(token or "")):
        return None
    p = PLAN_DIR / ("%s.zip" % token)
    if not p.is_file():
        return None
    if time.time() - p.stat().st_mtime > PLAN_TTL:
        try:
            p.unlink()
        except Exception:
            pass
        return None
    return p


def discard_plan(token: str):
    p = staged_path(token)
    if p is not None:
        try:
            p.unlink()
        except Exception:
            pass


def stage_cleanup() -> int:
    """回收超时未确认的预检暂存副本。"""
    PLAN_DIR.mkdir(parents=True, exist_ok=True)
    cutoff = time.time() - PLAN_TTL
    removed = 0
    for p in PLAN_DIR.glob("*.zip"):
        try:
            if p.stat().st_mtime < cutoff:
                p.unlink()
                removed += 1
        except Exception:
            pass
    return removed


# ---------------- 存储健康看板 ----------------

def _dir_usage(path: Path) -> dict:
    total, count = 0, 0
    if path.is_file():
        try:
            return {"bytes": path.stat().st_size, "files": 1}
        except Exception:
            return {"bytes": 0, "files": 0}
    if not path.is_dir():
        return {"bytes": 0, "files": 0}
    for root, dirs, files in os.walk(str(path)):
        dirs[:] = [d for d in dirs if not d.startswith("_backup")]
        for name in files:
            try:
                total += (Path(root) / name).stat().st_size
                count += 1
            except Exception:
                pass
    return {"bytes": total, "files": count}


def storage_health(tasks: list[dict] | None = None) -> dict:
    """汇总各类数据占用，并扫描「任务已删但产物仍在」的孤儿文件。"""
    groups: dict[str, dict] = {}
    for src, prefix in SOURCES:
        top = prefix.split("/", 1)[0]
        g = groups.setdefault(top, {"bytes": 0, "files": 0})
        u = _dir_usage(src)
        g["bytes"] += u["bytes"]
        g["files"] += u["files"]

    expected: set[str] = set()
    for t in tasks or []:
        out = str(t.get("out_dir") or "")
        if not out:
            continue
        for name in (t.get("outputs") or []):
            try:
                expected.add(str((Path(out) / str(name)).resolve()))
            except Exception:
                pass

    orphans = []
    try:
        for p in (BASE_DIR / "space").rglob("*"):
            if not p.is_file():
                continue
            if not any(part.startswith("OutPut_") for part in p.parts):
                continue
            try:
                if str(p.resolve()) in expected:
                    continue
                orphans.append({"path": str(p.relative_to(BASE_DIR)),
                                "bytes": p.stat().st_size})
            except Exception:
                pass
    except Exception:
        pass
    orphans.sort(key=lambda x: x.get("bytes") or 0, reverse=True)

    return {
        "groups": [{"name": k, **v} for k, v in
                   sorted(groups.items(), key=lambda kv: kv[1]["bytes"], reverse=True)],
        "exports": _dir_usage(EXPORT_DIR),
        "recycle": _dir_usage(BACKUP_RECYCLE_DIR),
        "plan_staging": _dir_usage(PLAN_DIR),
        "orphan_count": len(orphans),
        "orphan_bytes": sum(x["bytes"] for x in orphans),
        "orphan_sample": orphans[:8],
    }


# ---------------- 恢复时的绝对路径重映射（移机兼容） ----------------
#
# 备份包内路径是 payload/ 相对路径，恢复落点由 BASE_DIR 决定，包结构本身
# 换机可用。但 config/tasks.json、data/projects/**/project.json 等记录里
# 保存着任务产物的绝对路径（导出机盘符 / 安装目录），换机恢复后会全部失效。
# 因此在写盘前把文本内容里的旧机路径映射到当前 BASE_DIR。

_TEXT_EXTS = {
    ".json", ".txt", ".md", ".csv", ".yaml", ".yml", ".ini", ".conf", ".log",
}


def _remap_str_path(s):
    """把仍指向旧机的绝对路径按 space/ data/ config/ 锚点映射到当前 BASE_DIR。

    只处理短且不含空格的字符串，避免误伤提示词、文案正文；未匹配锚点的
    绝对路径（例如用户自定义的外部输出目录）保持原样，不做猜测。
    """
    if not isinstance(s, str) or len(s) < 6 or len(s) > 500 or " " in s:
        return s
    norm = s.replace("\\", "/")
    if not (re.match(r"^[A-Za-z]:/", norm) or norm.startswith("/")):
        return s
    m = re.search(
        r"/(?:space|data|config|templates|video_templates|prompt_templates)(?:/|$)",
        norm)
    if not m:
        return s
    return str(BASE_DIR / norm[m.start() + 1:])


def _remap_json(v):
    if isinstance(v, str):
        return _remap_str_path(v)
    if isinstance(v, dict):
        return {k: _remap_json(x) for k, x in v.items()}
    if isinstance(v, list):
        return [_remap_json(x) for x in v]
    return v


def _remap_paths(raw: bytes, arc: str, old_base: str = "",
                 old_posix: str = "", owner_map: dict | None = None,
                 name_map: dict | None = None) -> bytes:
    """写盘前重映射内容里的旧机绝对路径；二进制媒体文件原样返回。

    ① manifest 记录了导出机根目录时做精确替换（含 JSON 里的反斜杠转义形态）；
    ② 旧备份包没有该记录时，对 JSON 递归按锚点兜底映射。
    同机恢复时替换结果与原值一致，不改变任何内容。
    """
    if Path(arc).suffix.lower() not in _TEXT_EXTS:
        return raw
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        return raw
    original = text
    new_win = str(BASE_DIR.resolve())
    new_posix = Path(BASE_DIR).as_posix()
    pairs = []
    if old_base:
        pairs.append((old_base, new_win))
        pairs.append((old_base.replace("\\", "\\\\"),
                      new_win.replace("\\", "\\\\")))
    if old_posix:
        pairs.append((old_posix, new_posix))
    payload_bytes = raw
    exact_changed = False
    for a, b in pairs:
        if a and a != b:
            text = text.replace(a, b)
    if text != original:
        # 精确替换已生效：保留原有缩进 / 键顺序 / 转义，只换路径片段。
        payload_bytes = text.encode("utf-8")
        exact_changed = True
    # 旧包没有 base_dir 时按锚点兜底；只有确实发生重映射才重新序列化，
    # 否则原样返回字节，保证「恢复」是字节级还原（不无故改写配置格式）。
    if not exact_changed and arc.lower().endswith(".json"):
        try:
            obj = json.loads(text)
            mapped = _remap_json(obj)
            dumped = json.dumps(mapped, ensure_ascii=False, indent=2)
            if dumped != json.dumps(obj, ensure_ascii=False, indent=2):
                payload_bytes = dumped.encode("utf-8")
        except Exception:
            pass
    # 身份迁移：old==new 时 mapped==obj，不重新序列化，同机恢复仍字节级还原。
    effective = {str(k): str(v) for k, v in (owner_map or {}).items()
                 if k and v and str(k) != str(v)}
    if effective and payload_bytes is not None and Path(arc).suffix.lower() == ".json":
        try:
            obj = json.loads(payload_bytes.decode("utf-8"))
            mapped = _remap_json_owners(obj, effective, name_map)
            if mapped != obj:
                payload_bytes = json.dumps(mapped, ensure_ascii=False,
                                           indent=2).encode("utf-8")
        except Exception:
            pass
    return payload_bytes if payload_bytes is not None else raw


# ---------------- 身份归属迁移（跨机 / 全新安装） ----------------
#
# 约束：payload 中的 owner_id / owner 只是「待迁移的键」，绝不作为授权依据；
# 目标身份只能来自恢复端当前账号表（按用户名匹配）。old==new 时不改写任何字节。

def _remap_uid_in_path(s: str, owner_map: dict) -> str:
    """只替换空间 / 工程快照 / 个人配置路径里的 uid 片段，不碰正文。"""
    if not isinstance(s, str) or not s or not owner_map:
        return s
    for old, new in owner_map.items():
        old, new = str(old or ""), str(new or "")
        if not old or old == new:
            continue
        for sep in ("/", "\\"):
            for prefix in (("space",), ("data", "projects"), ("config", "users")):
                head = sep + sep.join(prefix) + sep
                tail = ".json" if prefix == ("config", "users") else sep
                s = s.replace(head + old + tail, head + new + tail)
    return s


def _remap_json_owners(v, owner_map: dict, name_map: dict | None = None):
    """递归改写 owner 字段、以 uid 为键的字典（personal / space_usage）与路径 uid。"""
    if isinstance(v, str):
        return _remap_uid_in_path(v, owner_map)
    if isinstance(v, dict):
        out = {}
        for k, x in v.items():
            nk = owner_map.get(k, k) if isinstance(k, str) else k
            if k in ("owner_id", "owner") and isinstance(x, str) and x in owner_map:
                xv = owner_map[x]
            elif k == "owner_name" and isinstance(x, str) and name_map and x in name_map:
                xv = name_map[x]
            else:
                xv = _remap_json_owners(x, owner_map, name_map)
            out[nk] = xv
        return out
    if isinstance(v, list):
        return [_remap_json_owners(x, owner_map, name_map) for x in v]
    return v


# 历史遗留：三类模板的磁盘源在 <BASE_DIR>/backend/ 下，但 SOURCES 的包内前缀
# 写成了裸的 templates/ 等（少了 backend/）。恢复时若按包内路径直写，模板会落到
# <BASE_DIR>/templates/，而模板服务实际读取 <BASE_DIR>/backend/templates/，
# 表现为「导入成功但界面不显示」。新旧备份包统一在这里归一落点，不改包格式。
_TPL_ARC_PREFIXES = ("templates", "video_templates", "prompt_templates")


def _restore_rel(arc: str) -> str:
    """包内归档路径 → 相对 BASE_DIR 的落点，顺带修正历史模板前缀。"""
    rel = arc[len("payload/"):] if arc.startswith("payload/") else arc
    parts = rel.split("/", 1)
    if len(parts) == 2 and parts[0] in _TPL_ARC_PREFIXES:
        return "backend/" + rel
    return rel


def _arc_for_owner(arc: str, owner_map: dict) -> str:
    """包内路径里的 uid 目录 / 文件名同步迁移，避免数据写在旧 uid 下。"""
    if not arc.startswith("payload/") or not owner_map:
        return arc
    parts = arc.split("/")
    if len(parts) >= 3 and parts[1] == "space" and parts[2] in owner_map:
        parts[2] = str(owner_map[parts[2]])
    if len(parts) >= 4 and parts[1] == "config" and parts[2] == "users":
        stem = parts[3].rsplit(".", 1)[0]
        if stem in owner_map:
            parts[3] = str(owner_map[stem]) + ".json"
    if len(parts) >= 4 and parts[1] == "data" and parts[2] == "projects" \
            and parts[3] in owner_map:
        parts[3] = str(owner_map[parts[3]])
    return "/".join(parts)


def build_owner_map(data, acting_user: dict | None = None) -> dict:
    """只读构造 old→new 身份映射；不创建账号、不写任何业务文件。

    返回 {owner_map, name_map, missing, warnings, has_snapshot}：
    - 同名账号存在 → 映射旧 id 到当前 id（沿用本地密码与身份）；
    - 同名账号缺失 → 预建账号记录（含原密码哈希；老包无哈希则生成临时密码），
      仅由 create_missing_accounts() 在恢复成功后落盘；
    - 老包无账号快照 → 从 owner 字段推断旧 id，全部映射到当前登录账号。
    """
    import secrets as _secrets
    from ..core import auth
    from ..core.config import load_config

    owner_map: dict[str, str] = {}
    name_map: dict[str, str] = {}
    id_names: dict[str, str] = {}
    missing: list[dict] = []
    warnings: list[str] = []
    has_snapshot = False
    bak_accounts: list[dict] = []
    try:
        zf = zipfile.ZipFile(data if isinstance(data, (str, Path)) else io.BytesIO(data))
        with zf:
            names = set(zf.namelist())
            if ACCOUNTS_ARC in names:
                doc = json.loads(zf.read(ACCOUNTS_ARC).decode("utf-8"))
                bak_accounts = [a for a in (doc.get("users") or []) if isinstance(a, dict)]
                has_snapshot = True
            elif "manifest.json" in names:
                mf = json.loads(zf.read("manifest.json").decode("utf-8"))
                bak_accounts = [{"id": str(h.get("id") or ""),
                                 "username": str(h.get("username") or ""),
                                 "role": str(h.get("role") or "")}
                                for h in (mf.get("owner_hints") or [])
                                if isinstance(h, dict)]
    except Exception:
        pass

    current = [u for u in (auth.load_accounts().get("users") or [])
               if isinstance(u, dict)]
    by_name = {str(u.get("username") or ""): u for u in current}
    used_ids = {str(u.get("id") or "") for u in current}
    target_uid = str((acting_user or {}).get("id") or "")
    if not target_uid:
        admins = [u for u in current if u.get("role") == "admin"]
        target_uid = str((admins[0] if admins else (current[0] if current else {})).get("id") or "")

    for a in bak_accounts:
        old_id = str(a.get("id") or "")
        name = str(a.get("username") or "")
        if not name or not old_id:
            continue
        local = by_name.get(name)
        if local is not None:
            new_id = str(local.get("id") or "")
            if new_id and new_id != old_id:
                warnings.append("备份账号「%s」将沿用当前账号 ID，其数据归属会被迁移" % name)
            if new_id:
                owner_map[old_id] = new_id
                name_map[name] = str(local.get("username") or name)
                id_names[old_id] = name
            continue
        # 目标机器没有同名账号：预建（恢复成功后才真正写盘）。
        new_id = old_id if old_id not in used_ids else auth.new_id()
        used_ids.add(new_id)
        stored = str(a.get("password") or "")
        temp_pw = ""
        if stored.startswith("pbkdf2_sha256$"):
            pw_field = stored
            must_change = bool(a.get("must_change_password"))
        else:
            temp_pw = _secrets.token_urlsafe(12)
            pw_field = auth.hash_password(temp_pw)
            must_change = True
        role = "admin" if a.get("role") == "admin" else "user"
        cfg = load_config()
        quota_key = "space_quota_admin_gb" if role == "admin" else "space_quota_user_gb"
        try:
            default_quota = int(float(cfg.get(quota_key) or
                                      (50 if role == "admin" else 10))) * (1024 ** 3)
        except Exception:
            default_quota = (50 if role == "admin" else 10) * (1024 ** 3)
        rec = {
            "id": new_id, "username": name, "password": pw_field,
            "role": role,
            "status": "active", "tenant_id": "",
            "must_change_password": must_change,
            "space_quota_bytes": a.get("space_quota_bytes") or default_quota,
            "created_at": a.get("created_at") or datetime.now().isoformat(),
            "last_login_at": "", "last_login_ip": "",
        }
        missing.append({"account": rec, "temp_password": temp_pw})
        owner_map[old_id] = new_id
        name_map[name] = name
        id_names[old_id] = name
        warnings.append("将补建备份中的账号「%s」%s" %
                        (name, "（临时密码随恢复结果展示，请尽快修改）" if temp_pw else ""))

    if not owner_map:
        # 早期备份包无账号快照：从归属字段推断旧 id，统一挂到当前登录账号。
        old_ids: set[str] = set()
        try:
            zf = zipfile.ZipFile(data if isinstance(data, (str, Path)) else io.BytesIO(data))
            with zf:
                for arc in ("payload/config/tasks.json", "payload/config/config.json",
                            "payload/config/space_usage.json"):
                    if arc not in zf.namelist():
                        continue
                    doc = json.loads(zf.read(arc).decode("utf-8"))
                    stack = [doc]
                    while stack:
                        cur = stack.pop()
                        if isinstance(cur, dict):
                            for k, x in cur.items():
                                if k in ("owner_id", "owner", "owner_name") and isinstance(x, str) \
                                        and k != "owner_name" and x.startswith("u_"):
                                    old_ids.add(x)
                                stack.append(x)
                        elif isinstance(cur, list):
                            stack.extend(cur)
                for n in zf.namelist():
                    if n.startswith("payload/space/"):
                        seg = n.split("/")[2]
                        if seg.startswith("u_"):
                            old_ids.add(seg)
        except Exception:
            pass
        if target_uid:
            for old in old_ids:
                if old != target_uid:
                    owner_map[old] = target_uid
        if old_ids:
            warnings.append("旧格式备份缺少账号快照：已把 %d 个旧归属迁移到当前账号；"
                            "如需保留多用户，请先创建同名账号再恢复" % len(old_ids))

    return {"owner_map": owner_map, "name_map": name_map,
            "id_names": id_names, "missing": missing,
            "warnings": warnings, "has_snapshot": has_snapshot,
            "target_uid": target_uid}


def create_missing_accounts(plan: dict) -> list[str]:
    """仅在备份恢复成功后调用：补建缺失账号，返回已创建的账号名。"""
    from ..core import auth
    created = []
    data = auth.load_accounts()
    users = data.setdefault("users", [])
    for item in plan.get("missing") or []:
        rec = dict(item.get("account") or {})
        if not rec.get("id") or not rec.get("username"):
            continue
        if any(u.get("id") == rec["id"] or u.get("username") == rec["username"]
               for u in users):
            continue
        users.append(rec)
        created.append(str(rec["username"]))
    if created:
        data["version"] = 1
        auth.save_accounts(data)
    return created


def _rollback_dir() -> Path:
    d = CONFIG_DIR / "_backup" / ("restore_" + datetime.now().strftime("%Y%m%d_%H%M%S"))
    d.mkdir(parents=True, exist_ok=True)
    return d


def auto_rollback(op: str = "") -> str:
    """恢复前的自动回滚点：把将被覆盖的现有文件复制一份。"""
    dst = _rollback_dir()
    report(op, "扫描当前数据", 48)
    items = []
    for src, prefix in SOURCES:
        if not src.exists():
            continue
        for disk, arc in _iter_files(src, prefix):
            items.append((disk, arc))
    total = max(1, len(items))
    copied = 0
    for i, (disk, arc) in enumerate(items):
        try:
            target = dst / arc
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(str(disk), str(target))
            copied += 1
        except Exception:
            pass
        if i % 5 == 0 or i == total - 1:
            report(op, "生成回滚点 %d/%d" % (i + 1, total),
                   50 + int(22 * (i + 1) / total))
    (dst / "_rollback_meta.json").write_text(
        json.dumps({"at": datetime.now().isoformat(), "copied": copied},
                   ensure_ascii=False), encoding="utf-8")
    return str(dst)


def apply(data: bytes, op: str = "", owner_map: dict | None = None,
          name_map: dict | None = None) -> dict | None:
    """校验通过后覆盖恢复。返回统计；失败返回 None。

    owner_map 只由路由层依据「当前账号表」构造；包内旧 owner 不被信任为授权依据。
    账号快照不直接写盘，交由 create_missing_accounts() 在成功后合并。
    """
    report(op, "校验备份包", 5)
    got = parse(data, op)
    if not got:
        return None
    _manifest, blobs = got
    old_base = str(_manifest.get("base_dir") or "")
    old_posix = str(_manifest.get("base_dir_posix") or "")
    rollback = auto_rollback(op)
    report(op, "准备写入文件", 73)
    written = 0
    remapped = 0
    collisions: list[str] = []
    total = max(1, len(blobs))

    def _target_of(a: str) -> Path:
        return (BASE_DIR / _restore_rel(a)).resolve()

    exact_targets = set()
    for a in blobs:
        if a == ACCOUNTS_ARC:
            continue
        try:
            if _arc_for_owner(a, owner_map or {}) == a:
                exact_targets.add(str(_target_of(a)))
        except Exception:
            pass
    seen_targets: set[str] = set()
    # 先清旧目录再写（仅 payload 内明确路径），避免残留文件干扰
    for i, (arc, raw) in enumerate(blobs.items()):
        # 账号快照走「按用户名合并」，绝不整文件覆盖当前 accounts.json。
        if arc == ACCOUNTS_ARC:
            continue
        mapped_arc = _arc_for_owner(arc, owner_map or {})
        target = BASE_DIR / _restore_rel(mapped_arc)
        # 二次路径校验
        try:
            target.resolve().relative_to(BASE_DIR.resolve())
        except Exception:
            continue
        # 冲突保护：包里已存在目标 uid 的同名文件时保留目标文件，跳过迁移条目。
        tkey = str(target.resolve())
        if mapped_arc != arc and (tkey in exact_targets or tkey in seen_targets):
            collisions.append(arc)
            continue
        seen_targets.add(tkey)
        target.parent.mkdir(parents=True, exist_ok=True)
        payload = _remap_paths(raw, arc, old_base, old_posix, owner_map, name_map)
        if payload != raw:
            remapped += 1
        target.write_bytes(payload)
        written += 1
        if i % 5 == 0 or i == total - 1:
            report(op, "写入文件 %d/%d" % (i + 1, total),
                   75 + int(22 * (i + 1) / total))
    report(op, "恢复完成，请重启服务", 99)
    effective = {k: v for k, v in (owner_map or {}).items() if k and v and k != v}
    # 跨机 / owner 迁移后，包内 space_usage.json 是旧机快照，目录内容已可能变化。
    # 只清内存指纹与置脏、不写盘，保持同机恢复的字节级还原契约；
    # 首次查询或每日兜底会按当前目录重算。
    try:
        from . import space as space_svc
        cross_machine = (str(old_base or "").replace("\\", "/").rstrip("/").lower()
                         != str(BASE_DIR.resolve()).replace("\\", "/").rstrip("/").lower())
        if cross_machine or effective:
            uids = set(effective.values())
            for p in space_svc.SPACE_ROOT.iterdir():
                if p.is_dir():
                    uids.add(p.name)
            for uid in uids:
                space_svc.invalidate_usage_cache(uid)
    except Exception:
        pass
    return {"written": written, "remapped": remapped, "rollback": rollback,
            "owner_mapped": len(effective), "collisions": collisions,
            "need_restart": True,
            "at": datetime.now().isoformat(timespec="seconds")}


def read_secrets() -> tuple[bytes, str] | None:
    p = CONFIG_DIR / "secrets.json"
    if not p.exists():
        return None
    try:
        return p.read_bytes(), _sha(p.read_bytes())
    except Exception:
        return None


def write_secrets(data: bytes) -> bool:
    """导入密钥文件：仅覆盖 config/secrets.json（管理员），写入前校验为 JSON 对象。"""
    try:
        obj = json.loads(data.decode("utf-8"))
        if not isinstance(obj, dict):
            return False
    except Exception:
        return False
    p = CONFIG_DIR / "secrets.json"
    try:
        backup = CONFIG_DIR / "_backup" / ("secrets_" + datetime.now().strftime("%Y%m%d_%H%M%S") + ".json")
        backup.parent.mkdir(parents=True, exist_ok=True)
        if p.exists():
            shutil.copy2(str(p), str(backup))
        p.write_bytes(data)
        return True
    except Exception:
        return False


# ---------------- 密钥导出 / 导入：附带模型定义与身份提示 ----------------
#
# 导出文件仍是单个 JSON：shared / personal 原结构不变，额外带 _lf_meta。
# _lf_meta 只放模型定义（不含密钥值）与 id/username 提示，绝不搬运会话或密码。

def augment_secrets(raw: bytes, models: list | None = None,
                    hints: list | None = None) -> bytes | None:
    """给密钥导出包附加模型定义与身份提示；老格式读取路径完全兼容。"""
    try:
        obj = json.loads(raw.decode("utf-8"))
        if not isinstance(obj, dict):
            return None
        out = dict(obj)
        out[SECRETS_META_KEY] = {
            "format": "lightframe-secrets", "version": 1,
            "exported_at": datetime.now().isoformat(timespec="seconds"),
            "models": models or [], "owner_hints": hints or [],
        }
        return json.dumps(out, ensure_ascii=False, indent=2).encode("utf-8")
    except Exception:
        return None


def build_secrets_owner_map(obj: dict, acting_user: dict | None = None) -> dict:
    """密钥包专用 owner 映射：优先按 _lf_meta.owner_hints 的用户名匹配当前账号。

    老包没有提示时，只有一个 personal 桶才自动挂到当前账号；多个桶不猜测，
    避免把 A 用户的密钥错误地塞给 B 用户。
    """
    from ..core import auth
    owner_map: dict[str, str] = {}
    name_map: dict[str, str] = {}
    warnings: list[str] = []
    meta = obj.get(SECRETS_META_KEY) or {}
    current = [u for u in (auth.load_accounts().get("users") or [])
               if isinstance(u, dict)]
    by_name = {str(u.get("username") or ""): u for u in current}
    for h in (meta.get("owner_hints") or []):
        if not isinstance(h, dict):
            continue
        old = str(h.get("id") or "")
        name = str(h.get("username") or "")
        local = by_name.get(name)
        if old and local and str(local.get("id") or "") != old:
            owner_map[old] = str(local.get("id"))
            name_map[name] = str(local.get("username") or name)
    if not owner_map:
        personal = obj.get("personal") or {}
        if isinstance(personal, dict) and len(personal) == 1:
            old = next(iter(personal))
            target = str((acting_user or {}).get("id") or "")
            if not target:
                admins = [u for u in current if u.get("role") == "admin"]
                target = str((admins[0] if admins else (current[0] if current else {})).get("id") or "")
            if old and target and old != target:
                owner_map[old] = target
                warnings.append("旧格式密钥文件：已把唯一的个人密钥桶迁移到当前账号")
        elif isinstance(personal, dict) and len(personal) > 1:
            warnings.append("密钥文件含多个账号的 personal 桶且无身份提示：未自动迁移，"
                            "请用同名账号分别导出或在模型设置中重新填写密钥")
    return {"owner_map": owner_map, "name_map": name_map, "warnings": warnings}


def prepare_secrets_import(raw: bytes, acting_user: dict | None = None) -> dict | None:
    """解析导入包：返回 {secrets: bytes, models, warnings}；非法格式返回 None。"""
    try:
        obj = json.loads(raw.decode("utf-8"))
        if not isinstance(obj, dict):
            return None
        plan = build_secrets_owner_map(obj, acting_user)
        owner_map = plan["owner_map"]
        out = {k: v for k, v in obj.items() if k != SECRETS_META_KEY}
        if not isinstance(out.get("shared"), dict):
            out["shared"] = {}
        personal = out.get("personal") or {}
        out["personal"] = _remap_json_owners(personal if isinstance(personal, dict) else {},
                                             owner_map, plan["name_map"])
        meta = obj.get(SECRETS_META_KEY) or {}
        models = meta.get("models")
        if isinstance(models, list):
            models = _remap_json_owners(models, owner_map, plan["name_map"])
        else:
            models = None
        return {"secrets": json.dumps(out, ensure_ascii=False, indent=2).encode("utf-8"),
                "models": models, "warnings": plan["warnings"],
                "owner_mapped": len(owner_map)}
    except Exception:
        return None


# ---------------- 备份文件回收站（软删除 / 恢复 / 彻底删除 / 清理） ----------------
#
# 「删除到回收站」只把 EXPORT_DIR 下的 zip 移到 BACKUP_RECYCLE_DIR 并登记索引，
# 文件本体仍在磁盘上；只有回收站里的「彻底删除」才会物理 unlink。
# 索引用 config/backup_recycle.json，服务重启后回收站内容依旧可查。

def _load_recycle_index() -> list[dict]:
    try:
        d = json.loads(BACKUP_RECYCLE_INDEX.read_text(encoding="utf-8")) or {}
        return [x for x in (d.get("items") or []) if isinstance(x, dict)]
    except Exception:
        return []


def _save_recycle_index(items: list[dict]) -> None:
    BACKUP_RECYCLE_INDEX.parent.mkdir(parents=True, exist_ok=True)
    tmp = BACKUP_RECYCLE_INDEX.with_suffix(".json.tmp")
    tmp.write_text(json.dumps({"items": items}, ensure_ascii=False, indent=2),
                   encoding="utf-8")
    tmp.replace(BACKUP_RECYCLE_INDEX)


def _parse_dt(value) -> datetime | None:
    try:
        return datetime.fromisoformat(str(value)) if value else None
    except Exception:
        return None


def migrate_legacy_names() -> int:
    """把历史 <op>.zip 统一重命名为 backup_full_<整包MD5>.zip；返回迁移数量。

    只读一次文件内容（同时算 SHA256/MD5），迁移完成后下次列表就不再触发。
    已存在同名新格式文件时说明内容重复，直接删掉旧文件即可。
    """
    EXPORT_DIR.mkdir(parents=True, exist_ok=True)
    changed = 0
    for p in list(EXPORT_DIR.glob("*.zip")):
        if BACKUP_NAME_FULL.match(p.name) or not BACKUP_NAME_LEGACY.match(p.name):
            continue
        try:
            _sha256, md5 = _file_digests(p)
            dst = EXPORT_DIR / ("backup_full_%s.zip" % md5)
            if dst.exists():
                p.unlink(missing_ok=True)
            else:
                p.replace(dst)
            changed += 1
        except Exception:
            # 正在下载/被占用时跳过，下次列表再试，不影响可用性
            continue
    return changed


def list_backup_recycle() -> list[dict]:
    """回收站内的备份文件条目（供统一回收站列表合并展示）。"""
    with _BACKUP_RE_LOCK:
        items = _load_recycle_index()
        valid_records = []
        live = []
        for x in items:
            name = str(x.get("name") or "")
            if not valid_backup_name(name) or not (BACKUP_RECYCLE_DIR / name).is_file():
                continue          # 孤儿记录：文件已不在，顺手丢弃
            valid_records.append(x)
            live.append({
                "kind": "backup", "id": name, "label": name,
                "type_label": "备份文件",
                "deleted_at": str(x.get("deleted_at") or ""),
                "modified_at": str(x.get("modified_at") or ""),
                "bytes": int(x.get("bytes") or 0),
                "md5": str(x.get("md5") or backup_md5_of_name(name)),
                "owner_id": str(x.get("owner_id") or ""),
            })
        if len(valid_records) != len(items):
            _save_recycle_index(valid_records)
        return live


def recycle_backup_file(name, owner_id: str = "") -> dict | None:
    """删除到回收站：移动文件 + 登记索引。返回条目；不合法/不存在返回 None。"""
    name = str(name or "")
    if not valid_backup_name(name):
        return None
    with _BACKUP_RE_LOCK:
        src = EXPORT_DIR / name
        if not src.is_file():
            return None
        items = _load_recycle_index()
        if any(str(x.get("name") or "") == name for x in items):
            return None
        try:
            st = src.stat()
            BACKUP_RECYCLE_DIR.mkdir(parents=True, exist_ok=True)
            dst = BACKUP_RECYCLE_DIR / name
            if dst.exists():
                dst.unlink()
            src.replace(dst)
        except Exception:
            return None
        rec = {
            "name": name,
            "deleted_at": datetime.now().isoformat(timespec="seconds"),
            # 保持现在的备份时间格式：ISO 秒级，前端按「YYYY-MM-DD HH:MM:SS」展示
            "modified_at": datetime.fromtimestamp(st.st_mtime).isoformat(timespec="seconds"),
            "bytes": int(st.st_size),
            "md5": backup_md5_of_name(name),
            "owner_id": str(owner_id or ""),
        }
        items.append(rec)
        _save_recycle_index(items)
        return rec


def restore_backup_file(name) -> dict | None:
    """从回收站恢复：移回 EXPORT_DIR 并移除索引记录。"""
    name = str(name or "")
    if not valid_backup_name(name):
        return None
    with _BACKUP_RE_LOCK:
        src = BACKUP_RECYCLE_DIR / name
        if not src.is_file():
            return None
        items = _load_recycle_index()
        rec = next((x for x in items if str(x.get("name") or "") == name), None)
        try:
            EXPORT_DIR.mkdir(parents=True, exist_ok=True)
            dst = EXPORT_DIR / name
            if dst.exists():
                # 同名文件已存在（内容相同的新导出）：保留现有，清掉回收站副本
                src.unlink(missing_ok=True)
            else:
                src.replace(dst)
        except Exception:
            return None
        _save_recycle_index([x for x in items if str(x.get("name") or "") != name])
        return rec or {"name": name}


def purge_backup_file(name) -> bool:
    """彻底删除（仅在回收站中调用）：物理删除文件 + 移除索引记录。"""
    name = str(name or "")
    if not valid_backup_name(name):
        return False
    with _BACKUP_RE_LOCK:
        p = BACKUP_RECYCLE_DIR / name
        items = _load_recycle_index()
        in_index = any(str(x.get("name") or "") == name for x in items)
        if not p.is_file() and not in_index:
            return False          # 条目已不存在，明确告诉调用方无需重复操作
        try:
            p.unlink(missing_ok=True)   # 文件已不在但索引残留时，仍把索引清干净
        except Exception:
            return False
        _save_recycle_index([x for x in items if str(x.get("name") or "") != name])
        return True


def cleanup_backup_recycle(days: int) -> int:
    """按保留天数清理回收站备份；days<=0 清空全部，返回物理删除数量。

    时间缺失或损坏的条目一律保留；只有 unlink 成功才移除索引并计数，
    避免文件仍被占用时丢失索引、下一次维护再也无法回收。
    """
    d = max(0, int(days or 0))
    cutoff = datetime.now() - timedelta(days=d) if d else None
    with _BACKUP_RE_LOCK:
        items = _load_recycle_index()
        keep, removed = [], 0
        for x in items:
            dt = _parse_dt(x.get("deleted_at"))
            name = str(x.get("name") or "")
            # 手动 days=0 表示清空全部；自动清理在时间未知时仍必须保守保留。
            if name and (cutoff is None or (dt is not None and dt <= cutoff)):
                try:
                    (BACKUP_RECYCLE_DIR / name).unlink(missing_ok=True)
                except Exception:
                    keep.append(x)
                    continue
                removed += 1
            else:
                keep.append(x)
        if removed:
            _save_recycle_index(keep)
        return removed
