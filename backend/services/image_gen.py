# -*- coding: utf-8 -*-
"""AI 生图统一适配层（图片处理 · AI 生图面板）。

设计目标：把前端 8 项统一参数（模型/提示词+参考图/分辨率/比例/原创度/
背景/数量/风格/字体文案）翻译成各服务商的真实请求，并提供能力矩阵供
前端灰掉不支持的选项——不让用户"点了才报错"。

支持四类后端：
  A. OpenAI Images 兼容：GPT / 豆包方舟 / 阿里百炼 / 自定义
  B. MiniMax 原生 /image_generation
  C. 腾讯云 TokenHub 统一网关（异步提交+轮询）：混元 / 可灵 / 即梦 Seedream
  D. 可灵官方 Kling Image 4.0（POST /image-generation/kling-4.0 + GET /tasks 轮询）
     自定义模型只要 base_url 指向 api-beijing.klingai.com 等官方域名即自动识别，
     不会被误当成 OpenAI 兼容端点去拼 /images/generations（404）。

所有密钥沿用 backend.api.ai 的 resolve()（密钥只在后端、按 owner 隔离）。
本模块只负责"参数→请求→图片字节"，不碰任务/落库/前端。
"""
from __future__ import annotations

import base64
import io
import math
import re
import time
from typing import Callable, Optional
from urllib.parse import urlsplit

import httpx
from PIL import Image

from ..api.ai import AIError, ai_result, PROVIDERS as _AI_PROVIDERS  # 复用异常与结果封装

# ------------------------------ 常量 ------------------------------

RESOLUTIONS = ("1K", "2K", "4K", "8K")
ASPECTS = ("auto", "1:1", "3:4", "16:9", "4:3", "9:16", "2:3", "3:2", "21:9")
BACKGROUNDS = ("auto", "transparent")

# 内置 5 种风格 + 智能（智能 = 不加后缀，保持模型默认）
STYLE_PROMPTS = {
    "auto": "",
    "photo": "写实摄影风格，真实光线，高细节，natural lighting, photorealistic, highly detailed",
    "cinematic": "电影质感，光影层次丰富，浅景深，cinematic lighting, dramatic, film still",
    "ink": "中国水墨画风格，留白意境，ink wash painting, elegant minimal Chinese art style",
    "cartoon": "3D 卡通渲染风格，明快配色，3D cartoon render, vibrant colors, playful",
    "flat": "极简扁平设计风格，几何构图，minimal flat design, clean geometry, solid colors",
}
STYLE_LABELS = {
    "auto": "智能", "photo": "写实摄影", "cinematic": "电影质感",
    "ink": "国风水墨", "cartoon": "3D 卡通", "flat": "极简扁平",
}

# TokenHub 支持的模型（一个 key 打通混元/可灵/即梦）
TOKENHUB_MODELS = {
    "hy-image-v3":        {"label": "混元 Hy-Image-3.0", "path": "hunyuan-image/v3-generation", "max_res": "2K", "aspects": ASPECTS, "transparent": False, "multi_ref": True,  "originality": False, "max_count": 1, "async": False},
    "hy-image-v3.5-preview": {"label": "混元 Hy-Image-3.5", "path": "hunyuan-image/v3.5-generation", "max_res": "4K", "aspects": ASPECTS, "transparent": False, "multi_ref": True, "originality": False, "max_count": 1, "async": False},
    "kling-image-v4":     {"label": "可灵 Kling-v4", "path": "kling-image/generation", "max_res": "8K", "aspects": ASPECTS, "transparent": False, "multi_ref": True, "originality": True, "max_count": 9, "async": True},
    "kling-image-v3":     {"label": "可灵 Kling-v3", "path": "kling-image/generation", "max_res": "4K", "aspects": ASPECTS, "transparent": False, "multi_ref": False, "originality": True, "max_count": 9, "async": True},
    "kling-image-o1":     {"label": "可灵 Kling-o1", "path": "kling-image/generation", "max_res": "4K", "aspects": ASPECTS, "transparent": False, "multi_ref": True, "originality": True, "max_count": 9, "async": True},
    "seedream-image-v5.5": {"label": "即梦 Seedream-v5.5", "path": "seedream-image/generation", "max_res": "2K", "aspects": ASPECTS, "transparent": False, "multi_ref": True, "originality": False, "max_count": 4, "async": False},
    "seedream-image-v5.0-pro": {"label": "即梦 Seedream-v5.0 Pro", "path": "seedream-image/generation", "max_res": "2K", "aspects": ASPECTS, "transparent": False, "multi_ref": True, "originality": False, "max_count": 4, "async": False},
}

# OpenAI Images 兼容 provider 的能力（按模型名前缀匹配）
_OAI_CAPS = [
    # (前缀匹配函数, 标签, max_res, aspects, transparent, multi_ref, originality, max_count, is_gpt)
    # GPT Image 的 /images/edits 支持 image[] 多图输入，故 multi_ref=True
    # 末位 is_gpt 已废弃（v6.6 起通道由 _oai_family 判定，GPT 才走 /images/edits）；
    # DALL·E 3 明确不支持 edits 与参考图，这里置 False 以免以后被误用。
    (lambda m: m.startswith("gpt-image"), "GPT Image", "4K", ("auto", "1:1", "3:4", "16:9", "4:3", "9:16", "2:3", "3:2"), True, True, True, 10, True),
    (lambda m: m.startswith("dall-e"), "DALL·E", "1K", ("auto", "1:1", "3:4", "16:9"), False, False, False, 1, False),
    (lambda m: "seedream" in m.lower(), "豆包 Seedream", "4K", ASPECTS, False, True, False, 4, False),
    (lambda m: m.startswith("qwen-image"), "千问 Qwen-Image", "4K", ASPECTS, False, True, False, 6, False),
    (lambda m: m.startswith("wan"), "通义万相", "2K", ASPECTS, False, True, False, 4, False),
]

DEFAULT_CAPS = {
    "max_res": "2K", "aspects": ASPECTS, "transparent": False,
    "multi_ref": False, "originality": False, "max_count": 1,
    "async": False, "label": "自定义模型",
}

_RES_RANK = {"1K": 1, "2K": 2, "4K": 3, "8K": 4}

# 可灵官方 Image 4.0：普通图 2k/4k/8k，比例与统一选项一致，最多 9 张独立图
KLING_CAP = {
    "max_res": "8K", "aspects": ASPECTS, "transparent": False,
    "multi_ref": True, "originality": False, "max_count": 9,
    "async": True, "label": "可灵 Kling Image 4.0（官方）", "kind": "kling",
}


# ------------------------------ 后端识别 ------------------------------

def kling_root(base_url: str) -> str:
    """把用户填的 base_url 归一化为可灵 API 根地址。

    用户可能填 https://api-beijing.klingai.com、.../image-generation、
    甚至 .../image-generation/kling-4.0，一律只取 scheme://host[:port]，
    避免把子路径重复拼进官方接口地址。
    """
    b = (base_url or "").strip().rstrip("/")
    if not b:
        return "https://api-beijing.klingai.com"
    m = re.match(r"^(https?://[^/]+)", b)
    return m.group(1) if m else b


def is_kling_official(provider: str, model: str, base_url: str = "") -> bool:
    """自定义模型只要在官方域名上，就走可灵官方协议。"""
    b = (base_url or "").strip().lower()
    p = (provider or "").strip().lower()
    m = (model or "").strip().lower()
    if "tokenhub" in b or p == "tokenhub":
        return False  # TokenHub 是另一套网关协议，优先排除
    if "klingai.com" in b:
        return True
    if "kling" in p:
        return True
    # 模型名带 kling-4.0 / kling-v4 且没有明确的 OpenAI 兼容域名时，视为官方
    if re.search(r"kling[-_]?(4\.0|v4)", m) and not b:
        return True
    return False


def detect_kind(provider: str, model: str, base_url: str = "") -> str:
    """综合 provider / 模型名 / base_url 判定真实后端协议。

    用户常用「自定义」添加模型，此时 base_url 比 provider 更能说明协议。
    历史 bug：除可灵官方外一律按 OpenAI 兼容拼 /images/generations，自定义
    添加 MiniMax / TokenHub / 百炼原生端点都会 404。这里按域名兜底识别。
    """
    p = (provider or "").strip().lower()
    m = (model or "").strip().lower()
    b = (base_url or "").strip().lower()
    if is_kling_official(provider, model, base_url):
        return "kling"
    if (p == "tokenhub" or m in TOKENHUB_MODELS or "tokenhub" in b
            or "tencentcloudmaas" in b or "tencentmaas" in b):
        return "tokenhub"
    if (p == "minimax" or m.startswith("image-01")
            or "minimaxi.com" in b or "minimax.io" in b):
        return "minimax"
    return "openai"


# 百炼原生异步端点（提交 + 轮询）与 OpenAI 兼容协议完全不同。程序目前只实现
# 了兼容模式；与其让请求落到 /images/generations 得到莫名其妙的 404，不如在
# 提交前给出可直接照做的地址改法。
_DASHSCOPE_NATIVE_HINT = (
    "检测到百炼 DashScope 原生异步接口地址，本应用目前只支持「OpenAI 兼容模式」。"
    "请把自定义模型的接口地址改为兼容模式根地址，例如："
    "https://<工作空间ID>.cn-beijing.maas.aliyuncs.com/compatible-mode/v1"
    "（或 https://dashscope.aliyuncs.com/compatible-mode/v1），"
    "模型名填 qwen-image-3.0 等，即可正常使用。"
)


