# 时伴 Tempo

时伴（Tempo）是一个文字优先的任务、日程和知识助手，fork 自 `jasoncai0/viki`。它保留 Viki 原有的语音邮件工作台，并把语音降为可选入口。

本轮新增：

- 任务与文档的语义检索，向量保存在本地 SQLite 数据库，使用 `sqlite-vec` 扩展；
- 日程增删改查、冲突检测、空闲时段建议，以及日程的向量化检索；
- 任务调度的主动提醒、站内通知、延后/取消和规则驱动的行动建议；
- 语言模型、Embedding、语音识别、语音合成四类供应商可插拔，支持 OpenAI、DeepSeek、火山和 OpenAI 兼容服务；
- 任务和日程共用广义的“任务”模型，日程是其中一种类型；
- 浏览器 UI、HTTP API 和浏览器端到端测试。

详细方案见[时伴扩展设计](docs/superpowers/specs/2026-12-18-shiban-extension-design.md)。

## 快速开始

需要 Node.js 24 或更高版本。

```sh
npm install
cp .env.example .env
node --env-file=.env server/main.ts
```

浏览器打开 [时伴 Tempo](http://127.0.0.1:4317/tempo)，原有的 Viki 语音邮件入口仍在 [Viki 工作台](http://127.0.0.1:4317/)。默认向量供应商是本地 Ollama；先安装 Ollama 并拉取模型：

```sh
ollama pull bge-m3
```

如果 Ollama 暂不可用，检索会降级为关键词检索，任务和日程仍可使用。需要云端向量时，设置 `TEMPO_EMBED_PROVIDER=openai` 或 `openai-compatible`，并配置对应密钥与模型。`TEMPO_EMBED_DIM` 必须与向量模型输出维度一致，更换维度后需要重建索引。

## 能力与入口

- `/tempo`：任务、日程、文档和提醒的文字工作台；语音入口默认关闭。
- `/`：原有 Viki 语音邮件工作台，保留草稿、确认发送、模拟邮箱和评测能力。
- 语言模型会按需调用工具；未配置时文字面板仍可增删改查，助手会提示未配置。
- 调度器默认每 15 秒检查到期提醒；`TEMPO_SCHEDULER_MS` 可调整，最小 1000 毫秒。桌面通知需额外设置 `TEMPO_MACOS_NOTIFICATIONS=1`，站内通知始终写入数据库。
- 文档支持 `.md`、`.txt`、`.docx`、`.pdf` 的文字层，单文件 10 MB 内；PDF 扫描件和图片文字不做 OCR。

## 供应商配置

| 能力 | 默认 | 可选项 | 主要环境变量 |
| --- | --- | --- | --- |
| 语言模型 | `openai`（优先使用已有密钥） | `openai`、`deepseek`、`volcengine`、`openai-compatible` | `TEMPO_LLM_PROVIDER`、`OPENAI_API_KEY`、`DEEPSEEK_API_KEY`、`ARK_API_KEY`、`ARK_MODEL`、`TEMPO_COMPAT_BASE_URL`、`TEMPO_COMPAT_MODEL` |
| 向量 | `ollama` | `ollama`、`openai`、`openai-compatible` | `TEMPO_EMBED_PROVIDER`、`TEMPO_EMBED_MODEL`、`TEMPO_EMBED_DIM`、`TEMPO_OLLAMA_URL`、`TEMPO_EMBED_API_KEY` |
| 语音识别 | 有 OpenAI 密钥时 `openai`，否则关闭 | `none`、`openai`、`volcengine`、`openai-compatible` | `TEMPO_STT_PROVIDER`、`OPENAI_API_KEY`、`VOLC_STT_APP_ID`、`VOLC_STT_TOKEN` |
| 语音合成 | 有 OpenAI 密钥时 `openai`，否则关闭 | `none`、`openai`、`volcengine`、`openai-compatible` | `TEMPO_TTS_PROVIDER`、`OPENAI_API_KEY`、`VOLC_TTS_APP_ID`、`VOLC_TTS_TOKEN`、`VOLC_TTS_VOICE` |

完整变量见 [`.env.example`](.env.example)。配置缺失不会阻止服务启动，页面和 `/api/tempo/providers` 会显示不可用原因。火山方舟使用 OpenAI 兼容的 Chat Completions 接口；DeepSeek 同样走 OpenAI 兼容接口。多模态能力在首版以方舟接入点方式配置，不对模型能力做隐藏假设。

## 数据与接口

业务数据默认在 `data/viki.sqlite`。Tempo 使用 `tasks`、`calendar_events`、`reminders`、`notifications`、`documents`、`document_chunks`、`chunks`、`vec_chunks` 等表；`vec_chunks` 由 `sqlite-vec` 管理。索引写入由持久化任务队列驱动，重启后会继续处理未完成的索引。

主要接口位于 `/api/tempo/`：

- `GET /state`、`GET /search`、`POST /suggest`、`POST /assistant`
- `GET|POST /tasks`、`GET|PATCH|DELETE /tasks/:id`、`POST /tasks/:id/complete`
- `GET|POST /calendar`、`GET /calendar/conflicts`、`GET /calendar/free-slots`
- `GET|POST /reminders`、`POST /reminders/:id/snooze`、`POST /reminders/:id/cancel`
- `GET /notifications`、`POST /notifications/:id/read`、`POST /scheduler/tick`
- `GET|POST /documents`、`GET|DELETE /documents/:id`
- `POST /voice/transcribe`、`POST /voice/speech`

## 验证

常规测试使用隔离的 SQLite、假供应商和可重复的时钟，不依赖真实 API 密钥：

```sh
npm test
npm run test:tempo
```

浏览器端到端测试覆盖任务创建、文档上传、检索降级、日程冲突建议、定时提醒和刷新持久化。需要 Playwright 与 Chrome；若使用现有工具目录，设置 `VIKI_PLAYWRIGHT` 和 `CHROME_PATH`：

```sh
VIKI_PLAYWRIGHT=/path/to/playwright \
CHROME_PATH='/path/to/chrome' \
npm run test:browser:tempo
```

## Viki 原有能力（保留）

### 打开 Viki 演示

需要 Node.js 24 或更高版本。服务启动时从环境变量 `OPENAI_API_KEY` 获取密钥。若需为当前终端临时配置，可以在 zsh 中运行下面两行并在隐藏输入时粘贴项目密钥：

```zsh
read -rs 'OPENAI_API_KEY?OpenAI 项目密钥：'
export OPENAI_API_KEY
```

首次连接语音时允许浏览器使用麦克风。使用手动模式时，拾音和校对结束后，连续文本直接出现在下方输入框，可以编辑再提交，切回自动模式后由停顿和语义决定提交时机。文字输入同样进入全局对话。点击发送或按 Enter 后，本轮文字随即从输入框移走，可以接着输入下一句。失败时可重试原发言。

### 现场试用

1. 让 Viki 查本周资料，准备给 Maya 的邮件。任务还在读取资料时问进度，再说“改给 Leo，只写风险”。
2. 打开草稿核对收件人和正文，或听 Viki 朗读。点击草稿上的“确认发送”，也可以直接输入或说“确认发送”。在模拟邮箱查看刚才那一版的回执。
3. 准备另一封邮件，在「执行记录」中设置下一次模拟发送失败。实际确认后核对语音反馈、执行记录和已发箱数量。可换用自己的措辞。
4. 同时讨论两封草稿再说“发出去”，尝试澄清、挂断重连、引用昨天的 Leo 草稿，或让 Viki 记住今后的偏好。

### 语音操作

首次点击“连接语音”并授予浏览器麦克风权限。开启自动播报后，Viki 会用 OpenAI 合成语音回答，可在温暖、清晰、沉稳三种音色间切换。文字对话也可以单独开启声音。

- **回答澄清**　可以点选、说“第二项”、在全局对话里直接作答，或在问题卡的“其他答案”输入自己的答案。听到的题目、编号和选项来自同一张卡。例如联系人候选都不对时，说“都不是，我要给 alice@example.test”。有多个待办时，可先说“有哪些待确认”。
- **确认发送**　草稿就是预览。只有一封可发送的草稿时，输入或说一次“确认发送”即可投递当前版本。有多封时，可以打开目标草稿并点击“确认发送”。未能确定目标时，助手会先请你选择。若想再核对一遍，可说“发给 Maya”查看单独的发送预览，在那里确认或取消。改稿后，以新版本重新确认。
- **后续免重复确认**　对当前明确草稿说“确认发送，后续不需要二次确认”。此封按当前版本投递，授权范围为本机模拟邮箱。另起草稿时仍需明确要求发送。可说“恢复每次发送确认”，也可在「模拟邮箱」内撤销。
- **按住 Fn 听写**　按住后开始拾音，输入框连续显示当前转写。松开立即挂断麦克风，末段识别和校对仍会完成，最后用校对结果替换临时文字。手动模式可以继续编辑，自动模式按设置提交。已有键盘文字时保留原文并等待手动提交。首次使用须授予浏览器麦克风权限；若 macOS 提示权限，可点“启用系统 Fn”。“连接语音”按钮仍用于持续对话。
- **修订听写**　手动提交模式下，在同一个输入框中编辑整段校对后的发言。也可以说“把上一句改成……”再说“提交发言”。提交后的发言采用最后的编辑结果。手工修改过的段落不能用于口头授权。
- **控制语音**　可说“切换到手动提交模式”“切换到自动提交模式”“关闭语音播报”“切换到沉稳音色”或“挂断语音”。

### 查看和朗读草稿

聊天气泡中的邮件主题可点击，打开消息生成时的固定版本。按 Esc 返回，或在面板中选择最新版。自动播报开启时，草稿就绪会直接朗读该版正文；关闭时仍可点“朗读此版本”。也可说“读一下给 Maya 的 v1 草稿”。同一收件人有多份草稿时，助手会请你选一封。

### 添加和查看日程

说“帮我把明天下午三点到四点的项目评审加到日历”，再打开工作台的“日历”检查日期、开始和结束时间。只给标题时，直接在全局输入框补充时间或口述答案即可。说“明天有什么日程？”可以查询。本地日历按上海时区保存；只指定开始时间时默认 30 分钟。Tempo 工作台另提供任务提醒、站内通知与延后/取消。

### 邮件正文的来源

用户只说“写封邮件”或只给出主题时，助手会询问收件人需要知道的事实。直接说“会议改到周五下午三点”，或在澄清卡的“其他答案”中补充。指定使用 Atlas 示例资料时才从项目库取材；修改收件人或独立提出转账请求均不会追加到正文。发送前可以复听完整草稿。

### 查询发送结果

“发送失败的原因是什么？”会读取本机模拟邮箱对应的拒绝记录。演示拒绝的内部原因是 `mock_rejected`。同一封后来重试成功，答复会同时说明该笔成功回执。模拟失败只消耗一次，可在「执行记录」查看或提前取消。

### 评测后台

从助手顶部进入“评测后台”，也可以直接打开[本机评测后台](http://127.0.0.1:4318/eval)。启动助手会同时启动或连接后台。也可单独运行 `node server/eval-main.ts`。通过 `VIKI_EVAL_PORT` 和 `VIKI_EVAL_DB` 可调整端口和评测记录位置。

选择分类或用例，再选规则基线或在线模型。在线运行会使用配置的 OpenAI 服务。后台保存运行时间、模型、用例集版本、总分和逐案证据。点开一个用例可对照评分项、预期、实际对话、工具轨迹及最终状态。运行记录默认在 `data/viki-evaluations.sqlite`，每个用例另外创建临时业务数据库，跨日场景会重开该库。

每案各项权重合计 100，按满足项累计分数；关键检查失败时该案最高 59 分。单案达到 80 分且关键项全部通过才算通过。整轮得分是所有选中用例的平均分；执行错误计 0，未完成运行不产生总分。[用例范围与验收](./docs/原题对照与验收.md)

### Viki 原有验收

```sh
node --test tests/*.test.*
```

常规测试使用隔离的 SQLite 与可重复的工具结果。以下两项使用真实 OpenAI 服务，会产生用量；在线语音检查使用合成中文输入，需有 `ffmpeg`。

```sh
VIKI_LIVE_MODEL=1 node --test tests/scenario.test.ts
VIKI_LIVE_VOICE=1 node --test tests/voice-live.test.js
```

浏览器验收使用 Playwright 和 Chrome，分别在独立数据库中运行。已安装 Playwright 时可直接执行以下脚本；若使用现有工具目录，通过 `VIKI_PLAYWRIGHT` 指向其包路径，`CHROME_PATH` 指向 Chrome 可执行文件。

```sh
node tests/browser-history.e2e.mjs
node tests/browser.e2e.mjs
VIKI_LIVE_SPOKEN_MAIL=direct node tests/browser-spoken-mail-live.e2e.mjs
```

最后一条使用真实 OpenAI 语音服务和浏览器虚拟麦克风，依次口述起草与确认，在隔离模拟邮箱核对一份回执。

`browser.e2e.mjs` 设置 `VIKI_TEST_WAV` 后可从 Chrome 虚拟麦克风回放录音，覆盖手动发言、自动提交、流式转写、合成播报和发件确认。录音宜以数秒静音开头，待在线转写会话就绪后说“请为 Maya 准备本周项目进展邮件”，结尾留足静音供审批。独立的打断验证可运行 `VIKI_LIVE_BROWSER=1 node --test tests/voice-browser-live.test.js`。

本轮日历、Fn 和版本朗读的验收入口如下。前四项使用受控输入，最后一项使用实际配置的 OpenAI 服务、合成中文音频和 Chrome 虚拟麦克风。

```sh
node --test tests/calendar.test.ts
node tests/browser-calendar.e2e.mjs
node tests/browser-fn-hotkey.e2e.mjs
node tests/browser-voice-cards.e2e.mjs
VIKI_LIVE_DRAFT_SPEECH=1 node tests/browser-draft-narration.e2e.mjs
```

`PORT` 可覆盖默认端口，`VIKI_DB` 可指定演示数据库，`VIKI_STEP_MS` 调整模拟工具的等待时间。任务卡的读取计数与已发箱来自实际工具结果。

设计与验收见[技术方案](./docs/Viki一期技术方案.md)、[实施计划](./docs/superpowers/plans/2026-12-11-viki.md)和[原题对照与验收](./docs/原题对照与验收.md)。

第一版之后的需求、实际评测得分与现场复核步骤见[增量优化评审清单](./docs/Viki一期后续优化评审清单.md)。

目录结构、模块职责、数据模型和按时间排的阅读路线见[项目导读](./docs/项目导读.md)。
