# 光影工坊 · AI 生图功能实施方案 v1

日期：2026-12-01　状态：待用户确认　目标版本：v1.0.6（测试通过后）

## 一、需求（用户 2026-12-01 给定）

在「图片处理」模块、`Live 图提取`面板之后新增 `AI 生图`面板，支持：

| # | 能力 | 说明 |
|---|---|---|
| 1 | AI 模型选择 | 下拉列出已注册且具 `image` 能力的模型；游客禁用 |
| 2 | 提示词 | 纯提示词生图 + 提示词/多张参考图生图；可从 AI 提示词模板调用；原创度滑块可调 |
| 3 | 分辨率 | 1K（默认）/2K/4K/8K；模型不支持时明确提示并禁选/回退 |
| 4 | 比例 | 智能（默认）/1:1/3:4/16:9/4:3/9:16/2:3/3:2/21:9 |
| 5 | 字体文案 | 调用应用内置字体库为图加文案，字库显示逻辑与现有一致 |
| 6 | 背景 | 自动（默认）/透明（模型不支持要提示） |
| 7 | 数量 | 1 张（默认），可自由调整（受模型上限约束） |
| 8 | 风格 | 智能（默认）+ 内置 5 种 |

支持的服务商：GPT、豆包、阿里百炼、混元、即梦、可灵（官方版）、MiniMax 等。

## 二、调研结论（决定架构的关键事实）

### 2.1 现成可复用（省掉大半工作量）
- AI 网关 `backend/api/ai.py` 已有完整生图链路：`OpenAIBackend.generate_image()`（`:230`）、`AIService.generate_image()`（`:913`）、`POST /api/ai/image`（`:1183`）、`resolve()` 密钥解析（`:626`）、`fallback_model_id()`（`:1000`）、用量记录 `_record()`。**前端从未调用**。
- provider `caps` 已含 `image`：openai/hunyuan/zhipu/dashscope/custom（`:41-60`）。
- 任务系统：提交端点 `create_image_task()`（`main.py:1544`）、后台执行 `_run_job()`（`:1832`）、进度持久化 `TaskManager`（`taskmgr.py`）；产物写到 `space/<uid>/.../OutPut_Image/<uid>/<时间戳_任务id>/`，**天然就在「我的空间」输出目录**，无需单独落库。
- 空间选择器 `spaceSel` + `data-space-cat`（`index.html:3768-3882`）、字体 `/api/fonts`、提示词模板条 `data-ptpl-*`、AI 功能开关，均可直接接。
- 当前配置中**没有任何 image 能力模型**（`config/config.json` 只有 tts/text 4 个），需用户在「AI 大模型」自行添加生图模型。

### 2.2 七家协议差异（核心难点）
调研 2026 年最新官方文档后，各家的生图接口分三类：

**A 类 · OpenAI Images 协议直连**（可直接复用 `OpenAIBackend.generate_image`，扩展参数即可）
| 服务商 | 端点 | 可用模型 | 尺寸/数量/背景 | 参考图 |
|---|---|---|---|---|
| GPT | `https://api.openai.com/v1/images/generations` | gpt-image-2 / 1.5 / 1-mini | size 1024/1536 档；n≤10；`background=transparent`（png）| 走 `/images/edits` |
| 豆包（火山方舟）| `https://ark.cn-beijing.volces.com/api/v3/images/generations` | doubao-seedream-5-0-pro / flash / lite | `size=2K/4K`；`n`；`response_format=url/b64_json` | `image` 字段，支持多图 |
| 阿里百炼 | `https://{WorkspaceId}.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/images/generations` | qwen-image-3.0(-pro)/2.1 | size 比例或像素；n≤6；qwen-image-3.0 支持 b64_json | `image` 字段（URL/Base64）|
| MiniMax | `https://api.minimax.io/v1/image_generation`（原生，非标准） | image-01 / image-01-live | `aspect_ratio`/`width`×`height`；n≤9；`response_format=base64` | `subject_reference`（仅单图）|

