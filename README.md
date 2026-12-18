# 时伴 Tempo

时伴（Tempo）是 fork 自 `jasoncai0/viki` 的个人助手。原来的语音工作台继续使用，助手名称改为“时伴”；任务、日程、文档和提醒直接扩展现有工作台，不再有单独的 Tempo 页面。

本轮新增：

- 任务与文档的语义检索，向量保存在本地 SQLite 中，使用 `sqlite-vec`；
- 日程增删改查、冲突检测和空闲时段推荐；对话可按真实空闲时间推荐会议时段，确认后写入日历；日程也进入向量检索；
- 任务的主动提醒、站内通知、延后和取消；任务和日程使用同一套广义任务模型；
- 通过语音或全局对话直接添加的日历日程也会自动接入提醒调度，开始前 15 分钟提醒；已开始但未结束的日程会补发一条“正在进行”通知；
- 意图识别进入 Agent Loop：日程、待确认问答、朗读草稿、投递查询、出发时间等语义意图先由模型判断，模型可以调用工具读取真实任务、日程、联系人和记忆后再提交意图；发送授权、卡片交互等安全控制，以及模型不可用时的回退继续使用确定性规则；
- 语言模型、Embedding、语音识别、语音合成支持可插拔供应商；
- 工作台“供应商”面板显示当前配置和能力状态，并可直接打开火山语音 Key、方舟 Key 申请页面；
- “执行记录”改为本地调用树：按用户轮次查看，并把同一轮的意图识别、工具调用和任务步骤收进 ReAct Loop，显示语言模型、助手问答、STT/TTS 的耗时、输入、输出和错误，原有事件记录继续保留；
- 全局对话支持“清空会话”：清空消息、摘要、待确认卡片和上下文，保留任务、邮件、历史草稿、日历和记忆；
- 会话管理：支持新开会话、会话列表搜索、重命名、归档、恢复和切换；每个会话的消息、任务、待确认卡片与上下文相互隔离，当前活动会话在刷新后保持；
- 执行记录改为三栏：第一栏用户消息、第二栏调用树、第三栏请求消息体与响应；
- 保留原有语音、邮件起草、发送确认、模拟邮箱、记忆和评测能力；
- “历史草稿”面板不再展示内置示例，而是读取用户工作区里的文档；邮件草稿、日程和任务会自动写成 Markdown 保存在 `时伴草稿/` 下。

设计与验收说明见[时伴扩展设计](docs/superpowers/specs/2026-12-18-shiban-extension-design.md)。

## 快速开始

需要 Node.js 24 或更高版本。

```sh
npm ci
cp .env.example .env
node --env-file=.env server/main.ts
```

