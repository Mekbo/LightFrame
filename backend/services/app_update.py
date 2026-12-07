"""应用版本、功能更新日志与版本状态检查。

设计要点：
- 版本真值只有一处：APP_VERSION；更新检查周期真值只有一处：全局配置
  update_check_cycle（week / month / off，默认 week），任何登录用户都可改。
- 远端版本来源：GitHub Releases latest → 仓库根目录 VERSION 文件（回退）。
  两者都拿不到时只标记「暂未获取到发布信息」，绝不伪造「有更新」。
- 检查结果缓存于 config/update_status.json，按周期到期才联网，避免每次开页都请求；
  用户点「立即检查更新」时 force=True 可绕过周期手动刷新。
- 全程只用标准库 urllib；联网失败不影响界面，保留上次检查结果。
- 公司/局域网常部署 HTTPS 中间人代理：浏览器装了企业根证书，Python 自带证书库不认，
  会报 CERTIFICATE_VERIFY_FAILED。_request() 按「标准库 → 系统 CA → 兼容模式」逐级回退，
  仅证书类错误才回退；该请求是只读公开版本信息、不发送任何凭据，兼容模式风险可控。
- _urlopen_with_cert_fallback() 抽出公共请求逻辑，供版本信息（文本）与增量补丁包
  （二进制）共用同一套证书兼容策略。
- 家庭宽带访问 GitHub 属跨境链路，存在「间歇性抖动」（连接被重置 / 偶发超时）：
  _request() 在证书分级之外再叠加网络重试，并对最终异常保留原始类型与信息，
  避免只报笼统的「网络不可达」而无法定位。
"""
from __future__ import annotations

import json
import re
import ssl
import threading
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta

from ..core.config import CONFIG_DIR, load_config, save_config

APP_NAME = "光影工坊"
APP_VERSION = "1.2.2"
RELEASE_DATE = "2026-12-07"
REPO_URL = "https://github.com/Mekbo/LightFrame.git"
REPO_WEB = "https://github.com/Mekbo/LightFrame"
REPO_API = "https://api.github.com/repos/Mekbo/LightFrame/releases/latest"
VERSION_RAW = "https://raw.githubusercontent.com/Mekbo/LightFrame/main/VERSION"

CYCLES = {"week": 7, "month": 30, "off": 0}
CYCLE_LABELS = {
    "week": "每 1 周检查一次",
    "month": "每 1 个月检查一次",
    "off": "不检查",
}
DEFAULT_CYCLE = "week"
STATUS_PATH = CONFIG_DIR / "update_status.json"
_TIMEOUT = 8.0          # 单次请求超时；配合重试覆盖跨境链路抖动
_NET_RETRIES = 3         # 网络类错误（超时/连接重置）重试次数，证书错误不走这里
_NET_BACKOFF = 0.6       # 重试间隔基数（秒），逐次递增
_lock = threading.Lock()
_LAST_SSL_MODE = "default"   # 最近一次成功的证书策略，供状态接口展示诊断
# 构建标记：一旦错误信息里出现它，即证明本版本代码已被加载（用于排查"替换后未重启"）
BUILD_TAG = "v1.2.2-space-usage-20261207"

