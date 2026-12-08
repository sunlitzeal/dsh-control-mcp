import net from 'node:net'
import crypto from 'node:crypto'
import { hostEndpoint } from '../shared/socket.mjs'

/**
 * Calls a method on the running dsh-control-host plugin over NDJSON IPC.
 */
export function hostCall(method, params = {}, { timeoutMs = 30_000, signal, endpoint } = {}) {
  const target = endpoint || hostEndpoint()
  const id = crypto.randomUUID()

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Request cancelled'))
      return
    }

    const conn = net.connect(target)
    let buf = ''
    let settled = false
    let timer = null

    const cleanup = () => {
      if (timer) clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      conn.removeAllListeners()
      conn.destroy()
    }

    const finish = (err, result) => {
      if (settled) return
      settled = true
      cleanup()
      if (err) reject(err)
      else resolve(result)
    }

    const onAbort = () => finish(new Error('Request cancelled'))
    signal?.addEventListener('abort', onAbort, { once: true })

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        finish(new Error(`IPC call '${method}' timed out after ${timeoutMs} ms (${target})`))
      }, timeoutMs)
    }

    conn.setEncoding('utf8')
    conn.on('connect', () => {
      conn.write(JSON.stringify({ id, method, params }) + '\n')
    })

    conn.on('data', (chunk) => {
      buf += chunk
      let nl
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        if (!line.trim()) continue
        let msg
        try {
          msg = JSON.parse(line)
        } catch {
          finish(new Error(`Invalid JSON reply from dsh-control-host: ${line.slice(0, 200)}`))
          return
        }
        if (msg.id !== id) continue
        if (msg.error) finish(new Error(String(msg.error)))
        else finish(null, msg.result)
        return
      }
    })

    conn.on('error', (err) => {
      if (err?.code === 'ENOENT' || err?.code === 'ECONNREFUSED') {
        finish(
          new Error(
            `Cannot connect to dsh-control-host at ${target} (${err.code}). Make sure DeepSeek Harness Desktop is running and the 'dsh-control-host' plugin is installed and enabled.`
          )
        )
        return
      }
      finish(err)
    })

    conn.on('close', () => {
      if (!settled) {
        finish(new Error(`Connection closed before '${method}' completed (${target})`))
      }
    })
  })
}
