# 时伴（Tempo）扩展方案

| 项目 | 内容 |
|---|---|
| 文档状态 | v0.2，用户已确认，开始实施 |
| 代码基线 | viki `main`，提交 `d567cc5` |
| 目标 | 在 viki 基础上增加文档语义检索、日程工具、主动提醒与建议、供应商插件化、可选语音，并分叉到独立仓库 |
| 已确认 | 名称“时伴（Tempo）”、公开仓库 `jasoncai0/tempo`、广义任务模型、本地向量库、文档格式、通知方式、保留 viki 原有能力 |

## 1. 结论

1. 助手名 **时伴（Tempo）**，新公开仓库 `jasoncai0/tempo`。新仓库保留 viki 历史，旧仓库不动。
2. 交互从“语音工作台”改为“文字工作台为主，语音为可选入口”。不配置语音供应商时，文字对话、文档检索、日程与提醒必须完整可用。
3. 本地向量库选 **SQLite + sqlite-vec**，与 viki 现有的单文件 SQLite 数据放在一起，不引入向量数据库服务。默认 Embedding 走本地 Ollama（BGE-M3），只有显式配置远程供应商时才发送到外部 API。
4. 建立广义任务模型：`tasks` 表保存公共字段，日程是首版实现的 `kind='calendar_event'` 任务，日程时间、地点等放在一对一扩展表 `task_calendar_events`。未来新增任务类型只加扩展表和服务，不改任务主表。`CalendarService` 是 `TaskService` 的日程特化，支持增删改查、冲突检测、空闲时段建议、提醒和多轮澄清。
5. 语义索引不绑定文档。文档、任务（包括日程）共用 `chunks` 与 `vec_chunks`，用 `source_type` 区分，并带来源、版本和定位信息。提醒绑定到任务，因此未来其他任务类型也可以复用。索引采用持久化任务队列，写入数据与调用 Embedding 分开，失败可重试。
6. 主动提醒由独立的 `ReminderScheduler` 轮询持久化提醒表触发，不依赖浏览器定时器。通知写入数据库并通过 SSE 推送；重启后补发到期提醒。LLM 失效时，规则建议和提醒仍可工作。
7. 所有供应商能力（LLM、Embedding、STT、TTS、可选多模态）走 `ProviderRegistry`，按能力配置主供应商和回退列表。首版适配 OpenAI、DeepSeek、火山方舟，以及可配置 Base URL 的 OpenAI 兼容服务。
8. 端到端测试使用本地假供应商、可注入时钟和真实 SQLite，默认不依赖真实 API Key。真实 Embedding 的相关性另设可选的冒烟测试。

## 2. 现状与切入点

| 现有位置 | 现状 | 方案中的变化 |
|---|---|---|
| `server/model.ts` | 固定请求 `https://api.openai.com/v1/responses`，返回 JSON 对象 | 保留 `decide()` 调用形态，内部改由 `ProviderRegistry` 选中 LLM 适配器 |
| `server/calendar.ts` | 非向量中文规则解析，仅支持 `add`、`query` | 规则解析保留为快速路径；新增领域服务、更新/删除/冲突检测和空闲时段 |
| `server/engine.ts` | 约 1400 行的统一引擎，邮件、审批、日历等都在其中 | 不重写邮件引擎；新能力放到领域服务，由 Tool 层和 HTTP 路由调用 |
| `server/engine-skill.ts` | 有 `list_sources`、`read_source` 等只读资料工具，示例资料硬编码 | 示例资料和上传文档持久化，增加知识检索、日程和提醒工具 |
| `server/voice.ts` | OpenAI 地址、密钥、实时转写、TTS 均固定 | 改为 STT/TTS 适配器；语音入口默认关闭 |
| `server/http.ts` | 本地回环、同源校验、JSON 请求体上限 180 KB | 增加文档上传、日程、提醒、检索、通知接口；上传使用独立大小限制 |
| `server/main.ts` | 启动 HTTP、引擎、收件箱和评测服务 | 增加供应商配置装配、索引 worker、提醒调度器及其启停 |
| `server/engine-store.ts` | `viki_records` 存 JSON 业务对象 | 邮件、消息、审批继续使用；新业务使用规范化表 |
| `public/app.js` | 页面逻辑集中，日历只读展示 | 拆出文档库、日历、提醒中心等模块，主入口保留文字输入框 |

当前没有文档上传、向量检索或 Embedding 调用。现有“文档”主要是邮件草稿版本和示例项目资料，方案新增用户文档库，同时保留这些已有能力。

## 3. 目标、边界与假设

### 3.1 本方案覆盖

- 文档库：上传、列表、删除、版本、提取文本、分块、建立向量索引，以及带来源引用的语义检索。
- 广义任务：统一 `Task` 实体、类型（`kind`）、状态、优先级、截止时间、版本与软删除；首版完整实现 `calendar_event` 类型，并通过 `TaskService` 提供跨类型的列表和读取。
- 日程：增、删、改、查；时间冲突检测；空闲时段建议；任务/日程向量检索；通过自然语言和直接 UI 操作都可使用。
- 提醒与建议：在指定时间主动提醒；启动时补发；给出冲突、准备时间、调整时间等建议；提醒在重启后不丢失。
- 供应商：LLM、Embedding、STT、TTS 的能力接口和适配器，支持切换及失败回退。
- 语音：可选入口，包含语音输入和可选语音回复，默认关闭。
- 独立仓库：分叉历史、品牌切换、CI 与旧测试保留。
- 端到端测试：默认使用假供应商，覆盖所有功能；真实模型相关性验证作为可选项。

### 3.2 边界与假设

- 首版继续定位为单用户、本机运行的工具。不做账号体系、多租户、云同步、协作日历。
- “任务”是广义任务，不等同于日程。首版只有 `calendar_event` 一种类型；未来类型通过新增扩展表和类型专属服务接入，共享提醒、索引和审计能力。viki 现有的邮件任务状态机保留为回归对象，不强行迁入新任务模型。
- “本地向量库”指向量存储在本机 SQLite。默认 Embedding 使用本地 Ollama；远程 OpenAI 兼容 Embedding 只有显式配置后才启用，启用时界面和文档必须明确待索引文本会发送给该供应商。
- 提醒送达依赖本机服务进程运行。浏览器通知依赖页面打开；系统桌面通知依赖对应平台适配器及系统权限。首版不做云推送和移动端推送。
- 首版文档格式为 `.md`、`.txt`、`.docx`、`.pdf`（PDF 只处理文字层，不做 OCR），单文件默认上限 10 MB。图片、扫描件和音视频暂不进入文档库。
- viki 目前零第三方依赖。sqlite-vec 是原生扩展，属于新增依赖；其余尽量沿用 Node 24 内置模块和现有测试方式。
- 保留 viki 的邮件、审批、评测等既有能力与测试，不在本次方案中删除。新仓库专用于这一组扩展，但不做大规模功能裁剪。
- 时间仍以 `Asia/Shanghai` 为默认显示与解析时区，存储统一使用 UTC ISO 时间。跨时区输入必须明确时区，不静默换算。

