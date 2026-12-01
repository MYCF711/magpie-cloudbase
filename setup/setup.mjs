#!/usr/bin/env node
// One command from zero to a working CloudBase provider in magpie.
//
//   node setup/setup.mjs                 # pick an environment interactively
//   node setup/setup.mjs --env <env-id>  # skip the prompt
//   node setup/setup.mjs --dry-run       # show what it would do
//
// What it does, in order:
//
//   1. finds the CloudBase CLI and checks that you are logged in;
//   2. picks the environment (the one holding your growth-plan quota);
//   3. mints a fresh gateway key **for this machine** — never a shared one;
//   4. deploys the `ai-gateway` cloud function with that key in its env;
//   5. creates the HTTP access service and reads back its URL;
//   6. writes the URL and key into magpie's plugin options;
//   7. sends one real request to prove the whole chain works.
//
// Why a cloud function at all: the growth-plan models refuse a bare HTTP call
// with 403 AI_CHANNEL_NOT_ALLOWED. Only a call signed from inside a cloud
// function is in the vendor's allowed-source list, which is what makes the
// free quota apply. See the repository README.
//
// Nothing here is global: the key lives in the function's environment variables
// and in magpie's own plugin options on this machine.
import { execFileSync, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline/promises'
import { fileURLToPath } from 'node:url'

// The one implementation of "what does the deployed gateway already have":
// it lives in bootstrap.mjs because the plugin's one-click path needs the same
// answer. A copy here would be the one that gets fixed and the other that does
// not — which is exactly how the single-key deploy bug survived in this file.
import { readGateway } from '../bootstrap.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const FUNCTION = 'ai-gateway'
const argv = process.argv.slice(2)

const flag = (name) => {
  const i = argv.indexOf(`--${name}`)
  return i === -1 ? undefined : argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : true
}
const has = (name) => argv.includes(`--${name}`)
const DRY = has('dry-run')
const QUIET = has('quiet')
// Wiping the keys of a live gateway is a deliberate act, never a side effect.
const RESET_KEYS = has('reset-keys')

const say = (msg = '') => {
  if (!QUIET) console.log(msg)
}
const step = (n, msg) => say(`\n[${n}] ${msg}`)
const ok = (msg) => say(`    ✓ ${msg}`)
const warn = (msg) => say(`    ! ${msg}`)

function die(msg, hint) {
  console.error(`\n✗ ${msg}`)
  if (hint) console.error(`  ${hint}`)
  process.exit(1)
}

/**
 * Find the CloudBase CLI.
 *
 * In order: the nearest `node_modules/.bin/tcb` walking up from this folder
 * (a checkout or a repo that installed it), a `tcb` on PATH, and finally npx —
 * which downloads it once. The last one is what a fresh clone hits.
 */
function resolveTcb() {
  const bin = process.platform === 'win32' ? 'tcb.cmd' : 'tcb'
  for (let dir = HERE; ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, 'node_modules', '.bin', bin)
    if (fs.existsSync(candidate)) return { cmd: candidate, pre: [], how: 'local' }
    if (path.dirname(dir) === dir) break
  }
  const pathDirs = String(process.env.PATH ?? '').split(path.delimiter)
  for (const dir of pathDirs) {
    if (!dir) continue
    const candidate = path.join(dir, bin)
    if (fs.existsSync(candidate)) return { cmd: candidate, pre: [], how: 'PATH' }
  }
  // npx needs the package name: the package is @cloudbase/cli, the command it
  // provides is `tcb`, and `npx @cloudbase/cli` alone fails to resolve one.
  return {
    cmd: process.platform === 'win32' ? 'npx.cmd' : 'npx',
    pre: ['--yes', '--package', '@cloudbase/cli', 'tcb'],
    how: 'npx',
  }
}

const TCB = resolveTcb()

/** Quote one token for cmd.exe / a POSIX shell. */
const quote = (value) => {
  const s = String(value)
  if (/^[A-Za-z0-9_@%+=:,./\\<>-]+$/.test(s)) return s
  return `"${s.replace(/"/g, '\\"')}"`
}

