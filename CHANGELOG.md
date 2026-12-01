# Changelog

## 0.3.0 — 2026-12-01

一条命令从零到能用：`node setup/setup.mjs`。

- 新增 `setup/`：网关云函数 + 部署脚本；
- 脚本自动完成：检查登录 → 选环境 → 生成本机专属密钥 → 部署函数 →
  建 `/ai` 访问服务 → 推导网关地址 → 写入 magpie 插件配置 → 登录 → 发一次真实请求；
- 密钥现场随机生成，每台机器一把，不入库、不回显明文（只打指纹）；
- 支持 `--dry-run`（只看不做）与 `--env <id>`（跳过选择）；
- 修：Windows 上含空格路径导致 CLI 调用失败（`.cmd` 走单条命令行，`.exe` 关掉 shell）；
- 修：`tcb service list` 不返回域名，改由 `env detail` 的 StaticDomain + Region 推导；
- 修：部署时可能弹出「是否使用默认配置」把脚本挂死，改为喂入确认；
- 从公开版网关移除 `trymodel` / `probeurl` 两个诊断端点（可绕白名单 / 可对外发请求）。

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