### 3.3 首版不做

- 日历与 CalDAV、Google Calendar 等外部日历同步。
- 重复日程的完整 RRULE 规则，例如复杂“每月最后一个工作日”。
- 多用户共享日历与权限体系。
- 云推送、移动端 App。
- 对扫描 PDF 做 OCR，或对图片/视频文档做多模态理解。
- 实时语音低延迟对话。首版语音使用整段识别，实时流作为适配器扩展能力保留。

## 4. 名称与仓库

### 4.1 命名

- 助手中文名：**时伴**。
- 助手英文名：**Tempo**。
- 新仓库：`jasoncai0/tempo`（已确认）。
- 可见性：公开仓库（已确认）。

“时伴”对应日程、提醒、文档与时间管理，“Tempo”对应节奏，两个名字在代码、界面、文档和提示词中统一使用。名称已确认。

### 4.2 分叉方式

以下为首版设计记录，第二轮变更见 4.4。

GitHub 不能把同一账号下的仓库再 fork 成另一个同账号仓库。执行时采用“克隆历史 + 新仓库首次推送”的方式：

1. 从 viki 当前 `main` 创建新仓库，保留提交历史；旧仓库不改、不删除。
2. 新仓库不再自动跟随 viki；确实需要同步时由人工决定，不作为日常流程。
3. 品牌集中到 `config/assistant.json` 和少量 UI 文案，包括助手名、副标题、页面标题、健康检查中的应用标识、日志前缀和 LLM 人设。数据库默认文件名从 `viki.sqlite` 改为 `tempo.sqlite`。
4. 语音入口默认关闭，不配置 STT 和 TTS 时也不影响启动。页面由 `entry.voice.enabled` 和运行时能力双重决定是否显示语音按钮。
5. 现有 `VIKI_*` 环境变量改为 `TEMPO_*`，保留一份兼容映射并在 README 中说明迁移方式。
6. 如果要把旧数据导入新仓库，提供一次性迁移脚本，把 `viki_records` 里的 `calendarEvent` 转为 `tasks(kind='calendar_event')` 和 `task_calendar_events`；其余业务数据是否导入作为可选项。

### 4.3 首版实施范围记录（2026-12-18）

首版已交付并验证核心路径：广义任务模型、`calendar_event` 日程增删改查、冲突检测与空闲时段建议、持久化提醒与调度器、本地 SQLite + `sqlite-vec` 语义检索、文档入库、供应商可插拔、文字工作台和可选语音入口，以及单元测试、浏览器 E2E 与 viki 回归测试。

以下设计增强未纳入首版，保留为后续工作：供应商自动回退链、SSE 实时推送（当前页面按 10 秒轮询）、提醒与日程编辑的前端交互（HTTP API 与助手工具已具备对应能力）、独立品牌配置文件与旧库迁移脚本、图片多模态输入。默认数据库路径沿用 `data/viki.sqlite`，可通过 `VIKI_DB` 指向既有数据。

### 4.4 第二轮实施修订（2026-12-18）

用户确认不再保留独立的 Tempo 页面，改为在原语音工作台上迭代：

- 唯一入口是原有 `/` 工作台，助手名称改为“时伴”；原有语音、邮件、模拟邮箱、记忆、执行记录和评测能力继续保留。
- `/tempo` 路由和 `public/tempo.html`、`public/tempo.css`、`public/tempo.js` 已删除；后端 `/api/tempo/*` 接口保留，由原工作台调用。
- 原“日历”面板扩展为任务/日程统一面板：支持任务与日程增删改查、完成、提醒通知、延后/取消、语义检索和文档知识库。通过语音/全局对话创建的日历事件仍由原引擎保存，面板合并展示。
- 原引擎的语言模型调用接入 `ProviderRegistry`，支持 OpenAI、DeepSeek、火山方舟和 OpenAI 兼容 Chat Completions。
- 原语音路由接入 STT/TTS 供应商：OpenAI 保留实时 WebSocket 识别与流式合成；火山使用大模型录音识别和 TTS HTTP 接口；没有配置时语音关闭，文字和日历流程不受影响。
- 工作台新增“供应商”面板，展示能力、模型、可用状态和不可用原因；面板中的按钮会打开火山语音 Key 页面 `https://console.volcengine.com/speech/new/setting/apikeys?projectName=default` 和方舟 Key 页面 `https://console.volcengine.com/ark/region:ark+cn-beijing/apikey`。
- 供应商由服务端环境变量或 `.env` 配置，密钥不进入浏览器。真实供应商密钥验收未在默认 CI 中执行，默认测试使用假供应商和不可用配置。

本轮实现保留了无 `providers` 参数的旧 OpenAI 代码路径，以兼容已有语音、校对和模型测试；生产入口 `server/main.ts` 始终传入供应商注册表。

### 4.5 对话日程提醒修复（2026-12-18）

通过全局对话添加的日程保存在引擎的 `calendarEvent` 记录中，不走 Tempo 的任务提醒表，因此之前不会触发调度器。修复后：

- 调度器每次 tick 先从 `engine.snapshot().calendarEvents` 同步日程，写入同库的 `calendar_event_reminders`；同步以事件 id 幂等，重复 tick 不重复建提醒。
- 会前提醒时间默认为开始前 15 分钟；提醒时间已经过去但会议尚未结束时，立即补发一条“正在进行”通知；已结束的会议跳过。
- 提醒发送后写入现有 `task_notifications` 表，标题为“时伴提醒”，`task_id` 为空；前端在轮询到新的未读通知时在工作台顶部显示，仍可在日历面板中查看和标为已读。
- 新增 `tests/calendar-reminder.test.ts` 覆盖会前提醒、进行中补发、已结束跳过、去重以及从引擎快照接入调度器的完整路径。

### 4.6 日程字段由模型提取（2026-12-18 回归修复）

“会议名称被拼进内容、内容未进入提醒、换话术不稳定”的根因是意图路由虽已由模型 Agent Loop 完成，日程实体仍由 `server/calendar.ts` 的正则解析器生成。修复后：

- `submit_intent` 的 `calendar` 对象包含 `action`、`title`、`description`、`date`、`start`、`end`、`durationMinutes`；系统提示要求模型结合当前时间提取，`title` 只放名称，未命名时用“会议”，会议内容放 `description`。
- `parse_calendar_request` 只返回日期和时间供核对，不再返回标题，避免模型把正则拼接的标题当成结果。
- `calendarPlanFromRoute()` 优先采用模型字段；模型不可用或字段缺失时才回退本地解析器，回退不会覆盖模型给出的标题和内容。
- 日程内容保存到 `calendarEvent.description`，显示在日历回复、日历面板、工作区 Markdown 和提醒正文中。
- 回归覆盖：用户原话“帮我安排一个今天晚上10:00的会议，会议内容是测试提醒功能。”得到标题“会议”、内容“测试提醒功能”、22:00–22:30（上海时间）；执行记录包含模型调用与工具调用；提醒正文包含日程内容。

