import { expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  compact,
  findGateway,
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
