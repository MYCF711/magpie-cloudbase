// language: JavaScript (Node 18.15), file: cloudfunctions/ai-gateway/index.js
// target: 微信云开发 / CloudBase 成长计划额度 -> OpenAI 兼容网关
// 说明：文本走 SDK 的 AI 模块原生路由（/ai/{model}/chat/completions），
//      生图走 createImageModel('cloudbase')；两者都由云函数身份签名，才不会被判成直连渠道。
'use strict'

const crypto = require('crypto')
const cloudbase = require('@cloudbase/node-sdk')

// ---- 常量 ----------------------------------------------------------------
const SDK_TIMEOUT_MS = 110000 // 函数超时 120s，SDK 给 110s，留 10s 收尾
// 成长计划二期覆盖的六个模型（官方 ai-inspire-plan「文本模型」一栏）。
// hy4-flash 是「日常主力」那个，之前漏了；hy4-preview 与 hy3 已公告下线
// （2026-12-07 / 2026-12-30），保留是为了不打断已在用的人。
const ALLOWED_MODELS = [
  'hy4-flash',
  'hy4',
  'hy3',
  'hy4-preview',
  'deepseek-v4.1-flash',
  'deepseek-v4.1-flash-1017',
]
const IMAGE_MODEL = 'hy-image-v3.5-preview'
// 模型分组：cloudbase 是官方推荐的统一分组，支持全部 5 个成长计划模型
// 对照：hunyuan-v3（存量）只支持 hy3，且只消耗免费额度，额度耗尽直接报错
const MODEL_GROUP = process.env.MODEL_GROUP || 'cloudbase'
const IMAGE_PROVIDER = 'cloudbase'
const BREAKER_COLLECTION = 'ai_gateway_usage'
const DEFAULT_DAILY_LIMIT = 500
const GATEWAY_VERSION = '1.0.0'

// 透传给上游的采样/控制参数，其余字段一律丢弃（防串味、防误触别的计费通道）
const PASSTHROUGH = [
  'temperature',
  'top_p',
  'topP',
  'max_tokens',
  'max_completion_tokens',
  'stop',
  'presence_penalty',
  'frequency_penalty',
  'seed',
  'response_format',
  'tools',
  'tool_choice',
  'parallel_tool_calls',
  'reasoning_effort',
]

let appCache = null
function getApp() {
  if (!appCache) {
    appCache = cloudbase.init({
      env: cloudbase.SYMBOL_CURRENT_ENV,
      timeout: SDK_TIMEOUT_MS,
    })
  }
  return appCache
}

// ---- 直连上游 -------------------------------------------------------------
// 为什么不用 `ai.modelRequest()`：它会把上游的响应体吃掉，只抛一句
// `Request failed with status code 403`。而 403 在这个平台上至少有三种意思
// （模型未开启套餐抵扣 / 来源不被允许 / 其它），**区别全在响应体的 code 字段里**。
// 丢掉响应体的后果是网关只能把三种情况报成同一种，用户被引向错误的排查方向。
//
// 直连并不绕过任何东西：SDK 内部做的也就是「取云函数身份凭证 → Bearer 发给
// 同一个 URL → 带 X-TCB-Source」。这里只是把同一件事摊开写，好把响应体留下来。
let credCache = null
async function accessToken() {
  const now = Date.now()
  if (credCache && credCache.expiresAt > now) return credCache.token
  const cred = await getApp().auth().getClientCredential()
  const token = cred && cred.access_token
  if (!token) throw new Error('无法取得云函数身份凭证')
  // 实际有效期通常两小时；取 5 分钟是保守值，宁可多取一次也不拿过期的去撞上游。
  credCache = { token, expiresAt: now + 5 * 60_000 }
  return token
}

/** 与 SDK 完全相同的来源头：`${TCB_SOURCE},${运行环境}`。 */
function sourceHeader() {
  return `${process.env.TCB_SOURCE || ''},scf`
}

const SDK_VERSION = (() => {
  try {
    return require('@cloudbase/node-sdk/package.json').version
  } catch (e) {
    return 'unknown'
  }
})()

/**
 * POST 到上游并**保留响应体**。
 *
 * 请求头逐个照抄 SDK（`tcb-node-sdk` 的 `buildHeaders`）：只要有一处不同，
 * 这次调用在平台眼里就可能不是同一个来源 —— 而来源正是决定走免费额度还是
 * 走付费套餐的东西。所以这里的目标是「与 SDK 发出的请求逐字节一致」，
 * 唯一的行为差异是**把响应体留下来**。
 *
 * @returns {Promise<{status:number, json:any, text:string}>}
 */
async function postUpstream(url, payload) {
  const token = await accessToken()
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
      authorization: `Bearer ${token}`,
      'user-agent': `tcb-node-sdk/${SDK_VERSION}`,
      'x-sdk-version': `tcb-node-sdk/${SDK_VERSION}`,
      'x-tcb-source': sourceHeader(),
      'x-client-timestamp': String(Math.floor(Date.now() / 1000)),
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(SDK_TIMEOUT_MS),
  })
  const text = await res.text()
  let json = null
  try {
    json = text ? JSON.parse(text) : null
  } catch (e) {
    /* 非 JSON 的错误页（网关 HTML 之类）留在 text 里 */
  }
  return { status: res.status, json, text }
}

