/**
 * Mounts ACP session/new MCP servers inside pi without core changes.
 *
 * pi-acp spawns pi with `--extension <this file>` and PI_ACP_MCP_SERVERS set to
 * a JSON array of {name, config} in mcp.json shape. Entries register during
 * extension load, so the MCP extension connects them on session_start like any
 * later registration. A malformed handoff throws during load, failing the spawn
 * instead of running a session whose servers silently never arrive.
 *
 * Only node builtins: pi loads this file directly (jiti handles .ts, node handles
 * the bundled .js), so it must stay free of package dependencies.
 */

import { readFileSync, rmSync } from 'node:fs'
import { dirname } from 'node:path'

interface HandoffEntry {
  name?: unknown
  config?: unknown
}

interface BridgeApi {
  registerMcpServer(name: string, config: unknown): void
}

/** Kept for a `/reload`, which loads this extension again after the env is gone. */
const KEPT = Symbol.for('pi-acp.mcp-handoff')

export default function (pi: BridgeApi): void {
  const store = globalThis as Record<symbol, string | undefined>
  // pi-acp hands the servers over in a file only this user can read: read once,
  // then removed, as their headers and env may carry credentials. The inline
  // PI_ACP_MCP_SERVERS is read too, and taken out of the environment so pi's
  // tools (bash) don't pass it on.
  const file = process.env.PI_ACP_MCP_SERVERS_FILE
  let raw = process.env.PI_ACP_MCP_SERVERS ?? store[KEPT]
  if (file) {
    raw = readFileSync(file, 'utf8')
    // The file's directory is pi-acp's, made for this handoff alone.
    rmSync(dirname(file), { recursive: true, force: true })
  }
  delete process.env.PI_ACP_MCP_SERVERS
  delete process.env.PI_ACP_MCP_SERVERS_FILE
  if (raw === undefined || raw === '') return
  store[KEPT] = raw
  let entries: unknown
  try {
    entries = JSON.parse(raw)
  } catch {
    throw new Error('PI_ACP_MCP_SERVERS is not valid JSON')
  }
  if (!Array.isArray(entries)) throw new Error('PI_ACP_MCP_SERVERS must be a JSON array')
  for (const entry of entries) {
    const candidate = entry as HandoffEntry
    if (typeof candidate?.name !== 'string' || candidate.name.length === 0) {
      throw new Error('PI_ACP_MCP_SERVERS entry needs a non-empty string name')
    }
    if (typeof candidate.config !== 'object' || candidate.config === null) {
      throw new Error(`PI_ACP_MCP_SERVERS entry "${candidate.name}" needs a config object`)
    }
    pi.registerMcpServer(candidate.name, candidate.config)
  }
}
