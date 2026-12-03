# -*- coding: utf-8 -*-
"""任务完成通知：webhook 推送（浏览器通知由前端 Notification API 实现）。

设计要点：
- 配置集中在 config.json 的顶层 notify 段（只有管理员可写），字段：
    browser: 浏览器通知总开关（前端读取）
    webhook_enabled / webhook_url / webhook_secret / webhook_events
    webhook_timeout: 单次请求超时秒数
- taskmgr.progress() 在锁外调用 dispatch()：终态事件异步发送，绝不阻塞任务线程；
- payload 只带任务级元数据，不携带任何素材字节 / 密钥 / 本地绝对路径；
- webhook_secret 存在时附加 X-LightFrame-Signature: sha256=<HMAC>，便于接收方验签；
- 发送失败只写日志，不影响任务结果；日志保留最近 100 条，落盘 config/notify_log.json。
"""
from __future__ import annotations

import hashlib
import hmac
import json
import threading
import urllib.request
from datetime import datetime
from pathlib import Path

from ..core.config import BASE_DIR, load_config

LOG_FILE = BASE_DIR / "config" / "notify_log.json"
KEEP = 100
_events_lock = threading.Lock()
_LOG_LOCK = threading.RLock()


def defaults() -> dict:
    return {
        "browser": True,
        "webhook_enabled": False,
        "webhook_url": "",
        "webhook_secret": "",
        "webhook_events": ["done", "failed"],
        "webhook_timeout": 8,
        "trash_keep_days": 30,
    }


def settings() -> dict:
    cfg = load_config()
    base = defaults()
    raw = cfg.get("notify") or {}
    if not isinstance(raw, dict):
        raw = {}
    base.update({k: v for k, v in raw.items() if k in base})
    # 事件白名单：只允许 done / failed / cancelled
    ev = base.get("webhook_events")
    if not isinstance(ev, list):
        ev = defaults()["webhook_events"]
    base["webhook_events"] = [x for x in ev if x in ("done", "failed", "cancelled")]
    return base


def public_settings() -> dict:
    """下发前端的只读配置：不返回 webhook_secret。"""
    s = settings()
    s.pop("webhook_secret", None)
    return s


def _read_log_unlocked() -> list:
    try:
        data = json.loads(LOG_FILE.read_text(encoding="utf-8"))
        return data if isinstance(data, list) else []
    except Exception:
        return []


def _load_log() -> list:
    with _LOG_LOCK:
        return _read_log_unlocked()


def recent(limit: int = 50, owner_id: str = "") -> list:
    """最近事件；传 owner_id 时只返回该用户的记录（管理员不传=全部）。

    每行带 _idx = 原始日志下标：普通用户过滤后下标会错位，
    重发 / 删除必须按原始下标定位，否则会操作到别人的记录。
    """
    with _LOG_LOCK:
        rows = list(enumerate(_read_log_unlocked()))
    if owner_id:
        rows = [(i, r) for i, r in rows
                if str(r.get("owner_id") or "") == str(owner_id)]
    rows = rows[:max(1, min(int(limit or 50), KEEP))]
    out = []
    for i, r in rows:
        d = dict(r)
        d["_idx"] = i
        out.append(d)
    return out


def get_log_item(index: int, owner_id: str = "") -> tuple[int, dict] | None:
    """按列表下标取日志条目；owner_id 非空时校验归属。"""
    rows = _load_log()
    try:
        i = int(index)
    except Exception:
        return None
    if i < 0 or i >= len(rows):
        return None
    row = rows[i]
    if owner_id and str(row.get("owner_id") or "") != str(owner_id):
        return None
    return i, row


def _write_log(rows: list) -> None:
    try:
        LOG_FILE.parent.mkdir(parents=True, exist_ok=True)
        LOG_FILE.write_text(json.dumps(rows, ensure_ascii=False, default=str),
                            encoding="utf-8")
    except Exception:
        pass


def _append_log(entry: dict) -> None:
    with _LOG_LOCK:
        rows = _read_log_unlocked()
        rows.insert(0, entry)
        del rows[KEEP:]
        _write_log(rows)


def delete_log(index, owner_id: str = "") -> dict:
    """删除一条通知记录；普通用户只能删自己的，管理员可删全部。"""
    try:
        i = int(index)
    except Exception:
        return {"ok": False, "error": "无效的通知记录"}
    with _LOG_LOCK:
        rows = _read_log_unlocked()
        if i < 0 or i >= len(rows):
            return {"ok": False, "error": "通知记录不存在"}
        row = rows[i]
        if owner_id and str(row.get("owner_id") or "") != str(owner_id):
            return {"ok": False, "error": "无权删除该通知记录"}
        del rows[i]
        _write_log(rows)
    return {"ok": True, "deleted": 1}


def delete_logs(indices, owner_id: str = "") -> dict:
    """批量删除通知记录；普通用户只能删自己的，管理员可删全部。

    下标从大到小删除，避免删前面的条目后后面的下标错位。
    """
    try:
        idxs = sorted({int(i) for i in (indices or [])}, reverse=True)
    except Exception:
        return {"ok": False, "error": "无效的通知记录"}
    if not idxs:
        return {"ok": True, "deleted": 0}
    deleted = 0
    with _LOG_LOCK:
        rows = _read_log_unlocked()
        for i in idxs:
            if i < 0 or i >= len(rows):
                continue
            row = rows[i]
            if owner_id and str(row.get("owner_id") or "") != str(owner_id):
                continue
            del rows[i]
            deleted += 1
        if deleted:
            _write_log(rows)
    return {"ok": True, "deleted": deleted}