def check_native_endpoint(base_url: str):
    """百炼原生异步端点：给明确改法，而不是让它 404。"""
    b = (base_url or "").strip().lower()
    if ("dashscope.aliyuncs.com" in b or "aliyuncs.com" in b) \
            and "/compatible-mode/" not in b:
        raise AIError("BAD_REQUEST", _DASHSCOPE_NATIVE_HINT)


# ------------------------------ 能力矩阵 ------------------------------

def _openai_caps_for(model: str) -> dict:
    m = (model or "").strip()
    for match, label, max_res, aspects, transparent, multi_ref, originality, max_count, is_gpt in _OAI_CAPS:
        if match(m):
            return {"max_res": max_res, "aspects": aspects, "transparent": transparent,
                    "multi_ref": multi_ref, "originality": originality,
                    "max_count": max_count, "async": False, "label": label,
                    "is_gpt": is_gpt}
    return dict(DEFAULT_CAPS)


def caps_for(provider: str, model: str, base_url: str = "") -> dict:
    """返回该 provider+model 的能力矩阵，供前端灰掉不支持项。"""
    m = (model or "").strip()
    kind = detect_kind(provider, model, base_url)
    if kind == "kling":
        return dict(KLING_CAP)
    if kind == "tokenhub":
        cap = dict(TOKENHUB_MODELS.get(m, DEFAULT_CAPS))
        cap["kind"] = "tokenhub"
        return cap
    if kind == "minimax":
        cap = dict(DEFAULT_CAPS)
        cap.update({"label": "MiniMax Image-01", "multi_ref": False,
                    "originality": False, "max_count": 9, "aspects": ASPECTS,
                    "max_res": "2K", "kind": "minimax"})
        return cap
    cap = _openai_caps_for(m)
    cap["kind"] = "openai"
    return cap


def capability_payload(provider: str, model: str, base_url: str = "") -> dict:
    """给 /api/ai-gen/caps 用的前端友好结构。"""
    c = caps_for(provider, model, base_url)
    # 可灵官方最低只到 2K，1K 要灰掉（clamp_params 也会兜底升级）
    min_rank = 2 if c.get("kind") == "kling" else 1
    return {
        "provider_kind": c.get("kind", "openai"),
        "label": c.get("label", "自定义模型"),
        "resolutions": [r for r in RESOLUTIONS
                        if min_rank <= _RES_RANK[r] <= _RES_RANK[c["max_res"]]],
        "max_resolution": c["max_res"],
        "aspects": list(c["aspects"]),
        "transparent": bool(c["transparent"]),
        "multi_ref": bool(c["multi_ref"]),
        "originality": bool(c["originality"]),
        "max_count": int(c["max_count"]),
        "async": bool(c.get("async")),
    }


# ------------------------------ 能力源一致性自检 ------------------------------
#
# 历史摩擦：backend/api/ai.py 的 PROVIDERS 决定模型能否录入 / 能否被选为生图模型，
# 本文件的 detect_kind + caps_for 决定前端哪些参数被灰掉。新增模型或协议时两处
# 容易漏改，用户表现是「模型加进去了但生图参数不对」。这里把约定写成可执行断言：
# ① 声明 image 能力的 provider 必须能给出完整能力矩阵；
# ② 每种已实现的后端协议必须有 detect_kind / caps_for 一致的样例。
# 新增协议时，只改 _CAP_PROTOCOL_SAMPLES 即可自检；漏改则启动告警 + 测试失败。

_CAP_PROTOCOL_SAMPLES = (
    ("openai",   "openai", "gpt-image-1",  "https://api.openai.com/v1"),
    ("kling",    "custom", "kling-4.0",    "https://api-beijing.klingai.com"),
    ("tokenhub", "custom", "hunyuan-image", "https://tokenhub.tencentcloudapi.com"),
    ("minimax",  "custom", "image-01",     "https://api.minimaxi.com/v1"),
)
_KNOWN_PROTOCOLS = {"openai", "kling", "tokenhub", "minimax"}


def validate_capability_sources() -> dict:
    """检查模型能力两处描述是否一致；只报告问题，不抛异常影响启动。"""
    issues: list[str] = []
    image_providers: list[str] = []
    for key, meta in _AI_PROVIDERS.items():
        meta = meta or {}
        if "image" not in (meta.get("caps") or []):
            continue
        image_providers.append(key)
        if not meta.get("label"):
            issues.append("provider %s 缺少 label" % key)
        if key != "custom" and not (meta.get("base_url") or
                                    meta.get("require_base_url") or meta.get("hint")):
            issues.append("provider %s 声明 image 但没有可用接口地址" % key)
        try:
            cap = caps_for(key, "gpt-image-1" if key == "openai" else "",
                           meta.get("base_url") or "")
        except Exception as e:
            issues.append("provider %s 能力矩阵生成失败：%s" % (key, e))
            continue
        if not cap.get("aspects") or not cap.get("max_res"):
            issues.append("provider %s 能力矩阵不完整" % key)

    seen: set[str] = set()
    for expect, provider, model, base_url in _CAP_PROTOCOL_SAMPLES:
        kind = detect_kind(provider, model, base_url)
        try:
            cap_kind = caps_for(provider, model, base_url).get("kind")
        except Exception as e:
            cap_kind = "错误：%s" % e
        if kind != expect:
            issues.append("detect_kind 样例期望 %s，实际 %s（%s）" % (expect, kind, model))
        if cap_kind != expect:
            issues.append("caps_for 样例期望 %s，实际 %s（%s）" % (expect, cap_kind, model))
        seen.add(kind)
    missing = _KNOWN_PROTOCOLS - seen
    if missing:
        issues.append("缺少协议一致性样例：%s" % ", ".join(sorted(missing)))

    return {"ok": not issues, "issues": issues,
            "image_providers": sorted(image_providers),
            "protocol_samples": sorted(seen)}


# ------------------------------ 非计费连通性探测 ------------------------------
#
# 表单「测试连接」只回答「地址 / 协议 / 密钥看起来能不能通」，绝不创建生图任务。
# 复用本文件既有的 detect_kind / check_native_endpoint / caps_for /
# validate_capability_sources，保证探测与真实生图走的是同一套协议识别。

# 云元数据 / 未指定地址：探测会带 Authorization 发请求，必须先挡住。
# 回环与 RFC1918 内网不做一刀切禁用：应用明确支持自定义 / 局域网模型，
# 且真实生图调用本身已允许用户配置这些地址，自检不应比正式调用更严。
_PROBE_BLOCKED_HOSTS = {
    "169.254.169.254", "metadata", "metadata.google.internal",
    "100.100.100.200", "0.0.0.0", "::",
}


def _probe_metadata_host(host: str) -> bool:
    """只拦云元数据与链路本地地址，放行本机 / 内网模型端点。"""
    parts = host.split(".")
    if len(parts) == 4 and all(p.isdigit() for p in parts):
        a, b = int(parts[0]), int(parts[1])
        return (a == 169 and b == 254) or (a == 100 and b == 100)
    return host.startswith("fe80:")


def validate_probe_url(base_url: str) -> str:
    """校验探测地址；返回空串表示合法，否则返回可直接展示的中文原因。

    仅 http/https；禁止 userinfo、query、fragment、空白字符；禁止云元数据
    与未指定地址。本机 / 内网模型端点允许，地址会拼上 /models 并携带密钥，
    认证头不得跨重定向。
    """
    b = (base_url or "").strip()
    if not b:
        return "接口地址不能为空"
    if any(c.isspace() for c in b):
        return "接口地址不允许包含空白字符"
    try:
        u = urlsplit(b)
    except Exception:
        return "接口地址格式非法"
    if u.scheme.lower() not in ("http", "https"):
        return "接口地址仅支持 http/https 协议"
    if not u.netloc or not u.hostname:
        return "接口地址缺少主机名"
    if u.username or u.password or "@" in u.netloc:
        return "接口地址不允许携带用户名/密码（userinfo）"
    if u.query or u.fragment or "?" in b or "#" in b:
        return "接口地址不允许携带查询串（query）或片段（fragment）"
    host = (u.hostname or "").lower().strip(".")
    if (host in _PROBE_BLOCKED_HOSTS or "metadata" in host
            or _probe_metadata_host(host)):
        return "接口地址不允许指向云元数据或未指定地址"
    return ""


def _scrub_probe_text(text, secret: str = "") -> str:
    """探测错误脱敏：替换密钥明文、抹掉 URL 查询串与 Bearer 串。"""
    s = str(text or "")
    key = (secret or "").strip()
    if key:
        s = s.replace(key, "***")
    s = re.sub(r"(https?://[^\s'\"<>]+?)\?[^\s'\"<>]*", r"\1?***", s)
    s = re.sub(r"(Bearer\s+)[A-Za-z0-9_\-\.]{8,}", r"\1***", s)
    return s[:300]


def _probe_request_id(r, d) -> str:
    """尽量透出上游 request_id 便于排查；取不到返回空串。"""
    rid = ""
    if isinstance(d, dict):
        rid = d.get("request_id") or d.get("requestId") or ""
    if not rid:
        try:
            h = getattr(r, "headers", {}) or {}
            rid = (h.get("x-request-id") or h.get("X-Request-Id")
                   or h.get("X-Request-ID") or "")
        except Exception:
            pass
    return str(rid or "")


