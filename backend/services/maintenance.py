# -*- coding: utf-8 -*-
"""每日自动清理维护：仅清理回收站与恢复预检暂存，不创建完整备份。"""
from __future__ import annotations

import copy
import json
import re
import threading
from datetime import datetime
from pathlib import Path

from ..core import config
from . import backup as backup_svc
from . import library as library_svc

STATE_PATH = config.CONFIG_DIR / "maintenance_state.json"
_ALLOWED_KEYS = {"cleanup_enabled", "cleanup_time", "run_on_start", "trash_keep_days"}
_DEFAULTS = {
    "cleanup_enabled": False,
    "cleanup_time": "03:00",
    "run_on_start": False,
}

_started = threading.Lock()
_stop_event = threading.Event()
_thread = None
_run_lock = threading.Lock()
_active_lock = threading.Lock()
_active = 0
_state_lock = threading.RLock()
_last_state = {"last_run_date": "", "last_result": {}}
_last_seen_date = ""
_task_cleanup = None
_task_source = None
_space_recalc = None


def set_space_recalc(callback) -> None:
    """注入空间用量兜底回调；清理关闭时仍可每天单独执行该阶段。"""
    global _space_recalc
    _space_recalc = callback if callable(callback) else None


def set_task_cleanup(callback) -> None:
    """注入任务元数据清理回调；维护服务不直接依赖 main 中的 TaskManager。"""
    global _task_cleanup
    _task_cleanup = callback if callable(callback) else None


def set_task_source(callback) -> None:
    """注入任务记录快照读取函数，确保产物目录缺失时也能清理残留记录。"""
    global _task_source
    _task_source = callback if callable(callback) else None


def _bool(value, default=False):
    """安全转换布尔值，避免把任意非空字符串当作 True。"""
    if isinstance(value, bool):
        return value
    if isinstance(value, int) and value in (0, 1):
        return bool(value)
    if isinstance(value, str):
        text = value.strip().lower()
        if text in ("1", "true", "yes", "on"):
            return True
        if text in ("0", "false", "no", "off"):
            return False
    return default


def _strict_bool(value, key):
    converted = _bool(value, None)
    if converted is None:
        raise ValueError(key + " 必须为布尔值")
    return converted


def _days(value, strict=False):
    try:
        if isinstance(value, bool) or isinstance(value, float):
            raise ValueError
        days = int(value)
    except (TypeError, ValueError):
        if strict:
            raise ValueError("trash_keep_days 必须为 1..3650 的整数")
        return 30
    if not 1 <= days <= 3650:
        if strict:
            raise ValueError("trash_keep_days 必须为 1..3650 的整数")
        return 30
    return days


def _valid_time(value):
    if not isinstance(value, str) or not re.fullmatch(r"(?:[01]\d|2[0-3]):[0-5]\d", value):
        raise ValueError("cleanup_time 必须为 HH:MM（00:00-23:59）")
    return value


def settings() -> dict:
    """读取全局维护配置与唯一保留天数来源 notify.trash_keep_days。"""
    cfg = config.load_config()
    raw = cfg.get("maintenance")
    raw = raw if isinstance(raw, dict) else {}
    out = copy.deepcopy(_DEFAULTS)
    out["cleanup_enabled"] = _bool(raw.get("cleanup_enabled"), False)
    out["run_on_start"] = _bool(raw.get("run_on_start"), False)
    try:
        out["cleanup_time"] = _valid_time(raw.get("cleanup_time", "03:00"))
    except ValueError:
        out["cleanup_time"] = "03:00"
    notify = cfg.get("notify")
    notify = notify if isinstance(notify, dict) else {}
    out["trash_keep_days"] = _days(notify.get("trash_keep_days", 30))
    return out


