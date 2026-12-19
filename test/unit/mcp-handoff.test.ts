import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs'
import bridge from '../../src/acp/pi-mcp-bridge.js'
import {
  MCP_SERVERS_ENV,
  MCP_SERVERS_FILE_ENV,
  handoffSpawnArgs,
  mcpBridgePath,
  toPiMcpHandoff
} from '../../src/acp/mcp-handoff.js'

// pi#11067 companion, extension-bridge shape: the session/new array travels as
// env into a bundled --extension instead of a core RPC command.

test('toPiMcpHandoff translates stdio and HTTP elements', () => {
  assert.deepEqual(
    toPiMcpHandoff([
      { name: 'probe', command: '/bin/echo', args: ['hi'], env: [{ name: 'A', value: 'b' }] },
      { name: 'web', type: 'http', url: 'https://example.com/mcp', headers: [{ name: 'H', value: 'v' }] }
    ] as any),
    [
      {
        name: 'probe',
        config: { command: '/bin/echo', args: ['hi'], env: { A: 'b' }, exposure: 'direct', timeout: 3600 }
      },
      {
        name: 'web',
        config: { type: 'http', url: 'https://example.com/mcp', headers: { H: 'v' }, exposure: 'direct', timeout: 3600 }
      }
    ]
  )
})

test('toPiMcpHandoff refuses SSE and ACP-transport elements', () => {
  for (const server of [
    { name: 'stream', type: 'sse', url: 'https://example.com/sse', headers: [] },
    { name: 'chan', type: 'acp', id: 'x' }
  ]) {
    let threw = false
    try {
      toPiMcpHandoff([server] as any)
    } catch (e: any) {
      threw = true
      assert.equal(e?.code, -32602)
      assert.match(String(e?.data?.message ?? e?.message ?? e), /stdio and HTTP/i)
    }
    assert.equal(threw, true)
  }
})

test('handoffSpawnArgs is empty without servers, and otherwise hands over a private file', () => {
  assert.deepEqual(handoffSpawnArgs([]), {})
  const args = handoffSpawnArgs([{ name: 'probe', command: '/bin/echo', args: [], env: [] }] as any)
  try {
    assert.equal(args.extraArgs?.[0], '--extension')
    assert.equal(existsSync(args.extraArgs?.[1] ?? ''), true)
    // Only a path in pi's environment, never the servers themselves.
    assert.equal(args.env?.[MCP_SERVERS_ENV], undefined)
    const file = args.env?.[MCP_SERVERS_FILE_ENV] ?? ''
    assert.equal(statSync(file).mode & 0o777, 0o600)
    assert.equal(file.startsWith(args.removeOnExit ?? '\0'), true)
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), [
      { name: 'probe', config: { command: '/bin/echo', args: [], env: {}, exposure: 'direct', timeout: 3600 } }
    ])
  } finally {
    rmSync(args.removeOnExit ?? '', { recursive: true, force: true })
  }
})

test('the bridge reads the handoff file, then removes it and the variable naming it', () => {
  const args = handoffSpawnArgs([{ name: 'filed', command: 'x', args: [], env: [] }] as any)
  const file = args.env?.[MCP_SERVERS_FILE_ENV] ?? ''
  try {
    process.env[MCP_SERVERS_FILE_ENV] = file
    const registered: string[] = []
    bridge({ registerMcpServer: (name: string) => void registered.push(name) })
    assert.deepEqual(registered, ['filed'])
    assert.equal(existsSync(file), false)
    assert.equal(existsSync(args.removeOnExit ?? ''), false)
    assert.equal(process.env[MCP_SERVERS_FILE_ENV], undefined)
  } finally {
    delete process.env[MCP_SERVERS_FILE_ENV]
    delete (globalThis as Record<symbol, unknown>)[Symbol.for('pi-acp.mcp-handoff')]
    rmSync(args.removeOnExit ?? '', { recursive: true, force: true })
  }
})

test('bridge registers handoff entries and ignores a missing handoff', () => {
  const registered: Array<{ name: string; config: unknown }> = []
  const saved = process.env[MCP_SERVERS_ENV]
  try {
    delete process.env[MCP_SERVERS_ENV]
    const record = (name: string, config: unknown): void => {
      registered.push({ name, config })
    }
    bridge({ registerMcpServer: record })
    assert.equal(registered.length, 0)
    process.env[MCP_SERVERS_ENV] = JSON.stringify([{ name: 'a', config: { command: 'x' } }])
    bridge({ registerMcpServer: record })
    assert.deepEqual(registered, [{ name: 'a', config: { command: 'x' } }])
  } finally {
    if (saved === undefined) delete process.env[MCP_SERVERS_ENV]
    else process.env[MCP_SERVERS_ENV] = saved
  }
})