def probe(provider: str, base_url: str, model: str, capability: str = "image",
          api_key: str = "", timeout: int = 10) -> dict:
    """非计费连通性探测：只验证「配置 + 协议 + 认证」，绝不创建生图任务。

    - OpenAI 兼容协议：GET {base}/models 验证认证（follow_redirects=False，
      避免 Authorization 被带到别的域）；严格检查状态码与 JSON 业务错误；
    - kling / tokenhub / minimax 原生协议：没有免费的认证端点，返回
      unverified（billable=false），连网络请求都不发；
    - 全程不调用 generate() / _call_* 的创建任务接口，也不自动重试。
    """
    t0 = time.time()
    cap_name = capability if capability in ("text", "image", "tts") else "image"
    key = (api_key or "").strip()
    try:
        timeout = max(1, int(timeout or 10))
    except (TypeError, ValueError):
        timeout = 10

    def _ms() -> int:
        return int((time.time() - t0) * 1000)

    def _ok(status: str, protocol: str, message: str) -> dict:
        return {"ok": True,
                "data": {"status": status, "protocol": protocol,
                         "capability": cap_name, "billable": False,
                         "latency_ms": _ms(),
                         "message": _scrub_probe_text(message, key)},
                "error": {}}

    def _fail(code: str, message: str, protocol: str = "custom",
              request_id: str = "") -> dict:
        return {"ok": False, "data": {"status": "failed"},
                "error": {"code": code, "message": _scrub_probe_text(message, key),
                          "request_id": str(request_id or ""),
                          "protocol": protocol}}

    # 0) 空密钥不发任何请求（草稿路由也会先拦，这里再兜一层）
    if not key:
        return _fail("INVALID_KEY", "未填写 API Key / Token，无法验证认证")
    # 1) 地址合法性：仅 http/https、无 userinfo/query/fragment、禁内网与元数据
    issue = validate_probe_url(base_url)
    if issue:
        return _fail("INVALID_URL", issue)
    # 2) 复用既有的协议识别 / 端点检查 / 能力矩阵 / 能力源一致性自检
    try:
        kind = detect_kind(provider, model, base_url)
        cap = caps_for(provider, model, base_url)
        check_native_endpoint(base_url)
        src = validate_capability_sources()
    except AIError as e:
        return _fail(e.code, e.message)
    except Exception as e:
        return _fail("PROTOCOL_ERROR", "配置与协议识别失败：" + str(e))
    protocol = str(cap.get("kind") or kind)
    if not src.get("ok"):
        return _fail("PROTOCOL_ERROR",
                     "能力源自检未通过：" + "；".join(src.get("issues") or [])[:180],
                     protocol)
    if not str(model or "").strip():
        return _fail("INVALID_MODEL", "模型 ID（model）不能为空", protocol)

    # 3) 原生协议没有免费认证端点：只确认配置/协议，不发起任何计费请求
    if protocol in ("kling", "tokenhub", "minimax"):
        verb = {"image": "生图", "tts": "配音", "text": "文本"}.get(cap_name, "生图")
        return _ok("unverified", protocol,
                   "配置与协议识别通过，未发起会计费的%s请求" % verb)

    # 4) OpenAI 兼容协议：用免费的 GET /models 验证认证，绝不碰创建任务接口
    url = (base_url or "").strip().rstrip("/") + "/models"
    headers = {"Authorization": "Bearer " + key, "Accept": "application/json"}
    try:
        r = httpx.get(url, headers=headers, timeout=timeout,
                      follow_redirects=False)
    except httpx.TimeoutException as e:
        return _fail("TIMEOUT", "连接上游超时：" + str(e), protocol)
    except Exception as e:
        return _fail("PROVIDER_ERROR", "连接上游失败：" + str(e), protocol)
    st = getattr(r, "status_code", 0)
    try:
        st_i = int(st or 0)
    except (TypeError, ValueError):
        st_i = 0
    rid = _probe_request_id(r, None)
    if 300 <= st_i < 400:
        return _fail("PROTOCOL_ERROR",
                     "上游要求重定向（HTTP %s），已拒绝跟随以避免凭据跨界" % st,
                     protocol, rid)
    if st_i in (401, 403):
        return _fail("AUTH_FAILED", "认证失败（HTTP %s）：密钥无效或无权限" % st,
                     protocol, rid)
    if st_i == 429:
        return _fail("RATE_LIMITED", "上游限流（HTTP 429），请稍后重试", protocol, rid)
    if st_i != 200:
        try:
            body = (r.text or "")[:120]
        except Exception:
            body = ""
        return _fail("PROVIDER_ERROR", "上游返回 HTTP %s：%s" % (st, body),
                     protocol, rid)
    try:
        d = r.json()
    except Exception:
        return _fail("PROTOCOL_ERROR", "上游响应不是合法 JSON", protocol, rid)
    if not isinstance(d, (dict, list)):
        return _fail("PROTOCOL_ERROR", "上游响应 JSON 结构非法", protocol, rid)
    rid = _probe_request_id(r, d if isinstance(d, dict) else None) or rid
    try:
        _check_body_error(d, "模型列表")
    except AIError as e:
        return _fail("PROTOCOL_ERROR", e.message, protocol, rid)
    return _ok("connected", protocol,
               "认证与协议识别通过（GET /models，未发起会计费请求）")


def clamp_params(provider: str, model: str, params: dict,
                 base_url: str = "") -> tuple[dict, list[str]]:
    """把统一参数按能力收敛，返回 (修正后的参数, 被降级/不支持的说明列表)。"""
    c = caps_for(provider, model, base_url)
    p = dict(params or {})
    notes: list[str] = []

    # 分辨率
    res = str(p.get("resolution") or "1K").upper()
    if _RES_RANK.get(res, 1) > _RES_RANK[c["max_res"]]:
        notes.append("当前模型最高支持 %s，已从 %s 降为 %s" % (c["max_res"], res, c["max_res"]))
        res = c["max_res"]
    if c.get("kind") == "kling" and _RES_RANK.get(res, 1) < 2:
        notes.append("可灵官方 Image 4.0 最低支持 2K，已从 %s 升为 2K" % res)
        res = "2K"
    p["resolution"] = res

    # 比例
    aspect = str(p.get("aspect") or "auto")
    if aspect not in c["aspects"]:
        notes.append("当前模型不支持比例 %s，已改为智能" % aspect)
        aspect = "auto"
    p["aspect"] = aspect

    # 背景
    bg = str(p.get("bg") or "auto")
    if bg == "transparent" and not c["transparent"]:
        notes.append("当前模型不支持透明背景，已改为自动")
        bg = "auto"
    p["bg"] = bg

    # 数量
    try:
        count = max(1, min(int(p.get("count") or 1), c["max_count"]))
    except (TypeError, ValueError):
        count = 1
    if int(p.get("count") or 1) > c["max_count"]:
        notes.append("当前模型单次最多生成 %d 张，已调整" % c["max_count"])
    p["count"] = count

    # 参考图
    refs = p.get("refs") or []
    if refs and not c["multi_ref"] and len(refs) > 1:
        notes.append("当前模型仅支持单张参考图，已取第一张")
        refs = refs[:1]
    if refs and c["kind"] == "minimax" and len(refs) > 1:
        notes.append("MiniMax 仅支持单张参考图，已取第一张")
        refs = refs[:1]
    p["refs"] = refs

    # 原创度
    if p.get("originality") is not None and not c["originality"]:
        notes.append("当前模型不支持原创度调节，已忽略该设置")
        p["originality"] = None

    return p, notes


# ------------------------------ 参考图引用 ------------------------------

# 多参考图场景下用 @图N 指明某张图的作用：「@图1」「@图片2」「@第3张图」
# 「@图一」「@ref_1」都归一成编号。这类引用必须翻译成各家真正认识的形式：
#   · 可灵官方：refer_image 的 id 就是 ref_1..ref_N，提示词用 @id 引用，
#     所以 @图N 直接改成 @ref_N，官方会精准对上那张素材；
#   · 其余后端（OpenAI 兼容 / TokenHub / MiniMax）：模型按图片数组顺序理解，
#     改成「第N张参考图」，并在提示词开头补一句「共N张、依次为图1…图N」。
_CN_REF_NUM = {"一": 1, "二": 2, "两": 2, "三": 3, "四": 4, "五": 5,
               "六": 6, "七": 7, "八": 8, "九": 9, "十": 10,
               "十一": 11, "十二": 12}
_REF_MENTION_RE = re.compile(
    r"[@＠]\s*(?:第\s*)?(?:图片|图|image|img|ref)?\s*[_\-]?\s*"
    r"(\d{1,2}(?!\d)|[一二两三四五六七八九十]{1,3})"
    r"(?:\s*张)?(?:\s*(?:图片|图))?",   # 尾随量词只在有「张/图」时吃，不吞正文空格
    re.IGNORECASE,
)


def _ref_num(m) -> int:
    """从匹配里取引用编号，支持阿拉伯数字与「一/二/两…」写法。"""
    raw = (m.group(1) or "").strip()
    if raw.isdigit():
        return int(raw)
    return _CN_REF_NUM.get(raw, 0)


def _fmt_refs(nums: list[int]) -> str:
    return "、".join(str(x) for x in nums)