### 4.5 用户工作区历史草稿（2026-12-18 修订）

历史草稿面板不再读取或展示内置示例（`example-leo` 等），也不扫描代码仓库，而是读取用户工作区：

- 默认目录是 `~/Documents/时伴工作区`，可用 `TEMPO_WORKSPACE_DIR` 指向其他目录；接口为 `GET /api/tempo/workspace-files` 和 `GET /api/tempo/workspace-files/content?path=...`。
- 侧栏显示最近修改的文档，窗口内显示全部文档列表和预览；支持 Markdown、纯文本、Word 和 PDF 文字层。
- 邮件草稿、日程和广义任务由服务自动写成 Markdown，放到工作区的 `时伴草稿/` 下。生成文件由隐藏清单跟踪；内容未变不重写，标题变化时移除旧文件，记录删除时移除对应文件。用户自己的文档不会被清理。
- 扫描和读取会跳过 `node_modules`、`data`、`dist`、`coverage`、`.worktrees`、隐藏目录与隐藏文件、代码文件和符号链接；读取按工作区根目录做路径穿越校验。
- 旧数据库中的示例历史、版本、问题、记忆和示例事件在启动时清理。
- 原有草稿引用逻辑仍保留 `tasks` 和旧 `history` 记录作为引用来源，但不依赖内置示例；浏览器测试使用真实的昨日草稿验证只读引用。

## 5. 总体架构

```mermaid
flowchart TB
  subgraph Browser["浏览器"]
    UI["文字工作台<br/>对话 · 文档库 · 日历 · 提醒中心"]
    Voice["可选语音入口<br/>按住说话 · 可选朗读"]
  end

  subgraph Process["Node 24 单进程"]
    HTTP["HTTP API 与 SSE<br/>回环地址 · 同源校验"]
    Agent["Agent Runtime<br/>路由 · 工具规划 · 审批"]
    Doc["DocumentService<br/>提取 · 分块"]
    Cal["CalendarService<br/>CRUD · 冲突 · 空档"]
    Scheduler["ReminderScheduler<br/>到期扫描 · 补发"]
    Suggest["SuggestionService<br/>规则建议 · 可选润色"]
    Index["IndexWorker<br/>索引队列 · 批量嵌入"]
    Search["SemanticSearch<br/>KNN · 过滤 · 引用"]
    Notify["NotificationService<br/>站内 · 浏览器 · 桌面"]
    Registry["ProviderRegistry<br/>能力路由 · 健康状态"]
    DB[("SQLite<br/>业务表 · chunks · sqlite-vec")]
  end

  subgraph Models["模型服务，可本地可远程"]
    OAI["OpenAI"]
    DS["DeepSeek"]
    VOL["火山方舟 / 语音"]
    OLL["Ollama 或 OpenAI 兼容服务"]
  end

  UI --> HTTP
  Voice --> HTTP
  HTTP --> Agent
  HTTP --> Doc
  HTTP --> Cal
  HTTP --> Search
  HTTP --> Notify
  Agent --> Cal
  Agent --> Search
  Agent --> Suggest
  Agent --> Registry
  Doc --> DB
  Cal --> DB
  Scheduler --> DB
  Scheduler --> Suggest
  Scheduler --> Notify
  Index --> DB
  Index --> Registry
  Search --> DB
  Search --> Registry
  Suggest --> Registry
  Agent --> Notify
  Notify -. SSE .-> HTTP
  Registry --> OAI
  Registry --> DS
  Registry --> VOL
  Registry --> OLL
```

模块职责：

| 模块 | 职责 | 不负责 |
|---|---|---|
| `Agent Runtime` | 理解用户意图、调用工具、汇总结果、发起澄清和审批 | 直接写数据库，直接拼供应商请求 |
| `TaskService` | 任务公共字段、类型注册、状态、优先级、版本、删除 | 发送通知，生成向量 |
| `CalendarService` | `calendar_event` 类型的校验、CRUD、冲突检测、空闲时段、提醒重建 | 修改任务主表公共字段以外的类型细节，发送通知 |
| `ReminderScheduler` | 扫描到期提醒、领取、补发、触发建议 | 直接调用模型，阻塞写事务 |
| `SuggestionService` | 用确定性规则生成建议和可执行动作 | 让模型决定未授权动作 |
| `DocumentService` | 保存文档、提取文本、分块、入索引队列 | 在请求线程里完成远程 Embedding |
| `IndexWorker` | 消费索引队列、调用 Embedding、写向量、清理旧版本 | 修改业务数据 |
| `SemanticSearch` | 查询向量、KNN、范围过滤、版本校验、引用 | 生成最终回答 |
| `ProviderRegistry` | 按能力选供应商、健康检查、回退 | 保存业务状态 |
| `NotificationService` | 站内通知和可插拔通知渠道 | 判断提醒是否到期 |

核心原则：业务服务是唯一事实来源；Agent、HTTP、工具调用都走同一套服务。模型只能提出参数和动作，不能决定权限、版本、用户身份或操作是否生效。

## 6. 数据模型

```mermaid
erDiagram
  DOCUMENT ||--o{ DOCUMENT_REVISION : has
  DOCUMENT_REVISION ||--o{ CHUNK : produces
  TASK ||--o{ CHUNK : produces
  TASK ||--o| TASK_CALENDAR_EVENT : extends
  TASK ||--o{ TASK_REMINDER : schedules
  TASK_REMINDER ||--o{ NOTIFICATION : emits
  CHUNK ||--|| VEC_CHUNK : indexed_as
```

此图为概念关系。`chunks` 通过 `source_type` 和 `source_id` 关联文档修订或任务，不建立跨类型外键。`vec_chunks` 是 sqlite-vec 虚拟表，rowid 与 `chunks.id` 对应。日程不是另一套独立实体，而是 `tasks` 中 `kind='calendar_event'` 的记录，由 `task_calendar_events` 提供时间、地点、全天等类型专属字段。

新增表：

