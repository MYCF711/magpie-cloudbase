/**
 * Everything the plugin needs to bootstrap a gateway, done from inside magpie.
 *
 * The plugin runs in Bun's host, which is a real Bun process: child processes,
 * the filesystem and cron are all available. That is what makes a one-click
 * setup possible — the provider can log the user in through the browser, deploy
 * the cloud function, and read back the key it just created.
 *
 * The load-bearing trick is *streaming* the login: `tcb login` blocks until the
 * user approves in the browser, so it can never be run to completion
 * synchronously. We read its output as it arrives, lift the authorization link
 * out of it, and hand that to the user (and try to open it).
 *
 * Verified against the real CLI:
 *   - already signed in  → prints 「您已登录」 and exits, no link; we just move on
 *   - not signed in      → prints the cli-auth URL and a 用户码; we capture both
 */
import { spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const FUNCTION_NAME = 'ai-gateway'
const AUTH_FILE = path.join(os.homedir(), '.config', '.cloudbase', 'auth.json')

/** Quote one token for a shell; a path with spaces would otherwise split. */
const quote = (value) => {
  const s = String(value)
  if (/^[A-Za-z0-9_@%+=:,./\\<>-]+$/.test(s)) return s
  return `"${s.replace(/"/g, '\\"')}"`
}

/**
 * Where the CloudBase CLI is.
 *
 * The plugin is installed under magpie's plugin folder, so it has no
 * `node_modules` of its own to walk up from. tcb lives either on PATH or, when
 * the user ran the setup script, in the checkout they cloned — where a local
 * `~/.magpie-cloudbase` cache is the reliable guess. npx is the last resort.
 */
export function resolveTcb() {
  const bin = process.platform === 'win32' ? 'tcb.cmd' : 'tcb'

  const onPath = String(process.env.PATH ?? '')
    .split(path.delimiter)
    .filter(Boolean)
    .map((dir) => path.join(dir, bin))
    .find((candidate) => fs.existsSync(candidate))
  if (onPath) return { cmd: onPath, pre: [], how: 'PATH' }

  // The setup script installs the CLI into this plugin's own cache.
  const cached = path.join(pluginCacheDir(), 'node_modules', '.bin', bin)
  if (fs.existsSync(cached)) return { cmd: cached, pre: [], how: 'cache' }

  return {
    cmd: process.platform === 'win32' ? 'npx.cmd' : 'npx',
    pre: ['--yes', '--package', '@cloudbase/cli', 'tcb'],
    how: 'npx',
  }
}

/** A writable directory for the CLI and its scratch files. */
export function pluginCacheDir() {
  const base = process.env.MAGPIE_CONFIG_DIR || path.join(os.homedir(), '.config', 'magpie')
  return path.join(base, 'cloudbase-setup')
}

/**
 * The CLI, installing it into this plugin's own cache when it is nowhere else.
 *
 * A plugin cannot assume the user has `tcb` on PATH or a checkout with
 * `node_modules` in it — the plugin folder magpie loads has neither. Installing
 * a private copy under magpie's config dir is the only path that works for
 * everyone, and it happens once (about 20 MB).
 *
 * @param {(line: string) => void} [onProgress]
 */
export function ensureTcb(onProgress = () => {}) {
  const found = resolveTcb()
  if (found.how !== 'npx') return found

  const dir = pluginCacheDir()
  const bin = process.platform === 'win32' ? 'tcb.cmd' : 'tcb'
  const target = path.join(dir, 'node_modules', '.bin', bin)
  if (fs.existsSync(target)) return { cmd: target, pre: [], how: 'cache' }

  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    `${JSON.stringify({ name: 'cloudbase-setup', private: true, version: '0.0.0' }, null, 2)}\n`,
    'utf8'
  )
  onProgress('正在下载 CloudBase CLI（约 20MB，只需一次）…')
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
  const res = spawnSync(
    [npm, 'install', '--no-audit', '--no-fund', '@cloudbase/cli@3'].map(quote).join(' '),
    { cwd: dir, encoding: 'utf8', timeout: 900_000, shell: true, windowsHide: true }
  )
  if (!fs.existsSync(target)) {
    return {
      ok: false,
      error: `CloudBase CLI 安装失败：${(res.stderr || res.stdout || '').trim().split('\n').slice(-3).join(' ')}`,
    }
  }
  return { cmd: target, pre: [], how: 'cache' }
}

/** Run tcb to completion. Used for everything except the login itself. */
function tcbSync(tcb, args, { input, timeout = 300_000 } = {}) {
  const line = [tcb.cmd, ...tcb.pre, ...args].map(quote).join(' ')
  const res = spawnSync(line, { encoding: 'utf8', input, timeout, shell: true, windowsHide: true })
  return { out: `${res.stdout ?? ''}${res.stderr ?? ''}`, status: res.status }
}