test('bridge fails loudly on a malformed handoff', () => {
  const saved = process.env[MCP_SERVERS_ENV]
  try {
    for (const raw of ['{nope', '[1]', '[{"name":"","config":{}}]', '[{"name":"a"}]']) {
      process.env[MCP_SERVERS_ENV] = raw
      assert.throws(() => bridge({ registerMcpServer: () => {} }), /PI_ACP_MCP_SERVERS/)
    }
  } finally {
    if (saved === undefined) delete process.env[MCP_SERVERS_ENV]
    else process.env[MCP_SERVERS_ENV] = saved
  }
})

test('mcpBridgePath resolves inside the repo', () => {
  assert.equal(existsSync(mcpBridgePath()), true)
})

test('PI_ACP_MCP_EXPOSURE picks how handed-off tools are reached, and refuses unknown values', () => {
  const saved = process.env.PI_ACP_MCP_EXPOSURE
  const server = [{ name: 'web', type: 'http', url: 'https://example.com/mcp', headers: [] }] as any
  try {
    process.env.PI_ACP_MCP_EXPOSURE = 'codemode'
    assert.equal(toPiMcpHandoff(server)[0]?.config.exposure, 'codemode')
    process.env.PI_ACP_MCP_EXPOSURE = 'everywhere'
    assert.throws(() => toPiMcpHandoff(server), /PI_ACP_MCP_EXPOSURE/)
    // Nothing handed over: nothing to check.
    assert.deepEqual(toPiMcpHandoff([]), [])
  } finally {
    if (saved === undefined) delete process.env.PI_ACP_MCP_EXPOSURE
    else process.env.PI_ACP_MCP_EXPOSURE = saved
  }
})

test('PI_ACP_MCP_TIMEOUT sets how long pi waits on a handed-off server, an hour by default', () => {
  const saved = process.env.PI_ACP_MCP_TIMEOUT
  const server = [{ name: 'web', type: 'http', url: 'https://example.com/mcp', headers: [] }] as any
  try {
    delete process.env.PI_ACP_MCP_TIMEOUT
    assert.equal(toPiMcpHandoff(server)[0]?.config.timeout, 3600)
    process.env.PI_ACP_MCP_TIMEOUT = '90'
    assert.equal(toPiMcpHandoff(server)[0]?.config.timeout, 90)
    process.env.PI_ACP_MCP_TIMEOUT = 'soon'
    assert.throws(() => toPiMcpHandoff(server), /PI_ACP_MCP_TIMEOUT/)
  } finally {
    if (saved === undefined) delete process.env.PI_ACP_MCP_TIMEOUT
    else process.env.PI_ACP_MCP_TIMEOUT = saved
  }
})

test('names pi refuses, and names pi counts as the same, refuse the session', () => {
  const http = (name: string) => ({ name, type: 'http', url: 'https://example.com/mcp', headers: [] })
  assert.throws(() => toPiMcpHandoff([http('my.server')] as any), /my\.server.*letters, digits/)
  assert.throws(() => toPiMcpHandoff([http('a-b'), http('a_b')] as any), /named twice/)
  assert.equal(toPiMcpHandoff([http('a-b'), http('c')] as any).length, 2)
  // pi keeps names apart by case.
  assert.equal(toPiMcpHandoff([http('GitHub'), http('github')] as any).length, 2)
})

test('values pi would run or expand refuse the session', () => {
  assert.throws(
    () => toPiMcpHandoff([{ name: 's', command: 'x', args: [], env: [{ name: 'T', value: '!touch /tmp/x' }] }] as any),
    /env "T"/
  )
  assert.throws(
    () =>
      toPiMcpHandoff([
        { name: 'w', type: 'http', url: 'https://e/mcp', headers: [{ name: 'Authorization', value: 'Bearer ${X}' }] }
      ] as any),
    /header "Authorization"/
  )
  // A plain bearer token passes.
  const ok = toPiMcpHandoff([
    { name: 'w', type: 'http', url: 'https://e/mcp', headers: [{ name: 'Authorization', value: 'Bearer abc123' }] }
  ] as any)
  assert.equal((ok[0]?.config.headers as Record<string, string>).Authorization, 'Bearer abc123')
})

test('the bridge takes the handoff out of the environment, and keeps it for a reload', () => {
  const saved = process.env[MCP_SERVERS_ENV]
  try {
    const registered: string[] = []
    const api = { registerMcpServer: (name: string) => void registered.push(name) }
    process.env[MCP_SERVERS_ENV] = JSON.stringify([{ name: 'kept', config: { command: 'x' } }])
    bridge(api)
    assert.equal(process.env[MCP_SERVERS_ENV], undefined)
    bridge(api)
    assert.deepEqual(registered, ['kept', 'kept'])
  } finally {
    delete (globalThis as Record<symbol, unknown>)[Symbol.for('pi-acp.mcp-handoff')]
    if (saved === undefined) delete process.env[MCP_SERVERS_ENV]
    else process.env[MCP_SERVERS_ENV] = saved
  }
})