**B 类 · 腾讯云 TokenHub 统一网关（推荐接入方式，一个 key 打通三家）**
- 端点：`https://tokenhub.tencentcloudmaas.com/v1/wand/{model}/generation`（异步提交→轮询）
- 可覆盖：混元 `hy-image-v3`/`v3.5`、可灵 `kling-image-v3`/`v4`（v4 支持 8K）、即梦 Seedream `seedream-image-v5.x`、Vidu 等
- 鉴权：`Authorization: Bearer <API_KEY>`；异步 `task_id` + 轮询

**C 类 · 官方原生签名（本次不直接接，改用 B 类覆盖）**
- 可灵官方 `api-beijing.klingai.com`：AK/SK → JWT HS256 签名 + 异步轮询
- 即梦官方 `docs.volcengine.com/docs/85621`：AK/SK 签名
- 这两家在 TokenHub 都有等价模型，走 B 类即可满足"支持可灵/即梦"需求，且只需一套 key 机制。**若用户坚持要接官方原生 AK/SK，作为后续增强。**

### 2.3 能力矩阵的关键结论
- **8K 只有可灵 v4（经 TokenHub）支持**；其它模型最高 4K（豆包 Seedream、qwen-image）或 2K。→ 分辨率必须按模型能力协商。
- **透明背景**：仅 GPT-image 系列原生支持（`background=transparent`）；其它模型不支持 → 必须提示。
- **多张参考图**：豆包 Seedream（≤10 张）、qwen-image（URL/Base64）、可灵 v4（多图）支持；GPT 走 edits 端点、MiniMax 仅单图。
- **原创度**：各家的"相似度/保真度"字段语义和取值范围都不同（gpt `input_fidelity`、可灵 `image_fidelity`、MiniMax `prompt_optimizer` 反向）。→ 需要一个统一 0-100 滑块，按模型映射到对应参数；不支持的模型提示"该模型不支持原创度调节"并禁用。

## 三、架构设计

### 3.1 新增统一生图适配层 `backend/services/image_gen.py`（核心）
按 provider + 模型能力表，把 8 项统一参数翻译成各家请求体：

```
gen_image(provider, model, api_key, params) -> list[bytes]
  params = {prompt, refs:[dataURL/bytes], resolution, aspect, bg, count, originality,
            style, font_text, font_name, font_size, font_color}
```
- `CAPS` 能力表：每个 provider/模型族声明 `max_resolution`、`aspects`、`transparent`、`multi_ref`、`originality`、`max_count`。
- 三个 backend 适配器：
  1. `OpenAICompatBackend`：覆盖 GPT / 方舟豆包 / 百炼 / 自定义（路径统一 `/images/generations`，差异用 `extra_body` 参数映射）
  2. `MiniMaxBackend`：原生 `/image_generation`，`aspect_ratio`+`n`+`base64`
  3. `TokenHubBackend`：异步提交 + `task_id` 轮询（覆盖混元/可灵/即梦），含 1-2 分钟轮询的进度回报
- 字体文案：生成图返回后，复用 `backend/services/image.py:353-448` 的文字渲染能力，用字体库里的字体叠加文字（**后处理加字，不依赖模型文字渲染**，保证中文字准确）。
- 不支持的能力：返回结构化 `unsupported` 列表，前端据此禁用选项 + 悬浮说明，不静默失败。

### 3.2 后端接口（新增，`main.py`）
- `POST /api/tasks/ai-image`：提交生图任务（FormData：prompt/model_id/config JSON/参考图文件或 server_paths）
- `GET /api/ai-gen/caps?model_id=`：返回该模型的能力矩阵（支持的最大分辨率、比例、透明、参考图数、原创度、数量上限）→ 前端据此灰掉不支持项
- 后台执行复用 `_run_job()` 骨架：`mgr.register(kind="image")` → semaphore → executor 内调 `image_gen.gen_image()` → 每张图写 `target` 目录 → `mgr.progress(outputs=[...])`。失败可重试沿用现有 retry。

