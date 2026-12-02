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


def _load_log() -> list:
    try:
        data = json.loads(LOG_FILE.read_text(encoding="utf-8"))
        return data if isinstance(data, list) else []
    except Exception:
        return []


def recent(limit: int = 50) -> list:
    return _load_log()[:max(1, min(int(limit or 50), KEEP))]


def _append_log(entry: dict) -> None:
    rows = _load_log()
    rows.insert(0, entry)
    del rows[KEEP:]
    try:
        LOG_FILE.parent.mkdir(parents=True, exist_ok=True)
        LOG_FILE.write_text(json.dumps(rows, ensure_ascii=False, default=str),
                            encoding="utf-8")
    except Exception:
        pass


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
                     "status": status, "ok": False, "error": "未配置有效的 webhook 地址"})
        return
    payload = build_payload(status, task)
    threading.Thread(target=_send, args=(url, payload, s), daemon=True).start()


def _send(url: str, payload: dict, s: dict) -> None:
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
            code = getattr(r, "status", 200)
        _append_log({"at": payload["timestamp"], "status": payload["status"],
                     "task_id": payload["task_id"], "ok": True, "http": code})
    except Exception as e:
        _append_log({"at": payload["timestamp"], "status": payload["status"],
                     "task_id": payload["task_id"], "ok": False,
                     "error": str(e)[:200]})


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