# 本地功能更新日志（随版本发布维护；远端 Release 说明另行展示）
CHANGELOG = [
    {
        "version": "1.2.2",
        "date": "2026-12-07",
        "title": "此次进行体验升级：空间用量实时统计",
        "items": [
            "空间用量实时感知：直接把文件拷贝进我的空间目录也会计入用量，刷新页面按当前目录重新核算，不再只认应用内上传",
            "计算开销优化：新增目录指纹快检，目录未变化时不逐文件扫描；连续刷新 3 秒内复用检查结果，全量核算只在目录确实变化时执行一次",
            "后台自动兜底：每日低峰核算空间用量，同名文件改写等少数场景也能在下一轮对齐；备份恢复后按新机目录重算，不沿用旧设备快照",
            "并发保护：用量核算移到锁外执行，核算期间上传的新增文件不会被旧结果覆盖",
        ],
    },
    {
        "version": "1.2.1",
        "date": "2026-12-07",
        "title": "此次功能更新：跨机备份恢复与密钥导入迁移",
        "items": [
            "跨机恢复身份迁移：备份记录账号身份提示，恢复时按用户名把任务、模板、AI 模型、个人空间与工程快照的旧归属迁移到当前账号；同名账号沿用当前 ID 与密码，目标缺失的账号在恢复成功后自动补建",
            "模型密钥导入增强：导出的密钥文件附带模型定义与身份提示，导入时按当前账号重建个人密钥分区并同步模型，共享密钥池保持不变；旧格式密钥文件按单桶规则兼容",
            "备份范围补齐：完整备份新增通知历史与失败重试快照，恢复时同步迁移其账号归属",
            "同机恢复保持字节级还原，目标已有同名数据不覆盖；恢复预检新增账号映射清单与补建提示，避免导入成功却不可见",
        ],
    },
    {
        "version": "1.2.0",
        "date": "2026-12-04",
        "title": "此次功能更新：更新步骤条 / 安装进度与重启恢复",
        "items": [
            "安装进度可视化：系统更新页新增七个步骤的时间线（检查版本、下载补丁、校验补丁、覆盖文件、等待重启、重启生效、完成），每步显示状态与时间戳；阶段一闪而过也会保留已完成记录，下载实时显示字节进度与来源，覆盖文件显示已处理数量",
            "更新检查竞态修复：点「立即检查更新」后改为串行刷新版本与安装状态，发现新版本当下即可看到「安装更新」按钮，无需再刷新浏览器；点击安装后无条件启动轮询，下载与覆盖阶段每秒刷新一次，全程可见进度",
            "重启恢复更可靠：新增只读重启状态接口，只有确认本次断连由更新重启引起且版本已生效才自动刷新页面，普通网络波动不再误报更新成功；自动重启路径也能被轮询发现并恢复",
            "排障信息增强：安装状态记录阶段历史、下载尝试明细与文件进度，便于定位跨境链路抖动或慢速下载导致的更新停滞",
        ],
    },
    {
        "version": "1.1.1",
        "date": "2026-12-04",
        "title": "此次功能更新：引导式操作说明 / 页面清爽度优化",
        "items": [
            "引导式操作说明：图片处理、文案生产、视频创作、模板中心与全局设置里的固定说明文字收进「?」图标，鼠标指向或键盘聚焦时弹出详情浮层，文案可选中复制，鼠标移开自动收起",
            "浮层智能定位：浮层挂到页面顶层并按视口剩余空间自动选择弹出方向（下/上/右/左），靠边时自动翻转并夹紧在可视区域内，不再被面板卡片遮挡",
            "状态提示保护：通知记录、选题与脚本数量、webhook 结果等运行时数据保持原样显示，不会被误收进浮层；通知历史统一由「任务管理 → 通知消息」管理，全局设置页不再重复展示",
        ],
    },
    {
        "version": "1.1.0",
        "date": "2026-12-04",
        "title": "此次功能更新：通知管理 / 批量套模板 / 自动清理 / 模型测试连接",
        "items": [
            "通知消息独立管理：入口位于任务管理「已完成」后，支持分页、单条删除、批量删除、清空与失败重发；修复单条删除按钮参数转义失效，并修复普通用户日志下标错位可能误操作他人记录的问题",
            "任务管理体验：新增关键词搜索、状态与日期组合筛选、批量加星/取消星、批量工程包导出、失败详情/复制诊断/原参数重试；修复窄窗口工具栏右侧「显示方式」溢出的问题",
            "备份恢复预检与存储健康：恢复前只读检查清单、覆盖冲突、路径重映射和分组大小，确认前零写入；确认时复用暂存文件，避免大包二次上传；新增目录占用、回收站/暂存占用与孤儿产物扫描",
            "每日自动清理：管理员可配置开关、执行时间、启动补跑与保留天数，默认关闭、每天最多一次；统一清理任务回收站、备份回收站与恢复暂存；修复产物目录缺失时任务记录无法清理的问题，时间未知或删除失败的条目保守保留",
            "批量套模板：图片与视频均支持多素材一次提交，每个素材生成独立任务并复用现有 FIFO 队列；共享当前文字/样式配置，视频每任务强制一条成品，失败素材保留并可单独重试",
            "模型连通性自检：个人与管理员模型表单均支持测试连接；修复旧自检把 401/500/非法 JSON 判为成功的假成功问题；草稿测试不保存、不回显密钥，图片原生协议只做非计费探测并明确标注未验证状态",
            "应用内通知中心：顶部铃铛显示未读数量，可查看浏览器通知与 webhook 历史、跳转任务、失败重发；通知按账号隔离，删除时同步清理本地已读标记",
            "数据迁移与维护：旧任务字段由 schema_version 与统一默认值集中补齐；维护线程计入忙闲探针，清理期间不会被更新守护自动重启",
            "页面资源外置：CSS 与 JavaScript 拆分为独立静态文件，index.html 体积约减少 73%，支持并行加载与缓存；资源统一使用 /static/ 绝对路径，修复升级后页面裸奔、功能失效问题",
            "工程与发版维护：新增一键全量检查、通用参数化发版脚本与模型能力源一致性自检；打包脚本改为完整复制 static 目录，避免漏带新增静态资源",
        ],
    },
    {
        "version": "1.0.9",
        "date": "2026-12-02",
        "title": "此次功能更新：工程包 / 星标 / 备份恢复 / 模板反查问题修复",
        "items": [
            "修复工程包导入后显示「恢复成品 0 个」的问题：成品实体现在随包导出并完整写回，导入后成品数量、预览与下载都正常；工程包不再携带原机器的绝对路径，换机器导入可直接用",
            "修复加星标提示成功、刷新后却丢失的问题：服务端返回真实星标状态，界面确认成功后才更新，操作失败会明确提示",
            "完整备份恢复增加路径重映射：换机器恢复后任务产物路径自动指向新机器的安装目录，同机恢复内容完全不变；二进制素材与成品原样保留",
            "修复工程包导入后在「全部模板」里查不到所用模板的问题：模板 id 与名称随工程包一起保存，图片与视频任务导入后都能按模板反查，模板名也随包显示",
        ],
    },
    {
        "version": "1.0.8",
        "date": "2026-12-02",
        "title": "此次功能更新：工程包 / 成品库 / 一键备份恢复 / 任务通知",
        "items": [
            "工程包导出与导入：把一个成品的素材、模板、脚本、配音与成品一起打包成实体 zip，换机器后一键导入继续用；逐文件校验，损坏或路径越界的包会被拒绝",
            "成品库：任务可星标收藏、按所用模板反查；删除先进回收站，支持恢复、按保留天数清理、分页，以及批量恢复 / 彻底删除",
            "一键备份与恢复：后台生成完整备份，页面显示进度、完成后通知并可手动下载；备份文件可删除到回收站再恢复，文件列表支持分页；恢复后可点「重启系统」使内容生效",
            "任务完成通知：支持浏览器通知与自定义 webhook（HMAC 签名），通知记录可查；模型密钥 secrets.json 可单独导出 / 导入，迁移更省事",
            "修复任务卡片与回收站里长名称撑破卡片、压到相邻卡片的问题：超长自动省略，鼠标悬停可看完整名称",
        ],
    },
    {
        "version": "1.0.7",
        "date": "2026-12-02",
        "title": "此次功能更新：文字对齐方向与多区域模板编辑修复",
        "items": [
            "修复图片模板与视频模板（字幕 / 标题）文字对齐方向反向的问题：选「左对齐」文字现在贴框左侧、「右对齐」贴框右侧，单行与多行逐行一致；文字框贴近画面边缘时自动收进画面内，不再被裁掉半截",
            "修复模板中心多区域图片模板再次编辑时区域 1 设置被其它区域覆盖、文案被清空的问题：多行文案模板重新打开后各处样式与文案原样保留，区域间来回切换不再串数据",
        ],
    },
    {
        "version": "1.0.6",
        "date": "2026-12-02",
        "title": "此次功能更新：AI 生图与图片文字布局",
        "items": [
            "图片处理新增「AI 生图」（Live 图提取之后）：提示词配参考图即可出图，支持 1K/2K/4K/8K、画面比例、透明背景、生成数量，以及写实摄影 / 电影质感 / 国风水墨 / 3D 卡通 / 极简扁平 5 种风格",
            "兼容 GPT Image、DALL·E 3、豆包 Seedream、阿里百炼 Qwen-Image、混元、可灵官方、MiniMax、即梦等模型，可灵 / 即梦可走 TokenHub；各通道参数按官方契约自动适配，切换模型不用改配置",
            "参考图支持多张上传与 @图1 / @图2 引用，自动归一化（去透明、短边放大到 ≥500px、比例校正、转合规 PNG），微信另存的 WebP、小缩略图、超长截图也能直接用",
            "生成走后台任务，卡片显示排队 / 进度 / 完成，不阻塞界面；失败时直接显示服务商原始原因（业务码 / message / request_id），不再只报笼统的 HTTP 400",
            "模板中心图片模板支持多区域文字布局：一张图上框选多处位置、逐处填文案设样式，出图后按相对位置 1:1 复刻；批量加文案与视频封面批量制作同样可调用",
            "AI 生图新增独立「添加文案」文本框，文案不再从提示词识别，避免框选位置后排版乱；多个位置用 | 分段按顺序对位，空段沿用模板预设、多余段自动忽略",
        ],
    },
    {
        "version": "1.0.5",
        "date": "2026-11-27",
        "title": "此次进行体验升级：成品质检 / 合成预设 / 失败重试 / 字幕微调",
        "items": [
            "成品质检：视频合成完成后自动扫描黑屏片段与时长异常，任务卡片显示「画质正常 / 质检提醒」标记，有问题一眼可见，不用逐个打开成品检查",
            "合成预设：视频创作第⑨步可把当前一套参数存为预设并命名，下次一键套用，常用配置不再反复手填；预设按账号隔离，不保存素材与字幕样式等敏感对象",
            "失败任务重启后原样重试：任务失败时的完整上下文持久化到磁盘，重启应用后仍可「原样重试」，沿用原素材与配置重跑，不再因内存丢失而从头手填",
            "字幕时间轴微调：成品预览新增「字幕微调」，逐句可视化调整出现时间，保存后只重烧字幕，画面与配音原样保留；重烧改为后台任务，任务卡片显示排队/进度/完成，与剪辑新视频一致；进行中的成品禁止重复重烧，防止任务叠加",
            "成品命名升级：成品改为「合成视频_序号_视频标题.mp4」，无字幕底片对应「无字幕底片_序号_视频标题.mp4」，序号与标题严格对齐，多个成品一眼可辨；标题自动清洗非法字符与限长",
            "修复字幕重烧的一系列边界问题：中文成品名不再误报「无底片」、重烧不再丢失后半段配音（改为直接拷贝原音轨）、重烧样式读取不再回退默认值；升级前合成的旧任务按钮灰掉并说明原因",
        ],
    },
    {
        "version": "1.0.4",
        "date": "2026-11-25",
        "title": "此次进行体验升级：混剪黑屏与字幕对齐修复",
        "items": [
            "修复「视频+视频 / 图+视频」混剪时某些片段出现黑屏的问题：片段统一加末帧克隆兜底并精确截断到目标时长，转场不再因素材时长虚高而露黑；截取起点同时收紧，避免越过真实画面末尾",
            "优化字幕与配音对齐：用 ffmpeg 检测配音中的真实句间停顿点，将字幕切分边界吸附过去，解决「中间几句字幕快于人声、最后一句却准」的漂移现象；检测不到停顿时自动回退原估算，不会更差",
            "修复视频模板编辑时字幕「描边 px / 阴影 px」改成 0（无）保存后重新打开又变回默认值的问题：前端回填改用非空判断，0 作为合法值被正确保留",
        ],
    },
    {
        "version": "1.0.3",
        "date": "2026-11-20",
        "title": "此次功能更新：修复视频合成跨磁盘报错",
        "items": [
            "修复在线合成视频时带配音 / 字幕 / 背景乐的任务在最后一步报「WinError 17 系统无法将文件移到不同的磁盘驱动器」的问题：混音成品从系统临时目录（C 盘）落到作品目录（应用安装盘，如 E 盘）时，改用跨盘安全的移动方式，同盘仍保持高效覆盖",
            "无配音/字幕/背景乐的合成任务不受影响；修复不影响画布、转场、封面、清晰度等既有合成逻辑",
        ],
    },
    {
        "version": "1.0.2",
        "date": "2026-11-19",
        "title": "此次功能更新：空间上传 / 新建文件夹 / 改名 / 删除",
        "items": [
            "图片处理、文案生产、视频创作等工作区「从空间添加」弹窗新增「上传」按钮，可直接上传图片/视频/音频/文本素材到当前目录，上传后自动刷新并选中，免去先到我的空间上传再返回的往返",
            "同一弹窗新增「新建文件夹」，可在当前目录下按我的空间的同名规则创建文件夹，即时刷新",
            "文件夹卡片新增「进入 / 改名 / 删除」操作，与我的空间管理对齐：普通目录三者可用，输出目录可进入与改名但不可删除，作品根目录仅可进入",
            "改名 / 删除后自动同步当前选中项与路径；删除当前所在目录时自动退回上级，避免停留在已不存在的路径",
            "修正面包屑导航误用导致跳错目录的问题；素材类型判定改为按图片/视频/音频/文本扩展名严格匹配",
        ],
    },
    {
        "version": "1.0.1",
        "date": "2026-11-18",
        "title": "此次功能更新：去水印框选与自定义遮盖色",
        "items": [
            "去水印框选：上传图片后可框选任意位置，按相对坐标批量套用到所有图片；水印位置不一致时可逐张框选",
            "选色融合去水印：新增颜色选择器与图片吸色，先高斯模糊柔化水印、再混入所选背景色，带融合强度滑块可调，避免死板纯色块",
            "三种修复算法：高斯模糊覆盖、邻近像素填充、选色融合（模糊+选色，推荐），均带边缘羽化过渡",
            "框选前置：框选坐标基于原图，在缩放/裁切之前处理，同时启用裁切时位置不漂移",
        ],
    },
    {
        "version": "1.0.0",
        "date": "2026-11-17",
        "title": "正式版首发（完整基准包）",
        "items": [
            "字体样式 B/I/U：图片加文字与视频字幕/标题支持加粗、倾斜、下划线三种字体样式，Word 式开关，设置即时预览",
            "倾斜方向校正：斜体统一为标准右倾（/），符合常规排版预期",
            "文案模板默认居中：新建文字模板的默认垂直位置由 86% 调整为 50%（居中），视频字幕仍保持底部",
            "默认字体优化：字体列表只显示真实字体，默认字体置顶标注；历史模板旧字体名继续兼容",
            "配音试听优化：默认选中模型并加载角色，试听文案统一，打开即可试听",
            "系统更新：内置局域网 HTTPS 代理证书兼容（默认 → 系统 CA → 兼容模式三级回退），公司网络也能正常核对版本",
            "增量更新安装：管理员可在「系统更新」一键安装增量补丁包，支持手动 / 空闲自动两种模式；下载经 SHA256 双重校验、安装前自动备份、失败可回滚",
            "空闲自动重启：补丁只覆盖程序文件不停服，任务队列清空后自动重启生效；有任务运行时给出友好提示并持续等待，不打断正在进行的工作",
            "跨版本升级防护：补丁安装增加最低基线校验，跨度过大时拒绝自动安装并引导重装完整包，避免版本错乱",
            "界面优化：功能更新日志默认收起、点击展开，支持一键展开/收起全部，日志变多时页面不再冗长",
            "图片处理：格式转换、裁切、缩放、去水印、图片加文字、Live 图提取，支持批量上传与并发队列",
            "文案生产：选题搭建 → 脚本创作 → 配音生成 → 封面制作 → 打包文案，五步完成一套素材",
            "视频创作：九步向导配置素材、封面、配音字幕、视频模板、背景乐、时长、转场与原创度校验",
            "模板中心：图片 / 视频 / AI 提示词三类模板统一管理与共享，所有工作场景自动加载，支持点击预览",
            "AI 大模型：多平台模型接入与密钥托管，模型可共享给其他账户使用",
            "任务管理：环形完成率仪表盘、四态数据卡片、分布进度条，实时反映排队 / 进行中 / 已完成",
            "账户与权限：管理员 / 普通用户 / 游客三级权限，任务与产物按账户隔离",
            "全局设置：输出目录、并发、成品预览数量、原创度校验、系统更新检查周期",
            "关于应用：使用指南、系统更新与版本状态、开发者说",
        ],
    },
]