| 表 | 关键字段 | 说明 |
|---|---|---|
| `schema_migrations` | `version`, `applied_at` | 启动时执行增量迁移 |
| `documents` | `id`, `title`, `mime_type`, `current_revision`, `status`, `created_at`, `deleted_at` | 文档元数据和软删除 |
| `document_revisions` | `id`, `document_id`, `revision`, `checksum`, `file_path`, `extracted_text`, `created_at` | 每次入库或更新生成新版本 |
| `tasks` | `id`, `kind`, `title`, `description`, `status`, `priority`, `due_at`, `time_zone`, `revision`, `source_turn_id`, `created_at`, `updated_at`, `deleted_at` | 广义任务公共字段；首版 `kind='calendar_event'` |
| `task_calendar_events` | `task_id`, `start_at`, `end_at`, `location`, `all_day` | 日程类型扩展表，一对一关联 `tasks`；时间存 UTC |
| `task_reminders` | `id`, `task_id`, `offset_minutes`, `remind_at`, `status`, `attempts`, `claimed_at`, `revision`, `created_at`, `updated_at` | 提醒绑定任务而非仅日程；`status` 为 pending、claimed、sent、skipped、cancelled |
| `notifications` | `id`, `reminder_id`, `occurrence_key`, `channel`, `kind`, `title`, `body`, `actions_json`, `created_at`, `sent_at`, `read_at` | 展示用动作放 payload；`occurrence_key` 与 `channel` 唯一用于去重 |
| `index_jobs` | `id`, `source_type`, `source_id`, `revision`, `content_hash`, `status`, `attempts`, `available_at`, `claimed_at`, `last_error` | 持久化索引队列；按来源和版本唯一 |
| `chunks` | `id`, `source_type`, `source_id`, `source_revision`, `ordinal`, `heading`, `text`, `locator`, `content_hash`, `embedding_model` | 文档和任务的统一分块；`source_type` 为 document 或 task |
| `vec_chunks` | `embedding` | sqlite-vec `vec0` 虚拟表，维度由当前索引元数据决定 |
| `index_meta` | `key`, `value` | 当前 Embedding 模型、维度、索引代次 |

规则：

- 所有新表使用显式字段，查询条件建索引，例如 `tasks(kind, deleted_at, updated_at)`、`task_calendar_events(start_at, end_at)`、`task_reminders(status, remind_at)`、`index_jobs(status, available_at)`。
- 新业务表不复用 `viki_records` 的 JSON 存储；现有邮件、审批、消息继续使用旧表，不做无关搬迁。
- 任务更新和删除必须携带当前 `revision`。版本不一致返回冲突，要求重新读取后再改。
- 文档和任务采用软删除。删除任务时，同一事务中取消未发送提醒，并写入一个索引删除任务；日程类型还会清理扩展表。
- 任何写事务内都不调用模型、Embedding 或通知渠道。先提交业务数据和 `index_jobs`，再触发后台工作。
- 新增任务类型时新增对应扩展表和安全迁移；`task_reminders`、`chunks`、`index_jobs` 不需要改动。
- `notifications` 中 `actions_json` 只用于展示和提交动作编号，不作为业务查询条件。

## 7. 文档与语义检索

### 7.1 向量库选型

首版使用 **sqlite-vec**：

- 和现有 SQLite 同一个数据库文件，备份、迁移、测试隔离都更简单。
- 不需要额外的向量数据库服务，符合本机单进程的运行方式。
- 向量列支持 KNN 查询，分块文本和业务元数据仍由普通表管理。
- 原生扩展在 Node 中需要显式开启扩展加载。打开数据库时使用 `new DatabaseSync(file, { allowExtension: true })`，并调用 `db.enableLoadExtension(true)`，否则 sqlite-vec 会加载失败。参考 sqlite-vec 的 Node 示例。
- 通过 `VectorIndex` 接口隔离具体实现。单元测试可以使用确定性的内存实现；生产实现使用 sqlite-vec。后续如果更换为其他本地向量库，只需要补适配器。

代码层接口：

```ts
interface VectorIndex {
  upsert(chunks: ChunkVector[]): Promise<void>;
  delete(sourceType: string, sourceId: string, revision?: number): Promise<void>;
  search(input: {
    vector: number[];
    limit: number;
    sourceTypes?: string[];
    sourceIds?: string[];
    timeRange?: { from: string; to: string };
  }): Promise<VectorHit[]>;
}
```

### 7.2 文档入库与索引

```mermaid
sequenceDiagram
  actor U as 用户
  participant UI as 前端
  participant API as HTTP API
  participant D as DocumentService
  participant DB as SQLite
  participant W as IndexWorker
  participant E as EmbeddingProvider

  U->>UI: 上传或更新文档
  UI->>API: POST /api/documents
  API->>D: 校验格式与大小
  D->>DB: 事务：写 document、revision、index_job
  D-->>UI: 202 已接收，status=indexing
  W->>DB: 领取 index_job
  W->>W: 提取文本、按标题和长度分块
  W->>E: 批量 embed 分块
  E-->>W: 向量数组
  W->>DB: 事务：写 chunks、vec_chunks，更新 job=sent
  Note over W,DB: 失败保留 job，按退避重试；当前 revision 未索引时检索不返回旧块
```

处理细节：

- 上传先落盘到 `data/files/<随机 ID>`，原始文件名只作为元数据，不用于拼路径。
- 文本按标题、段落和长度分块，目标 400 到 800 字符，重叠 80 到 120 字符；保存标题、字符起止位置或页码，供引用跳转。
- 每批分块先计算 Embedding，再在一个事务中写入 `chunks` 和 `vec_chunks`。Embedding 失败不写半个版本。
- 文档更新生成新的 revision，旧块在新版本完成前仍可查询，但查询结果必须验证来源 revision；新版本完成后清理旧块。
- 删除文档时先软删除，检索立即排除该来源，后台再清理向量。

### 7.3 查询流程

```mermaid
sequenceDiagram
  actor U as 用户
  participant A as AgentRuntime
  participant S as SemanticSearch
  participant E as EmbeddingProvider
  participant DB as SQLite

  U->>A: 关于差旅报销的规则怎么说
  A->>S: knowledge.search(query, scope=document)
  S->>E: embed(query)
  E-->>S: query vector
  S->>DB: KNN topK + source 过滤 + 当前 revision 校验
  DB-->>S: 命中的 chunks 与距离
  S-->>A: 命中文本、来源标题、定位、得分
  A-->>U: 回答 + 可点击的来源
```

- 返回给模型的是经过截断和标注来源的片段，不把整个文档塞进上下文。
- 回答必须带来源标题和定位。没有命中时明确说没有找到，不编造文档内容。
- 检索范围支持 `document`、`task` 和 `all`。日程检索通过 `kind='calendar_event'` 过滤，并可在范围过滤中加时间区间。
- 不依赖关键词精确匹配。纯向量检索是首版基线，暂不引入额外的重排模型；真实供应商上的中文召回质量需要在验收阶段用固定小语料验证。

### 7.4 任务向量化（首版日程）

每个任务生成一段可检索文本。首版日程的文本由“kind + 标题 + 描述 + 地点 + 开始/结束时间 + 时区”组成；未来任务类型通过各自的文本构建器追加类型字段。创建、修改、删除任务时写入索引任务：

- 创建或修改：`index_jobs` 的 `source_type='task'`，指向新 revision，异步更新向量。
- 删除：写入删除任务，查询时先按来源状态过滤，确保不会返回已删除任务。
- 变化较快的任务只保留当前 revision 的块；旧版本块按修订版本清理。
- 用户问“上周那个和供应商有关的会”时走语义检索；问“明天有什么安排”时优先走结构化的日期范围查询，不强迫走向量。

配置变化处理：