def update_settings(payload: dict) -> dict:
    """校验并保存维护配置；只写白名单字段，不覆盖其他全局配置。"""
    if not isinstance(payload, dict):
        raise ValueError("维护配置必须为 JSON 对象")
    unknown = set(payload) - _ALLOWED_KEYS
    if unknown:
        raise ValueError("不支持的维护配置字段：" + "、".join(sorted(map(str, unknown))))
    patch = {}
    for key, value in payload.items():
        if key in ("cleanup_enabled", "run_on_start"):
            patch[key] = _strict_bool(value, key)
        elif key == "cleanup_time":
            patch[key] = _valid_time(value)
        else:
            patch[key] = _days(value, strict=True)
    if not patch:
        return settings()
    # save_config 会先加载当前全局配置再合并，绝不覆盖其他配置段。
    global_patch = {"maintenance": dict(patch)}
    if "trash_keep_days" in patch:
        global_patch["maintenance"].pop("trash_keep_days")
        global_patch["notify"] = {"trash_keep_days": patch["trash_keep_days"]}
    config.save_config("", global_patch)
    return settings()


def _load_state() -> dict:
    try:
        data = json.loads(STATE_PATH.read_text(encoding="utf-8"))
        if not isinstance(data, dict):
            return {}
        date = data.get("last_run_date") or ""
        result = data.get("last_result")
        return {
            "last_run_date": date if isinstance(date, str) and re.fullmatch(r"\d{4}-\d{2}-\d{2}", date) else "",
            "last_result": result if isinstance(result, dict) else {},
            "finished_at": str(data.get("finished_at") or ""),
        }
    except Exception:
        return {}


def _save_state(state: dict) -> None:
    """状态独立落盘，同目录临时文件原子替换，不写入用户可编辑 config.json。"""
    STATE_PATH.parent.mkdir(parents=True, exist_ok=True)
    tmp = STATE_PATH.with_name(STATE_PATH.name + ".tmp")
    try:
        tmp.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp.replace(STATE_PATH)
    finally:
        try:
            tmp.unlink(missing_ok=True)
        except Exception:
            pass


def _store_result(result: dict) -> None:
    global _last_state
    state = {
        "last_run_date": result.get("date") or "",
        "last_result": result,
        "finished_at": result.get("finished_at") or "",
    }
    with _state_lock:
        _last_state = state
    try:
        _save_state(state)
    except Exception as exc:
        # 状态文件写入失败不能掩盖清理结果，也不能杀死守护线程。
        result["state_error"] = str(exc)


def active_count() -> int:
    """仅三类清理函数实际执行期间计为忙，不把等待或状态写入计为忙。"""
    with _active_lock:
        return _active


def status() -> dict:
    with _state_lock:
        saved = copy.deepcopy(_last_state)
    if not saved.get("last_run_date"):
        saved = _load_state() or saved
    return {"settings": settings(), "last_run_date": saved.get("last_run_date") or "",
            "last_result": saved.get("last_result") or {}, "active": bool(active_count())}


def _busy_result(reason: str) -> dict:
    return {"ok": True, "busy": True, "reason": reason, "date": datetime.now().date().isoformat(),
            "message": "已有清理正在执行，请稍后再试", "stages": []}