class NoReleaseError(RuntimeError):
    """远端可访问，但仓库还没有任何在线发布记录（此时本地版本即为最新）。"""


STATUS_TEXT = {
    "up_to_date": ("已是最新版本", "当前安装的就是最新正式版，无需更新。"),
    "update_available": ("发现新版本", "检测到新版本，左侧「系统更新」菜单已显示红色提示；请由应用维护者按发布说明完成升级。"),
    "off": ("未启用自动检查", "当前设置为「不检查」，应用不会自动联网检查；需要时可点「立即检查更新」手动查看。"),
    "unknown": ("暂未获取到发布信息", "暂时无法连接到开源仓库，未能获取在线版本信息；可稍后点「立即检查更新」重试，不影响现有功能。"),
}


def _now() -> datetime:
    return datetime.now().astimezone()


def _parse_time(s) -> datetime | None:
    try:
        d = datetime.fromisoformat(str(s))
        if d.tzinfo is None:
            d = d.replace(tzinfo=_now().tzinfo)
        return d
    except Exception:
        return None


def _load_status() -> dict:
    try:
        if STATUS_PATH.exists():
            return json.loads(STATUS_PATH.read_text(encoding="utf-8")) or {}
    except Exception:
        pass
    return {}


def _save_status(st: dict) -> None:
    try:
        CONFIG_DIR.mkdir(parents=True, exist_ok=True)
        STATUS_PATH.write_text(json.dumps(st, ensure_ascii=False, indent=2), encoding="utf-8")
    except Exception:
        pass