- `index_meta` 记录当前 Embedding 模型和向量维度。
- 更换模型或维度时创建新一代索引，后台全量重建，完成后再切换查询指针，旧索引保留到成功切换为止。

## 8. 任务、日程、提醒与建议

### 8.1 任务与日程服务

`TaskService` 管理 `tasks` 的公共能力：`create/get/list/update/delete`，按 `kind` 注册类型服务。它不解释日程字段；`kind='calendar_event'` 的创建、更新、删除由 `CalendarService` 实现，并在同一事务中写 `task_calendar_events`。HTTP、Agent 工具和后台任务都调用这两个服务，模型不能直接改表。

| 工具 | 输入 | 输出 | 写入策略 |
|---|---|---|---|
| `task.list` | kind、status、时间范围 | 任务列表 | 只读 |
| `task.get` | 任务 ID | 任务详情 | 只读 |
| `task.delete` | 任务 ID、期望 revision | 删除结果 | 必须确认 |
| `calendar.create` | 标题、开始、结束、时区、描述、提醒 | 创建的日程任务 | 参数明确且无冲突时直接写；有冲突返回候选时间 |
| `calendar.update` | 任务 ID、期望 revision、变更字段 | 更新后的日程任务 | 先预览；Agent 发起时必须确认 |
| `calendar.delete` | 任务 ID、期望 revision | 删除结果 | Agent 发起时必须确认；UI 中确认框即确认 |
| `calendar.find_free_slots` | 时间范围、时长、排除条件 | 可用时段列表 | 只读 |
| `calendar.search` | 自然语言查询、可选时间范围 | 带来源的匹配日程任务 | 只读 |
| `reminder.create` | 任务 ID、提前量或绝对时间、渠道 | 提醒 | 随任务一起保存时按任务创建策略处理 |
| `reminder.snooze` | 提醒 ID、延后时长 | 新的提醒时间 | 必须由用户点击或明确指令 |
| `reminder.cancel` | 提醒 ID | 取消结果 | 必须由用户点击或明确指令 |

规则：

- `TaskService` 校验公共字段：`kind` 已注册、标题非空、状态和优先级合法、截止时间格式正确。首版注册的 kind 是 `calendar_event`，未知 kind 返回明确错误，不落入自由 JSON 字段。
- 日程的开始必须早于结束，默认时长沿用 30 分钟；跨天事件和全天事件要显式字段，不靠字符串猜。
- 冲突判断按时间段重叠执行。冲突时返回现有冲突项和最多 3 个候选空档，不静默改时间。
- 自然语言写入由 LLM 提出结构化参数，服务端校验日期、时区、权限和版本。明确的简单指令可以继续走现有快速规则解析。
- 删除必须确认。修改时间、标题、描述、提醒时展示预览；确认令牌绑定当前任务版本和变更内容，任何变化都会让旧令牌失效。
- 对“改到三点”这类缺少日期或上午/下午的表达，继续走现有澄清流程；澄清结果恢复后仍要经过版本校验。
- 任务的创建、修改、删除和索引任务在同一事务中提交；索引本身在事务外异步执行。日程类型的扩展表写入也在同一事务内。

### 8.2 日程变更时序

```mermaid
sequenceDiagram
  actor U as 用户
  participant UI as 前端
  participant API as HTTP API
  participant A as AgentRuntime
  participant T as ToolRegistry
  participant C as CalendarService
  participant DB as SQLite
  participant W as IndexWorker

  U->>UI: 把明天下午的评审改到 4 点
  UI->>API: POST /api/message
  API->>A: 入队并路由
  A->>T: calendar.update(taskId, patch, expectedRevision)
  T->>C: 校验参数、检查权限和审批要求
  C->>DB: 读取当前事件、检查冲突
  DB-->>C: 当前事件、冲突或候选空档
  C-->>A: 预览变更，需要确认
  A-->>UI: 展示旧值、新值和候选时间
  U->>UI: 确认
  UI->>API: POST /api/action confirm
  API->>T: apply(approvalToken)
  T->>C: applyUpdate
  C->>DB: 事务：再次校验 revision 和冲突，写新 revision，重建提醒，写 index_job
  C-->>T: 已更新日程
  T-->>UI: 结果卡片
  W->>DB: 领取索引任务并异步更新向量
```

### 8.3 提醒调度器

提醒是持久化数据，不是页面中的定时器。

- 每条提醒保存绝对时间 `remind_at`，绑定到任务；默认在日程任务开始前 15 分钟提醒，用户可以通过自然语言或界面设置多个提醒，例如提前一天、提前 10 分钟。
- 调度器每 15 秒检查一次到期的 `pending` 提醒，按 `status`、`remind_at` 索引查询，批量领取。
- 领取使用事务和租约：先将状态改为 `claimed`，记录 `claimed_at`。进程在发送前崩溃时，租约过期后可以重新领取。
- 提醒生成“通知记录”后再发外部通知。`occurrence_key` 为提醒 ID 加提醒时间，配合通知渠道唯一约束，避免重启或重试时重复发送同一条提醒。
- 启动时补发仍处于待发送状态的提醒，文案标记“已逾期”。同一轮超过 3 条时合并成一条摘要，避免集中刷屏。
- 发送失败进入有限重试，记录 `last_error`。超过重试上限后标记失败，并在提醒中心保留可见状态。
- 删除或改期任务时，取消旧提醒的待发送记录；改期后创建新提醒。任务类型变化不会删除提醒主记录，只更新其关联和触发时间。
- 通知渠道：站内通知中心（持久化，总能补看）、浏览器 Notification（页面打开且有权限）、可选的 macOS 桌面通知；仅在启用语音且配置 TTS 时才允许语音播报。首版没有云推送。

```mermaid
sequenceDiagram
  participant S as ReminderScheduler
  participant DB as SQLite
  participant G as SuggestionService
  participant L as LLM，可选
  participant N as NotificationService
  participant UI as 浏览器 SSE

  loop 每 15 秒
    S->>DB: 原子领取到期 pending 提醒
    alt 有到期提醒
      DB-->>S: 提醒与关联任务
      S->>G: 基于规则生成建议
      G-->>S: 建议、动作白名单
      opt 已配置 LLM 且时间预算允许
        S->>L: 限定 JSON 的文案润色请求
        L-->>S: 文案或失败
      end
      S->>DB: 写 notifications，按 occurrence_key 与 channel 去重
      Note over S: 事务提交后再发送外部通知
      S->>N: 站内、浏览器、桌面或语音
      N->>UI: SSE reminder.fired
      S->>DB: 标记 sent，保存结果
    end
  end
```

### 8.4 主动建议

建议分两层：

1. **规则层**始终运行，结果可预测：
   - 新建或修改时发现时间冲突，给出冲突项和候选空档。
   - 两个日程任务之间没有缓冲时间，建议提前或延后。
   - 有日程任务即将开始且此前没有准备时间，建议留出准备时段。
   - 提醒到期时，给出下一步动作，例如“延后 10 分钟”“查看日程”“改到空闲时段”。
   - 长期未读的提醒或明显过期任务，在打开工作台时汇总。
