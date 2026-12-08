import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { hostCall } from './ipc.mjs'
import { hostEndpoint } from '../shared/socket.mjs'

export const SERVER_NAME = 'dsh-control'
const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const BIN_PATH = path.join(ROOT, 'src', 'bin.mjs')

/**
 * Returns Antigravity's global mcp_config.json path.
 */
export function antigravityConfigPath(home = os.homedir()) {
  return path.join(home, '.gemini', 'config', 'mcp_config.json')
}

/**
 * Resolves a usable absolute node executable path, falling back to DeepSeek Harness's bundled Node runtime on Windows.
 */
export function resolveNodeExecutable(execPath = process.execPath, home = os.homedir()) {
  if (execPath && fs.existsSync(execPath) && /node(\.exe)?$/i.test(path.basename(execPath))) {
    return execPath
  }
  const candidates = [
    path.join(home, '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'node', 'bin', 'node.exe'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs', 'node.exe'),
  ]
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate
  }
  return execPath || 'node'
}

/**
 * Edits Antigravity's mcp_config.json string, preserving other servers and handling empty or BOM-prefixed JSON.
 */
export function editAntigravityConfig(text, entry) {
  const clean = String(text ?? '').replace(/^\uFEFF/, '')
  const cfg = clean.trim() ? JSON.parse(clean) : {}
  const servers = { ...(cfg.mcpServers ?? {}) }
  if (!entry && !(SERVER_NAME in servers)) return text
  if (entry) {
    const { env: _oldEnv, type: _oldType, ...kept } = servers[SERVER_NAME] ?? {}
    servers[SERVER_NAME] = {
      ...kept,
      command: entry.command,
      args: entry.args,
      ...(entry.env && Object.keys(entry.env).length ? { env: entry.env } : {}),
    }
  } else {
    delete servers[SERVER_NAME]
  }
  return JSON.stringify({ ...cfg, mcpServers: servers }, null, 2) + '\n'
}

/**
 * Writes or removes the dsh-control entry in Antigravity's mcp_config.json.
 */
export function applyAntigravityConfig({ remove = false, configPath = antigravityConfigPath(), nodePath = resolveNodeExecutable() } = {}) {
  const existing = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : ''
  const entry = remove ? null : { command: nodePath, args: [BIN_PATH] }
  const updated = editAntigravityConfig(existing, entry)
  fs.mkdirSync(path.dirname(configPath), { recursive: true })
  fs.writeFileSync(configPath, updated, 'utf8')
  return { configPath, entry }
}

async function printStatus() {
  const configPath = antigravityConfigPath()
  const nodePath = resolveNodeExecutable()
  const endpoint = hostEndpoint()
  let registered = false
  if (fs.existsSync(configPath)) {
    try {
      const raw = fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, '').trim()
      const cfg = raw ? JSON.parse(raw) : {}
      registered = Boolean(cfg.mcpServers?.[SERVER_NAME])
    } catch {
      registered = false
    }
  }
  let hostPing = null
  let hostError = null
  try {
    hostPing = await hostCall('ping', {}, { timeoutMs: 2000 })
  } catch (err) {
    hostError = err.message
  }
  console.log(
    JSON.stringify(
      {
        node_executable: nodePath,
        mcp_bin: BIN_PATH,
        endpoint,
        antigravity_config: configPath,
        antigravity_registered: registered,
        host_online: Boolean(hostPing),
        ...(hostPing ? { host: hostPing } : { host_error: hostError }),
      },
      null,
      2
    )
  )
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const args = new Set(process.argv.slice(2))
  if (args.has('--antigravity')) {
    const res = applyAntigravityConfig({ remove: false })
    console.log(`Registered '${SERVER_NAME}' in ${res.configPath}`)
  } else if (args.has('--remove-antigravity')) {
    const res = applyAntigravityConfig({ remove: true })
    console.log(`Removed '${SERVER_NAME}' from ${res.configPath}`)
  } else {
    await printStatus()
  }
}