/**
 * Run one command.
 *
 * On Windows a `.cmd` shim has to go through the shell, and `shell: true` with
 * an argument array splits the path on its spaces — so the whole line is built
 * by hand and passed as a single string. A plain `.exe` is run without a shell
 * instead, which leaves its arguments (JSON, in magpie's case) untouched.
 */
function run(cmd, args, { input, timeout = 300_000, shell } = {}) {
  const needsShell = shell ?? process.platform === 'win32'
  if (needsShell) {
    const line = [cmd, ...args].map(quote).join(' ')
    return spawnSync(line, { encoding: 'utf8', input, timeout, shell: true })
  }
  return spawnSync(cmd, args, { encoding: 'utf8', input, timeout, shell: false })
}

function tcb(args, { allowFail = false, input } = {}) {
  const res = run(TCB.cmd, [...TCB.pre, ...args], { input })
  const out = `${res.stdout ?? ''}${res.stderr ?? ''}`
  if (res.status !== 0 && !allowFail) {
    die(`tcb ${args[0]} failed`, out.trim().split('\n').slice(-6).join('\n  '))
  }
  return { out, status: res.status }
}

/** tcb prints human lines before its JSON; keep the last balanced JSON value. */
function parseJson(out) {
  const start = out.search(/[[{]/)
  if (start === -1) return null
  for (let end = out.length; end > start; end -= 1) {
    const slice = out.slice(start, end)
    try {
      return JSON.parse(slice)
    } catch {
      /* keep shrinking */
    }
  }
  return null
}

const fingerprint = (key) =>
  crypto.createHash('sha256').update(key).digest('hex').slice(0, 12)

/**
 * Where magpie's own executable is.
 *
 * It is not on PATH on Windows — the installer puts it under
 * `%LOCALAPPDATA%\Programs\magpie`. Returning the full path also lets the
 * caller run it without a shell, so JSON arguments are not re-parsed.
 */
function resolveMagpie() {
  const name = process.platform === 'win32' ? 'magpie.exe' : 'magpie'
  const candidates = [
    process.env.MAGPIE,
    process.platform === 'win32' && process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, 'Programs', 'magpie', name)
      : undefined,
    '/usr/local/bin/magpie',
    '/opt/homebrew/bin/magpie',
  ].filter(Boolean)
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate
  }
  const dirs = String(process.env.PATH ?? '').split(path.delimiter)
  for (const dir of dirs) {
    if (!dir) continue
    const candidate = path.join(dir, name)
    if (fs.existsSync(candidate)) return candidate
  }
  return undefined
}