class CertVerifyError(Exception):
    """本地证书链不受信（公司 HTTPS 代理常见），可安全降级重试。"""


def _is_cert_error(exc: BaseException) -> bool:
    """识别 SSL 证书校验失败；DNS / 超时 / HTTP 错误不误判。"""
    chain = [exc]
    reason = getattr(exc, "reason", None)
    if reason is not None:
        chain.append(reason)
    for item in chain:
        if isinstance(item, ssl.SSLCertVerificationError):
            return True
        if isinstance(item, ssl.SSLError) and "CERTIFICATE_VERIFY_FAILED" in str(item).upper():
            return True
        text = str(item).lower()
        if "certificate verify failed" in text or "unable to get local issuer certificate" in text:
            return True
    return False


def _ssl_strategies():
    """证书策略按信任强度递减：默认 → 系统 CA → 兼容模式（不校验）。"""
    yield "default", None                       # Python 默认证书库
    try:
        yield "system_ca", ssl.create_default_context()   # Windows 系统存储（含企业根证书）
    except Exception:
        pass
    yield "compat_no_verify", ssl._create_unverified_context()   # 最后兜底


def _make_request(url: str, accept: str = "application/vnd.github+json, text/plain, */*"):
    return urllib.request.Request(
        url,
        headers={
            "User-Agent": "LightFrame/" + APP_VERSION,
            "Accept": accept,
        },
    )


