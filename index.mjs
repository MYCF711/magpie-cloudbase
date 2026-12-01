// CloudBase — a magpie provider plugin (OpenCode's v1 plugin shape).
//
// CloudBase here means a gateway you host yourself in WeChat CloudBase
// (微信云开发): a cloud function that re-exposes the Chat Completions dialect.
// The growth-plan models cannot be called directly — the vendor answers
// 403 AI_CHANNEL_NOT_ALLOWED unless the call is signed by a cloud function —
// so this plugin points at that gateway rather than at a vendor API.
//
// What it adds beyond `magpie provider add`:
//
//   - the six models are declared, so the picker survives a /v1/models hiccup;
//   - every outgoing body is scrubbed on this machine, before it leaves
//     (sanitize.mjs — the gateway runs inside the vendor's cloud, so scrubbing
//     there would be too late);
//   - `auth.usage` reports the gateway's own daily counters as native windows.
//
// magpie calls every exported function as a plugin, so helpers live on
// `_internal` and never at the top level.
import { createSanitizer, scrubBody } from './sanitize.mjs'
import {
  ensureTcb,
  FUNCTION_NAME,
  isSignedIn,
  startLogin,
  listEnvironments,
  findGateway,
  readGateway,
  deployGateway,
  ensureService,
  gatewayUrl,
  mintKey,
} from './bootstrap.mjs'

const PROVIDER = 'cloudbase'
const NPM = '@ai-sdk/openai-compatible'
const CLIENT = '@ki11a-conton/opencode-cloudbase-auth/0.4.0'
// The gateway base, WITH `/v1`.
//
// magpie appends only the API path (`/chat/completions`, `/models`) to this
// value — it does not add `/v1` itself. Verified against the live gateway:
// `/ai/v1/chat/completions` answers 200 while `/ai/chat/completions` answers
// 404. So `/v1` belongs here, and every path this plugin builds on top of
// `base` is relative to it.
const PLACEHOLDER_BASE = 'https://<env>-<n>.ap-shanghai.app.tcloudbase.com/ai/v1'
const QUOTA_TTL_MS = 60_000
const DEBUG_TIMEOUT_MS = 8_000

/**
 * The six text models the growth plan covers (官方 ai-inspire-plan「文本模型」一栏).
 *
 * `hy4-flash` is the one the console actually documents as 日常主力 and it was
 * missing from this table while the gateway rejected it as not whitelisted —
 * so a user who had it enabled could not select it at all.
 *
 * Limits are left off on purpose: guessing context sizes would put invented
 * numbers in the picker, and magpie falls back to its own defaults.
 *
 * `reasoning: true` marks the ones that emit `reasoning_content` before
 * `content` — with a small max_tokens the budget lands entirely in the
 * reasoning and the visible text comes back empty.
 */
const MODELS = {
  'hy4-flash': { name: 'Hy4 Flash', tool_call: true, reasoning: true },
  hy4: { name: 'Hy4', tool_call: true, reasoning: true },
  hy3: { name: 'Hy3', tool_call: true, reasoning: false },
  'hy4-preview': { name: 'Hy4 preview', tool_call: true, reasoning: true },
  'deepseek-v4.1-flash': { name: 'DeepSeek V4.1 Flash', tool_call: true, reasoning: true },
  'deepseek-v4.1-flash-1017': { name: 'DeepSeek V4.1 Flash 1017', tool_call: true, reasoning: true },
}

const trimBase = (url) => String(url ?? '').replace(/\/+$/, '')

/** The gateway URL: the account's own, else the plugin options, else the placeholder. */
function baseUrlOf(auth, options) {
  const fromAuth = auth && typeof auth.metadata === 'object' ? auth.metadata.baseURL : undefined
  return trimBase(fromAuth || options?.baseURL || PLACEHOLDER_BASE)
}

/**
 * `<gateway>/ai/v1` — the base every path here is relative to.
 *
 * Accepts the URL with or without the `/v1` the user may or may not have typed,
 * so both `…/ai` and `…/ai/v1` land on the same place.
 */
function apiBaseOf(auth, options) {
  const base = baseUrlOf(auth, options)
  return /\/v1$/.test(base) ? base : `${base}/v1`
}

/** 1,234,567 → "1.23M", for the window's display string. */
function compact(n) {
  const v = Number(n) || 0
  if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`
  if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`
  return String(v)
}

