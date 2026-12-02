# -*- coding: utf-8 -*-
"""工程包：任务级工程快照 + 实体导出 / 导入（换机迁移、批量断点续做）。

设计要点：
- 快照在任务终态时自动生成（由 taskmgr.progress 终态钩子触发），来源为 mgr.jobs[tid]
  的完整上下文：素材字节、配置 cfg、脚本 / 配音 / 封面 / BGM、输出目录、产物清单。
- 目录结构 data/projects/<uid>/<tid>/：
    project.json   {tid, owner_id, kind, label, out_dir, cfg, meta, outputs, slots:{slot:[文件名]}}
    assets/<slot>/000_原文件名    素材实体（按槽位分目录，保留顺序）
- 导出 zip 内含 manifest.json（版本 / 文件清单 / SHA256）、project.json、assets/、
  outputs/（成品实体）；校验失败的包一律拒绝导入，杜绝 zip-slip 与跨用户串用。
- 导入后恢复为一条 done 任务（产物落到用户空间），并提供 rerun 上下文供重新合成。
- 容量护栏：单工程快照上限 2GB、总量上限 20GB，超限自动跳过最旧快照。
"""
from __future__ import annotations

import hashlib
import io
import json
import os
import re
import shutil
import zipfile
from datetime import datetime
from pathlib import Path

from ..core.config import BASE_DIR, sanitize_uid

ROOT = BASE_DIR / "data" / "projects"
MAX_SINGLE = 2 * 1024 ** 3
MAX_TOTAL = 20 * 1024 ** 3
SLOTS = ("items", "covers", "scripts", "voices", "bgm", "units")
BUNDLE_VERSION = 1


def _tid(tid: str) -> str:
    return re.sub(r"[^A-Za-z0-9_\-]", "", str(tid or ""))[:60] or "_invalid"


def proj_dir(uid: str, tid: str) -> Path:
    return ROOT / sanitize_uid(uid) / _tid(tid)


def _safe_name(name, i: int) -> str:
    base = re.sub(r"[^A-Za-z0-9._\-]", "_", os.path.basename(str(name or "")))[:80] or "file"
    return "%03d_%s" % (i, base)


def _jsonable(v):
    """字节 / 不可序列化字段降级，保证 project.json 落盘不失败。"""
    if isinstance(v, bytes):
        return "<bytes:%d>" % len(v)
    try:
        json.dumps(v)
        return v
    except Exception:
        return str(v)[:500]


def _is_abs_path(s) -> bool:
    """识别本机文件系统绝对路径（Windows 盘符 / UNC / POSIX 根）。

    含空格或超长字符串一律放过：可能是提示词 / 文案正文，绝不误伤。
    """
    if not isinstance(s, str) or not s or len(s) > 500 or " " in s:
        return False
    if re.match(r"^[A-Za-z]:[\\/]", s) or s.startswith("\\\\"):
        return True
    return s.startswith("/") and bool(
        re.match(r"^/(?:Users|home|mnt|var|tmp|opt)", s))


def _portable(v):
    """递归剥离绝对路径，生成可移机的工程记录。

    工程包要能在另一台机器导入，包内不得携带任何指向原机器的盘符 / 安装目录。
    成品实体已经在包内 outputs/，不依赖路径字符串；out_dir 由导入端重新生成。
    用户文案、文件名、Base64 / URL 等不是绝对路径，原样保留。
    """
    if isinstance(v, str):
        return "" if _is_abs_path(v) else v
    if isinstance(v, dict):
        return {k: _portable(x) for k, x in v.items()}
    if isinstance(v, list):
        return [_portable(x) for x in v]
    return v


def template_of(task: dict, cfg: dict) -> tuple[str, str]:
    """提取成品库「按模板反查」用的 (template_id, template_name)。

    任务记录里的 template_id 由 taskmgr.tag() 写入，是「全部模板」下拉的
    唯一权威来源；旧任务 / 旧快照没有该字段时，回退到配置里的两处模板：
    图片加文字 cfg.image.text、视频 cfg.video。两处都没有则为空（如 AI 生图）。

    工程包导出、快照生成、导入恢复三处共用本函数，避免各读各的字段导致
    「新建任务能反查、导入工程反查不到」的偏差。
    """
    t = task or {}
    tid = str(t.get("template_id") or "")
    if tid:
        return tid, str(t.get("template_name") or "")
    c = cfg or {}
    for src in (((c.get("image") or {}).get("text") or {}),
                (c.get("video") or {})):
        sid = str(src.get("template_id") or "")
        if sid:
            return sid, str(src.get("template_name") or "")
    return "", ""