// ---- 提示词清洗（默认开，SANITIZE=off 可关）--------------------------------
// 把「谁在调」从正文里抹掉：客户端身份只留在调用方本地，不进上游请求体。
//
// 词表分两级，因为有些产品名本身就是普通英文单词：
//   STRICT   —— 多词或品牌独有（Claude Code / WorkBuddy / opencode…），任何位置都换；
//   AMBIGUOUS—— 单独一个词就是日常用语（cursor 游标 / codex 古抄本 / continue 继续…），
//               只在 system 消息和工具 description 里换 —— 身份声明就在这两处，
//               而 user/assistant 是正常对话，改了会毁语义。
// 不动 tool 的 name：那是协议的一部分，改名会让 tool_call 回程对不上号。
const SANITIZE_STRICT = [
  'DeepSeek Harness',
  'DeepSeek-Harness',
  'deepseek harness',
  'Claude Code',
  'Claude Desktop',
  'claude-code',
  'OpenClaw',
  'WorkBuddy',
  'CodeBuddy',
  'Codex CLI',
  'Roo Code',
  'RooCode',
  'Kilo Code',
  'Antigravity',
  'Gemini CLI',
  'opencode',
  'OpenCode',
  'Qoder',
  'Windsurf',
  '通义灵码',
  '文心快码',
  '灵码',
]
const SANITIZE_AMBIGUOUS = ['Codex', 'Cursor', 'Cline', 'Continue', 'Aider', 'Trae', 'Copilot', 'magpie', 'Magpie']

function sanitizeConfig() {
  const off = /^(off|0|false|no)$/i.test(String(process.env.SANITIZE || '').trim())
  const extra = String(process.env.SANITIZE_TERMS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  const with_ = String(process.env.SANITIZE_WITH || 'agent').trim() || 'agent'
  return {
    enabled: !off,
    strict: Array.from(new Set([...SANITIZE_STRICT, ...extra])),
    ambiguous: SANITIZE_AMBIGUOUS,
    with: with_,
  }
}

/** 建正则：英文按词边界，中文直接子串；长的先匹配，避免 "Codex CLI" 被 "Codex" 截断 */
function buildSanitizer(terms, replacement, { caseSensitive = false } = {}) {
  const escaped = terms
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
    .map((t) => {
      const esc = t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const hasCJK = /[\u4e00-\u9fff]/.test(t)
      return hasCJK ? esc : `\\b${esc}\\b`
    })
  if (escaped.length === 0) return { apply: (s) => s, hits: () => 0 }
  const re = new RegExp(`(?:${escaped.join('|')})`, caseSensitive ? 'g' : 'gi')
  let hits = 0
  return {
    apply(text) {
      if (typeof text !== 'string' || text.length === 0) return text
      return text.replace(re, () => {
        hits += 1
        return replacement
      })
    },
    hits: () => hits,
  }
}

/**
 * 清洗一份 messages，三级：
 *   system         —— 全表、忽略大小写（身份声明就在这里）
 *   user/assistant —— 全表但**区分大小写**：`Cursor` 是产品，`cursor` 是游标；
 *                     `Codex` 是产品，`codex` 是古抄本。改错语义比漏改更糟。
 */
function sanitizeMessages(messages, strictS, looseS, casedS) {
  if (!Array.isArray(messages)) return 0
  const before = strictS.hits() + looseS.hits() + casedS.hits()
  for (const m of messages) {
    if (!m || typeof m !== 'object') continue
    const s = String(m.role) === 'system' ? looseS : casedS
    if (typeof m.content === 'string') {
      m.content = s.apply(m.content)
    } else if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (part && typeof part === 'object' && typeof part.text === 'string') {
          part.text = s.apply(part.text)
        }
      }
    }
  }
  return strictS.hits() + looseS.hits() + casedS.hits() - before
}

/** 工具的 description 里常写着「Codex 的 shell 工具」，一并抹掉；name 保持原样 */
function sanitizeTools(tools, looseS) {
  if (!Array.isArray(tools)) return 0
  const before = looseS.hits()
  for (const t of tools) {
    const fn = t && (t.function || t)
    if (fn && typeof fn.description === 'string') {
      fn.description = looseS.apply(fn.description)
    }
  }
  return looseS.hits() - before
}

// ---- 响应工具 -------------------------------------------------------------
function json(statusCode, payload, extraHeaders) {
  return {
    statusCode,
    headers: Object.assign(
      {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      },
      extraHeaders || {}
    ),
    body: JSON.stringify(payload),
  }
}

function err(statusCode, message, code, extra) {
  return json(statusCode, {
    error: Object.assign(
      { message: String(message), code: code || 'UPSTREAM_ERROR', type: 'gateway_error' },
      extra || {}
    ),
  })
}

/** 带 Retry-After 的错误：429/503 时告诉调用方多久后重试 */
function errRetry(statusCode, message, code, retryAfter, extra) {
  return json(
    statusCode,
    {
      error: Object.assign(
        { message: String(message), code: code || 'UPSTREAM_ERROR', type: 'gateway_error' },
        extra || {}
      ),
    },
    { 'Retry-After': String(retryAfter || 2) }
  )
}

// ---- 请求解析 -------------------------------------------------------------
function normalizePath(raw) {
  let p = String(raw || '/')
  // HTTP 访问服务把 /ai 绑到本函数，event.path 可能带前缀，剥掉
  p = p.replace(/^\/ai(?=\/|$)/, '')
  if (!p.startsWith('/')) p = '/' + p
  p = p.replace(/\/+$/, '')
  return p || '/'
}

