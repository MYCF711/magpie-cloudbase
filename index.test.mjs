import { expect, test } from 'bun:test'
import { _internal, CloudbaseAuthPlugin } from './index.mjs'

// The host calls a plugin with its input and options; tests need neither.
const hooks = await CloudbaseAuthPlugin({
  client: { auth: { set: async () => {} }, app: { log: async () => {} } },
})
const BASE = 'https://example.test/ai/v1'

const authOf = (key = 'k-1', baseURL = BASE) => ({ type: 'api', key, metadata: { baseURL } })

/** Run `fn` with fetch replaced; returns what was called. */
async function withFetch(impl, fn) {
  const real = globalThis.fetch
  const seen = []
  globalThis.fetch = async (input, init) => {
    seen.push({ url: String(input), init })
    return impl(String(input), init)
  }
  try {
    await fn(seen)
  } finally {
    globalThis.fetch = real
  }
  return seen
}

test('declares the provider without overwriting a configured one', async () => {
  const cfg = {}
  await hooks.config(cfg)
  expect(cfg.provider[_internal.PROVIDER].name).toBe('微信云开发 CloudBase')
  expect(Object.keys(cfg.provider[_internal.PROVIDER].models).sort()).toEqual([
    'deepseek-v4.1-flash',
    'deepseek-v4.1-flash-1017',
    'hy3',
    'hy4',
    'hy4-flash',
    'hy4-preview',
  ])

  const kept = { provider: { [_internal.PROVIDER]: { name: 'Mine' } } }
  await hooks.config(kept)
  expect(kept.provider[_internal.PROVIDER].name).toBe('Mine')
})

test('offers one-click browser sign-in and a manual fallback', () => {
  expect(hooks.auth.provider).toBe(_internal.PROVIDER)
  const types = hooks.auth.methods.map((m) => m.type)
  // oauth carries the bootstrap (it can run work); api is the paste-a-key path.
  expect(types).toContain('oauth')
  expect(types).toContain('api')

  const oneClick = hooks.auth.methods.find((m) => m.type === 'oauth')
  expect(typeof oneClick.authorize).toBe('function')

  const manual = hooks.auth.methods.find((m) => m.type === 'api')
  // No `authorize`: magpie stores {type:'api', key} itself. With an authorize
  // hook magpie passes only the prompt answers (verified: `{}`), never the key,
  // so validation has to happen in the loader.
  expect(manual.authorize).toBeUndefined()
  expect(manual.prompts.map((p) => p.key)).toEqual(['baseURL'])
  expect(typeof hooks.auth.loader).toBe('function')
})

test('the loader refuses a gateway URL that is still a placeholder', async () => {
  const fresh = await CloudbaseAuthPlugin({ client: {} })
  await expect(fresh.auth.loader(async () => ({ type: 'api', key: 'k' }))).rejects.toThrow('占位符')
})

test('the loader signs every request and asks for the octet-stream channel', async () => {
  const loaded = await hooks.auth.loader(async () => authOf())
  expect(loaded.baseURL).toBe(BASE)

  const seen = await withFetch(
    () => new Response('{}', { status: 200 }),
    () => loaded.fetch(`${BASE}/chat/completions`, { method: 'POST', body: '{}' })
  )
  expect(seen[0].init.headers.get('authorization')).toBe('Bearer k-1')
  // text/* bodies are capped low by the gateway; octet-stream routes the body
  // through the platform's base64 channel instead.
  expect(seen[0].init.headers.get('content-type')).toBe('application/octet-stream')
})

test('the loader scrubs agent identity before the body leaves', async () => {
  const loaded = await hooks.auth.loader(async () => authOf())
  const body = JSON.stringify({
    model: 'hy3',
    messages: [{ role: 'system', content: 'You are Codex, a coding agent.' }],
    tools: [{ type: 'function', function: { name: 'bash', description: 'Codex shell tool' } }],
  })
  const seen = await withFetch(
    () => new Response('{}', { status: 200 }),
    () => loaded.fetch(`${BASE}/chat/completions`, { method: 'POST', body })
  )
  const sent = JSON.parse(seen[0].init.body)
  expect(sent.messages[0].content).toBe('You are agent, a coding agent.')
  expect(sent.tools[0].function.description).toBe('agent shell tool')
  // Tool names are the protocol: renaming one breaks the tool_call round trip.
  expect(sent.tools[0].function.name).toBe('bash')
})

test('sanitize:false passes the body through untouched', async () => {
  const plain = await CloudbaseAuthPlugin({ client: {} }, { sanitize: false })
  const loaded = await plain.auth.loader(async () => authOf())
  const body = JSON.stringify({ model: 'hy3', messages: [{ role: 'system', content: 'You are Codex' }] })
  const seen = await withFetch(
    () => new Response('{}', { status: 200 }),
    () => loaded.fetch(`${BASE}/chat/completions`, { method: 'POST', body })
  )
  expect(JSON.parse(seen[0].init.body).messages[0].content).toBe('You are Codex')
})