def capture(tid: str, owner_id: str, kind: str, task: dict, job: dict) -> bool:
    """从任务记录 + 运行上下文生成工程快照。已存在则跳过（幂等）。"""
    if not tid or not owner_id:
        return False
    d = proj_dir(owner_id, tid)
    if (d / "project.json").exists():
        return True
    tmp = ROOT / ("_" + _tid(tid) + ".tmp")
    try:
        if tmp.exists():
            shutil.rmtree(tmp, ignore_errors=True)
        tmp.mkdir(parents=True, exist_ok=True)
        slots = {}
        total = 0
        for slot in SLOTS:
            vals = list((job or {}).get(slot) or [])
            names = []
            sub = tmp / "assets" / slot
            for i, val in enumerate(vals):
                if val is None:
                    names.append(None)
                    continue
                try:
                    name, data = val
                    data = bytes(data)
                except Exception:
                    names.append(None)
                    continue
                if total + len(data) > MAX_SINGLE:
                    names.append(None)
                    continue
                sub.mkdir(parents=True, exist_ok=True)
                (sub / _safe_name(name, i)).write_bytes(data)
                total += len(data)
                names.append(str(name))
            slots[slot] = names
        rec = {
            "tid": str(tid), "owner_id": str(owner_id), "kind": str(kind or ""),
            "label": str((task or {}).get("label") or ""),
            "created_at": str((task or {}).get("created_at") or datetime.now().isoformat()),
            "out_dir": str((task or {}).get("out_dir") or (job or {}).get("out_dir") or ""),
            "cfg": {k: _jsonable(v) for k, v in ((job or {}).get("cfg") or {}).items()},
            "meta": _jsonable((task or {}).get("meta") or {}),
            "outputs": list((task or {}).get("outputs") or (job or {}).get("outputs") or []),
            "slots": slots,
            "captured_at": datetime.now().isoformat(timespec="seconds"),
        }
        # 成品库模板反查信息随快照一起落盘：导出 / 导入都以此为准，
        # 不依赖后续 cfg 结构变化（图片加文字与视频模板位置不同）。
        rec["template_id"], rec["template_name"] = template_of(task, rec["cfg"])
        (tmp / "project.json").write_text(
            json.dumps(rec, ensure_ascii=False, indent=2), encoding="utf-8")
        if d.exists():
            shutil.rmtree(d, ignore_errors=True)
        d.parent.mkdir(parents=True, exist_ok=True)
        tmp.rename(d)
        prune()
        return True
    except Exception:
        shutil.rmtree(tmp, ignore_errors=True)
        return False


def load(uid: str, tid: str) -> tuple[dict, dict] | None:
    """读取工程快照：返回 (project.json 记录, slot -> [(文件名, 字节)])。"""
    d = proj_dir(uid, tid)
    try:
        rec = json.loads((d / "project.json").read_text(encoding="utf-8"))
    except Exception:
        return None
    assets = {}
    for slot in SLOTS:
        names = (rec.get("slots") or {}).get(slot) or []
        vals = []
        for i, name in enumerate(names):
            if name is None:
                vals.append(None)
                continue
            p = d / "assets" / slot / _safe_name(name, i)
            try:
                vals.append((str(name), p.read_bytes()))
            except Exception:
                vals.append(None)
        assets[slot] = vals
    return rec, assets


def remove(uid: str, tid: str) -> None:
    shutil.rmtree(proj_dir(uid, tid), ignore_errors=True)


def prune() -> None:
    """总量超限：按 captured_at 从旧到新删除，直至低于阈值。"""
    try:
        rows = []
        for ud in ROOT.iterdir():
            if not ud.is_dir() or ud.name.startswith("_"):
                continue
            for d in ud.iterdir():
                if not d.is_dir():
                    continue
                try:
                    rec = json.loads((d / "project.json").read_text(encoding="utf-8"))
                    ts = str(rec.get("captured_at") or "")
                except Exception:
                    ts = ""
                size = sum(p.stat().st_size for p in d.rglob("*") if p.is_file())
                rows.append((ts, size, ud.name, d))
        rows.sort(key=lambda x: x[0])
        total = sum(r[1] for r in rows)
        for _ts, size, _uid, d in rows:
            if total <= MAX_TOTAL:
                break
            shutil.rmtree(str(d), ignore_errors=True)
            total -= size
    except Exception:
        pass