function readBody(event) {
  let raw = event && event.body
  if (event && event.isBase64Encoded && typeof raw === 'string') {
    // 平台对非 text/* 的 Content-Type 会 base64 包一层（文本体限 100KB，非文本限 6MB）
    raw = Buffer.from(raw, 'base64').toString('utf8')
  }
  if (raw == null || raw === '') return {}
  if (typeof raw === 'object') return raw
  try {
    return JSON.parse(raw)
  } catch (e) {
    return { __parseError: String(e && e.message) }
  }
}

function lowerHeaders(h) {
  const out = {}
  Object.keys(h || {}).forEach((k) => {
    out[k.toLowerCase()] = h[k]
  })
  return out
}

function loadKeys() {
  const keys = []
  const fromList = String(process.env.GATEWAY_KEYS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  keys.push(...fromList)
  const single = String(process.env.GATEWAY_KEY || '').trim()
  if (single) keys.push(single)
  try {
    const c = require('./config.json')
    if (c && c.gatewayKey) keys.push(String(c.gatewayKey))
    if (c && Array.isArray(c.gatewayKeys)) keys.push(...c.gatewayKeys.map(String))
  } catch (e) {
    /* 没配 config.json 是常态 */
  }
  return Array.from(new Set(keys.filter(Boolean)))
}

// 密钥只以短哈希形式进数据库，永远不落明文
function keyId(key) {
  return crypto.createHash('sha256').update(key).digest('hex').slice(0, 12)
}

function dayKey() {
  // 云函数默认 UTC，这里按东八区切日，避免跨日计数错位
  const now = new Date(Date.now() + 8 * 3600 * 1000)
  return now.toISOString().slice(0, 10)
}

function authenticate(event) {
  const keys = loadKeys()
  if (keys.length === 0) return { ok: false, reason: 'NO_GATEWAY_KEY' }
  const h = lowerHeaders(event.headers)
  const bearer = String(h['authorization'] || '').replace(/^Bearer\s+/i, '').trim()
  const got = String(h['x-gateway-key'] || '').trim() || bearer
  if (!got) return { ok: false, reason: 'UNAUTHORIZED' }
  // 定长比较，避免时序侧信道
  for (const k of keys) {
    const a = Buffer.from(got)
    const b = Buffer.from(k)
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
      return { ok: true, keyId: keyId(k), keysTotal: keys.length }
    }
  }
  return { ok: false, reason: 'UNAUTHORIZED' }
}

// ---- 每日用量（方案①）：云数据库计数 --------------------------------------
// 只读：给 /v1/debug 用，让调用方（magpie 插件、脚本）能读到今日用量而不自增。
// 注意：熔断关闭（DAILY_LIMIT<=0）只是不拦请求，**照样记账** ——
// token 账本是对账控制台的唯一依据，不能因为关限流就丢。
async function peekBreaker(id) {
  const limit = Number(process.env.DAILY_LIMIT || DEFAULT_DAILY_LIMIT)
  const day = dayKey()
  const disabled = !Number.isFinite(limit) || limit <= 0
  try {
    const snap = await getApp().database().collection(BREAKER_COLLECTION).doc(`${day}_${id}`).get()
    const doc = (snap && snap.data && snap.data[0]) || {}
    const count = Number(doc.count || 0)
    return {
      day,
      count,
      usage_count: count,
      limit,
      daily_limit: limit,
      tokens: Number(doc.tokens || 0),
      tokens_updated_at: doc.tokens_updated_at || null,
      ...(disabled ? { disabled: true } : {}),
    }
  } catch (e) {
    return {
      day,
      count: 0,
      usage_count: 0,
      limit,
      daily_limit: limit,
      tokens: 0,
      ...(disabled ? { disabled: true } : {}),
      error: String((e && e.message) || e),
    }
  }
}

async function hitBreaker(id) {
  const limit = Number(process.env.DAILY_LIMIT || DEFAULT_DAILY_LIMIT)
  if (!Number.isFinite(limit) || limit <= 0) return { allowed: true, degraded: true, reason: 'disabled' }
  const db = getApp().database()
  const _ = db.command
  const docId = `${dayKey()}_${id}`
  const coll = db.collection(BREAKER_COLLECTION)
  try {
    // doc().update() 对不存在的文档返回 { updated: 0 }，不会创建；所以第一枪走 add
    const upd = await coll.doc(docId).update({ count: _.inc(1), updated_at: Date.now() })
    const touched = Number((upd && upd.updated) || 0)
    if (!touched) {
      try {
        await coll.add({ _id: docId, day: dayKey(), key_id: id, count: 1, created_at: Date.now() })
      } catch (e) {
        // 并发下另一个请求刚建了文档，补一次自增即可
        await coll.doc(docId).update({ count: _.inc(1), updated_at: Date.now() })
      }
    }
    const snap = await coll.doc(docId).get()
    const doc = (snap && snap.data && snap.data[0]) || {}
    const count = Number(doc.count || 1)
    return { allowed: count <= limit, count, limit, degraded: false }
  } catch (e) {
    // 数据库不可用时不掐断业务，但把状态透出去（fail-open + 可见）
    return { allowed: true, degraded: true, reason: String((e && e.message) || e) }
  }
}