async function main() {
  say('CloudBase → magpie setup')
  say('='.repeat(52))

  // ---- 1. the CLI and the login ------------------------------------------
  step(1, 'CloudBase CLI and sign-in')
  ok(`using ${TCB.how === 'npx' ? 'npx @cloudbase/cli (downloads on first run)' : TCB.cmd}`)
  const who = tcb(['env', 'list', '--json'], { allowFail: true })
  if (/无有效身份信息|not logged|AUTH_FAILED/i.test(who.out)) {
    die(
      'not signed in to CloudBase',
      `run this first:  ${TCB.cmd} ${TCB.pre.join(' ')} login\n` +
        '  (a browser opens; approve it, then run this script again)'
    )
  }
  const envs = parseJson(who.out)?.data ?? []
  if (!envs.length) die('no CloudBase environment on this account', 'create one in the CloudBase console first')
  ok(`${envs.length} environment(s) visible`)

  // ---- 2. which environment ----------------------------------------------
  step(2, 'Pick the environment that holds your growth-plan quota')
  let envId = typeof flag('env') === 'string' ? flag('env') : undefined
  if (!envId) {
    if (envs.length === 1) {
      envId = envs[0].EnvId
      ok(`only one: ${envId}`)
    } else {
      envs.forEach((e, i) => say(`      ${i + 1}. ${e.EnvId}  ${e.PackageName ?? ''}  ${e.Status ?? ''}`))
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
      const answer = await rl.question('    which number? ')
      rl.close()
      const pick = Number(answer.trim())
      if (!Number.isInteger(pick) || pick < 1 || pick > envs.length) die('not a valid choice')
      envId = envs[pick - 1].EnvId
      ok(envId)
    }
  }
  if (!envs.some((e) => e.EnvId === envId)) {
    warn(`${envId} is not in the list above; continuing anyway`)
  }

  // ---- 3. a key for this machine -----------------------------------------
  step(3, 'Mint a gateway key')
  const key = crypto.randomBytes(24).toString('base64url')
  ok(`32-char key, fingerprint ${fingerprint(key)}`)
  say('    (it goes into the function env and into magpie on this machine;')
  say('     no other machine, and never into this repository)')

  // ---- 4. deploy ----------------------------------------------------------
  step(4, `Deploy the ${FUNCTION} cloud function`)
  const config = JSON.parse(fs.readFileSync(path.join(HERE, 'cloudbaserc.example.json'), 'utf8'))
  config.envId = envId

  // A deploy REPLACES the whole Environment.Variables set, so writing one key
  // here silently revokes every other key the function already serves — a real
  // outage (a second machine's key starts answering 401 the moment this runs).
  // Carry them over: this script is documented as re-runnable to rotate a key.
  let carried = []
  if (!DRY) {
    const existing = readGateway(TCB, envId)
    if (existing.state === 'unreadable' && !RESET_KEYS) {
      die(
        'could not read the existing gateway keys',
        'deploying now would revoke every key the function already serves.\n' +
          '  pass --reset-keys if wiping them is what you want.',
      )
    }
    if (existing.state === 'unreadable') warn('key list unreadable; --reset-keys given, wiping them')
    carried = existing.keys
  }
  const allKeys = [...new Set(RESET_KEYS ? [key] : [...carried, key])]
  if (carried.length > 0) ok(`${carried.length} existing key(s) carried over`)

  config.functions = config.functions.map((fn) =>
    fn.name === FUNCTION
      ? { ...fn, envVariables: { GATEWAY_KEYS: allKeys.join(','), DAILY_LIMIT: '0' } }
      : fn
  )
  const configPath = path.join(HERE, 'cloudbaserc.json')
  if (DRY) {
    say(`    would write ${configPath} and deploy ${FUNCTION} to ${envId}`)
  } else {
    fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8')
    try {
      fs.chmodSync(configPath, 0o600)
    } catch {
      /* Windows */
    }
    // --deployMode zip: the default cos upload can fail with a misleading
    // "not logged in" even while every other command works.
    //
    // The `y` on stdin is not politeness: if the config file is not picked up,
    // tcb falls back to defaults and asks 「是否使用默认配置继续部署？」— with no
    // one at the keyboard that prompt would hang the setup forever.
    tcb(['fn', 'deploy', FUNCTION, '-e', envId, '--force', '--deployMode', 'zip'], {
      input: 'y\n',
    })
    ok('deployed')
  }

  // ---- 5. the HTTP entry --------------------------------------------------
  step(5, 'Create the HTTP access service and read its URL')
  let baseUrl
  if (DRY) {
    baseUrl = 'https://<env>-<n>.ap-shanghai.app.tcloudbase.com/ai/v1'
    say(`    would create /ai → ${FUNCTION}`)
  } else {
    const created = tcb(['service', 'create', '-p', 'ai', '-f', FUNCTION, '-e', envId], {
      allowFail: true,
    })
    const alreadyThere = /路径已存在|already exists/i.test(created.out)
    if (!alreadyThere && created.status !== 0) {
      die('could not create the HTTP access service', created.out.trim().split('\n').slice(-4).join('\n  '))
    }
    if (alreadyThere) ok('/ai service already existed')

    // `service list --json` carries no domain, and a re-run of `create` prints
    // none either. The HTTP entry is always
    //   https://<envId>-<appId>.<region>.app.tcloudbase.com/<path>
    // and `<envId>-<appId>` is the same prefix as the environment's static
    // domain, which `env detail` does report.
    const detail = tcb(['env', 'detail', '-e', envId, '--yes', '--json'], { allowFail: true })
    const info = parseJson(detail.out)?.data ?? {}
    const staticDomain = (info.StaticStorages ?? [])[0]?.StaticDomain ?? ''
    const prefix = String(staticDomain).replace(/\.tcloudbaseapp\.com$/, '')
    const region = info.Region ?? 'ap-shanghai'
    if (prefix && prefix !== staticDomain) {
      baseUrl = `https://${prefix}.${region}.app.tcloudbase.com/ai/v1`
      ok(baseUrl)
    } else {
      // Last resort: the URL the create step printed, when this was a first run.
      const printed = created.out.match(/https:\/\/[^\s]+\/ai\b/)
      if (!printed) {
        die(
          'could not work out the gateway URL',
          'open the CloudBase console → HTTP 访问服务, copy the /ai domain, and set it with:\n' +
            '  magpie plugin options cloudbase \'{"baseURL":"https://…/ai/v1"}\''
        )
      }
      baseUrl = `${printed[0].replace(/\/+$/, '')}/v1`
      ok(baseUrl)
    }
  }

  // ---- 6. hand it to magpie ----------------------------------------------
  step(6, 'Configure the magpie plugin')
  const magpie = resolveMagpie()
  if (!magpie) {
    warn('magpie was not found')
    say('    install it from https://usemagpie.ai, then re-run this script')
    say(`\n    meanwhile, note the gateway key (it is only shown here):\n    ${key}\n`)
    process.exit(1)
  }
  const options = JSON.stringify({ baseURL: baseUrl })
  if (DRY) {
    say(`    would run: ${magpie} plugin options cloudbase '${options}'`)
    say('    and then sign in with the key above')
  } else {
    // No shell here: the JSON argument must arrive exactly as written.
    const opts = run(magpie, ['plugin', 'options', 'cloudbase', options], { shell: false })
    if (opts.status !== 0) {
      warn('could not set the plugin options — is the plugin installed?')
      say('    install it first:  magpie plugin add github:ki11a-Conton/magpie-cloudbase')
      say(`    then run:  magpie plugin options cloudbase '${options}'`)
      say(`    then:      magpie plugin login cloudbase   (paste the key printed below)`)
      say(`\n    KEY (save it now, it is not stored anywhere else on screen):\n    ${key}\n`)
      process.exit(1)
    }
    ok('plugin options written')

    const login = run(magpie, ['plugin', 'login', 'cloudbase'], { input: key, shell: false })
    if (login.status === 0) ok('signed in')
    else warn(`sign-in needs a manual run: magpie plugin login cloudbase\n    key: ${key}`)
  }

  // ---- 7. prove it --------------------------------------------------------
  step(7, 'Send one real request')
  if (DRY) {
    say('    would send a request to /v1/chat/completions')
  } else {
    const res = run(magpie, ['provider', 'test', 'cloudbase'], { shell: false })
    const line = `${res.stdout ?? ''}${res.stderr ?? ''}`
      .split('\n')
      .find((l) => l.includes('✓') || l.includes('✗') || l.includes('chat'))
    if (line && line.includes('✓')) ok(line.trim())
    else {
      warn(line ? line.trim() : 'no answer from the test')
      say('    the deployment is done; check `magpie provider test cloudbase` yourself')
    }
  }

  say(`\n${'='.repeat(52)}`)
  say(`environment : ${envId}`)
  say(`gateway     : ${baseUrl}`)
  say(`key         : fingerprint ${fingerprint(key)}`)
  say(`models      : cloudbase/hy4-flash, /hy4, /hy3, /hy4-preview, /deepseek-v4.1-flash, /deepseek-v4.1-flash-1017`)
  say('\nDone. Pick one of those in magpie.')
  if (!DRY) {
    say('\nIf you ever need to rotate the key, re-run this script.')
  }
}

main().catch((e) => die(e.message))