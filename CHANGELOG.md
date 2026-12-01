# Changelog

## 0.4.1 — 2026-12-02

修实测暴露的问题：403 的两种意思被混成一种、漏了一个模型、记账静默失效、
`setup.mjs` 重新部署会吊销其它机器的钥匙、`.gitignore` 根本没在忽略密钥文件。

逐条都是对着真实环境验过的，不是读代码猜的。

- **修（严重）**：`setup/setup.mjs` 重新部署会**吊销函数里所有其它钥匙**。
  0.4.0 只修了插件里那条路径（`bootstrap.mjs` 的 `deployGateway` 接受完整列表），
  命令行这条仍是 `GATEWAY_KEYS: key` 单把写入 —— 而 CHANGELOG 明写「要轮换钥匙就重跑
  这个脚本」，正好踩中。现在部署前先 `fn detail` 读回已有钥匙并合并；**读失败是硬停**，
  不会把「读不到」当成「没有」，另给 `--reset-keys` 作为显式清空开关。
- **修（严重）**：403 被统一报成 `AI_CHANNEL_NOT_ALLOWED`（502，「渠道被封」），
  而实际最常见的是 `AI_MODEL_NOT_SUPPORTED`（「模型未开启套餐抵扣」）——
  换模型就能用，跟渠道无关。实测 hy4 / deepseek-v4.1-flash / hy4-flash 都返回后者、
  hy3 正常。现在两者分开：模型级 → 404（只搁置这一个模型），渠道级 → 502。
- **修**：`GATEWAY_KEYS` 之外的 `setup/.gitignore` 写错了路径基准 —— 该文件里的
  `setup/cloudbaserc.json` 实际匹配 `setup/setup/cloudbaserc.json`，**真实的密钥文件从来没被忽略**，
  每次跑完都以未跟踪文件形式躺在 `git status` 里。已改为相对本目录的 `cloudbaserc.json`。
- **修**：token 账本一直是 0。`recordTokens` 用 `doc().update()`，而该调用对不存在的文档
  返回 `{updated:0}` 且**不创建**；`DAILY_LIMIT<=0`（默认）时 `hitBreaker` 直接返回、根本不建文档
  —— 所以两条路叠起来账本永远打空，`/v1/debug` 于是报告「今天没用过」。
  改为 update 未命中时 `set()` 补建。
  （代码已改并测过量值语义；**端到端未验**：本次测试环境的数据库服务本身没开通，
  `add` / `set` / `createCollection` 一律 `RESOURCE_NOT_FOUND`，所以这里只验到
  「DB 不可用时不影响调用」——`/v1/debug` 如实带 `error` 字段。）
- **修**：伪流式（SSE）丢了 `reasoning_content`。深度思考模型的可见内容为空时，
  流式调用返回整段空 `content`，而非流式那条路是整条 `message` 透传、行为不一致。
  现在 reasoning 单独拼一帧。
- **新增**：`hy4-flash`。官方成长计划二期文本模型有六个，网关白名单和插件模型表都只有五个
  —— 用户在控制台开了 hy4-flash 也选不到，选到也会被网关以「不在白名单」拒掉。
- 修：`CLIENT` 里的版本号仍写 `0.1.0`（0.4.0 时漏改），出站 `x-client` 头现在报真实版本。
- 测试 27 个用例 / 74 个断言，全部通过。

### 不发 npm（有意）

仓库不提供 `publish:npm` 脚本与 `release.yml`，脚手架检查器的三项 npm 红线因此保持红。
这不是漏配：本包靠 `magpie plugin add github:ki11a-Conton/magpie-cloudbase` 直接装，
上游不打算往 registry 发。

### 已知边界（实测，不是推测）

- 非小程序来源调用**不抵扣成长计划名额**。官方公告原文：「云函数与云托管**必须由小程序发起
  调用**」，Web 页面、脚本、第三方系统、AI 工具一律改从套餐额度扣除；套餐不是资源点套餐时
  调用直接失败。当前环境（体验版 `baas_trial`）表现出来的就是
  `403 AI_MODEL_NOT_SUPPORTED / 模型未开启套餐抵扣`。本插件让 magpie 能用这把钥匙，
  但用掉的不是那 10 亿 —— 这一点 README 里也写清了。

## 0.4.0 — 2026-12-01

一键登录：浏览器授权后自动部署网关并取密钥，用户全程不碰密钥。

- 新增 `bootstrap.mjs`：插件内的自动配置（登录、选环境、部署、读密钥、推导地址）；
- 登录方式改为两种：`oauth`（一键，浏览器授权）与 `api`（手动粘贴，保留给已有网关）；
- 已登录时跳过浏览器，直接复用已部署的网关；
- 没有 CLI 时自动装到 magpie 配置目录（约 20MB，仅一次）；
- **修（严重）**：部署会整体替换 `GATEWAY_KEYS`，用单把钥匙部署会吊销函数里其余的钥匙
  —— 实测导致正在使用的第二把钥匙立刻 401。现在部署接受完整列表，且一键流程会先读回
  已有钥匙再合并，不会因为一次检测失败而静默吊销；
- 修：`packageRoot` 用 `URL.pathname` 会得到 `%20` 编码路径，改用 `fileURLToPath`；
- 测试增至 25 个用例 / 65 个断言。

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