def parse_ref_mentions(prompt: str, n_refs: int) -> tuple[str, list[int], list[str]]:
    """识别提示词里的 @图N 引用，返回 (原提示词, 引用编号列表, 提示列表)。

    不做阻断，只把「引用了但没传图 / 引用编号超出实际张数」如实告知，
    由任务日志呈现——比静默忽略更容易发现问题。
    """
    text = str(prompt or "")
    used: list[int] = []
    over: list[int] = []
    notes: list[str] = []
    for m in _REF_MENTION_RE.finditer(text):
        n = _ref_num(m)
        if n <= 0:
            continue
        if n not in used:
            used.append(n)
        if n > n_refs and n not in over:
            over.append(n)
    if not used:
        return text, used, notes
    if n_refs <= 0:
        notes.append("提示词引用了 @图%s，但没有上传参考图，已按画面描述处理"
                     % _fmt_refs(used))
    elif over:
        notes.append("提示词引用了 @图%s，但只上传了 %d 张参考图，超出部分不会生效"
                     % (_fmt_refs(over), n_refs))
    return text, used, notes


def _rewrite_ref_mentions(prompt: str, n_refs: int, kind: str) -> str:
    """把 @图N 翻译成目标后端认识的引用形式。"""
    text = str(prompt or "")
    if not _REF_MENTION_RE.search(text):
        return text
    if n_refs <= 0:
        # 没有参考图，去掉 @ 让句子读起来自然，避免模型去找不存在的素材
        return _REF_MENTION_RE.sub(
            lambda m: ("图%d" % _ref_num(m)) if _ref_num(m) > 0 else m.group(0), text)
    if kind == "kling":
        # 可灵官方：refer_image 的 id 就是 ref_1..ref_N，提示词用 @id 精准引用。
        # 越界引用（写 @图3 但只传 1 张图）不能生成悬空 @ref_3：官方会校验
        # prompt 里的 @id 必须能在 contents 中找到，否则 1201 参数非法 → 400。
        # 降级成自然语言「图3」，模型仍能按描述理解，不会把整个请求打回。
        def _kling_ref(m):
            n = _ref_num(m)
            if n <= 0:
                return m.group(0)
            if n > n_refs:
                return "图%d" % n
            return "@ref_%d" % n
        return _REF_MENTION_RE.sub(_kling_ref, text)
    body = _REF_MENTION_RE.sub(
        lambda m: ("第%d张参考图" % _ref_num(m)) if _ref_num(m) > 0 else m.group(0), text)
    seq = "、".join("图%d" % i for i in range(1, n_refs + 1))
    return "参考图共 %d 张（按上传顺序依次为 %s）。%s" % (n_refs, seq, body)


# ------------------------------ 提示词文案识别 ------------------------------

# 识别「(使用指定字体，)添加文案XX」「写上文案：XX」「文字：XX」等自然语言写法。
# 提取到文字后会把整段描述从发给模型的提示词里剔除——模型只画干净背景，
# 中文字由主程序用内置字体后处理叠加，从源头避免 AI 自己画字产生乱码。
_CAPTION_RE = re.compile(
    r"(?:(?:使用|用|采用)(?:指定)?字体\s*[,，、:：]?\s*)?"
    r"(?:添加|加上|写上|写有|加入|附上|配有|配上|加一行|带一行)?加?"
    r"(?:文案|文字|标题|字样|字幕)\s*[:：是为]?\s*"
    # 上限放宽到 120：一张图多个位置用 A|B|C 分段时，三段加起来容易超过
    # 原来的 40 字，会被截断成半句。遇句读标点仍会停，不会吞掉画面描述。
    r"[「『《\"'“]?([^，。；！？,.;!?\n]{1,120})[」』》\"'”]?"
)
_CAPTION_ALT_RE = re.compile(
    r"(?:写上|题上|标注)\s*[:：]?\s*[「『《\"'“]?([^，。；！？,.;!?\n]{1,60})[」』》\"'”]?"
)
_CAPTION_NEG = ("不要", "不能有", "没有", "不加", "不写", "禁止", "别写", "无需")

# 「@图N的…」「参考图N的…」等是在描述参考素材里的文字，不是要叠加的文案。
# 必须只看紧邻片段（到提示词里最近的标点为止），不能用宽泛的「含 @」判断，
# 否则「…@图2的背景，添加文案理想的家」里的正常文案也会被误跳过。
_CAPTION_REF_ONLY_RE = re.compile(
    r"(?:[@＠][^，。；！？,.;!?\n]{0,10}的"
    r"|图\s*[0-9一二两三四五六七八九十]+\s*张?\s*的)\s*$"
)


def extract_caption(prompt: str) -> tuple[str, str]:
    """从提示词里识别要叠加的文案，返回 (剔除文案后的提示词, 文案)。

    【v6.5 起已退出 AI 生图主链路，勿接回】文案改由前端第④步「添加文案」
    独立文本框提供（接口层 sub["caption"]）。本函数保留仅供旧数据兼容与单元
    测试使用：正则会误伤「按参考图中文案位置 1:1 复刻」这类画面描述，并曾
    导致框选布局后排版乱，因此 generate() 与 /api/tasks/ai-image 都不再调用它。

    识别不到文案时原样返回，文案为空。若剔除后提示词为空，给一个安全背景描述，
    避免把空提示词发给生图服务。
    """
    text = str(prompt or "").strip()
    if not text:
        return text, ""

    caption, span = "", None
    for pattern in (_CAPTION_RE, _CAPTION_ALT_RE):
        for m in pattern.finditer(text):
            # 否定语境（如「不要有文字」「无需文字」）不算叠字指令
            near = text[max(0, m.start() - 8):m.start()]
            if near.endswith("无") or any(neg in near for neg in _CAPTION_NEG):
                continue
            # 指向参考图里的文字（「按 @图1 的文字排版」「参考图2的标题样式」）
            # 是在描述参考素材，不是要叠加的文案，跳过以免把引用句误删。
            if _CAPTION_REF_ONLY_RE.search(near):
                continue
            cap = (m.group(1) or "").strip().strip("「」『』《》\"'“” ")
            if not cap:
                continue
            caption, span = cap, (m.start(), m.end())
            break
        if span:
            break

    if not span:
        return text, ""
    clean = text[:span[0]] + text[span[1]:]
    clean = re.sub(r"[,，]{2,}", "，", clean)
    clean = re.sub(r"^[\s,，、]+|[\s,，、]+$", "", clean)
    clean = re.sub(r"[,，]\s*([。！？!?；;])", r"\1", clean)
    if not clean.strip():
        clean = "柔和渐变背景，简约构图，无文字"
    return clean.strip(), caption


# ------------------------------ 工具函数 ------------------------------

_HTTP_HINT = ("业务码对照：1200/1201=请求参数非法，1301=内容安全策略，"
              "1101/1102=欠费或资源包用完，429=限流，401=密钥无效，5000=服务内部错误")


def _resp_error(r, label: str) -> AIError:
    """把服务商 4xx/5xx 的响应体解析成看得懂的错误。

    直接 raise_for_status() 只会得到「Client error '400' for url ...」，
    完全看不出是哪一项参数错。可灵 1201 会把具体原因写在 message 里，
    request_id 用于找官方排查，两者都必须透出到任务卡片。
    """
    status = getattr(r, "status_code", "?")
    body = ""
    try:
        body = (r.text or "").strip()
    except Exception:
        pass
    code = msg = rid = ""
    try:
        d = r.json()
        if isinstance(d, dict):
            code = d.get("code")
            msg = d.get("message") or d.get("msg") or d.get("error") or ""
            rid = d.get("request_id") or d.get("requestId") or ""
            if isinstance(msg, dict):
                msg = msg.get("message") or str(msg)
    except Exception:
        pass
    parts = ["%s 返回 HTTP %s" % (label, status)]
    if code not in (None, "", 0):
        parts.append("业务码 %s" % code)
    detail = str(msg or body)[:400]
    if detail:
        parts.append(detail)
    if rid:
        parts.append("request_id=%s" % rid)
    parts.append(_HTTP_HINT)
    return AIError("PROVIDER_ERROR", "；".join(parts))


def _check_resp(r, label: str):
    """统一替代 raise_for_status()：非 2xx 时抛带响应体的可读错误。"""
    status = getattr(r, "status_code", 200)
    try:
        bad = int(status) >= 400
    except (TypeError, ValueError):
        bad = False
    if bad:
        raise _resp_error(r, label)
    return r


def _check_body_error(d, label: str):
    """HTTP 200 但 body 带 error / 业务码非 0 时，别再报「未返回图片数据」。

    OpenAI 兼容网关、百炼、部分中转站习惯用 200 + {"error": {...}} 表达
    参数错误。此前只检查了非 2xx，这类错误会被一路吞到
    「生图服务未返回图片数据，请检查模型 ID 与参数」，真实原因全丢。
    """
    if not isinstance(d, dict):
        return
    err = d.get("error")
    if err:
        if isinstance(err, dict):
            msg = err.get("message") or err.get("msg") or str(err)
            typ = err.get("type") or err.get("code") or ""
            raise AIError("PROVIDER_ERROR", "%s 返回错误：%s%s"
                          % (label, msg, "（%s）" % typ if typ else ""))
        raise AIError("PROVIDER_ERROR", "%s 返回错误：%s" % (label, err))
    code = d.get("code")
    if code not in (None, "", 0, "0"):
        raise AIError("PROVIDER_ERROR", "%s 返回业务码 %s：%s（request_id=%s）"
                      % (label, code, d.get("message") or d.get("msg") or "",
                         d.get("request_id") or d.get("requestId") or ""))


_ASPECT_LABELS = {
    "16:9": "横向 16:9 宽幅", "9:16": "竖向 9:16 竖幅", "1:1": "正方形 1:1",
    "4:3": "横向 4:3", "3:4": "竖向 3:4", "3:2": "横向 3:2",
    "2:3": "竖向 2:3", "21:9": "超宽 21:9 电影宽幅",
}


