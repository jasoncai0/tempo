# 本地 Trace / Span 实施计划

> 依据用户批准的 2026-12-18 Trace 建议，采用原生 SQLite + AsyncLocalStorage，不引入外部依赖。

**Goal:** 在现有“时伴”中记录并展示每次对话、任务步骤和任务助手的 LLM/工具调用树。

**Architecture:** `server/trace.ts` 负责 `viki_trace_spans` 表、脱敏截断和 `AsyncLocalStorage` 上下文；provider 包装器记录 LLM，engine 与 Tempo 服务记录根 span 和工具 span；HTTP 暴露只读查询；前端左侧 Trace 列表、右侧树和详情，保留模拟失败和原始事件。

**Tech Stack:** Node 24, `node:sqlite`, `AsyncLocalStorage`, 原生 HTTP/DOM。

**Spec:** 用户 2026-12-18 批准的 Trace 建议（m02698）。

## 约束

- 单字段最多 16,000 字符；密钥字段和 `sk-` 片段脱敏。
- 不记录用户 API Key；修改不触碰 `.env`。
- 保留 `/api/trace` 原始事件接口与 `/api/trace` 面板的模拟失败控制。
- 仅修改 worktree 分支 `feature/trace-spans`。

## Task 1: Trace store 与 Tracer

- 创建 `server/trace.ts`：`openTraceStore`、`createTracer`、`tracedLlmProvider`。
- 测试 `tests/trace.test.ts`：树形父子关系、持久化、脱敏、16K 截断、revision、缺失 trace。
- 运行该测试通过。

## Task 2: 接入 LLM 与工具

- `server/main.ts` 创建共享 tracer，包装 `providers.llm`，把 tracer 传给 engine、Tempo 服务和语音 provider。
- `server/engine.ts` 包装用户轮次、任务步骤、`save_draft` 工具和 `decide` 调用链。
- `server/tempo-service.ts` 包装 assistant 根 span 与工具 span。
- 测试 `tests/trace-integration.test.ts`：engine 用户轮次、步骤/工具、Tempo assistant 和 LLM 原始 prompt/response。

## Task 3: HTTP 与 UI

- `server/http.ts` 增加 `GET /api/traces`、`GET /api/traces/:id`，state 带 trace 版本；仅本机访问。
- `public/trace-view.js` 树形渲染；`public/app.js` 左侧列表与右侧详情；保留模拟失败和原始事件折叠区。
- `public/style.css` 宽弹窗、树节点和状态样式。
- `tests/browser-trace.e2e.mjs` 跑通列表、树、prompt 详情。

## Task 4: 回归与交付

- 更新 README / 设计文档。
- `npm test`、全部浏览器关键测试、`node --check`、`git diff --check`。
- 提交、推送 `main`，确认 CI。