def run_once(reason: str = "manual", now: datetime | None = None,
             only_stages: set | None = None) -> dict:
    """执行一次维护；执行锁保证忙时明确拒绝，不排队重复清理。

    now 仅供守护线程传入当前轮询时间，确保执行记录日期与触发日期一致；
    手动执行不传时使用真实当前时间。
    only_stages 用于清理关闭时只跑空间用量兜底等独立阶段。
    """
    global _active
    if not _run_lock.acquire(blocking=False):
        return _busy_result("busy")
    started = now or datetime.now()
    result = {
        "ok": True, "busy": False, "reason": str(reason or "manual"),
        "date": started.date().isoformat(),
        "started_at": started.isoformat(timespec="seconds"), "finished_at": "",
        "trash_keep_days": settings()["trash_keep_days"],
        "tasks_removed": 0, "task_files_removed": 0,
        "backups_removed": 0, "stage_files_removed": 0, "space_recalc": 0,
        "stages": [], "errors": [],
    }
    try:
        task_snapshot = _task_source() if _task_source is not None else None
        stages = (
            ("tasks", lambda: library_svc.cleanup(result["trash_keep_days"], tasks=task_snapshot)),
            ("backups", lambda: backup_svc.cleanup_backup_recycle(result["trash_keep_days"])),
            ("staging", backup_svc.stage_cleanup),
        )
        if _space_recalc is not None:
            stages += (("space_usage", _space_recalc),)
        if only_stages:
            stages = tuple(s for s in stages if s[0] in only_stages)
        for name, func in stages:
            stage = {"stage": name, "ok": True}
            try:
                with _active_lock:
                    _active += 1
                try:
                    value = func()
                finally:
                    with _active_lock:
                        _active -= 1
                if name == "tasks":
                    tids, files = value
                    if isinstance(tids, int):
                        tids, removed = [], tids
                    else:
                        tids = list(tids or [])
                        removed = len(tids)
                    if _task_cleanup is not None and tids:
                        removed = int(_task_cleanup(tids) or 0)
                    result["tasks_removed"] = removed
                    result["task_files_removed"] = int(files)
                    stage["removed"] = removed
                    stage["files"] = int(files)
                else:
                    count = int(value)
                    key = {"backups": "backups_removed",
                           "staging": "stage_files_removed",
                           "space_usage": "space_recalc"}.get(name)
                    if key:
                        result[key] = count
                    stage["removed"] = count
            except Exception as exc:
                stage["ok"] = False
                stage["error"] = str(exc)
                result["ok"] = False
                result["errors"].append({"stage": name, "error": str(exc)})
            result["stages"].append(stage)
    except Exception as exc:
        result["ok"] = False
        result["errors"].append({"stage": "maintenance", "error": str(exc)})
    finally:
        result["finished_at"] = datetime.now().isoformat(timespec="seconds")
        _store_result(result)
        _run_lock.release()
    return result


def _tick(now: datetime, on_start: bool = False) -> dict | None:
    """每天最多执行一次；启动补跑仅限当天，系统时间回拨也不重复补跑。"""
    global _last_seen_date
    today = now.date().isoformat()
    with _state_lock:
        if _last_seen_date and today < _last_seen_date:
            return None
        _last_seen_date = max(_last_seen_date, today)
    s = settings()
    last_date = _load_state().get("last_run_date") or ""
    if last_date and last_date >= today:
        return None
    if not on_start and now.strftime("%H:%M") < s["cleanup_time"]:
        return None
    if s["cleanup_enabled"]:
        return run_once("startup" if on_start else "scheduled", now=now)
    if _space_recalc is not None:
        # 清理默认关闭，但空间用量兜底仍需每天跑一次（只跑该阶段）
        return run_once("space_recalc", now=now, only_stages={"space_usage"})
    return None


def _loop() -> None:
    first_tick = True
    while not _stop_event.is_set():
        try:
            # 启动首轮允许按 run_on_start 补跑当天；之后只按计划时间判断。
            _tick(datetime.now(), on_start=first_tick)
        except Exception:
            # 任意单次异常都不能杀死守护线程，下一轮继续按当天规则判断。
            pass
        first_tick = False
        _stop_event.wait(20)


def start_daemon() -> None:
    """幂等启动单个守护线程；stop 后允许重新启动。"""
    global _thread, _stop_event
    with _started:
        if _thread is not None and _thread.is_alive():
            return
        _stop_event = threading.Event()
        _thread = threading.Thread(target=_loop, name="maintenance-daemon", daemon=True)
        _thread.start()


def stop() -> None:
    """通知退出并有限等待，不强杀正在执行的清理。"""
    thread = _thread
    _stop_event.set()
    if thread is not None and thread is not threading.current_thread():
        thread.join(timeout=10)
