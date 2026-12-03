# -*- coding: utf-8 -*-
"""成品库：星标 / 按模板反查 / 软删除回收站。

设计要点：
- 不新增独立的成品表：任务记录（config/tasks.json）即成品库的单一数据源，
  这样预览、下载、质检、重试等既有能力全部复用，避免数据双写漂移。
- 任务记录扩展三个字段：
    starred: bool      用户星标
    deleted_at: str    ISO 时间；非空=在回收站
    template_id: str   生成时所用模板 id（视频模板 / 图片文字模板），供反查
- 软删除只移动产物目录到 data/recycle/<uid>/<tid>/，任务记录保留并打 deleted_at；
  回收站里的任务不进入普通任务列表，但可预览 / 恢复 / 彻底删除。
- 所有操作按 owner_id 强校验；管理员可见全部但仍受路径白名单约束。
- 清理按保留天数（配置 notify.trash_keep_days，默认 30）：只清理 deleted_at
  早于阈值的条目，返回清理数量；0 天=立即全部清理。
"""
from __future__ import annotations

import json
import os
import shutil
from datetime import datetime, timedelta
from pathlib import Path

from ..core.config import BASE_DIR, sanitize_uid

RECYCLE_ROOT = BASE_DIR / "data" / "recycle"


def _safe_tid(tid: str) -> str:
    return "".join(c for c in str(tid or "") if c.isalnum() or c in "-_")[:60] or "_invalid"


def recycle_dir(uid: str, tid: str) -> Path:
    return RECYCLE_ROOT / sanitize_uid(uid) / _safe_tid(tid)


def move_to_recycle(src: str, uid: str, tid: str) -> tuple[bool, str]:
    """把产物目录移入回收站。返回 (是否移动, 目标路径)。跨盘自动回退复制。"""
    p = Path(str(src or ""))
    if not p.exists() or not p.is_dir():
        return False, ""
    dst = recycle_dir(uid, tid)
    if dst.exists():
        shutil.rmtree(str(dst), ignore_errors=True)
    dst.parent.mkdir(parents=True, exist_ok=True)
    try:
        p.rename(dst)          # 同盘原子移动
        return True, str(dst)
    except Exception:
        try:
            shutil.copytree(str(p), str(dst))
            shutil.rmtree(str(p), ignore_errors=True)
            return True, str(dst)
        except Exception:
            return False, ""
    return False, ""


def restore_from_recycle(uid: str, tid: str, original_out_dir: str) -> tuple[bool, str]:
    """从回收站移回原产物目录。返回 (是否移动, 最终路径)。"""
    src = recycle_dir(uid, tid)
    if not src.exists():
        return False, ""
    dst = Path(str(original_out_dir or ""))
    if not str(dst):
        return False, ""
    try:
        dst.parent.mkdir(parents=True, exist_ok=True)
        if dst.exists():
            # 目标已存在（新一轮同名任务）：合并而非丢弃
            for item in src.iterdir():
                target = dst / item.name
                if target.exists():
                    continue
                item.rename(target)
            shutil.rmtree(str(src), ignore_errors=True)
        else:
            src.rename(dst)
        return True, str(dst)
    except Exception:
        try:
            shutil.copytree(str(src), str(dst), dirs_exist_ok=True)
            shutil.rmtree(str(src), ignore_errors=True)
            return True, str(dst)
        except Exception:
            return False, ""


def purge_recycle(uid: str, tid: str) -> int:
    """彻底删除回收站中该任务的产物，返回释放文件数。"""
    d = recycle_dir(uid, tid)
    n = 0
    if d.exists():
        for _root, _dirs, files in os.walk(str(d)):
            n += len(files)
        shutil.rmtree(str(d), ignore_errors=True)
    return n


def parse_deleted_at(value) -> datetime | None:
    if not value:
        return None
    try:
        return datetime.fromisoformat(str(value))
    except Exception:
        return None


def cleanup(keep_days: int, tasks: list[dict] | None = None) -> tuple[list[str], int]:
    """按保留天数清理全部用户的回收站产物与已失效的任务条目。

    返回 (被清理的 tid 列表, 释放文件数)。任务记录由调用方随后移除，
    以便统一 persist / 审计。keep_days<=0 表示清空全部。

    tasks 为任务记录快照。传入后，即使产物目录已经缺失，只要 deleted_at
    超过保留天数也会返回该 tid，避免回收站列表里的任务记录永远清不掉。
    """
    days = max(0, int(keep_days or 0))
    cutoff = datetime.now() - timedelta(days=days) if days else None

    def expired(value) -> bool:
        dt = parse_deleted_at(value)
        if dt is None:
            return False
        if dt.tzinfo is not None:
            dt = dt.astimezone().replace(tzinfo=None)
        return cutoff is None or dt <= cutoff

    # tid -> (uid, deleted_at)；任务记录与物理目录合并去重。
    candidates: dict[str, tuple[str, object]] = {}
    for task in tasks or []:
        tid = str(task.get("id") or "")
        deleted_at = task.get("deleted_at")
        if tid and deleted_at and expired(deleted_at):
            candidates[tid] = (str(task.get("owner_id") or ""), deleted_at)

    if RECYCLE_ROOT.exists():
        for ud in RECYCLE_ROOT.iterdir():
            if not ud.is_dir():
                continue
            for d in ud.iterdir():
                if not d.is_dir():
                    continue
                try:
                    meta = json.loads((d / "_recycle_meta.json").read_text(encoding="utf-8"))
                    deleted_at = meta.get("deleted_at")
                except Exception:
                    deleted_at = None
                # 自动清理必须保守：时间未知的条目不删，删除失败也不报告成功。
                if cutoff is not None and not expired(deleted_at):
                    continue
                candidates.setdefault(d.name, (ud.name, deleted_at))

    removed, files = [], 0
    for tid, (uid, _deleted_at) in candidates.items():
        d = recycle_dir(uid, tid)
        if d.exists():
            try:
                count = sum(len(fs) for _root, _dirs, fs in os.walk(str(d)))
                shutil.rmtree(str(d))
                files += count
            except Exception:
                continue
        # 目录本就不存在也算清理成功，让调用方移除残留任务记录。
        removed.append(tid)
    return removed, files


def write_recycle_meta(uid: str, tid: str, deleted_at: str, original_out_dir: str) -> None:
    d = recycle_dir(uid, tid)
    if not d.exists():
        return
    try:
        (d / "_recycle_meta.json").write_text(
            json.dumps({"tid": tid, "uid": sanitize_uid(uid),
                        "deleted_at": deleted_at,
                        "out_dir": str(original_out_dir or "")},
                       ensure_ascii=False, indent=2), encoding="utf-8")
    except Exception:
        pass
