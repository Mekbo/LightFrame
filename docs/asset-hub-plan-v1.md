# 技能与脚本资产库统一方案 v1

> 状态：方案待审阅，暂不实开发。未建仓库、未写代码、未提交 git、未动线上资产。
> 定案（2026-11-19）：一个 GitHub 私有仓库作唯一真源，双消费端，分阶段落地。本文只定结构与规则，确认决策点后再实做。

## 0. 先把三个词分开

把 Skill 导入应用，字面不成立。WorkBuddy 技能是 SKILL.md 加脚本加 references 的能力包，只有放进用户级 skills 目录才会被 AI 加载；光影工坊是独立的 FastAPI 应用，没有 Skill 解释器。能进应用的是技能与脚本产出的资产数据，即模板、提示词、文案库、GEO 信源配置。两条路共用一个仓库，但消费方式、权限、代码改动完全不同。

| 名称 | 谁加载 | 放哪里 | 能否进应用运行时 |
|---|---|---|---|
| WorkBuddy 技能 | AI 助手 | 用户级 skills 目录 | 不能 |
| 运维脚本 py | 开发者或 AI 执行 | 仓库 scripts 目录 | 可入库，但不在应用里执行 |
| 应用资产 | 光影工坊 | 模板中心 / 我的空间 | 能，这是路径 B 的导入对象 |

## 1. 现有资产盘点（实核对）

可迁移脚本 9 个：_push_via_api.py（Git Data API 推 main）、_release_via_api.py（draft Release 加附件）、_replace_release_asset.py（替换附件带回滚）、_rebuild_base_v1.0.py（复用 payload 重打基准包）、_make_restart_fix.py（手动补丁）、make_patch.py（累积增量包加 manifest 加 SHA256SUMS）、build.py 与两个 verify 脚本。

文档 4 份：项目复盘经验 v1、开发经验、增量补丁包使用说明、权限与 AI 架构设计 v1。已装用户级 Skill 有 aipdd 系列、agent-team-orchestration 等，含 SKILL.md 才算完整包。

可复用现成机制：已设计的私有 MCP 中间层（持 Token、授权、代理下载）、乐享知识库与灵感库及 AI 智能中枢 RAG 问答、光影工坊增量更新引擎（app_update.py 与 app_updater.py，manifest 加 SHA256SUMS 加 min_base 加路径白名单加备份回滚）。

## 2. 目标架构：一个真源，双消费端

GitHub 私有仓库作唯一真源，含 skills、scripts、assets、docs、manifest.json，向下两条链路。

路径 A 是 WorkBuddy 侧：clone 或增量同步到本地 skills 目录或资料库。配置级，先做，不动应用代码。

路径 B 是光影工坊应用侧：服务端代拉，写入模板中心与我的空间。功能开发，分阶段，改前后端。

三条红线：一，仓库只有资产和数据，没有密钥，PAT 只在本地 secrets.env 或中间层；二，脚本只在开发者本机或 WorkBuddy 侧执行，应用运行时绝不执行仓库中任意脚本；三，应用侧拉取由服务端代理，token 不出现在前端，也不出现在返回浏览器的任何数据里。

## 3. 目录结构建议

    lf-assets                    新独立私有仓库，与 Mekbo/LightFrame 分开
      README.md CHANGELOG.md .gitignore secrets.env.example
      manifest.json              version / files 清单 / sha256 / min_app / updated_at
      skills/name                SKILL.md 加 scripts 加 references
      scripts                    github patch build verify 四类，从 9 个脚本提炼去硬编码
      assets                     templates prompts geo-sources schemas
      docs                       复盘 / SOP / 发版纪律
      tools                      sync_skills.py publish_assets.py check_integrity.py

manifest.json 最小字段：version、updated_at、min_app、files 清单，其中每条含 path、sha256、type。min_app 沿用本项目 min_base 思路：资产包要求的最低应用版本高于当前版本时拒绝导入，避免老客户端读到不认识的新字段。

## 4. 鉴权与网络规则（均来自本项目实踩过的坑）

| 坑 | 规则 |
|---|---|
| PAT 泄露 | secrets.env 进 gitignore，仓库只提交 example；一机一 token，可单独撤销 |
| 公司网络 git over HTTPS 常 502 或 TLS 握手失败 | 统一走 GitHub REST API 与 Git Data API 与 raw，脚本带证书三级回退 default、system_ca、compat_no_verify，只对证书错误降级 |
| 中文路径与附件名 | API 路径用 urllib.parse.quote；附件一律 ASCII 名，中文名会让 URL 请求行 UnicodeEncodeError |
| 附件上传域名 | 必须 uploads.github.com，用 api.github.com 会 Not Found |
| 浏览器与 Python 两套证书库 | 服务端代拉直接复用 app_update.py 已有回退逻辑 |
| releases/latest 按发布时间取最新 | 资产版本不靠 Release 排序，以 manifest.json 的 version 为准 |
| token 出现在前端 | 禁止。服务端带 token 拉取，浏览器只拿资产内容 |

## 5. 路径 A：WorkBuddy 侧复用（阶段 1，配置级）