def clear_log(owner_id: str = "") -> dict:
    """清空通知历史；传 owner_id 时只清该用户，管理员不传=全部。"""
    with _LOG_LOCK:
        rows = _read_log_unlocked()
        if owner_id:
            keep = [r for r in rows
                    if str(r.get("owner_id") or "") != str(owner_id)]
        else:
            keep = []
        deleted = len(rows) - len(keep)
        if deleted:
            _write_log(keep)
    return {"ok": True, "deleted": deleted}


def build_payload(status: str, task: dict) -> dict:
    """从任务记录构造最小化 payload（不含密钥 / 素材字节 / 绝对路径）。"""
    t = task or {}
    name = Path(str(t.get("out_dir") or "")).name
    return {
        "event": status,
        "task_id": str(t.get("id") or ""),
        "kind": str(t.get("kind") or ""),
        "label": str(t.get("label") or ""),
        "status": status,
        "stage": str(t.get("stage") or ""),
        "outputs": len(t.get("outputs") or []),
        "owner_id": str(t.get("owner_id") or ""),
        "out_name": name,
        "timestamp": datetime.now().isoformat(timespec="seconds"),
    }


def dispatch(status: str, task: dict) -> None:
    """终态钩子（锁外调用）：配置开启且事件命中时后台发送 webhook。"""
    s = settings()
    if not s.get("webhook_enabled") or status not in (s.get("webhook_events") or []):
        return
    url = str(s.get("webhook_url") or "").strip()
    if not url.lower().startswith(("http://", "https://")):
        _append_log({"at": datetime.now().isoformat(timespec="seconds"),
                     "status": status, "ok": False, "error": "未配置有效的 webhook 地址",
                     "owner_id": str((task or {}).get("owner_id") or "")})
        return
    payload = build_payload(status, task)
    threading.Thread(target=_send, args=(url, payload, s), daemon=True).start()


def _post(url: str, payload: dict, s: dict) -> dict:
    """发送一条 webhook，返回结果；不发日志（由调用方决定是否记录）。"""
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    headers = {"Content-Type": "application/json; charset=utf-8",
               "User-Agent": "LightFrame-Webhook/1.0"}
    secret = str(s.get("webhook_secret") or "")
    if secret:
        sig = hmac.new(secret.encode("utf-8"), body, hashlib.sha256).hexdigest()
        headers["X-LightFrame-Signature"] = "sha256=" + sig
    try:
        req = urllib.request.Request(url, data=body, headers=headers, method="POST")
        timeout = max(1, min(60, int(s.get("webhook_timeout") or 8)))
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return {"ok": True, "http": getattr(r, "status", 200)}
    except Exception as e:
        return {"ok": False, "error": str(e)[:200]}


def _log_send(payload: dict, result: dict, retried_from: int | None = None):
    entry = {"at": payload.get("timestamp") or datetime.now().isoformat(timespec="seconds"),
             "status": payload.get("status") or payload.get("event") or "",
             "task_id": payload.get("task_id") or "",
             "label": payload.get("label") or "",
             "owner_id": payload.get("owner_id") or "",
             "ok": bool(result.get("ok")),
             "payload": {k: v for k, v in (payload or {}).items()
                         if k in ("event", "task_id", "kind", "label", "status",
                                  "stage", "outputs", "owner_id", "out_name", "timestamp")}}
    if result.get("http") is not None:
        entry["http"] = result["http"]
    if result.get("error"):
        entry["error"] = result["error"]
    if retried_from is not None:
        entry["retried_from"] = int(retried_from)
    _append_log(entry)


def _send(url: str, payload: dict, s: dict) -> None:
    _log_send(payload, _post(url, payload, s))


def retry(index: int, owner_id: str = "") -> dict:
    """从通知历史重发一条失败的 webhook（同步，结果立即返回）。"""
    got = get_log_item(index, owner_id)
    if not got:
        return {"ok": False, "error": "通知记录不存在"}
    i, row = got
    if row.get("ok"):
        return {"ok": False, "error": "该通知已成功，无需重发"}
    payload = row.get("payload")
    if not isinstance(payload, dict) or not payload.get("task_id"):
        return {"ok": False, "error": "该记录无可用载荷（旧版日志不支持重发）"}
    s = settings()
    url = str(s.get("webhook_url") or "").strip()
    if not url.lower().startswith(("http://", "https://")):
        return {"ok": False, "error": "请先在通知设置里填写有效的 webhook 地址"}
    result = _post(url, payload, s)
    _log_send(payload, result, retried_from=i)
    return result


def test_webhook() -> dict:
    """管理员「测试连接」：同步发送一条示例事件并返回结果。"""
    s = settings()
    url = str(s.get("webhook_url") or "").strip()
    if not url.lower().startswith(("http://", "https://")):
        return {"ok": False, "error": "请先填写有效的 http(s) 地址"}
    payload = {"event": "test", "status": "test", "task_id": "webhook-test",
               "label": "LightFrame 通知测试", "timestamp":
               datetime.now().isoformat(timespec="seconds")}
    _send(url, payload, s)
    rows = _load_log()
    # 日志可能有并发写入，按 task_id 精确定位本次条目
    entry = next((r for r in rows if r.get("task_id") == "webhook-test"), None)
    if entry and entry.get("ok"):
        return {"ok": True, "http": entry.get("http")}
    return {"ok": False, "error": (entry or {}).get("error") or "发送失败"}