class _RespContext:
    """把 (response, mode) 包装成上下文管理器，供 `with ... as (r, mode)` 解包。

    历史 bug：本函数过去直接 return 一个普通元组，调用方却用 `with 元组 as (r, mode)`，
    导致每次请求都在 __enter__ 阶段抛 `TypeError: tuple 不支持上下文管理器协议`。
    该异常被上层压成「网络不可达」，掩盖了真正原因。现改为可解包的上下文管理器。
    """

    def __init__(self, response, mode):
        self._response = response
        self._mode = mode

    def __enter__(self):
        return self._response, self._mode

    def __exit__(self, exc_type, exc, tb):
        try:
            self._response.close()
        except Exception:
            pass
        return False


def _urlopen_with_cert_fallback(req, timeout: float = _TIMEOUT):
    """按证书策略逐级降级发起请求，返回可 `with ... as (response, mode)` 的上下文管理器。

    仅证书链不受信时降级；超时 / 404 / DNS 等原样抛出，避免无谓重试。
    """
    global _LAST_SSL_MODE
    cert_error = None
    for mode, ctx in _ssl_strategies():
        try:
            r = urllib.request.urlopen(req, timeout=timeout, context=ctx)
            _LAST_SSL_MODE = mode
            return _RespContext(r, mode)
        except Exception as e:
            if _is_cert_error(e):
                cert_error = e
                continue                        # 换下一种证书策略重试
            raise                               # 超时 / 404 / DNS 等不做无谓重试
    raise CertVerifyError(str(cert_error) if cert_error else "证书校验失败")


