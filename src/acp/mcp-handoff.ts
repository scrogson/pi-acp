import { RequestError, type McpServer } from '@agentclientprotocol/sdk/unstable'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Env var carrying the session/new MCP handoff into the pi child. */
export const MCP_SERVERS_ENV = 'PI_ACP_MCP_SERVERS'

/**
 * How the model reaches a handed-off server's tools (pi's `exposure`). ACP clients
 * hand over tools for the model to call, as other ACP agents do, so the default is
 * `direct`; PI_ACP_MCP_EXPOSURE picks another (`codemode`, `deferred`, `hidden`).
 */
export const MCP_EXPOSURE_ENV = 'PI_ACP_MCP_EXPOSURE'
const EXPOSURES = ['direct', 'codemode', 'deferred', 'hidden']

function handoffExposure(): string {
  const raw = process.env[MCP_EXPOSURE_ENV]?.trim()
  if (!raw) return 'direct'
  if (!EXPOSURES.includes(raw)) {
    throw RequestError.internalError({}, `${MCP_EXPOSURE_ENV} must be one of ${EXPOSURES.join(', ')}, not "${raw}"`)
  }
  return raw
}

/**
 * Seconds pi waits on one request to a handed-off server (pi's `timeout`; its own
 * default is 60). An ACP client may hold a call until a person answers an approval,
 * so the default is an hour; PI_ACP_MCP_TIMEOUT picks another.
 */
export const MCP_TIMEOUT_ENV = 'PI_ACP_MCP_TIMEOUT'

function handoffTimeout(): number {
  const raw = process.env[MCP_TIMEOUT_ENV]?.trim()
  if (!raw) return 3600
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) {
    throw RequestError.internalError({}, `${MCP_TIMEOUT_ENV} must be a positive number of seconds, not "${raw}"`)
  }
  return n
}

/** A session/new array is small; anything bigger is a client bug, refused loudly. */
const MAX_HANDOFF_BYTES = 256 * 1024

export interface McpHandoffEntry {
  name: string
  config: Record<string, unknown>
}

// ACP session/new elements carry stdio {command, args, env} or HTTP {url, headers}.
// pi serves those two transports; SSE and ACP-transport elements have nowhere to
// mount, so they refuse the session instead of running one whose tools never arrive.
/** pi's rule for server names; `-` and `_` count as the same. */
const SERVER_NAME = /^[A-Za-z0-9_-]+$/

/**
 * pi expands `${VAR}` in env and header values and runs a value starting with `!`
 * as a command. A client's values are literal, so ones pi would rewrite or run are
 * refused rather than passed on.
 */
function literal(server: string, what: string, values: Record<string, string>): void {
  for (const [name, value] of Object.entries(values)) {
    if (value.startsWith('!') || value.includes('${')) {
      throw RequestError.invalidParams(
        {},
        `MCP server "${server}": ${what} "${name}" starts with "!" or contains "\${", which pi would run or expand`
      )
    }
  }
}

export function toPiMcpHandoff(servers: McpServer[]): McpHandoffEntry[] {
  const entries: McpHandoffEntry[] = []
  const seen = new Set<string>()
  for (const server of servers) {
    if (!SERVER_NAME.test(server.name)) {
      throw RequestError.invalidParams(
        {},
        `MCP server name "${server.name}" can't be used with pi: only letters, digits, "_" and "-"`
      )
    }
    const key = server.name.replaceAll('-', '_')
    if (seen.has(key)) {
      throw RequestError.invalidParams({}, `MCP server "${server.name}" is named twice (pi counts "-" and "_" alike)`)
    }
    seen.add(key)
  }
  const exposure = servers.length > 0 ? handoffExposure() : 'direct'
  const timeout = servers.length > 0 ? handoffTimeout() : 3600
  for (const server of servers) {
    if ('command' in server) {
      const env: Record<string, string> = {}
      for (const entry of server.env ?? []) env[entry.name] = entry.value
      literal(server.name, 'env', env)
      entries.push({
        name: server.name,
        config: { command: server.command, args: server.args ?? [], env, exposure, timeout }
      })
    } else if (server.type === 'http') {
      const headers: Record<string, string> = {}
      for (const entry of server.headers ?? []) headers[entry.name] = entry.value
      literal(server.name, 'header', headers)
      entries.push({ name: server.name, config: { type: 'http', url: server.url, headers, exposure, timeout } })
    } else {
      throw RequestError.invalidParams(
        {},
        `Unsupported MCP server "${server.name}" on session/new: pi serves stdio and HTTP transports only`
      )
    }
  }
  const raw = JSON.stringify(entries)
  if (raw.length > MAX_HANDOFF_BYTES) {
    throw RequestError.invalidParams({}, `MCP handoff too large (${raw.length} bytes, cap ${MAX_HANDOFF_BYTES})`)
  }
  return entries
}

/** Spawn additions mounting the handoff, or {} when there is nothing to mount. */
/** Env var naming the handoff file: what the bridge reads, then removes. */
export const MCP_SERVERS_FILE_ENV = 'PI_ACP_MCP_SERVERS_FILE'

/**
 * Spawn additions mounting the handoff, or {} when there is nothing to mount.
 * The servers (whose headers and env may carry credentials) go in a file only
 * this user can read, in a directory of its own; pi's environment, which its
 * tools' commands could read from /proc, only names it. The bridge removes the
 * file as it loads, and `removeOnExit` removes the directory if pi never does.
 */
export function handoffSpawnArgs(servers: McpServer[]): {
  env?: Record<string, string>
  extraArgs?: string[]
  removeOnExit?: string
} {
  const entries = toPiMcpHandoff(servers)
  if (entries.length === 0) return {}
  const bridge = mcpBridgePath()
  const dir = mkdtempSync(join(tmpdir(), 'pi-acp-mcp-'))
  const file = join(dir, 'servers.json')
  try {
    writeFileSync(file, JSON.stringify(entries), { mode: 0o600, flag: 'wx' })
  } catch (e) {
    rmSync(dir, { recursive: true, force: true })
    throw e
  }
  return {
    env: { [MCP_SERVERS_FILE_ENV]: file },
    extraArgs: ['--extension', bridge],
    removeOnExit: dir
  }
}

/** Absolute path of the bundled bridge extension, in dist/ and src/ layouts. */
export function mcpBridgePath(): string {
  const here = dirname(fileURLToPath(import.meta.url))
  const candidates = [
    join(here, 'pi-mcp-bridge.js'),
    join(here, 'acp', 'pi-mcp-bridge.js'),
    join(here, 'pi-mcp-bridge.ts')
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  throw RequestError.internalError({}, 'Bundled MCP bridge extension not found alongside pi-acp')
}
