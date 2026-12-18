# 项目级记忆：时伴（Tempo）

本文件只约束当前仓库内工作的编码 Agent，不复制到用户全局 `~/.dsh/AGENTS.md`，也不影响其他项目。

## 调试与准出门禁

1. 修改完成后先运行 `npm test`，再运行与改动相关的浏览器 end-to-end 测试。
2. 调试、发布或部署前必须运行完整评测。评测入口是本机 `http://127.0.0.1:4318/eval`，API 为 `POST /api/eval/runs`，请求体使用 `{"mode":"live"}`；先用 `GET /api/eval/catalog` 确认 `liveAvailable` 为 `true`。
3. 以 `live` 模式为准：评测必须覆盖目录中的全部 Case（包括本次新增 Case），状态为全部 `passed` 且没有任何 `criticalFailure` 才能准出。任何一项失败或未执行，都不得宣称完成、push 或部署。
4. 评测运行记录需要保留 Run ID、模式、模型名、通过/失败状态和失败 Case 列表；失败时先修产品代码，不得通过跳过、删除或放宽评测 Case 来获得通过。