def _aspect_label(a: str) -> str:
    return _ASPECT_LABELS.get(a, a)


def _to_b64(item) -> str:
    """把参考图入参统一成纯 base64 字符串（去掉 data:image/...;base64, 前缀）。"""
    s = str(item or "")
    if "," in s and s.strip().lower().startswith("data:"):
        s = s.split(",", 1)[1]
    return s.strip()


def _brief_msg(r) -> str:
    """取服务商响应体里的 message，用于判断两种写法是否被同一种原因拒绝。"""
    try:
        d = r.json()
        if isinstance(d, dict):
            return str(d.get("message") or d.get("msg") or "")[:160]
    except Exception:
        pass
    return ""


# ------------------------------ 参考图归一化 ------------------------------
# 可灵官方 Kling Image 4.0 手册 9.1「参考素材」硬规格：
#   格式 JPG/JPEG/PNG（不支持 WebP/GIF/HEIC、不支持透明通道）
#   单图 ≤30MB；宽和高均 ≥300px；宽高比 2:5 ~ 5:2；最多 10 张
# 用户从微信/浏览器另存的 WebP、带 alpha 的截图 PNG、超长页面截图、
# 80x60 一类小缩略图，都会被引擎判「Image pixel is invalid」(1201/HTTP 400)，
# 而且纯 Base64 与 data URI 两种写法报的是同一条错——因为问题不在编码格式，
# 而在图片内容本身。这里在提交前统一归一化，从源头堵住这一类 400。
#
# 【用户 2026-12-01 定规，勿回退】官方底线是短边 ≥300px，但为避免各家模型
# 在临界值上再出偏差，统一主动加严：所有模型（可灵 / GPT / 百炼 / 方舟 /
# MiniMax / TokenHub 等）参考图短边一律 ≥500px，留足余量。归一化发生在
# generate() 的通道分支之前，改这一处即对所有模型生效。
REF_MIN_SIDE = 500
REF_MAX_SIDE = 2048
REF_AR_MIN = 2 / 5      # 0.4
REF_AR_MAX = 5 / 2      # 2.5
REF_MAX_BYTES = 30 * 1024 * 1024

try:
    _RESAMPLE = Image.Resampling.LANCZOS
except AttributeError:                       # 兼容旧版 Pillow
    _RESAMPLE = Image.LANCZOS

_KLING_REF_RULE = (
    "可灵官方参考图规格（手册 9.1）：仅 JPG/JPEG/PNG、不带透明通道、"
    "宽和高均≥300px、宽高比 2:5~5:2、单图≤30MB、最多 10 张。"
    "程序已统一归一化到短边≥500px（对所有模型生效，比官方 300px 底线更严），"
    "若仍失败多为内容安全(1301)、额度(1101/1102)或原图损坏，请换一张原图重试。"
)