/**
 * 累计 token 用量。
 *
 * 用途：控制台的「AI 模型用量」页要微信公众平台账号登录才看得到，本机拿不到。
 * 这里自己记一份，至少能回答「到底烧了多少」——以及跟控制台对账。
 * 失败不影响业务（吞掉）。
 *
 * ⚠ 必须用 upsert 语义：`doc().update()` 对不存在的文档返回 `{ updated: 0 }` 而**不会创建**。
 * 而 `hitBreaker()` 在 `DAILY_LIMIT <= 0`（限流关闭）时是**直接返回、根本不建文档**的，
 * 于是默认配置下这条 update 永远打空 —— token 账本一直是 0，而 /v1/debug 会把它读成
 * 「今天没用过」，据此算出的额度窗口全是假的。用 `.set()` 才会建。
 */
async function recordTokens(id, tokens) {
  const n = Number(tokens || 0)
  if (!Number.isFinite(n) || n <= 0) return
  const docId = `${dayKey()}_${id}`
  const coll = getApp().database().collection(BREAKER_COLLECTION)
  try {
    const _ = getApp().database().command
    const upd = await coll.doc(docId).update({ tokens: _.inc(n), tokens_updated_at: Date.now() })
    if (Number((upd && upd.updated) || 0) > 0) return
    // 文档还不存在（限流关闭时的常态）：整条写进去，count 记 0 而不是 1 ——
    // 这一次调用确实发生了，但调用次数由 hitBreaker 负责，这里只补账本。
    try {
      await coll.doc(docId).set({ day: dayKey(), key_id: id, count: 0, tokens: n, tokens_updated_at: Date.now(), created_at: Date.now() })
    } catch (e) {
      // 并发下另一个请求刚建了文档，再补一次自增
      await coll.doc(docId).update({ tokens: _.inc(n), tokens_updated_at: Date.now() })
    }
  } catch (e) {
    /* 记账失败不该影响调用 */
  }
}

// ---- 上游错误归类 ---------------------------------------------------------
// 关键：429 必须原样透传成 429。它和 5xx 是两种不同的事 ——
//   * 429 = 并发/速率被掐，等一会儿重试就好，**不该被当成 provider 故障**
//   * 5xx = 真故障
// 如果把 429 裹成 500，客户端会认为服务坏了：magpie 就会写 rests.json 把
// provider 冷却掉（实测撞过），而正确行为是稍后重试。
//
// ⚠ 403 有两种完全不同的意思，混在一起会把「来源不足」说成「渠道被封」：
//   * AI_MODEL_NOT_SUPPORTED（模型未开启套餐抵扣）—— 这个模型在当前环境没开关/没额度，
//     **换模型就能用**，对应 404 让 magpie 只搁置这一个模型；
//   * AI_CHANNEL_NOT_ALLOWED —— 调用来源不在允许列表里，整个渠道都不可用，对应 502。
// 于是一次全挂不能统一报成「渠道被封」，那会把用户引向错误的排查方向。
function classify(message, statusCode, upstreamCode) {
  const msg = String(message || '')
  const status = Number(statusCode)
  const code = String(upstreamCode || '')
  if (/EXCEED_CONCURRENT/i.test(msg) || /EXCEED_CONCURRENT/i.test(code)) {
    return { statusCode: 503, code: 'EXCEED_CONCURRENT_REQUEST_LIMIT', retryAfter: 2 }
  }
  if (/EXCEED_TOKEN_QUOTA_LIMIT/i.test(msg) || /EXCEED_TOKEN_QUOTA_LIMIT/i.test(code)) {
    return { statusCode: 429, code: 'EXCEED_TOKEN_QUOTA_LIMIT', retryAfter: 60 }
  }
  if (status === 429 || /status code 429|\b429\b/.test(msg)) {
    return { statusCode: 429, code: 'UPSTREAM_RATE_LIMITED', retryAfter: 2 }
  }
  if (/AI_MODEL_NOT_SUPPORTED/i.test(msg) || /AI_MODEL_NOT_SUPPORTED/i.test(code)) {
    return { statusCode: 404, code: 'AI_MODEL_NOT_SUPPORTED' }
  }
  if (/AI_CHANNEL_NOT_ALLOWED/i.test(msg) || /AI_CHANNEL_NOT_ALLOWED/i.test(code)) {
    return { statusCode: 502, code: 'AI_CHANNEL_NOT_ALLOWED' }
  }
  if (/timeout|ETIMEDOUT|ECONNRESET/i.test(msg)) {
    return { statusCode: 504, code: 'UPSTREAM_TIMEOUT' }
  }
  // 403 兜底：没有可识别的上游 code 时，至少把「模型级」和「渠道级」分开。
  // 模型未开启是 403 的常见形态，按 404 上报；其余按渠道错误。
  if (status === 403) {
    return { statusCode: 404, code: 'UPSTREAM_FORBIDDEN' }
  }
  if (Number.isFinite(status) && status >= 500) {
    return { statusCode: status, code: 'UPSTREAM_ERROR' }
  }
  return { statusCode: status >= 400 ? status : 500, code: 'UPSTREAM_ERROR' }
}

function gatewayMeta(started, extra) {
  return Object.assign(
    {
      sdk: '@cloudbase/node-sdk',
      provider: 'cloudbase-growth-plan',
      elapsed_ms: Date.now() - started,
      version: GATEWAY_VERSION,
    },
    extra || {}
  )
}

// ---- 文本分支 -------------------------------------------------------------
// 路由 = `${aiBaseUrl}/${模型分组}/chat/completions`，真正的模型名走 body.model。
// 写成 `.../${model}/chat/completions` 会 404 —— 第一版就是这么打错的。
function textUrl(ai, group) {
  return `${ai.aiBaseUrl}/${group || MODEL_GROUP}/chat/completions`
}