浏览器打开 [时伴工作台](http://127.0.0.1:4317/)。`/tempo` 页面已经移除；Tempo 的接口仍保留在 `/api/tempo/` 下，供当前工作台调用。

默认向量供应商是本地 Ollama。装好 Ollama 后拉取模型：

```sh
ollama pull bge-m3
```

Ollama 不可用时，检索自动降级为关键词检索，任务和日程仍可使用。需要云端向量时设置 `TEMPO_EMBED_PROVIDER=openai` 或 `openai-compatible`，并配置对应密钥与模型。`TEMPO_EMBED_DIM` 必须与模型输出维度一致；更换维度后需要重建索引。

## 工作台入口

- **全局对话**：原有文字与语音对话，继续支持邮件任务、日程查询和确认发送；“清空会话”会清空当前会话的消息、摘要和待确认卡片，保留任务、邮件、历史草稿、日历和记忆。
- **会话**：通过对话栏的“会话”按钮打开会话选择器，支持新开会话、搜索会话、重命名、归档/恢复和切换；任务、消息、待确认卡片和上下文按会话隔离，邮件、历史草稿、日历和记忆跨会话共享。主工作台保持对话 + 任务两栏，三栏布局只用于“执行记录”。
- **待确认卡片**：Ask User 问题和发送确认直接显示在全局对话输入框上方，不再占用右侧任务面板；多个待确认项在卡片区内滚动。
- **日历**：新任务和日程的统一入口，支持创建、编辑、完成、删除；顶部可搜索任务、日程和文档；下方显示提醒通知和知识库。
- **供应商**：查看语言模型、向量、语音识别、语音合成的供应商、模型和不可用原因；页面提供火山语音和方舟的 Key 申请按钮。
- **历史草稿**：侧栏显示用户工作区中的真实文档，点击后在工作窗口预览；默认目录为 `~/Documents/时伴工作区`，可用 `TEMPO_WORKSPACE_DIR` 指定其他目录。生成的文件在 `时伴草稿/` 下，邮件草稿、日程和任务变更后自动更新。
- **执行记录**：三栏显示用户消息、调用树和请求消息体；调用树按 turn 合并，以 ReAct Loop 节点归组同一轮的意图识别、工具调用和任务步骤，右侧同时保留响应和原有事件记录。
- **模拟邮箱、记忆、评测后台**：保留原有能力。

语音入口默认按供应商配置开启；没有语音密钥时仍可正常使用文字、任务、日程和文档。

## 意图识别

用户输入进入引擎路由阶段。配置了可用语言模型时，路由通过 `server/agent-loop.ts` 的通用工具循环运行：模型可以调用 `list_tasks`、`list_calendar`、`list_pending_questions`、`list_memories`、`list_contacts`、`parse_calendar_request` 等工具，再用 `submit_intent` 提交意图。意图判断与任务执行共享同一套模型工具能力；Tempo 助手也使用同一个循环实现。

发送授权、卡片/状态机控制（发送、停止、取消、明确选择等）继续由确定性规则先处理，模型只判断语义意图并提交路由，不直接执行有副作用的操作。模型提交的待确认问题选择和日程对象会经过 `validatedRoute`、待答问题和日程参数校验后再进入执行阶段。

模型不可用、调用失败或没有提交有效意图时，引擎回退到原有规则和 `decide({kind:'route'})`。`server/intent-agent.ts` 定义工具与提示词，`server/engine-skill.ts` 保留路由校验。

## 供应商配置

配置由服务端环境变量或 `.env` 决定，修改后重启服务。浏览器只接收状态，不接收密钥。

| 能力 | 默认 | 可选项 | 主要环境变量 |
| --- | --- | --- | --- |
| 语言模型 | 按密钥自动选择，兜底 `openai` | `openai`、`deepseek`、`volcengine`、`openai-compatible` | `TEMPO_LLM_PROVIDER`、`OPENAI_API_KEY`、`DEEPSEEK_API_KEY`、`ARK_API_KEY`、`ARK_MODEL`、`TEMPO_COMPAT_BASE_URL`、`TEMPO_COMPAT_MODEL` |
| 向量 | `ollama` | `ollama`、`openai`、`openai-compatible` | `TEMPO_EMBED_PROVIDER`、`TEMPO_EMBED_MODEL`、`TEMPO_EMBED_DIM`、`TEMPO_OLLAMA_URL`、`TEMPO_EMBED_API_KEY` |
| 语音识别 | 有 OpenAI Key 时为 `openai`，否则关闭 | `none`、`openai`、`volcengine`、`openai-compatible` | `TEMPO_STT_PROVIDER`、`OPENAI_API_KEY`、`VOLC_STT_APP_ID`、`VOLC_STT_TOKEN` |
| 语音合成 | 有 OpenAI Key 时为 `openai`，否则关闭 | `none`、`openai`、`volcengine`、`openai-compatible` | `TEMPO_TTS_PROVIDER`、`OPENAI_API_KEY`、`VOLC_TTS_APP_ID`、`VOLC_TTS_TOKEN`、`VOLC_TTS_VOICE` |

完整变量见 [`.env.example`](.env.example)。缺少配置不会阻止服务启动；供应商面板会显示原因。

### 语言模型

- OpenAI：设置 `OPENAI_API_KEY`。
- DeepSeek：设置 `DEEPSEEK_API_KEY`，可用 `TEMPO_LLM_PROVIDER=deepseek` 或自动选择。
- 火山方舟：设置 `ARK_API_KEY`、`ARK_MODEL`，使用 OpenAI 兼容的 Chat Completions 接口。
- 其他 OpenAI 兼容服务：设置 `TEMPO_LLM_PROVIDER=openai-compatible`、`TEMPO_COMPAT_BASE_URL`、`TEMPO_COMPAT_MODEL`。

### 语音识别和合成

- OpenAI：设置 `OPENAI_API_KEY`。语音识别沿用它原有的实时 WebSocket/PCM 路径；语音合成沿用它的流式音频路径。
- 火山：设置 `TEMPO_STT_PROVIDER=volcengine`、`TEMPO_TTS_PROVIDER=volcengine`，并配置 `VOLC_STT_APP_ID`、`VOLC_STT_TOKEN`、`VOLC_TTS_APP_ID`、`VOLC_TTS_TOKEN`。语音识别走大模型录音文件识别接口，语音合成走火山 TTS HTTP 接口。
- 其他 OpenAI 兼容语音服务：使用 `openai-compatible` 和 `TEMPO_COMPAT_BASE_URL`；语音识别走 `/audio/transcriptions`，语音合成走 `/audio/speech`。

### 申请火山 Key

打开工作台的“供应商”面板，点击对应按钮即可打开控制台：

- 火山语音 Key：<https://console.volcengine.com/speech/new/setting/apikeys?projectName=default>
- 火山方舟 Key：<https://console.volcengine.com/ark/region:ark+cn-beijing/apikey>

拿到 Key 后写进 `.env` 并重启服务，再点“重新检查”确认能力可用。不要把真实密钥提交进仓库。

## 数据与接口

业务数据默认在 `data/viki.sqlite`。任务和日程使用 `tasks`、`calendar_events`、`reminders`、`notifications`、`documents`、`document_chunks`、`chunks`、`vec_chunks` 等表；`vec_chunks` 由 `sqlite-vec` 管理。索引写入由持久化任务队列驱动，重启后会继续处理未完成的索引。调用链使用同库的 `viki_trace_spans` 表，不依赖外部采集服务；输入输出字段会脱敏密钥并按 16,000 字符截断，错误按 4,000 字符截断。

历史草稿读取用户工作区中的文档，默认读取 `~/Documents/时伴工作区`；`TEMPO_WORKSPACE_DIR` 可指定另一个目录。服务会把邮件草稿、日程和广义任务自动写成 Markdown，放到工作区的 `时伴草稿/` 下，并用隐藏清单跟踪生成文件；任务或日程删除后，对应文件也会移除。扫描和预览会跳过 `node_modules`、`data`、`dist`、`coverage`、`.worktrees`、隐藏目录与隐藏文件、代码文件和符号链接；支持 `.md`、`.txt`、`.docx`、`.pdf` 的文字层。旧版本写入数据库的带 `example` 标记的演示草稿、记忆和示例事件会在启动时清理。

当前工作台使用 `/api/tempo/`：

- `GET /state`、`GET /search`、`POST /suggest`、`POST /assistant`
- `GET|POST /tasks`、`GET|PATCH|DELETE /tasks/:id`、`POST /tasks/:id/complete`
- `GET|POST /calendar`、`GET /calendar/conflicts`、`GET /calendar/free-slots`
- `GET|POST /reminders`、`POST /reminders/:id/snooze`、`POST /reminders/:id/cancel`
- `GET /notifications`、`POST /notifications/:id/read`、`POST /scheduler/tick`
- `GET|POST /documents`、`GET|DELETE /documents/:id`
- `POST /voice/transcribe`、`POST /voice/speech`
- `GET /workspace-files`、`GET /workspace-files/content?path=...`（用户工作区文档列表与预览）

调用链接口：

- `GET /api/traces?limit=50`：最近的调用根摘要和 revision，同一 turn 的根合并为一条并累加 spanCount；
- `GET /api/traces/:id`：返回该 turn 合并后的完整 Span 树；遗留的多个同 turn 根在读取时挂到用户轮次根下。

调用链覆盖用户轮次根、消息路由与整理的语言模型、任务步骤、工具、助手问答，以及语音识别和语音合成的 Span。语音回复会通过 `turnId` 挂到对应轮次；任务步骤会挂到创建它的用户轮次。同一 turn 的不同根共享 `metadata.turnId`，查询时合并显示。页面的“执行记录”面板同时保留旧的 `.trace-item` 事件列表，便于对照原始执行事件。

调度器默认每 15 秒检查到期提醒，`TEMPO_SCHEDULER_MS` 可调整。设置 `TEMPO_MACOS_NOTIFICATIONS=1` 后会尝试发送 macOS 桌面通知；站内通知始终写入数据库。

文档支持 `.md`、`.txt`、`.docx`、`.pdf` 的文字层，单文件上限 10 MB；扫描 PDF 和图片文字不做 OCR。

## 验证

常规测试使用隔离的 SQLite、假供应商和可重复时钟，不依赖真实 API 密钥：

```sh
npm test
npm run test:tempo
npm run test:browser:trace
```

浏览器测试需要 Playwright 与 Chrome。若使用现有工具目录，设置 `VIKI_PLAYWRIGHT` 和 `CHROME_PATH`：

```sh
VIKI_PLAYWRIGHT=/path/to/playwright \
CHROME_PATH='/path/to/chrome' \
npm run test:browser:tempo
```

该测试覆盖原工作台品牌、供应商面板与火山 Key 按钮、任务创建/完成、文档上传与关键词降级、日程冲突建议、提醒通知已读和刷新持久化。原有日历、语音卡片和内存/邮件流程也继续通过浏览器验收：

```sh
node tests/browser-calendar.e2e.mjs
node tests/browser-voice-cards.e2e.mjs
node tests/browser.e2e.mjs
```

调用树浏览器验收使用 `npm run test:browser:trace`，覆盖用户轮次下的 ReAct Loop 归组、任务步骤和工具嵌套、节点输入输出详情、展开折叠和事件记录保留。

Ask User 卡片位置验收使用 `npm run test:browser:ask`，覆盖卡片位于全局对话输入框上方、不在任务面板内，以及窄屏布局。

清空会话验收使用 `npm run test:browser:clear`，覆盖确认提示、清空消息、保留任务和记忆、刷新后状态保持，以及清空后继续对话。

会话管理验收使用 `npm run test:browser:sessions`，覆盖新开会话、任务隔离、切换、重命名、搜索、归档、恢复与刷新后持久化。

## 评测与准出

评测后台随主服务启动，默认地址是 [http://127.0.0.1:4318/eval](http://127.0.0.1:4318/eval)。当前共有 33 个 Case，其中工具 Case 包括 `tools-vector-search`、`tools-reminder`、`tools-trace-turn-merge`、`tools-free-slot`、覆盖会话清空的 `tools-clear-chat` 和覆盖会话管理的 `tools-sessions`。

`live` 模式使用服务端已配置的语言模型 Provider（DeepSeek、OpenAI、火山或 OpenAI 兼容），`baseline` 模式使用确定性规则基线。发布前以 `live` 模式运行全部 Case，全部 `passed` 且没有 `criticalFailure` 才能准出；`baseline` 结果用于诊断规则路径。接口：

```sh
curl http://127.0.0.1:4318/api/eval/catalog
curl -X POST http://127.0.0.1:4318/api/eval/runs \
  -H 'Content-Type: application/json' -d '{"mode":"live"}'
curl http://127.0.0.1:4318/api/eval/runs/<runId>
```

项目级准出规则及仅影响本仓库的范围说明见 [AGENTS.md](./AGENTS.md)。

## 原有能力（保留）

### 语音和邮件

首次点击“连接语音”并授予浏览器麦克风权限。开启自动播报后，时伴会用当前配置的语音合成供应商回答；支持温暖、清晰、沉稳三种 OpenAI 音色，火山音色取决于 `VOLC_TTS_VOICE`。文字对话同样进入全局对话。

- 回答澄清、确认发送、后续免重复确认、按住 Fn 听写、修订听写、控制语音等原有流程保留。
- 邮件起草、发送预览、模拟邮箱、失败注入、回执查询、草稿版本和记忆能力保留。
- 草稿的生成、确认、发送和回执仍由原有引擎处理；Tempo 任务只扩展日程、提醒和文档能力。

### 日历

原来的自然语言添加和查询继续可用，例如“帮我把明天下午三点到四点的项目评审加到日历”。工作台的“日历”面板同时显示：

- 由“日历”表单创建的任务日程，可编辑、完成、删除；
- 通过语音或全局对话添加的日程；
- 待办任务、提醒通知和文档知识库。

日程按上海时区保存；只指定开始时间时默认 30 分钟；冲突时返回空闲时段建议。添加日程前会校验开始时间是否已经过去、标题/时间/结束时间是否与已有会议完全相同，以及是否与已有会议重叠：过期日程直接拒绝，重复会议明确提醒并且不重复写入，重叠会议先询问“仍然添加/取消”。对话创建的日程与“日历”表单创建的日程共享这套校验，两者也会互相检测冲突和重复。多个待确认问题并存时，带有明确日历选项或时间指代的回复会直接落到对应日历问题；只有确实无法判断指向时才列出待确认目录。同一日历流程的新请求会替代旧的日历澄清，不会堆积两个日历确认项。

通过对话直接添加的日程由原引擎保存，服务端会把它们同步到提醒调度器：开始前 15 分钟生成一条站内通知，已经开始的会议在服务运行时补发一条“正在进行”通知，已经结束的日程不补发。页面每 10 秒刷新一次，新的未读通知会显示在工作台顶部。

在对话中提出“帮我在明天下午空闲的时间安排一个会议，用来讨论设计方案”一类需求时，模型会先调用 `find_free_slots` 查询合并后的真实日程（包括对话日程和日历面板任务），再从结果中推荐一个可用时段，并发出“确认安排 / 取消”的待确认卡片；用户确认前不会写入日历。只查询空闲时间时，模型会按真实查询结果回答，不编造。空闲查询、日程推荐和确认都进入执行记录。

日程的标题、内容和起止时间由模型在意图 Agent Loop 中结构化提取，本地解析器只在模型字段缺失或模型不可用时兜底，不会覆盖模型给出的标题和内容。“会议内容是……”会保存为日程内容并进入提醒正文，不会再被拼进标题。执行记录中可看到模型调用、`parse_calendar_request` 和带 `calendar` 参数的 `submit_intent`。

### 原有验收

```sh
node tests/browser-calendar.e2e.mjs
node tests/browser-fn-hotkey.e2e.mjs
node tests/browser-voice-cards.e2e.mjs
```

真实 OpenAI 服务验收需要对应密钥，并会产生用量：

```sh
VIKI_LIVE_MODEL=1 node --test tests/scenario.test.ts
VIKI_LIVE_VOICE=1 node --test tests/voice-live.test.js
```

设计与验收资料：

- [技术方案](./docs/Viki一期技术方案.md)
- [原题对照与验收](./docs/原题对照与验收.md)
- [增量优化评审清单](./docs/Viki一期后续优化评审清单.md)
- [项目导读](./docs/项目导读.md)

## 当前限制

- 没有真实供应商密钥时，语言模型和语音能力不可用；向量检索降级为关键词检索。端到端测试使用假供应商或不可用配置，不代表真实服务已连通。
- 多模态图片/视频输入尚未纳入本轮界面和工具。
- 原有语音邮件的在线验收仍依赖 OpenAI 配置；火山语音接入目前覆盖识别和合成，不包含实时双工。
