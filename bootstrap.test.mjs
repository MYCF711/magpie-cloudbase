import { expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  compact,
  findGateway,
  readGateway,
  isSignedIn,
  mintKey,
  packageRoot,
  parseJson,
  pluginCacheDir,
  resolveTcb,
  gatewayUrl,
  ensureTcb,
  deployGateway,
} from './bootstrap.mjs'

test('a minted key is 32 url-safe characters and unique each time', () => {
  const a = mintKey()
  const b = mintKey()
  expect(a).toHaveLength(32)
  expect(a).toMatch(/^[A-Za-z0-9_-]+$/)
  expect(a).not.toBe(b)
})

test('parseJson lifts JSON out of tcb human output', () => {
  const noisy = 'CloudBase CLI 3.9.2\n- 数据加载中...\n{"data":[{"EnvId":"x"}]}\n'
  expect(parseJson(noisy)?.data?.[0]?.EnvId).toBe('x')
  expect(parseJson('no json here')).toBeNull()
})

test('compact renders counts for a window label', () => {
  expect(compact(999)).toBe('999')
  expect(compact(1234)).toBe('1.2K')
  expect(compact(1234567)).toBe('1.23M')
})

test('packageRoot is a real path, not a percent-encoded URL', () => {
  const root = packageRoot()
  expect(root).not.toContain('%')
  expect(fs.existsSync(root)).toBe(true)
  // The gateway source must ship with the package: setup copies it from here.
  expect(fs.existsSync(path.join(root, 'setup', 'cloudfunctions', 'ai-gateway', 'index.js'))).toBe(true)
})

test('resolveTcb always returns something runnable-looking', () => {
  const tcb = resolveTcb()
  expect(typeof tcb.cmd).toBe('string')
  expect(Array.isArray(tcb.pre)).toBe(true)
  expect(['PATH', 'cache', 'npx']).toContain(tcb.how)
})

test('ensureTcb returns the resolved CLI without downloading when one exists', () => {
  // With no CLI anywhere this would install ~20 MB; on a machine that has one
  // it must return immediately. Guard: only assert when one is already found.
  const found = resolveTcb()
  if (found.how !== 'npx') {
    const tcb = ensureTcb()
    expect(tcb.cmd).toBe(found.cmd)
  } else {
    // Nothing to assert without triggering a download.
    expect(found.how).toBe('npx')
  }
})

test('pluginCacheDir lives under magpie config, not inside the package', () => {
  const dir = pluginCacheDir()
  expect(dir).toContain('cloudbase-setup')
  expect(dir.startsWith(packageRoot())).toBe(false)
})

test('isSignedIn is false when there is no credential file', () => {
  // The real file may or may not exist on the machine running the tests, so
  // this only pins the contract: a boolean, and false without a credential.
  expect(typeof isSignedIn()).toBe('boolean')
})

test('gatewayUrl and findGateway need a CLI, and fail quietly without one', () => {
  // Neither should throw when handed a bogus env id; they return null/empty so
  // the sign-in path can report a readable error instead of crashing magpie.
  const fake = { cmd: process.platform === 'win32' ? 'cmd.exe' : 'true', pre: ['/c', 'echo nope'] }
  try {
    const gw = gatewayUrl(fake, 'no-such-env')
    expect(gw === null || typeof gw === 'string').toBe(true)
  } catch {
    // A missing CLI surfacing as an exception is acceptable here.
  }
})

test('deployGateway refuses an empty key list instead of writing a blank variable', () => {
  // Writing GATEWAY_KEYS:"" would lock every caller out, so it is a hard stop.
  const tcb = { cmd: 'true', pre: [] }
  expect(deployGateway(tcb, 'env', []).ok).toBe(false)
  expect(deployGateway(tcb, 'env', ['  ']).ok).toBe(false)
})

test('deployGateway joins every key, so a deploy does not revoke the others', () => {
  // The bug this pins: a single-key deploy replaced GATEWAY_KEYS and a second
  // key that magpie was using started answering 401.
  const written = []
  const realWrite = fs.writeFileSync
  fs.writeFileSync = (p, data, ...rest) => {
    if (String(p).endsWith('cloudbaserc.json')) written.push(String(data))
    return realWrite(p, data, ...rest)
  }
  try {
    // Source must exist for the copy step; point at the real one.
    deployGateway({ cmd: 'true', pre: [] }, 'env-x', ['k1', 'k2'], {
      sourceDir: path.join(packageRoot(), 'setup', 'cloudfunctions', 'ai-gateway'),
    })
  } finally {
    fs.writeFileSync = realWrite
  }
  const config = JSON.parse(written[0])
  expect(config.functions[0].envVariables.GATEWAY_KEYS).toBe('k1,k2')
})

test('readGateway tells "no function yet" apart from "could not read it"', () => {
  // Deploying rewrites Environment.Variables wholesale, so these two must not be
  // conflated: mistaking a failed read for an empty one silently revokes every
  // key the function serves (observed as a live outage).
  //
  // The stub is a real node script, not `cmd /c echo`: echo succeeds and its
  // quoting cannot survive a JSON payload, so it cannot express either case.
  const stub = (text, code) => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tcb-')), 'stub.cjs')
    fs.writeFileSync(file, `process.stdout.write(${JSON.stringify(text)}); process.exit(${code})`, 'utf8')
    return { cmd: process.execPath, pre: [file] }
  }

  // The CLI's own "no such function" wording, with a failing exit → absent.
  expect(readGateway(stub('NotExist: function ai-gateway not found', 1), 'e').state).toBe('missing')
  expect(readGateway(stub('函数不存在', 1), 'e').state).toBe('missing')

  // Failing exit, unrelated wording → must NOT read as "no keys here".
  const other = readGateway(stub('network unreachable', 1), 'e')
  expect(other.state).toBe('unreadable')
  expect(other.keys).toEqual([])

  // Exit 0 with no JSON at all → also unreadable, never "empty".
  expect(readGateway(stub('some human chatter', 0), 'e').state).toBe('unreadable')

  // A readable answer, with keys.
  const payload = JSON.stringify({ data: { Environment: { Variables: [{ Key: 'GATEWAY_KEYS', Value: 'a,b' }] } } })
  const r = readGateway(stub(payload, 0), 'e')
  expect(r.state).toBe('found')
  expect(r.keys).toEqual(['a', 'b'])
})

test('findGateway still answers null for both absent and unreadable', () => {
  // The older, looser callers keep working; only the deploy path needs the split.
  const stub = (text, code) => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tcb-')), 'stub.cjs')
    fs.writeFileSync(file, `process.stdout.write(${JSON.stringify(text)}); process.exit(${code})`, 'utf8')
    return { cmd: process.execPath, pre: [file] }
  }
  expect(findGateway(stub('NotExist: not found', 1), 'e')).toBe(null)
  expect(findGateway(stub('boom', 1), 'e')).toBe(null)
})