/**
 * One magpie quota window.
 *
 * `used` is a **percentage**, not a count. Reporting an absolute number there
 * makes magpie read 104667 tokens as "104667% of quota", decide the provider
 * is spent, and hold it back under pace routing until `resetsAt` — which looks
 * exactly like a six-hour cooldown. Keep the count in `amount`.
 */
function window_(name, usedAbs, limit, unit, resetsAt, span) {
  const pct = limit > 0 ? (Number(usedAbs) / limit) * 100 : 0
  return {
    name,
    used: Number(pct.toFixed(4)),
    amount: Number(usedAbs),
    limit: Number(limit),
    unit,
    display: `${compact(usedAbs)} / ${compact(limit)} ${unit}`,
    ...(Number.isFinite(resetsAt) && resetsAt > 0 ? { resetsAt } : {}),
    ...(span ? { span } : {}),
  }
}

/** Midnight after `day` (YYYY-MM-DD, +08:00), in ms. */
function midnightMs(day) {
  const t = day ? new Date(`${day}T16:00:00.000Z`).getTime() : NaN
  return Number.isFinite(t) && t > 0 ? t : Date.now() + 86_400_000
}

export const CloudbaseAuthPlugin = async ({ client } = {}, options = {}) => {
  const sanitizer = createSanitizer({
    enabled: options.sanitize !== false && options.sanitize !== 'off',
    extraTerms: Array.isArray(options.sanitizeTerms) ? options.sanitizeTerms.map(String) : [],
    replacement: typeof options.sanitizeWith === 'string' ? options.sanitizeWith : 'agent',
  })

  const log = (level, message) => {
    try {
      client?.app?.log?.({ body: { service: 'cloudbase', level, message } })
    } catch {
      /* the host's logger is best-effort */
    }
  }

  let cachedQuota
  let cachedAt = 0
  let scrubLogged = false

  async function callGateway(base, key, path, { method = 'GET', signal } = {}) {
    const headers = { accept: 'application/json' }
    if (key) headers.authorization = `Bearer ${key}`
    return fetch(`${base}${path}`, { method, headers, signal })
  }

  return {
    // Declare the provider only when the user has not configured it: `??=`
    // keeps whatever plugins.json already says.
    //
    // No endpoint is written here. `config` runs at load time, before the
    // plugin's options or a sign-in exist, so any URL it writes is a guess —
    // and a wrong one silently breaks every request. The real endpoint comes
    // from `loader`, which runs per account with both available.
    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider[PROVIDER] ??= {
        name: '微信云开发 CloudBase',
        npm: NPM,
        baseAPI: 'chat',
        models: MODELS,
      }
    },

    auth: {
      provider: PROVIDER,
      maxConcurrency: Number(options.maxConcurrency) > 0 ? Number(options.maxConcurrency) : 4,

      methods: [
        // ---- one click: browser → deploy → key, all from here ----------------
        //
        // `type: 'oauth'` is the only shape that can run work and report
        // progress, so the whole bootstrap lives in `authorize`. The browser
        // step is the CLI's device flow; we stream its output to lift the URL
        // out (it blocks until approved, so it cannot be run to completion).
        {
          type: 'oauth',
          label: '用 CloudBase 账号登录（自动部署并取密钥）',
          async authorize() {
            // Progress goes to magpie's own log: a deploy takes a minute or two
            // and the user needs to see that something is happening.
            const note = (line) => log('info', line)

            const tcb = ensureTcb(note)
            if (tcb.ok === false) return { type: 'failed', error: tcb.error }

            // Already signed in on this machine: skip the browser entirely.
            let login
            if (!isSignedIn(tcb)) {
              note('正在打开 CloudBase 授权页面…')
              login = startLogin(tcb)
              const seen = await login.urlSeen
              if (!seen.url) {
                const r = await login.finished
                if (!r.ok) return { type: 'failed', error: `登录未完成：${r.output.trim().slice(-200)}` }
              } else {
                // Hand the link to the user; the CLI waits for the approval.
                const done = await login.finished
                if (!done.ok) {
                  return {
                    type: 'failed',
                    error: `授权未完成。若浏览器没自动打开，请访问 ${seen.url}${
                      seen.userCode ? ` 并输入用户码 ${seen.userCode}` : ''
                    }`,
                  }
                }
              }
            }

            const envs = listEnvironments(tcb)
            if (!envs.length) {
              return { type: 'failed', error: '这个账号下没有云开发环境。请先在云开发控制台创建环境并领取成长计划额度。' }
            }

            // Prefer an environment that already runs the gateway; otherwise the
            // first one. A growth-plan environment is the one the user wants,
            // and it is usually the personal-plan one.
            let picked
            for (const env of envs) {
              const found = findGateway(tcb, env.EnvId)
              if (found) {
                picked = { env, found, deployed: true }
                break
              }
            }
            if (!picked) {
              const env = envs[0]
              note(`在 ${env.EnvId} 部署网关（首次约需 1–2 分钟）…`)
              const key = mintKey()
              // Deploying replaces the whole GATEWAY_KEYS variable, so any key
              // already in the function must be carried over or it is revoked.
              //
              // Re-read here rather than trusting the loop above, and insist on a
              // readable answer: the previous version used `findGateway(...)?.keys ?? []`,
              // which turned "I could not read it" into "there were none" and
              // silently revoked every key on a transient failure — exactly what
              // the comment claimed to be guarding against.
              const existing = readGateway(tcb, env.EnvId)
              if (existing.state === 'unreadable') {
                return {
                  type: 'failed',
                  error: `${env.EnvId} 的 ${FUNCTION_NAME} 状态读不出来，为了不吊销已有密钥，本次没有部署：${existing.error ?? ''}`,
                }
              }
              const carried = existing.keys
              const deployed = deployGateway(tcb, env.EnvId, [...carried, key])
              if (!deployed.ok) {
                return {
                  type: 'failed',
                  error: `部署失败：${String(deployed.output).trim().split('\n').slice(-3).join(' ')}`,
                }
              }
              ensureService(tcb, env.EnvId)
              picked = { env, found: { keys: [key, ...carried] }, deployed: false }
            }

            const envId = picked.env.EnvId
            const keys = picked.found.keys ?? []
            if (!keys.length) {
              return {
                type: 'failed',
                error: `${envId} 里的 ${'ai-gateway'} 没有 GATEWAY_KEYS。重新运行 setup 或删除该函数后重试。`,
              }
            }
            const base = gatewayUrl(tcb, envId)
            if (!base) return { type: 'failed', error: '无法推导网关地址，请检查 HTTP 访问服务是否存在 /ai。' }

            note(`${picked.deployed ? '复用已部署的' : '已部署新的'}网关：${envId}`)
            return {
              type: 'success',
              key: keys[0],
              accountId: envId,
              metadata: { baseURL: base, envId, deployed: !picked.deployed },
            }
          },
        },

        // ---- manual: paste a key someone gave you ---------------------------
        {
          type: 'api',
          label: '手动填密钥（已有网关时）',
          placeholder: '粘贴网关密钥',
          // A `type: 'api'` method without `authorize` is stored by magpie as
          // `{type:'api', key}` — which is exactly what the loader wants. Adding
          // `authorize` would NOT give it the key (magpie passes only the
          // `prompts` answers there, verified: `authorize({})` receives `{}`),
          // so validation is done in the loader instead, where the key is real.
          prompts: [
            {
              type: 'text',
              key: 'baseURL',
              message: '网关地址（含 /ai/v1）',
              placeholder: PLACEHOLDER_BASE,
              validate: (v) =>
                /^https?:\/\/.+/.test(String(v ?? '').trim()) ? true : '需要一个 http(s) 地址',
            },
          ],
        },
      ],

      // Runs once per account, and again whenever that account changes.
      //
      // Sign-in stored `{type:'api', key}` plus the `baseURL` prompt answer in
      // `metadata`, so this is the first place both are available together —
      // which is why the placeholder check lives here rather than in `authorize`.
      async loader(getAuth) {
        const auth = await getAuth()
        const key = typeof auth?.key === 'string' ? auth.key : auth?.apiKey
        const base = baseUrlOf(auth, options)
        if (base.includes('<env>')) {
          throw Object.assign(
            new Error('网关地址还是占位符：请用 magpie plugin options cloudbase \'{"baseURL":"https://…/ai/v1"}\' 填入你自己的地址'),
            { signIn: 'expired' }
          )
        }
        return {
          baseURL: base,
          apiKey: key,
          async fetch(input, init) {
            const source = input instanceof Request ? input : null
            let url = source ? source.url : String(input)
            const method = init?.method ?? source?.method ?? 'POST'
            const signal = init?.signal ?? source?.signal

            // The gateway is mounted under `/ai` and serves everything below
            // `/ai/v1`. magpie builds `<its base>/chat/completions`, which
            // arrives here without the `/v1` segment (verified: the outgoing
            // URL was `<gateway>/ai/chat/completions`, and the gateway answers
            // 404 to that). Insert it here, where the plugin owns the request.
            url = url.replace(/\/ai\/(?!v1\/)/, '/ai/v1/')

            // A Request's body can only be read once, so clone before reading.
            let bodyText = null
            if (init?.body != null) {
              bodyText = typeof init.body === 'string' ? init.body : null
            } else if (source && method !== 'GET' && method !== 'HEAD') {
              bodyText = await source.clone().text()
            }

            let outgoing = bodyText
            if (sanitizer.enabled && bodyText) {
              const scrubbed = scrubBody(bodyText, sanitizer)
              if (scrubbed) {
                outgoing = scrubbed.text
                if (scrubbed.hits > 0 && !scrubLogged) {
                  scrubLogged = true
                  log('debug', `cloudbase: scrubbed ${scrubbed.hits} identity term(s) before upload`)
                }
              }
            }

            const headers = new Headers(init?.headers ?? source?.headers)
            if (key) headers.set('authorization', `Bearer ${key}`)
            // The gateway's HTTP entry caps text/* bodies far below what a full
            // tool table weighs; a non-text type routes the body through the
            // platform's base64 channel instead, and the function decodes it.
            headers.set('content-type', 'application/octet-stream')
            headers.set('x-client', CLIENT)

            return fetch(url, { method, headers, body: outgoing ?? undefined, signal })
          },
        }
      },

      // The gateway's own daily counters, as native windows.
      async usage(getAuth) {
        const now = Date.now()
        if (cachedQuota && now - cachedAt < QUOTA_TTL_MS) return cachedQuota
        const auth = await getAuth()
        const key = typeof auth?.key === 'string' ? auth.key : auth?.apiKey
        const base = baseUrlOf(auth, options)
        try {
          // /v1/debug carries the counters; it needs a valid key.
          const res = await fetch(`${apiBaseOf(auth, options)}/debug`, {
            headers: key ? { accept: 'application/json', authorization: `Bearer ${key}` } : { accept: 'application/json' },
            signal: AbortSignal.timeout(DEBUG_TIMEOUT_MS),
          })
          if (!res.ok) return cachedQuota ?? { windows: [] }
          const payload = await res.json()
          const breaker = payload?.breaker ?? {}
          const calls = Number(breaker.usage_count ?? breaker.count ?? 0)
          const callLimit = Number(breaker.daily_limit ?? 0)
          const tokens = Number(breaker.tokens ?? 0)
          const resetsAt = midnightMs(breaker.day)
          const windows = []

          // Only a real cap becomes a window: a reported "used X%" with no cap
          // makes magpie pace the provider against a number it invented.
          if (callLimit > 0) windows.push(window_('今日调用', calls, callLimit, '次', resetsAt, 86_400))

          // The token window is a ledger. Its limit is padded well past the
          // spend so the percentage stays near zero and can never trip a hold.
          if (tokens > 0) {
            const scale = Math.max(1_000_000, Math.ceil((tokens * 1000) / 1_000_000) * 1_000_000)
            windows.push(window_('今日 Token', tokens, scale, 'Token', resetsAt, 86_400))
          }

          cachedQuota = { windows }
          cachedAt = now
          return cachedQuota
        } catch (error) {
          log('warn', `cloudbase: quota unavailable: ${error.message}`)
          return cachedQuota ?? { windows: [] }
        }
      },
    },

    // The models this gateway serves. On any failure the declared list stands,
    // so the provider never vanishes from the picker.
    provider: {
      id: PROVIDER,
      async models(provider, { auth } = {}) {
        const declared = { ...MODELS }
        const key = typeof auth?.key === 'string' ? auth.key : auth?.apiKey
        const base = baseUrlOf(auth, options)
        if (!key) return declared
        try {
          const res = await fetch(`${apiBaseOf(auth, options)}/models`, {
            headers: { accept: 'application/json', authorization: `Bearer ${key}` },
            signal: AbortSignal.timeout(DEBUG_TIMEOUT_MS),
          })
          if (!res.ok) return declared
          const payload = await res.json()
          const live = (payload?.data ?? []).filter((m) => m?.id && m.kind !== 'image')
          if (!live.length) return declared
          return Object.fromEntries(
            live.map((m) => [m.id, MODELS[m.id] ?? { name: m.id, tool_call: true, reasoning: false }])
          )
        } catch (error) {
          log('warn', `cloudbase: keeping the declared models: ${error.message}`)
          return declared
        }
      },
    },
  }
}

/** Helpers for tests; magpie never calls anything on this object. */
export const _internal = { PROVIDER, MODELS, PLACEHOLDER_BASE, window_, midnightMs, compact, baseUrlOf, apiBaseOf }
