import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import readline from 'node:readline'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { apply } from '../host/lib/index.js'
import { createMockHarness } from './host.test.mjs'
import { editAntigravityConfig, applyAntigravityConfig } from '../src/setup.mjs'

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const BIN_PATH = path.join(ROOT, 'src', 'bin.mjs')

function startMcpClient(envOverrides = {}) {
  const child = spawn(process.execPath, [BIN_PATH], {
    env: { ...process.env, DSH_CONTROL_NO_PPID_WATCH: '1', ...envOverrides },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const pending = new Map()
  const rl = readline.createInterface({ input: child.stdout })
  rl.on('line', (line) => {
    if (!line.trim()) return
    const msg = JSON.parse(line)
    if (msg.id != null && pending.has(msg.id)) {
      const { resolve } = pending.get(msg.id)
      pending.delete(msg.id)
      resolve(msg)
    }
  })
  let nextId = 1
  const call = (method, params = {}) => {
    const id = nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`MCP call '${method}' timed out`))
      }, 5000)
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer)
          resolve(msg)
        },
      })
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
  }
  const close = () => {
    rl.close()
    child.stdin.end()
    child.kill()
  }
  return { call, close }
}

test('MCP server handles initialize, tools/list, and live tools/call against mock host', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ctrl-mcp-'))
  const workDir = path.join(tmpDir, 'workspace')
  fs.mkdirSync(workDir, { recursive: true })

  const endpoint = process.platform === 'win32'
    ? `\\\\.\\pipe\\dsh-ctrl-mcp-${crypto.randomBytes(6).toString('hex')}`
    : path.join(tmpDir, 'host.sock')

  const prevHome = process.env.DSH_CONTROL_HOME
  const prevSocket = process.env.DSH_CONTROL_SOCKET
  process.env.DSH_CONTROL_HOME = tmpDir
  process.env.DSH_CONTROL_SOCKET = endpoint

  const harness = createMockHarness({ inspectMode: true })
  apply(harness.ctx)
  await new Promise((r) => setTimeout(r, 150))

  const mcp = startMcpClient({ DSH_CONTROL_HOME: tmpDir, DSH_CONTROL_SOCKET: endpoint })
  try {
    const init = await mcp.call('initialize', { protocolVersion: '2025-03-26', clientInfo: { name: 'test-client' } })
    assert.equal(init.result.serverInfo.name, 'dsh-control')
    assert.equal(init.result.protocolVersion, '2025-03-26')

    const listed = await mcp.call('tools/list')
    const names = listed.result.tools.map((t) => t.name)
    assert.ok(names.includes('dsh_ctrl_ping'))
    assert.ok(names.includes('dsh_ctrl_send'))
    assert.ok(names.includes('dsh_ctrl_wait'))

    const ping = await mcp.call('tools/call', { name: 'dsh_ctrl_ping', arguments: {} })
    assert.equal(ping.result.isError, undefined)
    const pingData = JSON.parse(ping.result.content[0].text)
    assert.equal(pingData.name, 'dsh-control-host')

    const sendPromise = mcp.call('tools/call', {
      name: 'dsh_ctrl_send',
      arguments: { cwd: workDir, message: 'Hello DSH', wait_s: 5 },
    })

    await new Promise((r) => setTimeout(r, 150))
    const [session] = [...harness.sessions.values()]
    assert.ok(session)
    harness.appendEvent(session, 'turn/start', { turn: 1 })
    harness.appendEvent(session, 'assistant/message', {
      message: { content: [{ type: 'text', text: 'Done from DSH' }] },
    })
    harness.appendEvent(session, 'turn/end', { reason: { kind: 'completed' } })

    const sendRes = await sendPromise
    const sendData = JSON.parse(sendRes.result.content[0].text)
    assert.equal(sendData.state, 'completed')
    assert.equal(sendData.final_text, 'Done from DSH')

    const statusRes = await mcp.call('tools/call', {
      name: 'dsh_ctrl_status',
      arguments: { run_id: sendData.run_id },
    })
    const statusData = JSON.parse(statusRes.result.content[0].text)
    assert.equal(statusData.state, 'completed')

    const readRes = await mcp.call('tools/call', {
      name: 'dsh_ctrl_read_session',
      arguments: { session_id: sendData.session_id, last: 5 },
    })
    const readData = JSON.parse(readRes.result.content[0].text)
    assert.equal(readData.messages.at(-1).text, 'Done from DSH')
  } finally {
    mcp.close()
    harness.dispose()
    if (prevHome === undefined) delete process.env.DSH_CONTROL_HOME
    else process.env.DSH_CONTROL_HOME = prevHome
    if (prevSocket === undefined) delete process.env.DSH_CONTROL_SOCKET
    else process.env.DSH_CONTROL_SOCKET = prevSocket
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('MCP server returns isError=true with actionable message when host is unreachable', async () => {
  const badEndpoint = process.platform === 'win32'
    ? `\\\\.\\pipe\\dsh-ctrl-missing-${crypto.randomBytes(6).toString('hex')}`
    : path.join(os.tmpdir(), `missing-${crypto.randomBytes(6).toString('hex')}.sock`)
  const mcp = startMcpClient({ DSH_CONTROL_SOCKET: badEndpoint })
  try {
    await mcp.call('initialize', { protocolVersion: '2025-03-26' })
    const res = await mcp.call('tools/call', { name: 'dsh_ctrl_ping', arguments: {} })
    assert.equal(res.result.isError, true)
    assert.match(res.result.content[0].text, /Cannot connect to dsh-control-host/)
  } finally {
    mcp.close()
  }
})

test('setup editAntigravityConfig handles empty files, BOM, preserves other servers, and removes cleanly', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ctrl-setup-'))
  try {
    const cfgFile = path.join(tmpDir, 'mcp_config.json')
    fs.writeFileSync(cfgFile, '', 'utf8')
    applyAntigravityConfig({ configPath: cfgFile, nodePath: 'C:\\node\\node.exe' })
    const parsed1 = JSON.parse(fs.readFileSync(cfgFile, 'utf8'))
    assert.equal(parsed1.mcpServers['dsh-control'].command, 'C:\\node\\node.exe')
    assert.equal(parsed1.mcpServers['dsh-control'].type, undefined)

    const withOther = '\uFEFF' + JSON.stringify({ mcpServers: { other: { command: 'python', args: ['x.py'] } } })
    const edited = JSON.parse(editAntigravityConfig(withOther, { command: 'node', args: ['a.mjs'] }))
    assert.deepEqual(edited.mcpServers.other, { command: 'python', args: ['x.py'] })
    assert.equal(edited.mcpServers['dsh-control'].command, 'node')

    applyAntigravityConfig({ remove: true, configPath: cfgFile })
    const parsed2 = JSON.parse(fs.readFileSync(cfgFile, 'utf8'))
    assert.equal(parsed2.mcpServers['dsh-control'], undefined)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