def _request(url: str, timeout: float = _TIMEOUT) -> str:
    """请求公开版本信息（文本）；证书分级 + 网络抖动重试，并保留原始异常。

    家庭宽带访问 GitHub 是跨境链路，偶发连接重置 / 超时（诊断当时能通、下一刻
    检查却失败，即典型抖动）。这里对网络类错误重试 _NET_RETRIES 次；证书全失败
    与 HTTP 4xx/5xx 不重试（重试无意义）。最终把**原始异常**抛出，让上层能看到
    究竟是 TimeoutError / ConnectionResetError 还是别的，不再只报笼统文案。
    """
    req = _make_request(url)
    last_exc = None
    for attempt in range(_NET_RETRIES):
        try:
            with _urlopen_with_cert_fallback(req, timeout) as (r, _mode):
                return r.read().decode("utf-8", "replace")
        except (CertVerifyError, urllib.error.HTTPError):
            raise                      # 证书全失败 / HTTP 错误：重试无意义
        except Exception as e:         # 超时 / 连接重置 / DNS 等网络抖动
            last_exc = e
            if attempt < _NET_RETRIES - 1:
                time.sleep(_NET_BACKOFF * (attempt + 1))
    raise last_exc


def _request_bytes(url: str, timeout: float = 60.0,
                   max_bytes: int = 32 * 1024 * 1024,
                   on_progress=None) -> bytes:
    """下载二进制（增量补丁包）；复用同一套证书分级策略，限制体积防内存打满。

    on_progress(downloaded, total) 可选：按块读取时上报已下载字节数，供前端步骤条
    显示实时进度。默认 None 时行为与旧版完全一致（一次性读入）。total 取
    Content-Length，取不到时为 0（前端据此显示「已下载 N KB」而不显示百分比）。
    """
    req = _make_request(url, "application/octet-stream")
    with _urlopen_with_cert_fallback(req, timeout) as (r, _mode):
        declared = r.headers.get("Content-Length")
        try:
            total = int(declared) if declared else 0
        except (TypeError, ValueError):
            total = 0
        if total > max_bytes:
            raise RuntimeError("附件体积超过上限（%s 字节）" % declared)
        if on_progress is None:
            data = r.read(max_bytes + 1)
        else:
            chunks = []
            got = 0
            while True:
                chunk = r.read(min(64 * 1024, max_bytes + 1 - got))
                if not chunk:
                    break
                chunks.append(chunk)
                got += len(chunk)
                if got > max_bytes:
                    raise RuntimeError("附件体积超过上限（%d 字节）" % max_bytes)
                on_progress(got, total)
            data = b"".join(chunks)
    if len(data) > max_bytes:
        raise RuntimeError("附件体积超过上限（%d 字节）" % max_bytes)
    return data