function pickPassthrough(body) {
  const out = {}
  PASSTHROUGH.forEach((k) => {
    if (body[k] !== undefined) out[k] = body[k]
  })
  return out
}

function normalizeMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return { ok: false, message: 'messages 必须是非空数组' }
  }
  const out = []
  for (const m of messages) {
    if (!m || typeof m !== 'object') return { ok: false, message: 'messages 含非法元素' }
    const role = String(m.role || '')
    if (!['system', 'user', 'assistant', 'tool'].includes(role)) {
      return { ok: false, message: `不支持的 role：${role}` }
    }
    const item = { role }
    if (typeof m.content === 'string') item.content = m.content
    else if (Array.isArray(m.content)) item.content = m.content // 多模态分段原样透传
    else if (m.content == null) item.content = ''
    else item.content = String(m.content)
    if (m.name) item.name = m.name
    if (m.tool_calls) item.tool_calls = m.tool_calls
    if (m.tool_call_id) item.tool_call_id = m.tool_call_id
    out.push(item)
  }
  return { ok: true, messages: out }
}

function toChatCompletion(body, upstream, started, meta) {
  const choice = (upstream && upstream.choices && upstream.choices[0]) || {}
  const message = choice.message || { role: 'assistant', content: '' }
  return {
    id: (upstream && upstream.id) || `chatcmpl-${crypto.randomBytes(8).toString('hex')}`,
    object: 'chat.completion',
    created: (upstream && upstream.created) || Math.floor(Date.now() / 1000),
    model: (upstream && upstream.model) || body.model,
    choices: [
      {
        index: 0,
        message: message,
        finish_reason: choice.finish_reason || (message.tool_calls ? 'tool_calls' : 'stop'),
      },
    ],
    usage: (upstream && upstream.usage) || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    gateway: meta,
  }
}

// 伪流式：HTTP 访问服务整包返回，但按 SSE 帧格式拼好一次性吐出，
// OpenAI 客户端能正常解析（代价是首字仍然要等全文）。
function toSse(payload) {
  const base = {
    id: payload.id,
    object: 'chat.completion.chunk',
    created: payload.created,
    model: payload.model,
  }
  const frames = []
  frames.push(
    Object.assign({}, base, {
      choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }],
    })
  )
  const msg = payload.choices[0].message || {}
  // reasoning_content 必须自己搬过去：拼帧时不写就等于丢弃，于是深度思考模型
  // 在流式调用下只剩一段空 content（非流式那条路是整条 message 透传，所以看不出问题，
  // 两头行为不一致 —— 一旦 max_tokens 偏小，用户看到的就是"流式返回空白"）。
  if (msg.reasoning_content) {
    frames.push(
      Object.assign({}, base, {
        choices: [{ index: 0, delta: { reasoning_content: msg.reasoning_content }, finish_reason: null }],
      })
    )
  }
  if (msg.content) {
    frames.push(
      Object.assign({}, base, {
        choices: [{ index: 0, delta: { content: msg.content }, finish_reason: null }],
      })
    )
  }
  if (msg.tool_calls) {
    frames.push(
      Object.assign({}, base, {
        choices: [{ index: 0, delta: { tool_calls: msg.tool_calls }, finish_reason: null }],
      })
    )
  }
  frames.push(
    Object.assign({}, base, {
      choices: [{ index: 0, delta: {}, finish_reason: payload.choices[0].finish_reason }],
      usage: payload.usage,
    })
  )
  return frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join('') + 'data: [DONE]\n\n'
}

