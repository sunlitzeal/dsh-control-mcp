import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

const PIPE_PREFIX = /^\\\\[.?]\\pipe\\/i

/**
 * Returns the root state directory for dsh-control.
 */
export function controlHome(env = process.env, home = os.homedir()) {
  const custom = env.DSH_CONTROL_HOME
  return custom && custom.trim() ? custom.trim() : path.join(home, '.dsh-control')
}

/**
 * Returns the directory where run snapshots are persisted.
 */
export function runsDir(env = process.env, home = os.homedir()) {
  return path.join(controlHome(env, home), 'runs')
}

/**
 * Returns the configured raw socket path or pipe override.
 */
export function socketPath(env = process.env, home = os.homedir()) {
  const custom = env.DSH_CONTROL_SOCKET
  return custom && custom.trim() ? custom.trim() : path.join(controlHome(env, home), 'host.sock')
}

/**
 * Maps a socket path to a deterministic per-user named pipe on Windows, or returns it directly on POSIX / explicit pipe paths.
 */
export function socketEndpoint(p, platform = process.platform, prefix = 'dsh-control') {
  if (platform !== 'win32' || PIPE_PREFIX.test(p)) return p
  const key = path.win32.resolve(p).toLowerCase()
  const hash = crypto.createHash('sha256').update(key).digest('hex').slice(0, 16)
  return `\\\\.\\pipe\\${prefix}-${hash}`
}

/**
 * Resolves the active IPC endpoint for the current environment and platform.
 */
export function hostEndpoint(env = process.env, platform = process.platform) {
  return socketEndpoint(socketPath(env), platform)
}