def _clean_version(s) -> str:
    return re.sub(r"^v", "", str(s or "").strip(), flags=re.I)


def _ver_tuple(s):
    nums = re.findall(r"\d+", str(s or ""))[:3]
    nums = [int(x) for x in nums]
    return tuple(nums + [0] * (3 - len(nums)))


def is_newer(latest, current: str = APP_VERSION) -> bool:
    return _ver_tuple(_clean_version(latest)) > _ver_tuple(_clean_version(current))


def _fetch_remote() -> dict:
    """返回远端最新版本信息；取不到时抛异常（由调用方降级处理）。"""
    data = None
    release_404 = False
    try:
        data = json.loads(_request(REPO_API))
    except urllib.error.HTTPError as e:
        if e.code != 404:
            raise RuntimeError("GitHub 返回 %s" % e.code)
        release_404 = True                 # 仓库可访问，只是尚未发布 Release
    except (json.JSONDecodeError, TypeError):
        data = None

    if isinstance(data, dict) and data.get("tag_name"):
        assets = []
        for a in (data.get("assets") or []):
            if not isinstance(a, dict):
                continue
            name = str(a.get("name") or "")
            url = str(a.get("browser_download_url") or "")
            if name and url:
                assets.append({"name": name,
                               "url": url,
                               "size": int(a.get("size") or 0)})
        patch = next((a for a in assets
                      if a["name"].startswith("LightFrame_Patch_")
                      and a["name"].lower().endswith(".zip")), None)
        sums = next((a for a in assets if a["name"] == "SHA256SUMS.txt"), None)
        return {
            "latest_version": _clean_version(data.get("tag_name")),
            "release_name": str(data.get("name") or ""),
            "release_notes": str(data.get("body") or "")[:2000],
            "published_at": str(data.get("published_at") or ""),
            "release_url": str(data.get("html_url") or ""),
            "source": "github_release",
            "assets": assets,
            "patch_asset": patch or {},
            "checksum_asset": sums or {},
        }

    # Release API 拿不到有效数据时（限流 / 返回非 Release JSON / 网络抖动），
    # 回退读取根目录 VERSION 纯文本。超时必须与主请求一致：
    # 早前这里写死 2 秒，家里「通但慢」的网络下必然超时，误报"网络不可达"。
    try:
        txt = _request(VERSION_RAW, timeout=_TIMEOUT).strip()
    except urllib.error.HTTPError as e:
        if e.code == 404 or release_404:
            raise NoReleaseError("仓库尚未发布在线版本记录")
        raise RuntimeError("读取 VERSION 文件失败（HTTP %s）" % e.code)
    except Exception as e:
        # 已确认「无 Release」时，辅助版本文件取不到也仍按「暂无在线发布记录」处理，
        # 不把网络抖动误报成检查失败。
        if release_404:
            raise NoReleaseError("仓库尚未发布在线版本记录")
        # 保留原始异常类型与信息：跨境链路失败可能是超时、连接重置、远程断开等，
        # 全部压成一句「网络不可达」会掩盖真因，无法对症处理。
        raise RuntimeError("网络不可达或读取超时（%s: %s）" %
                           (type(e).__name__, str(e)[:140]))
    if not re.fullmatch(r"v?\d+(?:\.\d+){0,3}", txt):
        raise RuntimeError("VERSION 文件内容不是有效版本号")
    return {
        "latest_version": _clean_version(txt),
        "release_name": "",
        "release_notes": "",
        "published_at": "",
        "release_url": "",
        "source": "version_file",
        "assets": [],
        "patch_asset": {},
        "checksum_asset": {},
    }