2. **LLM 层**只负责把规则结果改写成更自然的文案，或在有足够上下文时补充不改变事实的建议。它不决定是否提醒、不生成未经校验的时间、不执行动作。

每个建议包含类型、说明和动作白名单。动作由服务端重新校验：例如“改到 4 点”仍然生成日程修改预览并要求确认；“延后 10 分钟”只修改该提醒的下一次时间。模型输出失败时直接使用规则文案。

## 9. 供应商能力插件化

### 9.1 能力接口

供应商适配器按能力声明，不要求一个供应商同时实现所有能力：

```ts
interface LanguageProvider {
  id: string;
  capabilities: { tools: boolean; jsonSchema: boolean; vision: boolean };
  decide(request: {
    instructions: string;
    input: unknown;
    schema: JsonSchema;
    tools?: ToolSpec[];
    signal?: AbortSignal;
  }): Promise<{ data?: unknown; toolCalls?: ToolCall[] }>;
}

interface EmbeddingProvider {
  embed(texts: string[], options?: { signal?: AbortSignal }): Promise<number[][]>;
  model: string;
  dimensions: number;
}

interface SttProvider {
  transcribe(audio: Uint8Array, options: { mimeType: string; language?: string; signal?: AbortSignal }): Promise<{ text: string }>;
}

interface TtsProvider {
  synthesize(input: { text: string; voice?: string; format?: string; signal?: AbortSignal }): Promise<{ audio: Uint8Array; mimeType: string }>;
}
```

`ProviderRegistry` 根据配置解析每种能力的主供应商和回退链，暴露 `resolve(capability)`，并在 `/api/providers/status` 返回能力状态、模型名和最近错误，不返回密钥。

### 9.2 适配器

| 适配器 | LLM | Embedding | STT | TTS | 备注 |
|---|---|---|---|---|---|
| OpenAI | Responses API | 支持 | 支持 | 支持 | 可继续使用流式语音和实时转写，但首版语音走整段识别 |
| DeepSeek | Chat Completions | 不承诺 | 不承诺 | 不承诺 | 文本推理；多模态不足时不在这里补 |
| 火山方舟 | 支持其已开通模型 | 按实际开通模型 | 支持 | 支持 | 多模态和语音能力的首选供应商，具体模型由配置决定 |
| Ollama（本地） | 可选 | 支持 | 不承诺 | 不承诺 | 默认 Embedding 通道，不发送外部文本 |
| OpenAI 兼容服务 | 视服务而定 | 视服务而定 | 视服务而定 | 视服务而定 | 用于 Qwen、Moonshot 等，按配置声明实际支持的能力 |

表中“不承诺”表示首版适配器不实现该能力，不表示供应商永远没有。启动时如果配置绑定了某个适配器不具备的能力，直接报出配置错误，不能运行到一半才失败。

DeepSeek 不原生支持的多模态输入，走火山适配器；如果用户只配置 DeepSeek 文本 LLM，语音识别/TTS 仍可独立配置 Volcano 或 OpenAI，LLM 继续处理识别出的文字。

### 9.3 配置示例

```json
{
  "assistant": { "name": "时伴", "englishName": "Tempo", "locale": "zh-CN" },
  "providers": {
    "openai-main": {
      "plugin": "openai",
      "baseUrl": "https://api.openai.com/v1",
      "apiKeyEnv": "OPENAI_API_KEY"
    },
    "deepseek-main": {
      "plugin": "deepseek",
      "baseUrl": "https://api.deepseek.com/v1",
      "apiKeyEnv": "DEEPSEEK_API_KEY"
    },
    "volcano-main": {
      "plugin": "volcano",
      "apiKeyEnv": "VOLCANO_API_KEY",
      "options": { "region": "cn-beijing" }
    },
    "ollama-local": {
      "plugin": "ollama",
      "baseUrl": "http://127.0.0.1:11434"
    }
  },
  "capabilities": {
    "llm": [
      { "provider": "deepseek-main", "model": "deepseek-chat" },
      { "provider": "openai-main", "model": "gpt-4.1-mini" }
    ],
    "embedding": [
      { "provider": "ollama-local", "model": "bge-m3", "dimensions": 1024 }
    ],
    "stt": [],
    "tts": []
  },
  "entry": {
    "voice": { "enabled": false }
  }
}
```

配置规则：

- `apiKeyEnv` 只写环境变量名，配置文件不存密钥。密钥不进入状态接口、SSE、日志和错误详情。
- 默认 Embedding 只配置本地 Ollama；不会在本地不可用时自动切换到远程供应商。用户显式把远程供应商加入 embedding 列表后，才会外发待索引文本。
- 每种能力按列表顺序选择，主供应商超时、限流或不可用时尝试下一个；回退时记录实际使用的供应商。
- LLM 输出统一做 JSON 解析和 schema 校验。DeepSeek 等不保证结构化输出的适配器可以要求 JSON 并做一次修复重试，仍失败则返回明确错误，不产生副作用。
- 请求设置超时、有限重试和熔断；429 和 5xx 可重试，参数错误不重试。
- 环境变量支持 `TEMPO_LLM_PROVIDER` 等覆盖，便于测试和单次运行；生产推荐配置文件加环境变量密钥。
- 新增供应商的步骤固定为：实现一个适配器文件、声明能力、在注册表登记、增加契约测试，不改 Agent 和业务服务。

### 9.4 语音作为可选入口

```mermaid
flowchart LR
  V["按住说话"] --> A["录音"]
  A --> S["POST /api/voice/transcribe"]
  S --> P["STT 适配器"]
  P --> T["转写文本"]
  T --> R["与文字输入相同的 Agent 流程"]
  R --> O["文字回复"]
  O -. 可选 .-> TTS["TTS 适配器"]
  TTS --> Play["播放音频"]
```

- 首页始终显示文字输入框；只有 `entry.voice.enabled` 为真，且至少有一个可用的 STT 供应商时才显示语音按钮。
- 首版语音输入采用整段录音后识别，识别结果进入和文字相同的澄清、审批、工具流程，不绕过权限。
- TTS 是可选的输出方式；没有 TTS 或合成失败时仍显示文字回复。
- 语音错误只在语音区域显示，不能阻断文字对话。未启用的语音接口返回明确的未启用状态，而不是启动失败。
- 现有 OpenAI 实时流式识别作为后续适配器能力保留，不作为首版端到端验收前提。

## 10. 接口与界面

### 10.1 HTTP 接口

现有 `/api/message`、`/api/action`、`/api/events`、`/api/state` 保留并扩展；新增：