def normalize_refs(refs, max_side: int = REF_MAX_SIDE):
    """把所有参考图统一成「合规 RGB PNG 的纯 Base64」。

    返回 (b64 列表, 变更说明列表, 归一化摘要)。归一化不改变图片数量与顺序，
    因此 @图N / @ref_N 的对应关系保持不变；文字布局 regions 是本地叠字用的
    相对坐标，也不受影响。
    """
    out, notes, details = [], [], []
    for i, item in enumerate(refs or [], 1):
        s = _to_b64(item)
        if not s:
            continue
        try:
            raw = base64.b64decode(s)
            im = Image.open(io.BytesIO(raw))
            im.load()                         # 强制解码，能抓到截断/损坏的图
        except Exception as e:
            raise AIError("BAD_REQUEST",
                          "第 %d 张参考图不是有效图片（%s）。请换用 JPG/PNG 原图，"
                          "不要用 WebP/HEIC/GIF 或只改了后缀的文件。"
                          % (i, str(e)[:80]))
        orig_fmt, orig_mode, (ow, oh) = im.format, im.mode, im.size
        w, h = ow, oh
        changes = []

        # 1) 统一 RGB：去透明通道 / 调色板 / 灰度 / CMYK，透明处合成白底
        if im.mode != "RGB":
            if "A" in im.getbands() or im.mode in ("P", "LA"):
                rgba = im.convert("RGBA")
                bg = Image.new("RGBA", rgba.size, (255, 255, 255, 255))
                im = Image.alpha_composite(bg, rgba).convert("RGB")
            else:
                im = im.convert("RGB")
            changes.append("%s→RGB" % orig_mode)

        # 2) 宽高比 2:5~5:2：补白边而不是裁切，避免丢掉画面内容
        ar = w / max(1, h)
        if ar < REF_AR_MIN or ar > REF_AR_MAX:
            nw = w if ar > REF_AR_MAX else int(math.ceil(h * REF_AR_MIN))
            nh = h if ar < REF_AR_MIN else int(math.ceil(w * REF_AR_MIN))
            nw, nh = max(nw, w), max(nh, h)
            canvas = Image.new("RGB", (nw, nh), (255, 255, 255))
            canvas.paste(im, ((nw - w) // 2, (nh - h) // 2))
            im, w, h = canvas, nw, nh
            changes.append("补白边至 %dx%d" % (w, h))

        # 3) 短边 ≥500px（所有模型统一底线，小缩略图等比放大，不拉伸变形）
        if min(w, h) < REF_MIN_SIDE:
            scale = REF_MIN_SIDE / min(w, h)
            nw = max(REF_MIN_SIDE, int(round(w * scale)))
            nh = max(REF_MIN_SIDE, int(round(h * scale)))
            im, w, h = im.resize((nw, nh), _RESAMPLE), nw, nh
            changes.append("放大至 %dx%d" % (w, h))

        # 4) 长边收敛（体积/像素兜底，也规避超大图被拒）
        #    比例已在步骤 2 约束到 ≤2.5，缩到长边 2048 后短边 ≥819，
        #    仍高于 REF_MIN_SIDE，不会把刚放大的短边压回 500 以下。
        if max(w, h) > max_side:
            scale = max_side / max(w, h)
            nw, nh = max(1, int(round(w * scale))), max(1, int(round(h * scale)))
            im, w, h = im.resize((nw, nh), _RESAMPLE), nw, nh
            changes.append("缩至 %dx%d" % (w, h))

        # 快速路径：原本就是合规 RGB PNG，复用原字节，不做任何重编码，
        # 保证「单张参考图已能正常出图」的用法零回归。
        if orig_fmt == "PNG" and orig_mode == "RGB" and not changes:
            out.append(s)
            details.append("图%d PNG RGB %dx%d（原样）" % (i, ow, oh))
            continue

        # 5) 统一输出 RGB PNG（各通道的 data:image/png 前缀才名副其实）
        buf = io.BytesIO()
        im.save(buf, "PNG", optimize=True)
        data = buf.getvalue()
        if len(data) > REF_MAX_BYTES:
            im.thumbnail((1024, 1024), _RESAMPLE)
            buf = io.BytesIO()
            im.save(buf, "PNG", optimize=True)
            data = buf.getvalue()
            w, h = im.size
            changes.append("压缩至 1024 长边")

        out.append(base64.b64encode(data).decode("ascii"))
        details.append("图%d %s %dx%d→%dx%d" % (i, orig_fmt or "?", ow, oh, w, h))
        if changes:
            notes.append("第 %d 张参考图已归一化（%s）" % (i, "、".join(changes)))

    summary = ("参考图共 %d 张，已统一转为合规 RGB PNG"
               "（短边≥500px、比例 2:5~5:2、长边≤%d、无透明通道）" % (len(out), max_side))
    if details:
        summary += "；" + "；".join(details)
    return out, notes, summary


# 可灵官方 Image 4.0 明确枚举：越界值会被判 1201 参数非法 → HTTP 400
_KLING_RES = {"2k", "4k", "8k"}
_KLING_ASPECTS = {"16:9", "9:16", "1:1", "4:3", "3:4", "3:2", "2:3", "21:9", "auto"}


def _kling_settings(params: dict) -> dict:
    """只组装官方认识的 settings 字段，并把取值收敛到合法枚举。"""
    res = str(params.get("resolution") or "2K").strip().lower()
    if res not in _KLING_RES:
        res = "2k"
    aspect = str(params.get("aspect") or "auto").strip()
    if aspect not in _KLING_ASPECTS:
        aspect = "auto"
    try:
        n = max(1, min(int(params.get("count") or 1), 9))
    except (TypeError, ValueError):
        n = 1
    return {"result_type": "single", "n": n,
            "resolution": res, "aspect_ratio": aspect}


# ------------------------------ 各通道 size 白名单 ------------------------------
# 【v6.6 加固】此前 _size_from_params 在「选了比例」时直接把 "16:9" 当 size
# 透传给 GPT / DALL·E / 百炼 Qwen / TokenHub，而这几家只接受固定枚举或
# WIDTHxHEIGHT 像素串，必然 HTTP 400 参数非法。这里按各家官方契约收敛：
#   · GPT Image   : 1024x1024 / 1536x1024 / 1024x1536 / auto
#   · DALL·E 3    : 1024x1024 / 1792x1024 / 1024x1792（且 n 必须为 1）
#   · 百炼 Qwen   : 兼容模式 size=WIDTHxHEIGHT（字母 x，非星号），也可 auto
#   · 方舟 Seedream: 方式1 用 1K/2K/4K，比例改由 prompt 自然语言描述
#   · TokenHub 混元: size=WIDTHxHEIGHT，宽高∈[512,2048] 且面积≤1024²
#   · MiniMax     : aspect_ratio 或 width/height（本来合法，保留）
_GPT_SIZES = ("1024x1024", "1536x1024", "1024x1536", "auto")
_DALLE_SIZES = ("1024x1024", "1792x1024", "1024x1792")
_LANDSCAPE_ASPECTS = ("16:9", "4:3", "3:2", "21:9")
_PORTRAIT_ASPECTS = ("9:16", "3:4", "2:3")

# 「比例 → 推荐像素」：取自方舟 Seedream / 百炼 Qwen 官方常见比例推荐表，
# 同时落在各家合法区间内（Qwen 总像素 512²~2048²、宽高比 1:8~8:1）。
_PIXELS_BY_RATIO = {
    "1:1":  (1024, 1024), "3:4":  (960, 1280), "4:3":  (1280, 960),
    "16:9": (1280, 720),  "9:16": (720, 1280), "2:3":  (832, 1248),
    "3:2":  (1248, 832),  "21:9": (1344, 576),
}
_SEEDREAM_RES = ("1K", "2K", "4K")


def _oai_family(model: str) -> str:
    """OpenAI 兼容通道下的模型族（决定用哪套参数白名单）。"""
    m = (model or "").strip().lower()
    if m.startswith("gpt-image") or "chatgpt-image" in m:
        return "gpt"
    if m.startswith("dall-e"):
        return "dalle"
    if "seedream" in m:
        return "seedream"
    if m.startswith("qwen-image") or "qwen" in m:
        return "qwen"
    if m.startswith("wan"):
        return "wan"
    return "generic"


def _fit_pixels(w: int, h: int, max_area: int = 1024 * 1024,
                min_side: int = 512, max_side: int = 2048) -> str:
    """等比缩到面积/边长约束内并对齐 8 的倍数（各家都接受）。"""
    if w * h > max_area:
        s = math.sqrt(max_area / float(w * h))
        w, h = int(w * s), int(h * s)
    w = max(min_side, min(max_side, w))
    h = max(min_side, min(max_side, h))
    w -= w % 8
    h -= h % 8
    return "%dx%d" % (w, h)


def _pixel_size(res: str, aspect: str, max_area: int = 0) -> str:
    """比例/分辨率 → WIDTHxHEIGHT 像素串；绝不返回 "16:9" 这类比例串。"""
    if aspect in _PIXELS_BY_RATIO:
        w, h = _PIXELS_BY_RATIO[aspect]
    else:
        base = {"1K": 1024, "2K": 1536, "4K": 2048, "8K": 2048}.get(res, 1024)
        w = h = base
    return _fit_pixels(w, h, max_area=max_area) if max_area else ("%dx%d" % (w, h))


def _enum_size(aspect: str, family: str) -> str:
    """GPT / DALL·E 的固定枚举：按横/竖/方就近映射，绝不透传比例串。"""
    land, port, sq = (( _GPT_SIZES[1], _GPT_SIZES[2], _GPT_SIZES[0])
                      if family == "gpt" else
                      (_DALLE_SIZES[1], _DALLE_SIZES[2], _DALLE_SIZES[0]))
    if aspect in _LANDSCAPE_ASPECTS:
        return land
    if aspect in _PORTRAIT_ASPECTS:
        return port
    if aspect == "1:1":
        return sq
    # 「智能」保持默认方形：auto 虽是 GPT 合法枚举，但会让模型自选尺寸、
    # 结果不可控；沿用旧的 1024x1024 行为更稳定。
    return sq


def _size_for(family: str, res: str, aspect: str, kind: str = "openai") -> str:
    """按模型族返回该通道真正合法的 size 值。"""
    if family in ("gpt", "dalle"):
        return _enum_size(aspect, family)
    if family == "seedream":
        return res if res in _SEEDREAM_RES else "2K"
    if kind == "tokenhub":
        return _pixel_size(res, aspect, max_area=1024 * 1024)
    return _pixel_size(res, aspect)


def _size_from_params(res: str, aspect: str, kind: str, family: str = "") -> str:
    """把分辨率+比例转成各家能接受的 size 值（兼容旧调用，新增 family）。"""
    if kind == "minimax":
        base = {"1K": 1024, "2K": 1536, "4K": 2048, "8K": 2048}.get(res, 1024)
        ar = {"1:1": (1, 1), "3:4": (3, 4), "16:9": (16, 9), "4:3": (4, 3),
              "9:16": (9, 16), "2:3": (2, 3), "3:2": (3, 2), "21:9": (21, 9)}
        if aspect in ar:
            rx, ry = ar[aspect]
            w = int(base * rx / max(rx, ry)); h = int(base * ry / max(rx, ry))
            w -= w % 8; h -= h % 8
            return "%dx%d" % (max(512, w), max(512, h))
        return "%dx%d" % (base, base)
    return _size_for(family or "generic", res, aspect, kind)


def _decode_images(data: dict, kind: str, api_key: str = "",
                   errors: Optional[list] = None) -> list[bytes]:
    """从各家响应里抽出图片字节列表。

    errors 用于收集下载/解码失败原因：此前每个 except 都 pass，防盗链 403
    会一路吞成「生图服务未返回图片数据」，用户完全看不到真实原因。
    """
    out: list[bytes] = []

    def _fail(what: str, e: Exception):
        if errors is not None:
            errors.append("%s：%s" % (what, str(e)[:160]))

    if kind == "kling":
        # 可灵任务查询结果：data.outputs[].url（防盗链，带 Bearer 再兜底裸取）
        for o in (data.get("outputs") or []):
            url = o.get("url") if isinstance(o, dict) else o
            if not url:
                continue
            try:
                out.append(_url_to_bytes(url, api_key))
            except Exception as e1:
                try:
                    out.append(_url_to_bytes(url))
                except Exception as e2:
                    _fail("可灵结果图下载失败 %s" % str(url)[:80], e2)
        return out
    if kind == "minimax":
        d = (data.get("data") or {})
        for b in (d.get("image_base64") or []):
            try:
                out.append(base64.b64decode(_to_b64(b)))
            except Exception as e:
                _fail("MiniMax base64 解码失败", e)
        for u in (d.get("image_urls") or []):
            try:
                out.append(_url_to_bytes(u))
            except Exception as e:
                _fail("MiniMax 结果图下载失败", e)
        return out
    if kind == "tokenhub":
        # 轮询返回的 task_result.images / images
        result = data.get("task_result") or data.get("result") or data
        for u in (result.get("images") or []):
            url = u if isinstance(u, str) else (u.get("url") or u.get("image_url") or "")
            if url:
                try:
                    out.append(_url_to_bytes(url))
                except Exception as e:
                    _fail("TokenHub 结果图下载失败 %s" % str(url)[:80], e)
        for b in (result.get("images_base64") or []):
            try:
                out.append(base64.b64decode(_to_b64(b)))
            except Exception as e:
                _fail("TokenHub base64 解码失败", e)
        return out
    # OpenAI 兼容 data[].b64_json / url
    for item in (data.get("data") or []):
        b = item.get("b64_json")
        if b:
            try:
                out.append(base64.b64decode(_to_b64(b)))
                continue
            except Exception as e:
                _fail("图片 base64 解码失败", e)
        u = item.get("url")
        if u:
            try:
                out.append(_url_to_bytes(u))
            except Exception as e:
                _fail("结果图下载失败 %s" % str(u)[:80], e)
    return out


def _url_to_bytes(url: str, api_key: str = "", timeout: int = 60) -> bytes:
    r = httpx.get(url, headers={"Authorization": "Bearer " + api_key} if api_key else {},
                  timeout=timeout, follow_redirects=True)
    _check_resp(r, "结果图下载")
    return r.content


# ------------------------------ 三个后端 ------------------------------

def _call_openai(base: str, model: str, api_key: str, params: dict,
                 timeout: int, family: str = "generic",
                 notes: Optional[list] = None) -> dict:
    """OpenAI 兼容通道：按模型族只组装该家文档化的字段（参数白名单）。

    任何多余字段都可能被网关判为未知参数 → HTTP 400，所以这里宁可少传。
    响应无论 data[].url 还是 data[].b64_json，_decode_images 都能解出。
    """
    res = str(params.get("resolution") or "1K")
    aspect = str(params.get("aspect") or "auto")
    refs = params.get("refs") or []
    payload = {
        "model": model,
        "prompt": params["prompt"],
        "size": _size_for(family, res, aspect),
        "n": params["count"],
    }

    if family == "gpt":
        # GPT Image 默认就返回 b64_json，官方明确「url 不支持」，
        # 因此绝不能传 response_format（此前传了 b64_json 属多余参数）。
        if params.get("bg") == "transparent":
            payload["background"] = "transparent"
            payload["output_format"] = "png"
        if params.get("originality") is not None:
            payload["input_fidelity"] = "high" if int(params["originality"]) >= 60 else "low"
    elif family == "dalle":
        # DALL·E 3 只支持 /images/generations、n 必须为 1、不支持参考图，
        # 也不支持 /images/edits。response_format 是它合法参数，保留。
        payload["n"] = 1
        payload["response_format"] = "b64_json"
        if refs and notes is not None:
            notes.append("DALL·E 3 不支持参考图，已忽略（仅按画面描述生成）")
    elif family == "seedream":
        # 方舟 Seedream 方式1：size 用 1K/2K/4K，宽高比由 prompt 自然语言
        # 描述（官方要求两种方式不可混用）。参考图字段是 image（可多图）。
        # 不传 response_format —— 官方未把它列为该端点字段，避免未知参数 400。
        if aspect != "auto":
            payload["prompt"] = (str(params["prompt"]).rstrip("，, ")
                                 + "，%s 画幅构图" % _aspect_label(aspect))
        if refs:
            urls = ["data:image/png;base64," + _to_b64(x) for x in refs[:6]]
            payload["image"] = urls if len(urls) > 1 else urls[0]
    else:
        # 百炼 Qwen（兼容模式）/ 通义万相 / 通用 OpenAI 兼容中转。
        # Qwen 的参考图字段是 input_images（数组，data URI），不是 image；
        # image 是 Seedream 专用，用错会静默失效，且它不支持 /images/edits。
        # 不传 response_format：让服务端返回默认格式，两种都能解码。
        if refs:
            urls = ["data:image/png;base64," + _to_b64(x) for x in refs[:6]]
            if family in ("qwen", "wan"):
                payload["input_images"] = urls[:3]
            else:
                payload["image"] = urls if len(urls) > 1 else urls[0]

    label = "生图服务（%s）" % {"gpt": "GPT Image", "dalle": "DALL·E",
                              "seedream": "方舟 Seedream",
                              "qwen": "百炼 Qwen-Image"}.get(family, "OpenAI 兼容")
    r = httpx.post(base.rstrip("/") + "/images/generations",
                   headers={"Authorization": "Bearer " + api_key, "Content-Type": "application/json"},
                   json=payload, timeout=timeout)
    _check_resp(r, label)
    d = r.json()
    _check_body_error(d, label)
    return d


def _call_openai_with_refs(base: str, model: str, api_key: str, params: dict,
                           timeout: int, family: str = "generic",
                           notes: Optional[list] = None) -> dict:
    """只有 GPT Image 带参考图才走 /images/edits（multipart）。

    DALL·E 3 不支持 edits，带参考图时退回 generations 并忽略参考图；
    百炼 Qwen / 方舟走 generations 的 input_images / image 字段。
    """
    refs = params.get("refs") or []
    if not (family == "gpt" and refs):
        return _call_openai(base, model, api_key, params, timeout, family, notes)
    files = []
    # GPT Image edits 支持多张输入图，按顺序对应提示词里的「第N张参考图」。
    # 文件名从 1 开始，和界面上的「图1/图2」编号一致。
    for i, b in enumerate(refs[:10]):
        raw = base64.b64decode(_to_b64(b))
        files.append(("image[]", ("reference_%d.png" % (i + 1), raw, "image/png")))
    data = {
        "model": model, "prompt": params["prompt"], "n": str(params["count"]),
        "size": _size_for("gpt", str(params.get("resolution") or "1K"),
                          str(params.get("aspect") or "auto")),
    }
    if params.get("bg") == "transparent":
        data["background"] = "transparent"
    # 与 generations 一致：GPT 不传 response_format。
    r = httpx.post(base.rstrip("/") + "/images/edits",
                   headers={"Authorization": "Bearer " + api_key},
                   data=data, files=files, timeout=timeout)
    _check_resp(r, "生图服务（GPT 图像编辑）")
    d = r.json()
    _check_body_error(d, "生图服务（GPT 图像编辑）")
    return d


def _call_minimax(base: str, model: str, api_key: str, params: dict, timeout: int,
                  notes: Optional[list] = None) -> dict:
    ref = params.get("refs") or []
    payload = {
        "model": model or "image-01",
        "prompt": params["prompt"],
        "n": params["count"],
        "response_format": "base64",
        "prompt_optimizer": True,
    }
    if params.get("aspect") != "auto":
        payload["aspect_ratio"] = params["aspect"]
    else:
        size = _size_from_params(params["resolution"], "1:1", "minimax")
        w, h = size.split("x")
        payload["width"], payload["height"] = int(w), int(h)
    if ref:
        payload["subject_reference"] = [{"type": "character", "image_file":
                                          "data:image/png;base64," + _to_b64(ref[0])}]
    url = base.rstrip("/") if base.rstrip("/").endswith("/image_generation") else base.rstrip("/") + "/image_generation"
    r = httpx.post(url,
                   headers={"Authorization": "Bearer " + api_key, "Content-Type": "application/json"},
                   json=payload, timeout=timeout)
    _check_resp(r, "MiniMax")
    d = r.json()
    _check_body_error(d, "MiniMax")
    # 业务码（MiniMax 用嵌套 base_resp，不在顶层 error/code）
    br = (d.get("base_resp") or {})
    if br.get("status_code") not in (None, 0):
        raise AIError("PROVIDER_ERROR", "MiniMax 返回错误：%s" % (br.get("status_msg") or br.get("status_code")))
    return d


def _call_tokenhub(base: str, model: str, api_key: str, params: dict, timeout: int,
                   progress_cb: Optional[Callable] = None,
                   notes: Optional[list] = None) -> dict:
    """TokenHub：同步直返 / 异步提交+轮询。两套契约的参数不同，分开组装。"""
    cap = TOKENHUB_MODELS.get(model, DEFAULT_CAPS)
    path = cap.get("path") or "kling-image/generation"
    root = base.rstrip("/") if base.strip() else "https://tokenhub.tencentcloudmaas.com/v1/wand"
    submit_url = "%s/%s" % (root, path)
    payload = {"model": model, "prompt": params["prompt"]}
    res = str(params.get("resolution") or "2K").upper()
    aspect = str(params.get("aspect") or "auto")
    refs = params.get("refs") or []

    if cap.get("async"):
        # 可灵 / 即梦经网关的异步协议：aspect_ratio + resolution + 单张 image
        payload["n"] = params["count"]
        payload["aspect_ratio"] = aspect if aspect != "auto" else "16:9"
        payload["resolution"] = res if res in ("1K", "2K", "4K", "8K") else "2K"
        if refs:
            payload["image"] = "data:image/png;base64," + _to_b64(refs[0])
            if len(refs) > 1 and notes is not None:
                notes.append("TokenHub 异步通道当前只传第一张参考图，@图2 及之后可能不生效")
    else:
        # 混元 hy-image-v3 / 3.5 同步协议：size 必须是 WIDTHxHEIGHT 像素串
        # （宽高 [512,2048]、面积 ≤1024²），参考图字段是 images（数组）。
        # 此前透传 "16:9" 必 400，且用单数 image 会让参考图静默失效。
        payload["size"] = _size_for("generic", res, aspect, kind="tokenhub")
        payload["n"] = params["count"]
        if refs:
            payload["images"] = ["data:image/png;base64," + _to_b64(x) for x in refs[:3]]
            if len(refs) > 3 and notes is not None:
                notes.append("TokenHub 同步通道最多 3 张参考图，已取前 3 张")
    if params.get("originality") is not None and cap.get("originality"):
        payload["image_fidelity"] = round(int(params["originality"]) / 100.0, 2)

    headers = {"Authorization": "Bearer " + api_key, "Content-Type": "application/json"}
    r = httpx.post(submit_url, headers=headers, json=payload, timeout=timeout)
    _check_resp(r, "TokenHub")
    d = r.json()
    _check_body_error(d, "TokenHub")
    if not cap.get("async"):
        return d
    # 异步：拿 task_id 轮询
    tid = (d.get("task_id") or (d.get("data") or {}).get("task_id")
           or d.get("id") or (d.get("output") or {}).get("task_id"))
    if not tid:
        raise AIError("PROVIDER_ERROR", "TokenHub 未返回 task_id：%s" % str(d)[:200])
    if progress_cb:
        progress_cb("提交生成任务", 20)
    deadline = time.time() + 300
    poll = 0
    # TokenHub / 可灵系的查询端点各版本可能是 /{path}/{id} 或 /tasks/{id}，
    # 依次尝试并记录可用路径，避免某一种写法失效导致整批任务失败。
    poll_urls = [
        "%s/%s/%s" % (root, path, tid),
        "%s/tasks/%s" % (root.rstrip("/").rsplit("/", 1)[0], tid),
        "%s/%s/tasks/%s" % (root, path.split("/")[0], tid),
    ]
    seen_bad = set()
    last_net_error = ""
    while time.time() < deadline:
        time.sleep(3)
        poll += 1
        qd = None
        for pu in poll_urls:
            if pu in seen_bad:
                continue
            try:
                qr = httpx.get(pu, headers=headers, timeout=timeout)
            except Exception as e:
                # 仅「网络层」失败才换查询路径；不要在这里吞掉业务错误。
                seen_bad.add(pu)
                last_net_error = str(e)[:120]
                continue
            st = int(getattr(qr, "status_code", 200) or 200)
            if st in (404, 405, 501):
                # 该版本网关没有这条查询路径，换下一条
                seen_bad.add(pu)
                continue
            # 400/401/429/5xx 等是真实失败：直接抛带 message/request_id 的
            # 可读错误。此前一句 except Exception 把它吞掉，最后只报「超时」。
            _check_resp(qr, "TokenHub（查询任务）")
            qd = qr.json()
            _check_body_error(qd, "TokenHub（查询任务）")
            break
        if qd is None:
            if len(seen_bad) >= len(poll_urls):
                raise AIError("PROVIDER_ERROR",
                              "TokenHub 查询任务失败：所有查询端点均不可用（%s），"
                              "请检查网关版本或联系服务商" % (last_net_error or "路径不存在"))
            continue
        state = str((qd.get("task_status") or (qd.get("data") or {}).get("task_status")
                     or qd.get("status") or "")).lower()
        if progress_cb:
            progress_cb("生成中（已等待 %d 秒）" % (poll * 3), min(90, 25 + poll * 2))
        if state in ("succeed", "success", "done", "finished"):
            return qd
        if state in ("failed", "error", "cancelled"):
            raise AIError("PROVIDER_ERROR", "TokenHub 生图失败：%s" % str(qd)[:200])
    raise AIError("PROVIDER_ERROR", "TokenHub 生图超时（5 分钟），请稍后重试")


def _kling_payload(params: dict, data_uri: bool = False) -> dict:
    """构造官方创建请求体。

    refer_image.url 官方要求「URL 或 Base64 编码」，且 base64 **不能带**
    data:image/png;base64, 前缀（官方 2.1 文档明文：只需提供 Base64 字符串本身）。
    早期版本这里加了前缀，带参考图时被引擎判为非法 URL → 1201 → HTTP 400；
    纯文生图因不含 refer_image 反而正常，所以问题只在「带参考图」时暴露。
    data_uri=True 仅用于 400 后的兼容重试（个别网关版本接受 data URI）。
    """
    contents = [{"type": "prompt", "text": str(params.get("prompt") or "").strip()}]
    refs = params.get("refs") or []
    for i, b in enumerate(refs[:10]):
        raw = _to_b64(b)
        if not raw:
            continue
        contents.append({"type": "refer_image",
                         "url": ("data:image/png;base64," + raw) if data_uri else raw,
                         "id": "ref_%d" % (i + 1)})
    return {"contents": contents, "settings": _kling_settings(params)}


def _call_kling(base: str, model: str, api_key: str, params: dict, timeout: int,
                progress_cb: Optional[Callable] = None,
                ref_summary: str = "") -> dict:
    """可灵官方 Kling Image 4.0：提交任务 → 轮询 /tasks → 取 outputs。

    官方创建接口不是 OpenAI 兼容的 /images/generations，而是
    POST /image-generation/kling-4.0；查询是 GET /tasks?task_ids=<id>。
    """
    root = kling_root(base)
    headers = {"Authorization": "Bearer " + api_key, "Content-Type": "application/json"}
    create_url = root + "/image-generation/kling-4.0"
    refs = [x for x in (params.get("refs") or [])[:10] if _to_b64(x)]

    def _submit(payload):
        return httpx.post(create_url, headers=headers, json=payload, timeout=timeout)

    # 首选纯 Base64（官方标准写法）
    r = _submit(_kling_payload(params, data_uri=False))
    if int(getattr(r, "status_code", 200) or 200) >= 400 and refs:
        first = _resp_error(r, "可灵官方（纯 Base64）")
        msg = _brief_msg(r)
        # 「图片内容/规格」类拒绝（典型：Image pixel is invalid）与编码写法无关，
        # 换 data URI 只会得到同一条错、多一个 request_id。按手册「不要对未知结果
        # 的创建请求自动连发重试」的精神，这里直接短路并给出可执行的排查信息。
        if re.search(r"pixel|image\s*.*invalid|图片|素材|规格|format|resolution|size",
                     msg, re.IGNORECASE):
            raise AIError("PROVIDER_ERROR",
                          "可灵创建任务失败：%s\n"
                          "（拒绝来自参考图内容校验，不是 Base64 编码格式问题；"
                          "官方只认纯 Base64，换 data URI 无效）\n%s\n%s\n%s"
                          % (msg, first.message, _KLING_REF_RULE, ref_summary))
        # 其它 4xx（个别网关版本只收 data URI）才做一次兼容重试
        alt = _submit(_kling_payload(params, data_uri=True))
        if int(getattr(alt, "status_code", 200) or 200) < 400:
            r = alt
        else:
            second = _resp_error(alt, "可灵官方（data URI）")
            raise AIError("PROVIDER_ERROR", "可灵创建任务失败，两种参考图格式均被拒绝：\n"
                          "· %s\n· %s\n%s\n%s"
                          % (first.message, second.message, _KLING_REF_RULE, ref_summary))
    _check_resp(r, "可灵官方")
    d = r.json()
    if d.get("code") not in (None, 0):
        raise AIError("PROVIDER_ERROR", "可灵提交失败：%s（request_id=%s）"
                      % (d.get("message") or d.get("code"), d.get("request_id") or ""))
    task_id = ((d.get("data") or {}).get("id") or d.get("id")
               or (d.get("data") or {}).get("task_id"))
    if not task_id:
        raise AIError("PROVIDER_ERROR", "可灵未返回任务 ID：%s" % str(d)[:200])
    if progress_cb:
        progress_cb("可灵任务已提交，等待生成", 20)

    deadline = time.time() + max(300, timeout)
    poll = 0
    while time.time() < deadline:
        time.sleep(3)
        poll += 1
        qr = httpx.get(root + "/tasks", params={"task_ids": task_id},
                       headers=headers, timeout=timeout)
        _check_resp(qr, "可灵官方（查询任务）")
        qd = qr.json()
        if qd.get("code") not in (None, 0):
            raise AIError("PROVIDER_ERROR", "可灵查询失败：%s" % (qd.get("message") or qd.get("code")))
        arr = qd.get("data") or []
        if isinstance(arr, dict):
            arr = [arr]
        task = None
        for t in arr:
            if str(t.get("id") or t.get("task_id")) == str(task_id):
                task = t
                break
        if task is None and arr:
            task = arr[0]
        state = str((task or {}).get("status") or "").lower()
        if progress_cb:
            progress_cb("可灵生成中（已等待 %d 秒）" % (poll * 3), min(90, 25 + poll * 2))
        if state == "succeeded":
            return task or {}
        if state in ("failed", "error", "cancelled"):
            raise AIError("PROVIDER_ERROR", "可灵生图失败：%s"
                          % ((task or {}).get("message") or state))
    raise AIError("PROVIDER_ERROR", "可灵生图超时（5 分钟），请稍后重试")


# ------------------------------ 统一入口 ------------------------------

def generate(provider: str, model: str, api_key: str, base_url: str,
             params: dict, timeout: int = 120,
             progress_cb: Optional[Callable] = None) -> tuple[list[bytes], list[str], dict]:
    """统一生图入口。返回 (图片字节列表, 降级说明列表, 能力矩阵)。"""
    # 百炼原生异步端点与 OpenAI 兼容协议完全不同：给明确改法，别让它 404。
    check_native_endpoint(base_url)
    c = caps_for(provider, model, base_url)
    fixed, notes = clamp_params(provider, model, params, base_url)
    if not fixed.get("prompt"):
        raise AIError("BAD_REQUEST", "提示词不能为空")

    # 【v6.5】提示词原样透传给模型，不再做 extract_caption() 正则剥离：
    # 那条正则会误伤「按参考图中文案位置 1:1 复刻」这类画面描述，造成排版乱。
    # 要叠加的文案来自前端独立文本框（params["caption"]），主程序用内置字体
    # 后处理叠字，绝不写进提示词让模型自己画中文（避免乱码）。
    # 风格后缀
    style = STYLE_PROMPTS.get(str(fixed.get("style") or "auto"), "")
    if style:
        fixed["prompt"] = fixed["prompt"].strip() + "，" + style

    kind = c.get("kind", "openai")
    refs = fixed.get("refs") or []
    # 参考图统一归一化：必须在数量收敛之后、引用改写之前调用，且保持数量与
    # 顺序不变（@图N / @ref_N 的对应关系、本地布局 regions 都不受影响）。
    # 单张合规图能正常出图、多图却报「Image pixel is invalid」，通常就是
    # 其中混了 WebP / 带透明通道 PNG / 小缩略图 / 超长截图，这里逐张修好。
    if refs:
        refs, norm_notes, ref_summary = normalize_refs(refs)
        fixed["refs"] = refs
        notes.extend(norm_notes)
    else:
        ref_summary = "本次未使用参考图"
    # 参考图引用：把 @图1 / @ref_1 等写法翻译成该后端认识的形式。
    # 越界引用（只传 1 张却写 @图2）不阻断，但要在任务日志里说清楚。
    _, used_refs, ref_notes = parse_ref_mentions(fixed["prompt"], len(refs))
    notes.extend(ref_notes)
    if used_refs and kind == "tokenhub" and len(refs) > 1:
        notes.append("TokenHub 通道当前只传第一张参考图，@图2 及之后的引用可能不生效")
    fixed["prompt"] = _rewrite_ref_mentions(fixed["prompt"], len(refs), kind)

    # 通道内降级说明与结果图下载失败原因都汇总到任务日志，别静默丢掉。
    channel_notes: list[str] = []
    download_errors: list[str] = []
    if kind == "kling":
        data = _call_kling(base_url, model, api_key, fixed, timeout, progress_cb,
                           ref_summary=ref_summary)
    elif kind == "tokenhub":
        data = _call_tokenhub(base_url, model, api_key, fixed, timeout, progress_cb,
                              notes=channel_notes)
    elif kind == "minimax":
        data = _call_minimax(base_url, model, api_key, fixed, timeout,
                             notes=channel_notes)
    else:
        data = _call_openai_with_refs(base_url, model, api_key, fixed, timeout,
                                      family=_oai_family(model), notes=channel_notes)
    imgs = _decode_images(data, kind, api_key, errors=download_errors)
    if not imgs:
        if download_errors:
            raise AIError("PROVIDER_ERROR", "生图结果获取失败：%s"
                          % "；".join(download_errors[:2]))
        raise AIError("PROVIDER_ERROR", "生图服务未返回图片数据，请检查模型 ID 与参数")
    notes.extend(channel_notes)
    return imgs, notes, capability_payload(provider, model, base_url)