def get_status(force: bool = False) -> dict:
    """按当前检查周期返回版本状态；到期或 force 时才联网检查。"""
    cfg = load_config("")
    cycle = str(cfg.get("update_check_cycle") or DEFAULT_CYCLE).lower()
    if cycle not in CYCLES:
        cycle = DEFAULT_CYCLE
    days = CYCLES[cycle]

    st = _load_status()
    last = _parse_time(st.get("last_checked_at"))
    due = days > 0 and (last is None or _now() - last >= timedelta(days=days))
    checked_now = False

    if force or due:
        with _lock:
            st = _load_status()                       # 双重检查，避免并发重复联网
            last = _parse_time(st.get("last_checked_at"))
            due = days > 0 and (last is None or _now() - last >= timedelta(days=days))
            if force or due:
                try:
                    st.update(_fetch_remote())
                    st["check_error"] = ""
                    st["no_release"] = False
                    st["ssl_mode"] = _LAST_SSL_MODE
                except NoReleaseError:
                    # 仓库可访问但尚未发布任何在线版本：本地正式版即为最新，不算检查失败
                    st["check_error"] = ""
                    st["no_release"] = True
                    st["latest_version"] = ""
                    st["release_notes"] = ""
                    st["source"] = "no_release"
                except Exception as e:
                    st["check_error"] = "[%s] %s" % (BUILD_TAG, str(e)[:180])
                    st["no_release"] = False
                st["last_checked_at"] = _now().isoformat(timespec="seconds")
                st["cycle"] = cycle
                _save_status(st)
                last = _parse_time(st.get("last_checked_at"))
                checked_now = True

    latest = str(st.get("latest_version") or "")
    has_update = bool(latest) and is_newer(latest)
    no_release = bool(st.get("no_release"))
    if has_update:
        status = "update_available"
    elif latest or no_release:
        status = "up_to_date"
    elif cycle == "off":
        status = "off"
    else:
        status = "unknown"
    label, hint = STATUS_TEXT[status]
    if status == "up_to_date" and no_release:
        hint = ("当前安装的 v%s 为最新正式版；开源仓库暂未发布在线版本记录，"
                "发布新版本后会自动在菜单提示。" % APP_VERSION)

    next_check = ""
    if days > 0:
        base = last or _now()
        next_check = (base + timedelta(days=days)).isoformat(timespec="seconds")

    return {
        "app_name": APP_NAME,
        "current_version": APP_VERSION,
        "release_date": RELEASE_DATE,
        "repo_url": REPO_URL,
        "repo_web": REPO_WEB,
        "cycle": cycle,
        "cycle_label": CYCLE_LABELS[cycle],
        "cycle_days": days,
        "cycle_options": [{"value": k, "label": CYCLE_LABELS[k]} for k in ("week", "month", "off")],
        "status": status,
        "status_label": label,
        "status_hint": hint,
        "has_update": has_update,
        "latest_version": latest,
        "release_name": str(st.get("release_name") or ""),
        "release_notes": str(st.get("release_notes") or ""),
        "published_at": str(st.get("published_at") or ""),
        "release_url": str(st.get("release_url") or ""),
        "check_source": str(st.get("source") or ""),
        "patch_asset": st.get("patch_asset") or {},
        "checksum_asset": st.get("checksum_asset") or {},
        "no_release": no_release,
        "last_checked_at": str(st.get("last_checked_at") or ""),
        "next_check_at": next_check,
        "checked_now": checked_now,
        "check_error": str(st.get("check_error") or ""),
        "check_ssl_mode": str(st.get("ssl_mode") or ""),
        "changelog": CHANGELOG,
    }


def set_cycle(value) -> dict:
    """保存全局更新检查周期（week / month / off）。"""
    v = str(value or "").lower()
    if v not in CYCLES:
        raise ValueError("周期只能是 week / month / off")
    save_config("", {"update_check_cycle": v})
    return {"ok": True, "cycle": v, "cycle_label": CYCLE_LABELS[v], "cycle_days": CYCLES[v]}