| 方法与路径 | 用途 |
|---|---|
| `GET /api/providers/status` | 各能力当前供应商、模型、可用性和最近错误 |
| `GET /api/documents` | 文档列表和索引状态 |
| `POST /api/documents` | 上传文档，返回 202 和索引任务状态 |
| `DELETE /api/documents/:id` | 删除文档并停止检索 |
| `GET /api/calendar/events?from=&to=` | 按时间范围查询日程 |
| `POST /api/calendar/events` | 创建日程 |
| `PATCH /api/calendar/events/:id` | 修改日程，要求带 revision |
| `DELETE /api/calendar/events/:id` | 删除日程，要求带 revision |
| `GET /api/tasks?kind=&status=` | 跨类型查询任务，可筛选 kind 和 status |
| `GET /api/tasks/:id` | 读取任意已注册类型的任务详情 |
| `POST /api/search` | 显式语义检索，支持 scope 和时间范围 |
| `GET /api/reminders?status=` | 提醒列表 |
| `POST /api/reminders/:id/actions` | 延后、取消等白名单动作 |
| `GET /api/notifications` | 通知中心，包含未读和失败状态 |

约束：

- 写接口需要幂等键。Agent 发起的写入使用 `turnId + toolCallId`；UI 写入使用客户端生成的 `Idempotency-Key`。
- 任务、日程更新和删除使用 revision 乐观并发控制，版本不一致返回 409 并附当前版本。
- 文档上传走独立路由的请求体限制和流式计数，默认最大 10 MB，单独校验扩展名和 MIME，不把原始文件名作为磁盘路径。
- 继续使用回环地址和同源校验。模型密钥不进入浏览器。
- SSE 增加 `calendar.changed`、`reminder.fired`、`notification.updated`、`index.updated`、`provider.status` 事件。页面断线重连后从通知和状态接口补齐，不依赖丢失的 SSE 消息。

### 10.2 界面

第二轮修订：以下独立面板已合并到原语音工作台。任务、日程、提醒和文档在“日历”面板内展示，语音入口留在原位置；供应商状态、火山 Key 申请入口在“供应商”面板内展示。独立 Tempo 页面已废弃。

- 主工作台：文字输入框和对话；对话中是普通文字回复、日程卡片、文档来源引用。
- 文档库：上传、删除、索引状态、失败原因；支持查看来源定位。
- 日历：月/周列表，创建、编辑、删除，冲突提示和候选时间；新建时可直接设置提醒。
- 提醒中心：待提醒、已发送、失败、已读；延后和取消按钮。
- 设置/状态：各能力是否可用、当前模型、语音是否启用。不显示密钥。
- 语音按钮仅按能力显示，不占主界面核心位置。

前端把新面板拆成独立模块，避免继续把所有逻辑堆进 `public/app.js`。所有来自文档的文本以纯文本转义展示，不渲染模型生成的 HTML。

## 11. 端到端测试

### 11.1 测试方式

- 继续使用 `node:test`，复用现有测试和原生 Chrome/Playwright 浏览器验收方式。
- 默认测试不调用外部供应商：启动一个本地假 HTTP 服务，分别实现 OpenAI 兼容、DeepSeek、火山语音的响应；Embedding 返回确定性向量，使“差旅报销”和“出差费用”能命中同一篇测试文档。
- 提醒调度器、时间解析和索引重试都接收可注入时钟与 `tick()`，测试推进时钟，不真实等待。
- 真实 OpenAI/DeepSeek/火山测试通过环境变量单独开启，检查鉴权、模型名和 API 形态；不放在默认 CI。
- 每个 E2E 使用临时数据库和临时文件目录，结束后关闭服务、worker 和调度器。

### 11.2 用例矩阵

| 编号 | 场景 | 必须验证 |
|---|---|---|
| E2E-01 | 纯文字启动 | 不配 STT/TTS/语音密钥也能启动；页面有文字输入、文档库、日历和提醒中心；语音按钮不可见 |
| E2E-02 | 供应商切换与回退 | 假 OpenAI 返回 429 后自动回退 DeepSeek；界面显示实际模型；日志和接口不泄露密钥 |
| E2E-03 | 可选语音 | 配好火山假 STT/TTS 后语音按钮出现；语音转写进入与文字相同的澄清和确认流程；禁用后按钮消失且文字流程正常 |
| E2E-04 | 文档语义检索 | 上传两篇主题不同的文档，用同义表达查询命中正确来源；结果带标题和定位；删除后不再返回 |
| E2E-05 | 日程增删改查 | 通过自然语言和 HTTP 分别创建、查询、修改、删除日程；冲突时返回候选空档；旧 revision 返回 409 |
| E2E-06 | 提醒与主动建议 | 推进时钟到提醒时间；SSE 收到一次提醒，通知表只写一次；重启后补发未发送提醒；延后和取消生效；删除日程会取消旧提醒 |
| E2E-07 | 日程语义检索 | 用改写过的描述查询日程；与“明天有什么安排”的结构化查询区分；时间过滤正确 |
| E2E-08 | 索引恢复 | 模拟 Embedding 失败后任务重试；模型或维度变化触发重建；重建前旧索引不被当作新版本结果 |
| E2E-09 | 回归 | viki 原有邮件审批、草稿、日历问答和浏览器用例继续通过；重命名不破坏旧接口 |

### 11.3 验收标准

1. 不配置语音供应商时，文字工作台可完成文档入库、语义检索、日程 CRUD、提醒和桌面/站内通知。
2. 日程 CRUD 不会静默覆盖冲突或旧版本；修改和删除都有确认路径。
3. 提醒进程重启后不丢到期提醒，不因重启重复发送。
4. 文档、日程均能被语义检索，命中结果带来源、版本和定位。
5. 至少验证 OpenAI 与 DeepSeek 的 LLM 切换，以及火山 STT/TTS 的语音入口；无密钥时给出明确状态。
6. 默认测试在无外网的 CI 环境中通过。
7. 日程以 `tasks(kind='calendar_event')` 形式存储，读取和删除经过 `TaskService`；新增任务类型不需要修改任务主表、提醒表或向量表。

## 12. 实施顺序

1. **分叉与骨架**，0.5 天：创建新仓库、保留历史、重命名配置、数据库迁移框架、广义任务主表与 kind 注册、环境变量兼容。
2. **供应商层**，2 天：能力接口、注册表、OpenAI/DeepSeek/火山/兼容服务适配器、假供应商契约测试。
3. **文档与向量**，2 天：上传、提取、分块、`sqlite-vec`、索引队列、语义检索与引用。
4. **任务与日程服务**，2 天：TaskService、`calendar_event` 扩展、CRUD、版本、冲突、空档、计划器工具、审批接入。
5. **提醒与建议**，2 天：调度器、租约、补发、通知中心、规则建议、可选 LLM 润色。
6. **可选语音**，1 天：整段 STT/TTS 适配器、能力探测、前端按钮和错误隔离。
7. **界面**，2 天：文档库、日历、提醒中心、能力状态、来源引用。
8. **端到端与收尾**，2 天：E2E、CI、README、示例配置、迁移说明和验收记录。