### 3.3 前端（`index.html`）
- 新面板 `#panel-ai-image` 紧跟 Live 面板；新工具按钮 `data-tool="ai-image"`（图标 🎨），不放进 `IMAGE_TOOLS`（自带提交按钮）。
- `spaceSel` 增 `aigen` key；参考图选择器 `data-space-cat="aigen" data-space-kinds="image"`，本地上传 + 从空间添加。
- 8 项参数 UI：
  1. 模型下拉：新增 `fetch('/api/ai/models?capability=image')` 填充 `ag_model`（`populateAiModelSelectors` 扩展）
  2. 提示词 textarea + 提示词模板条（`data-ptpl-target="ag_prompt" data-ptpl-scopes="image_gen"`，`prompt_templates.py` 的 SCOPES 加 `image_gen`）；原创度滑块 `ag_originality` 0-100
  3. 分辨率 `ag_res`（1K/2K/4K/8K，按 caps 禁用）
  4. 比例 `ag_aspect`（智能+8 种，按 caps 禁用）
  5. 字体文案：开关 `ag_text_on` + 文案输入 + 字体下拉（复用 `fillFontOptions` 逻辑）+ 字号/颜色
  6. 背景 `ag_bg`（自动/透明，不支持则禁用）
  7. 数量 `ag_count`（1-9，受 caps 上限）
  8. 风格 `ag_style`（智能 + 5 种：写实摄影 / 电影质感 / 国风水墨 / 3D 卡通 / 极简扁平）—— 映射为提示词后缀（`风格智能`=不加后缀）
- 生成中：按钮禁用 + 任务卡片走 status/progress（复用轮询）；结果在面板内缩略图预览，点击预览大图，可直接下载或在本应用继续加工。
- AI 功能开关：新增 `ai.features.image_gen`（`config.py` 默认值 + UI 复选框 + 前端 `needAiFeature('image_gen')` 门禁）；后端提交端点也校验开关。

### 3.4 提示词模板 scope 扩展
`prompt_templates.py:37-44` 的 `SCOPES` 增加 `image_gen`，`SCOPE_LABELS["image_gen"]="AI 生图提示词"`；存量无标签模板仍通用可见。

## 四、实施顺序（分阶段，便于测试与回滚）
1. **P0 后端适配层**：`image_gen.py` 能力表 + 三个 backend + 字体叠加；单元测参数映射。
2. **P1 后端接口**：caps 查询 + 任务提交/执行，接入 semaphore 与空间落盘。
3. **P2 前端面板**：8 项参数 + 模型下拉 + 模板条 + 空间选择器 + 结果预览。
4. **P3 集成测试**：用用户已有密钥做端到端（GPT/百炼/豆包至少通一家）；无密钥时用桩 backend 验证全链路。
5. **P4 交付**：手动补丁供本地测试；测试通过后升 v1.0.6 出累积补丁（经用户确认再推送）。

## 五、风险与对策
- **协议随时变**：所有 provider 的端点、模型 ID、参数都集中在 `image_gen.py` 能力表，便于快速改；不散落到前端。
- **8K/透明/多参考图只有部分模型支持**：caps 驱动 UI 禁用 + 明确提示，不让用户点了才报错。
- **长耗时**：异步任务 + 轮询，进度回报；TokenHub 1-2 分钟的轮询要显示"排队中/生成中"。
- **密钥安全**：沿用现有 `resolve()`，密钥只在后端、不回前端；生成图落到会话用户自己的空间目录。
- **中文字**：不依赖模型渲染中文，统一用内置字体后处理叠加，确保准确。

## 六、需用户确认的两点
1. **可灵/即梦走 TokenHub 还是官方 AK/SK？** 方案默认走 TokenHub（一套 key 打通，多数能力齐全）；如果要官方原生签名，需额外提供 AK/SK 两字段的密钥管理，工作量增加。
2. **5 种内置风格**采用第三节的"写实摄影 / 电影质感 / 国风水墨 / 3D 卡通 / 极简扁平"，如需调整请指定。