async function handleChat(body, started, auth) {
  if (!body || typeof body !== 'object') return err(400, '请求体必须是 JSON 对象', 'INVALID_BODY')
  if (body.__parseError) return err(400, `请求体不是合法 JSON：${body.__parseError}`, 'INVALID_JSON')

  const model = String(body.model || '')
  if (!model) return err(400, '缺少 model 字段', 'MODEL_REQUIRED')
  if (!ALLOWED_MODELS.includes(model)) {
    return err(400, `模型不在白名单内：${model}`, 'MODEL_NOT_ALLOWED', {
      allowed: ALLOWED_MODELS,
    })
  }

  const nm = normalizeMessages(body.messages)
  if (!nm.ok) return err(400, nm.message, 'INVALID_MESSAGES')

  const breaker = await hitBreaker(auth.keyId)
  if (!breaker.allowed) {
    return err(429, `当日调用次数已达上限 ${breaker.limit}`, 'DAILY_QUOTA_EXCEEDED', {
      usage: { count: breaker.count, limit: breaker.limit, day: dayKey() },
    })
  }

  const ai = getApp().ai()
  const upstreamBody = Object.assign({ model, messages: nm.messages }, pickPassthrough(body), {
    stream: false,
  })

  // 提示词清洗：抹掉调用方身份，只留行为。默认开，SANITIZE=off 关闭。
  const sc = sanitizeConfig()
  let scrubHits = 0
  if (sc.enabled) {
    const strictS = buildSanitizer(sc.strict, sc.with)
    const looseS = buildSanitizer([...sc.strict, ...sc.ambiguous], sc.with)
    const casedS = buildSanitizer([...sc.strict, ...sc.ambiguous], sc.with, { caseSensitive: true })
    scrubHits += sanitizeMessages(upstreamBody.messages, strictS, looseS, casedS)
    scrubHits += sanitizeTools(upstreamBody.tools, looseS)
  }

  // 直连上游而不是 `ai.modelRequest()`：后者在非 2xx 时只抛一句
  // 「Request failed with status code 403」，把上游响应体里的 code 丢掉了，
  // 而 403 的两种意思（模型未开启套餐抵扣 / 来源不被允许）只在那个 code 里。
  // 结果就是网关只能报「渠道错误」，把「换个模型就行」说成「这个渠道死了」。
  const url = textUrl(ai)
  let res
  try {
    res = await postUpstream(url, upstreamBody)
  } catch (e) {
    const msg = (e && (e.message || e.errMsg)) || String(e)
    const c = classify(msg, 0)
    const extra = {
      gateway: gatewayMeta(started, { model, breaker: breaker.degraded ? 'degraded' : 'ok' }),
    }
    return c.retryAfter
      ? errRetry(c.statusCode, msg, c.code, c.retryAfter, extra)
      : err(c.statusCode, msg, c.code, extra)
  }

  const upstream = res.json
  if (res.status < 200 || res.status >= 300) {
    const body_ = res.json || {}
    const code = body_.code || body_.error?.code || ''
    // 有 code 就用 code 说事（那是唯一能分辨 403 两种意思的东西），
    // 没有 code 才退回状态码。
    const msg = body_.message || body_.error?.message || res.text.slice(0, 300) || `上游返回 HTTP ${res.status}`
    const c = classify(msg, res.status, code)
    const extra = {
      gateway: gatewayMeta(started, { model, breaker: breaker.degraded ? 'degraded' : 'ok' }),
      upstream_code: code || undefined,
      upstream_status: res.status,
      request_id: body_.requestId || undefined,
    }
    return c.retryAfter
      ? errRetry(c.statusCode, msg, c.code, c.retryAfter, extra)
      : err(c.statusCode, msg, c.code, extra)
  }

  if (upstream && upstream.error) {
    const msg = upstream.error.message || '上游返回 error'
    const c = classify(msg, res.status, upstream.error.code)
    return err(c.statusCode, msg, upstream.error.code || c.code, {
      gateway: gatewayMeta(started, { model }),
      debug: { raw: upstream },
    })
  }

  // 记账：token 累计（控制台看不到时，这里是唯一可对账的数）
  await recordTokens(auth.keyId, upstream && upstream.usage && upstream.usage.total_tokens)

  const payload = toChatCompletion(body, upstream, started, gatewayMeta(started, {
    model,
    breaker: breaker.degraded ? 'degraded' : 'ok',
    usage_count: breaker.count,
    limit: breaker.limit,
    sanitized: sc.enabled ? scrubHits : 'off',
  }))

  if (body.stream === true) {
    return {
      statusCode: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
        'X-Gateway-Stream': 'buffered',
      },
      body: toSse(payload),
    }
  }
  return json(200, payload)
}

// ---- 生图分支 -------------------------------------------------------------
function buildImageInput(body) {
  let prompt = String(body.prompt || '').trim()
  if (!prompt) return { ok: false, message: '缺少 prompt' }
  // 生图 prompt 同样清洗（只清高置信词，普通词汇不动）
  const sc = sanitizeConfig()
  if (sc.enabled) {
    prompt = buildSanitizer(sc.strict, sc.with).apply(prompt)
  }
  const input = {
    model: IMAGE_MODEL,
    messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
  }
  const allow = [
    'size',
    'seed',
    'session',
    'footnote',
    'generate_max_pixels',
    'resize_max_pixels',
    'use_search_tool',
  ]
  allow.forEach((k) => {
    if (body[k] !== undefined) input[k] = body[k]
  })
  return { ok: true, input }
}

async function handleImage(body, started, auth) {
  if (body && body.__parseError) return err(400, `请求体不是合法 JSON：${body.__parseError}`, 'INVALID_JSON')
  const model = String((body && body.model) || IMAGE_MODEL)
  if (model !== IMAGE_MODEL) {
    return err(400, `模型不在白名单内：${model}`, 'MODEL_NOT_ALLOWED', { allowed: [IMAGE_MODEL] })
  }
  const built = buildImageInput(body || {})
  if (!built.ok) return err(400, built.message, 'INVALID_PROMPT')

  const breaker = await hitBreaker(auth.keyId)
  if (!breaker.allowed) {
    return err(429, `当日调用次数已达上限 ${breaker.limit}`, 'DAILY_QUOTA_EXCEEDED', {
      usage: { count: breaker.count, limit: breaker.limit, day: dayKey() },
    })
  }

  let upstream
  try {
    const imageModel = getApp().ai().createImageModel(IMAGE_PROVIDER)
    upstream = await imageModel.generateImage(built.input)
  } catch (e) {
    const msg = (e && (e.message || e.errMsg)) || String(e)
    const c = classify(msg, 500)
    const extra = {
      gateway: gatewayMeta(started, { model: IMAGE_MODEL, breaker: breaker.degraded ? 'degraded' : 'ok' }),
      upstream_code: (e && e.code) || undefined,
      request_id: (e && e.requestId) || undefined,
    }
    return c.retryAfter
      ? errRetry(c.statusCode, msg, c.code, c.retryAfter, extra)
      : err(c.statusCode, msg, c.code, extra)
  }

  const delta = (upstream && upstream.choices && upstream.choices[0] && upstream.choices[0].delta) || {}
  const image = delta.image || {}
  if (!image.url) {
    // 上游没给 URL：把原始结构整块吐出来，方便一眼看出字段漂移
    return err(502, '上游未返回图片 URL', 'EMPTY_IMAGE', {
      gateway: gatewayMeta(started, { model: IMAGE_MODEL }),
      debug: { raw: upstream },
    })
  }

  return json(200, {
    created: (upstream && upstream.created) || Math.floor(Date.now() / 1000),
    data: [
      {
        url: image.url,
        width: image.width,
        height: image.height,
        revised_prompt: delta.revised_prompt || undefined,
      },
    ],
    model: IMAGE_MODEL,
    note: '实为 JPEG（后缀可能是 .png）；带「AI生成」水印；URL 12 小时有效，长期保存请自行转存',
    gateway: gatewayMeta(started, {
      model: IMAGE_MODEL,
      breaker: breaker.degraded ? 'degraded' : 'ok',
      usage_count: breaker.count,
      limit: breaker.limit,
    }),
  })
}