def _sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def export_bundle(uid: str, tid: str) -> bytes | None:
    """导出工程包为 zip 字节：含 manifest / project.json / assets / outputs 成品实体。"""
    got = load(uid, tid)
    if not got:
        return None
    rec, assets = got
    buf = io.BytesIO()
    files = []
    try:
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
            for slot, vals in assets.items():
                for i, val in enumerate(vals):
                    if val is None:
                        continue
                    name, data = val
                    arc = "assets/%s/%03d_%s" % (
                        slot, i, re.sub(r"[^A-Za-z0-9._\-]", "_",
                                        os.path.basename(str(name)))[:80])
                    z.writestr(arc, data)
                    files.append({"path": arc, "size": len(data), "sha256": _sha(data)})
            # 成品实体
            od = Path(str(rec.get("out_dir") or ""))
            for name in (rec.get("outputs") or []):
                p = od / str(name)
                if p.is_file() and p.name == str(name):
                    try:
                        data = p.read_bytes()
                        arc = "outputs/" + p.name
                        z.writestr(arc, data)
                        files.append({"path": arc, "size": len(data),
                                      "sha256": _sha(data)})
                    except Exception:
                        pass
            # 包内 project.json 必须可移机：剥离所有指向本机的绝对路径。
            # out_dir 由导入端按当前机器的空间目录重新生成；成品实体已在
            # outputs/ 里，不依赖任何路径字符串。
            portable = dict(rec)
            portable["out_dir"] = ""
            portable["cfg"] = _portable(rec.get("cfg") or {})
            portable["meta"] = _portable(rec.get("meta") or {})
            portable["outputs"] = [os.path.basename(str(x))
                                   for x in (rec.get("outputs") or [])]
            # 模板反查信息必须随包走：老快照（顶层无字段）按 cfg 兜底补齐，
            # 保证任何时期导出的工程包导入后都能在「全部模板」里查到。
            tpl_id, tpl_name = template_of(rec, rec.get("cfg") or {})
            portable["template_id"] = tpl_id
            portable["template_name"] = tpl_name
            pj = json.dumps(_portable(portable), ensure_ascii=False,
                            indent=2).encode("utf-8")
            z.writestr("project.json", pj)
            files.append({"path": "project.json", "size": len(pj), "sha256": _sha(pj)})
            manifest = {
                "format": "lightframe-project", "version": BUNDLE_VERSION,
                "exported_at": datetime.now().isoformat(timespec="seconds"),
                "tid": str(rec.get("tid") or ""), "kind": str(rec.get("kind") or ""),
                "label": str(rec.get("label") or ""),
                "template_id": tpl_id, "template_name": tpl_name,
                "portable": True, "files": files,
            }
            mb = json.dumps(manifest, ensure_ascii=False, indent=2).encode("utf-8")
            z.writestr("manifest.json", mb)
        return buf.getvalue()
    except Exception:
        return None


def parse_bundle(data: bytes) -> tuple[dict, dict, dict[str, bytes]] | None:
    """校验并解析工程包。返回 (manifest, project.json, {相对路径: 字节})。"""
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as z:
            names = z.namelist()
            if "manifest.json" not in names or "project.json" not in names:
                return None
            for n in names:
                if n.startswith("/") or ".." in n.split("/") or "\\" in n:
                    return None
            manifest = json.loads(z.read("manifest.json").decode("utf-8"))
            if manifest.get("format") != "lightframe-project" or \
                    int(manifest.get("version") or 0) != BUNDLE_VERSION:
                return None
            file_meta = {f["path"]: f for f in (manifest.get("files") or [])}
            blobs = {}
            for f in (manifest.get("files") or []):
                path = f.get("path") or ""
                if path not in names:
                    return None
                raw = z.read(path)
                if len(raw) != int(f.get("size") or -1) or _sha(raw) != f.get("sha256"):
                    return None
                blobs[path] = raw
            proj = json.loads(blobs.get("project.json", b"{}").decode("utf-8"))
            return manifest, proj, blobs
    except Exception:
        return None


def import_bundle(uid: str, data: bytes) -> tuple[str, dict] | None:
    """导入工程包：分配新 tid，写快照与产物到当前用户空间，返回 (新 tid, project.json)。"""
    got = parse_bundle(data)
    if not got:
        return None
    manifest, proj, blobs = got
    new_tid = os.urandom(4).hex()
    d = proj_dir(uid, new_tid)
    try:
        if d.exists():
            shutil.rmtree(d, ignore_errors=True)
        d.mkdir(parents=True, exist_ok=True)
        # 重建 slots 顺序：按 project.json 内的名称清单对位
        slots = proj.get("slots") or {}
        for slot, names in slots.items():
            if slot not in SLOTS:
                continue
            sub = d / "assets" / slot
            for i, name in enumerate(names or []):
                if name is None:
                    continue
                arc = "assets/%s/%03d_%s" % (
                    slot, i, re.sub(r"[^A-Za-z0-9._\-]", "_",
                                    os.path.basename(str(name)))[:80])
                if arc in blobs:
                    sub.mkdir(parents=True, exist_ok=True)
                    (sub / _safe_name(name, i)).write_bytes(blobs[arc])
        # 成品实体：把包内 outputs/ 写回新快照目录，导入路由会从这里复制
        # 到当前用户的作品目录。只取 basename，杜绝嵌套路径 / zip-slip。
        for arc, raw in blobs.items():
            if not arc.startswith("outputs/") or not isinstance(raw, bytes):
                continue
            name = os.path.basename(arc[len("outputs/"):])
            if not name or name in (".", "..") or "/" in name or "\\" in name:
                continue
            out = d / "outputs"
            out.mkdir(parents=True, exist_ok=True)
            (out / name).write_bytes(raw)
        src_tid = str(manifest.get("tid") or proj.get("tid") or "")
        proj["tid"] = new_tid
        proj["owner_id"] = str(uid)
        proj["imported_at"] = datetime.now().isoformat(timespec="seconds")
        proj["source_tid"] = src_tid
        (d / "project.json").write_text(
            json.dumps(proj, ensure_ascii=False, indent=2), encoding="utf-8")
        return new_tid, proj
    except Exception:
        shutil.rmtree(d, ignore_errors=True)
        return None
