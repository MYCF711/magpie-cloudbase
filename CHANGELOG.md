# Changelog

## 0.2.0 — 2026-12-01

按 magpie 插件规范重做，成为标准的 provider 插件。

- 包名改为带作用域的 `@ki11a-conton/opencode-cloudbase-auth`；
- 通过官方检查器：0 fail / 0 warn，`--load` 真实 import 通过；
- 提供 `icon.svg`、`registry.json` 条目、MIT 许可证、publish 工作流；
- 本机清洗改为在 `loader` 的 `fetch` 中执行，出网前抹掉身份词；
- 修：`/v1` 段缺失导致 404 —— magpie 只拼 API 路径，插件现在自行补全；
- 修：`authorize` 拿不到密钥（magpie 只传 prompts 答案），改为交给 magpie 原生保存 key；
- 修：额度窗口把绝对值塞进 `used` 会被读成百分比并挂起 provider，改为百分比 + `amount`；
- 测试从 15 项扩到 14 个用例 / 41 个断言，全部离线。

## 0.1.0

首个可有可无的版本，未发 npm。