本地同步：sync_skills.py 从私有仓库拉取，走 API 而非 git clone，按 manifest.json 只取变动文件；幂等写入用户级 skills 目录，已存在且内容不同则先备份到 _backup 时间戳目录再覆盖并打印差异清单；只同步含 SKILL.md 的目录；逐文件校验 SHA256，失败即整体回滚，不留半套。

跨设备与在线检索：换电脑装好 token 后跑一次 sync_skills.py 即完成。在线让 AI 直接用，把 docs 与 skills 说明同步进资料库、乐享知识库、灵感库，走 AI 智能中枢 RAG 问答。对外分发复用私有 MCP 中间层（持 Token、授权、代理下载），不新造鉴权。

验收清单：干净机器一次同步后 AI 能列出并调用新技能；换一条网络同步仍成功，验证证书回退；人为改坏一个文件 SHA256，同步被拒绝且目录保持原状；二次执行无变更、无重复目录。

工作量：半天到 1 天。不动光影工坊一行代码。

## 6. 路径 B：光影工坊应用在线导入（阶段 2-3，功能开发）

必须遵守四条既有架构约定：一，模板中心单一数据源，导入模板存同一份文件，点选不等于复制；二，身份只认服务端会话，归属只认不可变 owner_id，payload 里的 owner 与 shared 一律不信任；三，只认回环为本地，非回环一律在线模式，素材须来自我的空间；四，只加载自己创建的加别人显式共享的模型，管理员与普通用户完全对称。

复用现有更新引擎不重写：app_update.py 负责远端版本检查、证书回退、重试；app_updater.py 负责 manifest 解析、SHA256 校验、路径白名单、备份回滚。资产包沿用整文件覆盖加逐文件哈希加回滚模型，只把白名单从 backend 与 static 扩到 assets。

新增模块：后端 /api/assets/remote 与 /api/assets/import，服务端代拉 manifest 与资产，校验 min_app、逐文件 SHA256、类型白名单；资产落库写进模板中心同一份文件并绑定 owner_id；前端在线资产入口含列表、预览、选择导入、结果；安全层做类型与字段校验，只接受 schemas 定义过的数据类资产；运维 publish_assets.py。

安全红线：应用只导入数据类资产，绝不执行仓库里的 py 脚本；导入内容按 schemas 做字段白名单校验，未知字段丢弃防注入；单次导入有文件大小与数量上限，逐文件校验，失败整体回滚；token 只在服务端环境变量，不写配置、不进日志、不返回前端。

验收清单：在线用户能拉到资产并导入，本地用户不受影响；导入模板在模板中心只有一份且各处同步生效；A 账号导入的资产 B 账号默认不可见、显式共享后可见；拔网或证书异常时走三级回退；导入中断或校验失败后模板中心字节级还原。

## 7. 分阶段实施

| 阶段 | 内容 | 产出 | 前置 |
|---|---|---|---|
| 0 本次 | 方案与目录规范定稿 | 本文档 | 确认决策点 |
| 1 | 建独立私有仓库，迁 9 脚本加 4 文档加已有 Skill，写三个 tools 脚本与 manifest.json | 可用仓库加本地同步跑通 | 提供仅该仓库权限的 PAT |
| 2 | 路径 A 全链路验证，干净机器、跨网络、幂等、回滚 | 验收记录 | 阶段 1 |
| 3 | 路径 B 后端，代拉、校验、白名单、落模板中心 | 可灰度接口 | 阶段 2 |
| 4 | 路径 B 前端入口加权限矩阵加端到端测试 | 完整功能 | 阶段 3 |
| 5 | 定发版 SOP、审计与撤销流程 | 规范文档 | 阶段 4 |

阶段 1-2 与现有 v1.0.0 基准包与 v1.0.1 补丁完全解耦，不影响现有用户与更新链路。

## 8. 工作量与风险

路径 A 半天到 1 天，配置级，风险低。
路径 B 数天，前端加后端加测试，属真实功能开发。
主要风险：PAT 泄露、公司网络 git 不稳定、误把脚本放进应用运行时、资产版本与客户端版本串位。
规避：secrets.env 不入库、统一走 API 加证书回退、应用设只数据类资产闸门、min_app 加逐文件 SHA256 加备份回滚。

## 9. 待确认的 5 个决策点

1. **仓库名与可见性**：建议新建独立私有仓库（如 lf-assets），与 Mekbo/LightFrame 分开，权限独立。是否确认？
2. **在线分发是否直接复用已有的私有 MCP 中间层**：复用则阶段 1 只需对接，不新造鉴权服务。
3. **路径 B 首批导入哪类资产**：建议先只做模板一类，跑通单一数据源后再扩提示词 / 文案库 / GEO 信源。
4. **路径 B 是否要求登录**：按约定 2，导入必须绑定会话 owner_id；是否允许管理员发布全员可见的官方资产？
5. **是否沿用现有发版纪律**：路径 B 上线时升版本号 + 累积增量包（不重打 100MB 基准包），确认？

---

本方案未建仓库、未写代码、未产生任何线上变更。确认决策点后再进入阶段 1。