/** tcb prints human lines before its JSON; keep the last balanced JSON value. */
export function parseJson(output) {
  const start = String(output).search(/[[{]/)
  if (start === -1) return null
  for (let end = String(output).length; end > start; end -= 1) {
    try {
      return JSON.parse(String(output).slice(start, end))
    } catch {
      /* keep shrinking */
    }
  }
  return null
}

/** Whether an account is already signed in on this machine. */
export function isSignedIn(tcb) {
  if (!fs.existsSync(AUTH_FILE)) return false
  try {
    const cred = JSON.parse(fs.readFileSync(AUTH_FILE, 'utf8'))?.credential
    return Boolean(cred?.tmpSecretId && cred?.tmpSecretKey)
  } catch {
    return false
  }
}

/**
 * Sign in through the browser.
 *
 * Resolves with the authorization URL as soon as it is printed, so the caller
 * can show it, then with `{ done }` when the CLI finishes. The child keeps
 * running in between — that is the whole point.
 *
 * @returns {{ url?: string, userCode?: string, finished: Promise<{ ok: boolean, output: string }> }}
 */
export function startLogin(tcb, { timeoutMs = 300_000 } = {}) {
  const line = [tcb.cmd, ...tcb.pre, 'login', '--flow', 'device'].map(quote).join(' ')
  const child = spawn(line, { shell: true, windowsHide: true })

  let text = ''
  let url
  let userCode
  let onUrl
  const urlSeen = new Promise((resolve) => {
    onUrl = resolve
  })

  const scan = (buf) => {
    text += String(buf)
    if (url) return
    const match = text.match(/https:\/\/tcb\.cloud\.tencent\.com\/[^\s"'<>)]+/)
    if (!match) return
    url = match[0]
    userCode = text.match(/用户码[:：]\s*([A-Z0-9-]+)/)?.[1]
    onUrl({ url, userCode })
  }
  child.stdout?.on('data', scan)
  child.stderr?.on('data', scan)

  const finished = new Promise((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        /* already gone */
      }
      resolve({ ok: false, output: text })
    }, timeoutMs)
    child.on('exit', () => {
      clearTimeout(timer)
      // The CLI exits 0 on a completed sign-in and prints that it worked; a
      // timeout or a refusal shows up as a non-zero status or no credential.
      resolve({ ok: isSignedIn(tcb), output: text })
    })
  })

  // 「您已登录」 means there is no URL to wait for — resolve immediately so a
  // caller that only awaits the URL never hangs.
  finished.then((r) => {
    if (!url) onUrl({ url: undefined, userCode: undefined, alreadySignedIn: /已登录/.test(r.output) })
  })

  return { urlSeen, finished, get url() { return url }, get userCode() { return userCode } }
}

/** The environments this account can see. */
export function listEnvironments(tcb) {
  const { out } = tcbSync(tcb, ['env', 'list', '--json'], { timeout: 120_000 })
  const envs = parseJson(out)?.data
  return Array.isArray(envs) ? envs.filter((e) => e?.EnvId) : []
}

/**
 * Read back what the deployed gateway already has.
 *
 * Returns a discriminated result, because "there is no gateway yet" and "I could
 * not read the gateway" must not be treated the same: deploying rewrites the
 * whole `Environment.Variables` set, so mistaking a failed read for an empty one
 * silently revokes every key the function serves. A real outage, observed.
 *
 * @returns {{state:'found'|'missing'|'unreadable', keys:string[], data?:any, error?:string}}
 */
export function readGateway(tcb, envId) {
  const { out, status } = tcbSync(tcb, ['fn', 'detail', FUNCTION_NAME, '-e', envId, '--json'], {
    timeout: 180_000,
  })
  if (status !== 0) {
    // The only benign failure is "no such function"; the CLI says so explicitly.
    if (/not found|不存在|NotExist|RESOURCE_NOT_FOUND|ResourceNotFound/i.test(out)) {
      return { state: 'missing', keys: [] }
    }
    return { state: 'unreadable', keys: [], error: out.trim().split('\n').slice(-3).join(' ') }
  }
  const data = parseJson(out)?.data
  if (!data) return { state: 'unreadable', keys: [], error: 'fn detail returned no JSON' }
  const vars = data.Environment?.Variables ?? []
  const keyEntry = vars.find((v) => v.Key === 'GATEWAY_KEYS' || v.Key === 'GATEWAY_KEY')
  const keys = keyEntry?.Value ? keyEntry.Value.split(',').map((s) => s.trim()).filter(Boolean) : []
  return { state: 'found', keys, data }
}

/** Whether the gateway function already exists in an environment. */
export function findGateway(tcb, envId) {
  const r = readGateway(tcb, envId)
  if (r.state !== 'found') return null
  return { data: r.data, keys: r.keys }
}

/** The gateway's public URL, derived from the environment's own domain. */
export function gatewayUrl(tcb, envId) {
  const { out } = tcbSync(tcb, ['env', 'detail', '-e', envId, '--yes', '--json'], { timeout: 180_000 })
  const info = parseJson(out)?.data ?? {}
  const staticDomain = (info.StaticStorages ?? [])[0]?.StaticDomain ?? ''
  const prefix = String(staticDomain).replace(/\.tcloudbaseapp\.com$/, '')
  const region = info.Region ?? 'ap-shanghai'
  if (prefix && prefix !== staticDomain) {
    return `https://${prefix}.${region}.app.tcloudbase.com/ai/v1`
  }
  return null
}

/** A fresh key for this machine. Never shared, never committed. */
export function mintKey() {
  return crypto.randomBytes(24).toString('base64url')
}

/** `1,234,567` → `1.23M`, for a window's display string. */
export function compact(n) {
  const v = Number(n) || 0
  if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`
  if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`
  return String(v)
}

/**
 * Deploy the bundled gateway with a given set of keys.
 *
 * `GATEWAY_KEYS` is a comma-separated list, and deploying replaces the whole
 * environment-variable set — so passing one key silently revokes every other
 * key already in the function. That is a real outage (observed: a second key
 * stopped answering 401 the moment a single-key deploy landed), so this takes a
 * list and callers must union with what is already deployed.
 *
 * The function source ships inside this package, so there is nothing to clone:
 * `setup/cloudfunctions/ai-gateway` is copied to a scratch directory next to a
 * generated cloudbaserc.json, because the CLI reads its config from the working
 * directory and would otherwise need the checkout the user may not have.
 *
 * @param {{cmd: string, pre: string[]}} tcb
 * @param {string} envId
 * @param {string|string[]} keys - the complete key list to install, not one key.
 */
export function deployGateway(tcb, envId, keys, { sourceDir } = {}) {
  const list = (Array.isArray(keys) ? keys : [keys]).map((k) => String(k ?? '').trim()).filter(Boolean)
  if (!list.length) return { ok: false, error: 'deployGateway needs at least one key' }
  const src = sourceDir || path.join(packageRoot(), 'setup', 'cloudfunctions', FUNCTION_NAME)
  if (!fs.existsSync(path.join(src, 'index.js'))) {
    return { ok: false, error: `gateway source not found at ${src}` }
  }
  const work = pluginCacheDir()
  const fnDir = path.join(work, 'cloudfunctions', FUNCTION_NAME)
  fs.mkdirSync(fnDir, { recursive: true })
  for (const file of fs.readdirSync(src)) {
    fs.copyFileSync(path.join(src, file), path.join(fnDir, file))
  }

  const config = {
    version: '2.0',
    envId,
    functionRoot: './cloudfunctions',
    functions: [
      {
        name: FUNCTION_NAME,
        timeout: 120,
        runtime: 'Nodejs18.15',
        memorySize: 256,
        handler: 'index.main',
        installDependency: true,
        envVariables: { GATEWAY_KEYS: list.join(','), DAILY_LIMIT: '0' },
      },
    ],
  }
  const configPath = path.join(work, 'cloudbaserc.json')
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8')
  try {
    fs.chmodSync(configPath, 0o600)
  } catch {
    /* Windows */
  }

  // The CLI takes its working directory as the project root.
  const line = [
    tcb.cmd,
    ...tcb.pre,
    'fn',
    'deploy',
    FUNCTION_NAME,
    '-e',
    envId,
    '--force',
    '--deployMode',
    'zip',
  ]
    .map(quote)
    .join(' ')
  const res = spawnSync(line, {
    cwd: work,
    encoding: 'utf8',
    // A config the CLI declines to read makes it ask whether to continue with
    // defaults; without this the deploy would wait forever.
    input: 'y\n',
    timeout: 600_000,
    shell: true,
    windowsHide: true,
  })
  const out = `${res.stdout ?? ''}${res.stderr ?? ''}`
  return { ok: res.status === 0, output: out }
}

/** Create the /ai HTTP entry; a repeat run says it already exists, which is fine. */
export function ensureService(tcb, envId) {
  const { out } = tcbSync(tcb, ['service', 'create', '-p', 'ai', '-f', FUNCTION_NAME, '-e', envId], {
    timeout: 300_000,
  })
  return { ok: !/失败|error/i.test(out) || /已存在/.test(out), output: out }
}

/** The root of this package, so paths work from magpie's plugin folder too. */
export function packageRoot() {
  // `fileURLToPath` — not `URL.pathname`, which leaves spaces as %20 and makes
  // every path below it unusable on Windows.
  return path.dirname(fileURLToPath(import.meta.url))
}