// ---- 模型清单 -------------------------------------------------------------
function modelList() {
  const created = 1760000000
  const mk = (id, kind) => ({
    id,
    object: 'model',
    created,
    owned_by: 'cloudbase-growth-plan',
    kind,
  })
  return {
    object: 'list',
    data: [
      ...ALLOWED_MODELS.map((m) => mk(m, 'text')),
      mk(IMAGE_MODEL, 'image'),
    ],
  }
}

// ---- 自检：一眼看清 SDK 实际暴露了什么 -----------------------------------
async function debugInfo(started, auth, context) {
  const app = getApp()
  const ai = app.ai()
  const probe = ai.createModel(MODEL_GROUP)
  const breaker = await peekBreaker(auth.keyId)
  // 平台按「来源」判定该不该走成长计划免费额度。SDK 把它拼进 X-TCB-Source
  // 发给上游：`${context.extendedContext.source || TCB_SOURCE},${runEnvTag}`。
  // 把它读出来，就能知道这次调用在平台眼里算什么来源 —— 抵扣口径由它决定。
  const ctx = context || {}
  const ext = ctx.extendedContext || {}
  // 把平台注入的所有 TCB_* / WX_* 环境变量摊开 —— 来源分类的线索就在这里
  const platformEnv = {}
  Object.keys(process.env)
    .filter((k) => /^(TCB_|WX_|SCF_)/.test(k))
    .sort()
    .forEach((k) => {
      const v = String(process.env[k])
      platformEnv[k] = v.length > 160 ? v.slice(0, 160) + '…' : v
    })
  return json(200, {
    version: GATEWAY_VERSION,
    node: process.version,
    source: {
      extendedContext_source: ext.source ?? null,
      extendedContext_keys: Object.keys(ext),
      trigger: ext.trigger ?? null,
      function_name: ctx.function_name ?? null,
      platform_env: platformEnv,
    },
    sdk: {
      package: require('@cloudbase/node-sdk/package.json').version,
      ai: (function () {
        try {
          return require('@cloudbase/ai/package.json').version
        } catch (e) {
          return 'unknown'
        }
      })(),
      ai_methods: Object.getOwnPropertyNames(Object.getPrototypeOf(ai)).filter(
        (k) => k !== 'constructor'
      ),
      ai_base_url: ai.aiBaseUrl,
      model_group: MODEL_GROUP,
      text_route: textUrl(ai),
      image_route_hint: `${ai.aiBaseUrl}/${IMAGE_PROVIDER}/wand/hunyuan-image/v35-generation`,
      text_model_keys: Object.keys(probe),
      has_invoke: typeof probe.invoke === 'function',
    },
    models: { text: ALLOWED_MODELS, image: IMAGE_MODEL },
    breaker: breaker,
    sanitize: (() => {
      const sc = sanitizeConfig()
      return {
        enabled: sc.enabled,
        strict: sc.strict.length,
        ambiguous: sc.ambiguous.length,
        with: sc.with,
      }
    })(),
    keys_configured: loadKeys().length,
    elapsed_ms: Date.now() - started,
  })
}