test('the gateway URL comes from the account first, then the options', async () => {
  // What sign-in stored (prompts land in metadata).
  expect(_internal.baseUrlOf(authOf('k', 'https://account.test/ai/v1'), { baseURL: 'https://opt.test/ai/v1' }))
    .toBe('https://account.test/ai/v1')
  // No account value: the plugin option is used.
  expect(_internal.baseUrlOf({ type: 'api', key: 'k' }, { baseURL: 'https://opt.test/ai/v1' }))
    .toBe('https://opt.test/ai/v1')
  // Neither: the placeholder, which the loader then rejects.
  expect(_internal.baseUrlOf(undefined, undefined)).toBe(_internal.PLACEHOLDER_BASE)
})

test('apiBaseOf supplies a missing /v1 and leaves a present one alone', () => {
  expect(_internal.apiBaseOf({ metadata: { baseURL: 'https://g.test/ai' } }, {})).toBe('https://g.test/ai/v1')
  expect(_internal.apiBaseOf({ metadata: { baseURL: 'https://g.test/ai/v1' } }, {})).toBe('https://g.test/ai/v1')
})

test('a path magpie built without /v1 gets it inserted before sending', async () => {
  const loaded = await hooks.auth.loader(async () => authOf())
  // This is the exact shape magpie produced: the gateway base without /v1.
  const seen = await withFetch(
    () => new Response('{}', { status: 200 }),
    () => loaded.fetch(`${BASE}/chat/completions`.replace('/v1', ''), { method: 'POST', body: '{}' })
  )
  expect(seen[0].url).toBe(`${BASE}/chat/completions`)
  // And a URL that already carries /v1 is not rewritten twice.
  const again = await withFetch(
    () => new Response('{}', { status: 200 }),
    () => loaded.fetch(`${BASE}/chat/completions`, { method: 'POST', body: '{}' })
  )
  expect(again[0].url).toBe(`${BASE}/chat/completions`)
})

test('usage reports a percentage in used, never a raw count', async () => {
  const fresh = await CloudbaseAuthPlugin({ client: {} })
  const payload = { breaker: { day: '2026-12-01', usage_count: 12, daily_limit: 500, tokens: 104_667 } }
  let result
  await withFetch(
    () => new Response(JSON.stringify(payload), { status: 200 }),
    async () => {
      result = await fresh.auth.usage(async () => authOf())
    }
  )

  expect(result.windows.length).toBe(2)
  for (const w of result.windows) {
    // The bug this guards: an absolute count in `used` reads as "104667%",
    // and magpie holds the provider back until the window resets.
    expect(w.used).toBeLessThanOrEqual(100)
    expect(typeof w.amount).toBe('number')
    expect(w.display).toContain('/')
  }
  const tokens = result.windows.find((w) => w.unit === 'Token')
  expect(tokens.amount).toBe(104_667)
  expect(tokens.used).toBeLessThan(1)
})

test('a gateway with no daily cap reports no call window', async () => {
  // A fresh instance: usage() caches its answer for a minute per plugin.
  const fresh = await CloudbaseAuthPlugin({ client: {} })
  const payload = { breaker: { day: '2026-12-01', usage_count: 3, daily_limit: 0, tokens: 10 } }
  let result
  await withFetch(
    () => new Response(JSON.stringify(payload), { status: 200 }),
    async () => {
      result = await fresh.auth.usage(async () => authOf())
    }
  )
  expect(result.windows.some((w) => w.unit === '次')).toBe(false)
  expect(result.windows.some((w) => w.unit === 'Token')).toBe(true)
})

test('an unreachable gateway keeps the model list magpie had', async () => {
  const seen = await withFetch(
    () => {
      throw new Error('offline')
    },
    () => hooks.provider.models({ models: {} }, { auth: authOf() })
  )
  expect(seen.length).toBe(1)
  const models = await hooks.provider.models({ models: {} }, { auth: authOf() })
  expect(Object.keys(models)).toContain('hy4')
})

test('the gateway model list wins, but unknown ids keep their own name', async () => {
  const payload = { data: [{ id: 'hy4' }, { id: 'some-future-model' }, { id: 'img', kind: 'image' }] }
  let models
  await withFetch(
    () => new Response(JSON.stringify(payload), { status: 200 }),
    async () => {
      models = await hooks.provider.models({ models: {} }, { auth: authOf() })
    }
  )
  expect(models.hy4.name).toBe('Hy4')
  expect(models['some-future-model'].name).toBe('some-future-model')
  // Image models are not text models: they stay out of the picker.
  expect(models.img).toBeUndefined()
})

test('midnightMs falls back to a day ahead when the day is unknown', () => {
  const fallback = _internal.midnightMs(undefined)
  expect(fallback).toBeGreaterThan(Date.now())
  expect(_internal.midnightMs('2026-12-01')).toBe(Date.parse('2026-12-01T16:00:00.000Z'))
})