总计约 13.5 个开发日。每阶段单独可运行、可测试，不把全部能力压到最后一次联调。

## 13. 风险与处理

| 风险 | 影响 | 处理 |
|---|---|---|
| sqlite-vec 原生扩展在 macOS/Linux 或 CI 上加载方式不同 | 语义检索不可用或测试失败 | 在 CI 明确覆盖 Node 24 和 `allowExtension`；启动时做能力自检；接口隔离具体实现 |
| `engine.ts` 体积大，直接改动容易回归邮件流程 | 旧功能损坏 | 新能力走领域服务；保留旧入口和完整回归测试；先加适配层再迁移 |
| 本地 Ollama 未启动或模型未拉取 | 默认 Embedding 不可用 | 启动自检并显示明确状态；不静默切换到远程；安装文档给出 `ollama pull bge-m3` |
| 显式配置的远程 Embedding 带来文本外发 | 隐私顾虑 | 配置中明确供应商；默认不配置远程 embedding；界面显示当前 Embedding 来源 |
| 浏览器关闭或机器重启导致提醒延迟 | 错过提醒 | 服务进程独立调度；持久化与补发；桌面通知可选；在界面说明送达条件 |
| 国产供应商工具调用、JSON、流式接口差异 | 切换后行为不一致 | 统一结构化输出协议；适配器做映射和校验；契约测试逐供应商验证 |
| 向量模型或维度变化导致旧向量失效 | 检索错乱 | 记录索引代次；维度变化触发重建；旧版本不参与结果 |
| 提醒去重不严导致重复通知 | 打扰用户 | 数据库唯一键加事务领取；通知与提醒发送记录可审计 |
| 初始方案范围偏大 | 延期 | 按阶段交付；语音、实时流、外部日历同步都放在可选或后续项 |

## 14. 已确认决策（2026-12-18）

1. 助手名用 **时伴（Tempo）**；新仓库 `jasoncai0/tempo`，公开仓库。
2. “任务”是广义任务，可能包含日程，也可能包含未来支持的其他类型；不做只针对日程的封闭模型。首版实现 `calendar_event` 类型，未来类型通过扩展表和类型服务接入。
3. 向量存储使用本地 SQLite + sqlite-vec；Embedding 默认使用本地 Ollama（BGE-M3），远程 Embedding 仅在显式配置时启用。
4. 首版文档格式为 `.md`、`.txt`、`.docx`、`.pdf`（PDF 仅文字层），单文件上限 10 MB。
5. 提醒送达接受“本机服务运行 + 站内通知 + 可选 macOS 桌面通知”，浏览器关闭时不承诺桌面送达。
6. 保留 viki 的邮件、审批、评测等原有能力与测试作为回归。

以上决策已确认，开始实施。未确认的新增类型或外部集成不进入首版。

## 15. 追加：本地调用链路追踪（2026-12-18）

为方便排查“用户说了一句话后，路由、模型、任务步骤和工具到底做了什么”，在工作台内增加本地调用链，不接入外部 OTel 采集端，也不新增运行时依赖。

已确认方案：

1. 调用链和现有业务数据放在同一个 SQLite 文件中，表 `viki_trace_spans` 保存 trace、span、父子关系、类型、状态、起止时间、耗时、输入、输出、错误和元数据；按 trace ID、父节点和状态建索引。
2. 新增 `server/trace.ts`，提供 `openTraceStore`、`createTracer`（基于 `AsyncLocalStorage` 的 `runTrace` / `runSpan`）、`runSpanInTurn` 和 `runInTurn`；再提供 `tracedLlmProvider`、`tracedSttProvider`、`tracedTtsProvider` 包装现有供应商，不改变供应商接口。
3. 用户轮次通过 `runTrace` 建立根。路由/整理语言模型调用、任务步骤、工具调用、助手问答及其工具都是它的子 Span；后续步骤和语音请求通过 `turnId` 查找已有根，从而保持一条链路。TTS 的 HTTP 请求携带 `turnId`，STT/TTS 都写入语音 Span。
4. 面板“执行记录”改为三栏：第一栏用户消息，第二栏可展开折叠的调用树，第三栏请求消息体、响应、错误、元数据和旧事件列表（2026-12-19 由左侧根/右侧详情两栏调整，见第 16 节）。
5. 敏感字段按键名脱敏，字符串中的 `Bearer` 和 `sk-` 形式密钥替换为 `[已脱敏]`；输入输出按 16,000 字符截断，错误按 4,000 字符截断；每个调用根最多保留 200 条。界面只展示数据，不提供密钥或外部上传入口。

接口和数据：

- `GET /api/traces?limit=50` 返回 `{traces, revision}`，供前端刷新根列表；
- `GET /api/traces/:id` 返回 `{trace, spans}`，供前端渲染调用树和详情；
- `/api/state` 增加只读 `traceVersion`，SSE 状态变化时前端据此刷新。

测试：

- 单元测试 `tests/trace.test.ts` 覆盖 Span 嵌套、脱敏截断、根/子节点、轮次关联和 TTS 归属；
- `tests/voice-stream.test.js` 验证语音请求携带 `turnId`；
- 浏览器测试 `tests/browser-trace.e2e.mjs` 验证根/调用树/节点详情/展开折叠/事件记录。

边界：调用链只在本机 SQLite 中保存，不承诺跨进程采集、跨设备同步或长期归档；真实第三方供应商的耗时以请求进入适配器到返回为准。

## 16. 追加：会话清空与执行记录三栏（2026-12-19）

1. 全局对话增加“清空会话”。服务端新增 `clearConversation` 动作：有活动输入或模态状态时拒绝执行；否则在同一事务中清空消息与全局摘要、把待答问题标为 cleared、把待确认审批失效并让对应任务回到草稿，同时重置当前焦点、歧义集合、水位和最近输入。任务、邮件、历史草稿、记忆、日历和已生成的调用记录保留。
2. 清空动作写入 `session.cleared` 事件，服务端状态立即广播；刷新或重新打开数据库后仍为空会话。浏览器端清空本地问题草稿、隐藏问题、重试状态、选中草稿和输入框，并弹出不可撤销操作确认。
3. 执行记录改为三栏：第一栏按 turn 列出用户消息根，第二栏显示 ReAct Loop 调用树，第三栏以“请求消息体 / 响应”展示选中节点详情，同时保留错误、元数据和旧事件记录；窄屏降为单栏。
4. 测试：`tests/engine.test.ts` 覆盖清空的消息、摘要、审批、任务保留和重启持久化；`tests/browser-chat-clear.e2e.mjs` 覆盖确认、清空与继续对话；`tests/browser-trace.e2e.mjs` 改为验证三栏结构；`tools-clear-chat` 评测 Case 覆盖任务保留和重开后的空会话。

## 参考

- sqlite-vec 的 Node 示例（`node:sqlite` 需要开启扩展加载）：<https://github.com/asg017/sqlite-vec/blob/main/examples/simple-node2/demo.mjs>