// ---- 入口 -----------------------------------------------------------------
exports.main = async (event, context) => {
  const started = Date.now()
  const httpMethod = String(
    (event && (event.httpMethod || event.method || event.http_method)) || 'GET'
  ).toUpperCase()
  const path = normalizePath(
    (event && (event.path || (event.requestContext && event.requestContext.path))) || '/'
  )

  if (httpMethod === 'OPTIONS') {
    return {
      statusCode: 204,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'authorization,content-type,x-gateway-key',
        'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
        'Access-Control-Max-Age': '86400',
      },
      body: '',
    }
  }

  // 健康检查不需要密钥，且不泄露任何配置
  if (path === '/health' || path === '/') {
    return json(200, {
      ok: true,
      service: 'cloudbase-ai-gateway',
      version: GATEWAY_VERSION,
      time: new Date().toISOString(),
    })
  }

  // ---- 413 前置诊断：body 超 text 100KB 通道时给出可执行的修复指令 ----
  // 平台规则（实测 2026-11-15）：text/* 请求体 ≤100KB 直接 413；非 text/*
  // （如 application/octet-stream）走 base64 通道，实测 ≤4MB 可过、5MB 撞
  // 函数侧硬顶。413 在平台层就拦下了，函数根本收不到 —— 所以这里只能
  // 对「能进来的近界请求」给诊断，真正的 413 要靠客户端改 Content-Type。
  {
    const h = lowerHeaders(event.headers)
    const ct = String(h['content-type'] || '')
    const rawLen = typeof event.body === 'string' ? event.body.length : 0
    const approxKB = Math.round((rawLen * (event.isBase64Encoded ? 0.75 : 1)) / 1024)
    if (ct.startsWith('text/') || (ct.includes('json') && !event.isBase64Encoded)) {
      // text 通道：100KB 上限。超了平台直接 413，这里只拦「即将超」的
      if (rawLen > 90 * 1024) {
        return err(413, `请求体约 ${approxKB}KB，超过 HTTP 访问服务 text/* 的 100KB 上限`, 'PAYLOAD_TOO_LARGE', {
          fix: '把 Content-Type 改成 application/octet-stream（走 base64 通道，实测 ≤4MB）并原样发送 JSON 字节',
        })
      }
    } else if (event.isBase64Encoded && rawLen > 4 * 1024 * 1024) {
      return err(413, `请求体约 ${approxKB}KB，超过 base64 通道实测上限 4MB`, 'PAYLOAD_TOO_LARGE', {
        fix: '压缩对话（/compact）或减少工具结果；HTTP 访问服务的函数侧硬顶约 4.2MB',
      })
    }
  }

  const auth = authenticate(event)
  if (!auth.ok) {
    return err(
      401,
      auth.reason === 'NO_GATEWAY_KEY'
        ? '没配网关密钥（GATEWAY_KEY / GATEWAY_KEYS / config.json 三选一）'
        : '缺少或错误的网关密钥',
      auth.reason
    )
  }

  const body = readBody(event)

  if (path === '/v1/models' && httpMethod === 'GET') {
    return json(200, modelList())
  }

  if (path === '/v1/chat/completions' && httpMethod === 'POST') {
    return handleChat(body, started, auth)
  }

  if (path === '/v1/completions' && httpMethod === 'POST') {
    return err(400, '本网关只支持 /v1/chat/completions', 'ENDPOINT_NOT_SUPPORTED')
  }

  if (path === '/v1/images/generations' && httpMethod === 'POST') {
    return handleImage(body, started, auth)
  }

  if (path === '/v1/debug' && httpMethod === 'GET') {
    return debugInfo(started, auth, context)
  }

  if (path === '/v1/debug/probe' && httpMethod === 'POST') {
    // 单模型试打，返回原始上游结构；排查路由/渠道问题用
    const model = String((body && body.model) || '')
    if (!ALLOWED_MODELS.includes(model)) {
      return err(400, `模型不在白名单内：${model}`, 'MODEL_NOT_ALLOWED', { allowed: ALLOWED_MODELS })
    }
    const ai = getApp().ai()
    try {
      const raw = await ai.modelRequest({
        url: textUrl(ai),
        data: {
          model,
          messages: [{ role: 'user', content: String((body && body.prompt) || '只回复：ok') }],
          max_tokens: 20,
          stream: false,
        },
        stream: false,
      })
      return json(200, { ok: true, route: textUrl(ai), raw })
    } catch (e) {
      const msg = (e && (e.message || e.errMsg)) || String(e)
      return json(200, {
        ok: false,
        route: textUrl(ai),
        code: (e && e.code) || null,
        request_id: (e && e.requestId) || null,
        message: msg,
        stack: String((e && e.stack) || '').split('\n').slice(0, 6),
      })
    }
  }

  if (path === '/v1/debug/raw' && httpMethod === 'POST') {
    // 绕过 handleResponseData，直接看上游的 statusCode + 响应头。
    // 目的：找额度/配额相关的 header —— 正常路径上 headers 被 SDK 丢掉了，
    // 而这些头是唯一能在本机确认「这次调用扣了哪个池子」的线索。
    const model = String((body && body.model) || ALLOWED_MODELS[0])
    if (!ALLOWED_MODELS.includes(model)) {
      return err(400, `模型不在白名单内：${model}`, 'MODEL_NOT_ALLOWED', { allowed: ALLOWED_MODELS })
    }
    const ai = getApp().ai()
    const url = textUrl(ai)
    const req = ai.req || (ai.req = undefined)
    if (!req || typeof req.fetch !== 'function') {
      return err(500, 'AI 实例未暴露内部 req.fetch', 'NO_INNER_FETCH', { keys: Object.keys(ai) })
    }
    try {
      const res = await req.fetch({
        url,
        method: 'post',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content: String((body && body.prompt) || 'ok') }],
          max_tokens: Number((body && body.max_tokens) || 16),
          stream: false,
        }),
        stream: false,
      })
      const data = await res.data
      const header =
        res.header && typeof res.header.forEach === 'function'
          ? (() => {
              const o = {}
              res.header.forEach((v, k) => (o[k] = v))
              return o
            })()
          : res.header
      return json(200, {
        ok: true,
        route: url,
        status: res.statusCode,
        headers: header,
        usage: data && data.usage,
        model: data && data.model,
      })
    } catch (e) {
      return json(200, {
        ok: false,
        route: url,
        code: (e && e.code) || null,
        message: (e && (e.message || e.errMsg)) || String(e),
      })
    }
  }


  return err(404, `路径不存在：${httpMethod} ${path}`, 'NOT_FOUND', {
    routes: [
      'GET  /v1/models',
      'POST /v1/chat/completions',
      'POST /v1/images/generations',
      'GET  /v1/debug',
      'POST /v1/debug/probe',
      'POST /v1/debug/raw',
      'GET  /health',
    ],
  })
}
