import fs from 'node:fs'
import readline from 'node:readline'
import { hostCall } from './ipc.mjs'

const PKG = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const PROTOCOLS = ['2025-03-26', '2024-11-05']
const SERVER_INFO = { name: 'dsh-control', version: PKG.version }
const INSTRUCTIONS =
  'Control a local DeepSeek Harness Desktop instance: list workspaces/sessions, send prompts live to DSH sessions, wait for completion, answer questions, and cancel runs.'

/**
 * Tool definitions exposed by the dsh-control MCP server.
 */
export const TOOLS = [
  {
    name: 'dsh_ctrl_ping',
    description: 'Check connectivity to the DeepSeek Harness Desktop host plugin and return its version, PID, and socket endpoint.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: () => hostCall('ping', {}, { timeoutMs: 5000 }),
  },
  {
    name: 'dsh_ctrl_workspaces',
    description: 'List workspaces registered in DeepSeek Harness Desktop.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: () => hostCall('workspaces'),
  },
  {
    name: 'dsh_ctrl_create_workspace',
    description: 'Register a directory as a DeepSeek Harness workspace (idempotent if already registered).',
    inputSchema: {
      type: 'object',
      required: ['path'],
      properties: {
        path: { type: 'string', description: 'Absolute directory path for the workspace.' },
        title: { type: 'string', description: 'Optional display title in the Harness sidebar.' },
        create_dir: { type: 'boolean', description: 'Create the directory if missing (default true).' },
      },
      additionalProperties: false,
    },
    run: (args) => hostCall('create_workspace', args),
  },
  {
    name: 'dsh_ctrl_list_sessions',
    description: 'List active/recent non-archived sessions in DeepSeek Harness Desktop.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Filter by workspace directory path.' },
        query: { type: 'string', description: 'Case-insensitive substring match against title, cwd, or session_id.' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Maximum sessions to return (default 20).' },
        include_subagents: { type: 'boolean', description: 'Include sub-agent sessions (default false).' },
      },
      additionalProperties: false,
    },
    run: (args) => hostCall('list_sessions', args),
  },
  {
    name: 'dsh_ctrl_read_session',
    description: 'Read recent user and assistant messages from a DeepSeek Harness session.',
    inputSchema: {
      type: 'object',
      required: ['session_id'],
      properties: {
        session_id: { type: 'string', description: 'Target session ID.' },
        last: { type: 'integer', minimum: 1, maximum: 200, description: 'Number of latest messages to return (default 10).' },
      },
      additionalProperties: false,
    },
    run: (args) => hostCall('read_session', args),
  },
  {
    name: 'dsh_ctrl_models',
    description: 'List available providers, models, and reasoning efforts configured in DeepSeek Harness.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: () => hostCall('models'),
  },
  {
    name: 'dsh_ctrl_send',
    description:
      'Send a prompt to an existing DeepSeek Harness session (session_id) or start a new one (cwd or workspace_id). Optionally set wait_s > 0 to wait for completion in one call.',
    inputSchema: {
      type: 'object',
      required: ['message'],
      properties: {
        message: { type: 'string', description: 'Prompt text to send to DeepSeek Harness.' },
        session_id: { type: 'string', description: 'Existing session ID to continue.' },
        cwd: { type: 'string', description: 'Working directory for a new session.' },
        workspace_id: { type: 'string', description: 'Existing workspace ID for a new session.' },
        mode: { type: 'string', enum: ['followup', 'steer'], description: 'Queue as followup (default) or steer into an active turn.' },
        model: { type: 'string', description: 'Optional model ID or provider/model.' },
        reasoning_effort: { type: 'string', description: 'Optional reasoning effort ID for the selected model.' },
        sender: { type: 'string', description: 'Optional sender label (1-32 chars of a-z, 0-9, -; default antigravity).' },
        wait_s: { type: 'number', minimum: 0, maximum: 86400, description: 'If > 0, immediately wait up to wait_s seconds for the run to settle or ask a question.' },
      },
      additionalProperties: false,
    },
    run: async (args, ctx) => {
      const { wait_s: waitSeconds, ...sendParams } = args
      const sent = await hostCall('send', sendParams, { signal: ctx.signal })
      if (!waitSeconds || Number(waitSeconds) <= 0 || !sent?.run_id) return sent
      const timeoutS = Number(waitSeconds)
      const waited = await hostCall(
        'wait',
        { run_id: sent.run_id, timeout_s: timeoutS },
        { timeoutMs: (timeoutS + 15) * 1000, signal: ctx.signal }
      )
      return { ...waited, ...(sent.workspace ? { workspace: sent.workspace } : {}), ...(sent.admission_pending ? { admission_pending: true } : {}) }
    },
  },
  {
    name: 'dsh_ctrl_wait',
    description: 'Wait for a run started by dsh_ctrl_send to complete, fail, or pause for user input.',
    inputSchema: {
      type: 'object',
      required: ['run_id'],
      properties: {
        run_id: { type: 'string', description: 'Run ID returned by dsh_ctrl_send.' },
        timeout_s: { type: 'number', minimum: 0, maximum: 86400, description: 'Max seconds to wait (default 300).' },
      },
      additionalProperties: false,
    },
    run: (args, ctx) => {
      const timeoutS = Number.isFinite(Number(args.timeout_s)) ? Number(args.timeout_s) : 300
      return hostCall('wait', { run_id: args.run_id, timeout_s: timeoutS }, { timeoutMs: (timeoutS + 15) * 1000, signal: ctx.signal })
    },
  },
  {
    name: 'dsh_ctrl_status',
    description: 'Inspect current status and recent events for a run_id or activity for a session_id.',
    inputSchema: {
      type: 'object',
      properties: {
        run_id: { type: 'string', description: 'Run ID to inspect.' },
        session_id: { type: 'string', description: 'Session ID to inspect when run_id is omitted.' },
        tail: { type: 'integer', minimum: 0, maximum: 200, description: 'Number of recent events to include (default 20).' },
      },
      additionalProperties: false,
    },
    run: (args) => hostCall('status', args),
  },
  {
    name: 'dsh_ctrl_cancel',
    description: 'Cancel an active run or stop all current activity in a DeepSeek Harness session.',
    inputSchema: {
      type: 'object',
      properties: {
        run_id: { type: 'string', description: 'Active run ID to cancel.' },
        session_id: { type: 'string', description: 'Session ID to stop.' },
      },
      additionalProperties: false,
    },
    run: (args) => hostCall('cancel', args, { timeoutMs: 30_000 }),
  },
  {
    name: 'dsh_ctrl_answer',
    description: 'Answer an open user-question prompt surfaced while a run is waiting.',
    inputSchema: {
      type: 'object',
      required: ['answers'],
      properties: {
        run_id: { type: 'string', description: 'Waiting run ID.' },
        session_id: { type: 'string', description: 'Waiting session ID.' },
        answers: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Question ID (required when multiple questions are open).' },
              choose: { type: 'array', items: { type: ['string', 'integer'] }, description: 'Selected option number(s) or label(s).' },
              text: { type: 'string', description: 'Custom free-text answer.' },
              skip: { type: 'boolean', description: 'Skip this question.' },
            },
            additionalProperties: false,
          },
        },
      },
      additionalProperties: false,
    },
    run: (args) => hostCall('answer', args),
  },
  {
    name: 'dsh_ctrl_rename_session',
    description: 'Rename a DeepSeek Harness session title.',
    inputSchema: {
      type: 'object',
      required: ['session_id', 'title'],
      properties: {
        session_id: { type: 'string', description: 'Session ID to rename.' },
        title: { type: 'string', description: 'New session title.' },
      },
      additionalProperties: false,
    },
    run: (args) => hostCall('rename_session', args),
  },
  {
    name: 'dsh_ctrl_list_runs',
    description: 'List recent runs tracked by dsh-control-host.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'Filter runs by session ID.' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Maximum runs to return (default 10).' },
      },
      additionalProperties: false,
    },
    run: (args) => hostCall('list_runs', args),
  },
]

const CANCELLED = (id) => ({ jsonrpc: '2.0', id, error: { code: -32800, message: 'Request cancelled' } })

/**
 * Starts the stdio JSON-RPC 2.0 MCP server loop.
 */
export function startMcpServer({ stdin = process.stdin, stdout = process.stdout, watchParent = process.env.DSH_CONTROL_NO_PPID_WATCH !== '1' } = {}) {
  const send = (msg) => stdout.write(JSON.stringify(msg) + '\n')
  const aborts = new Map()
  let inFlight = 0
  let stdinClosed = false

  async function handle(req) {
    switch (req.method) {
      case 'initialize': {
        const asked = req.params?.protocolVersion
        return {
          protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
          instructions: INSTRUCTIONS,
        }
      }
      case 'ping':
        return {}
      case 'tools/list':
        return {
          tools: TOOLS.map(({ run: _run, ...schema }) => schema),
        }
      case 'tools/call': {
        const tool = TOOLS.find((t) => t.name === req.params?.name)
        if (!tool) throw Object.assign(new Error(`Unknown tool: ${req.params?.name}`), { code: -32602 })
        try {
          const result = await tool.run(req.params?.arguments || {}, { signal: aborts.get(req.id)?.signal })
          return { content: [{ type: 'text', text: JSON.stringify(result) }] }
        } catch (err) {
          return { content: [{ type: 'text', text: err?.message ?? String(err) }], isError: true }
        }
      }
      default:
        throw Object.assign(new Error(`Method not found: ${req.method}`), { code: -32601 })
    }
  }

  const rl = readline.createInterface({ input: stdin, crlfDelay: Infinity })
  const exitIfDone = () => {
    if (stdinClosed && inFlight === 0) stdout.write('', () => process.exit(0))
  }
  rl.on('close', () => {
    stdinClosed = true
    exitIfDone()
  })

  if (watchParent) {
    const parentPid = process.ppid
    const parentGone = () => {
      if (process.platform !== 'win32') return false
      try {
        process.kill(parentPid, 0)
        return false
      } catch (err) {
        return err?.code !== 'EPERM'
      }
    }
    setInterval(() => {
      if (process.ppid !== parentPid || parentGone()) process.exit(0)
    }, 5000).unref()
  }

  rl.on('line', async (line) => {
    if (!line.trim()) return
    let req
    try {
      req = JSON.parse(line)
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
      return
    }
    if (req === null || typeof req !== 'object' || Array.isArray(req) || typeof req.method !== 'string') {
      send({ jsonrpc: '2.0', id: req?.id ?? null, error: { code: -32600, message: 'Invalid Request' } })
      return
    }
    if (req.id === undefined) {
      if (req.method === 'notifications/cancelled') aborts.get(req.params?.requestId)?.abort()
      return
    }

    inFlight++
    const abort = new AbortController()
    aborts.set(req.id, abort)
    try {
      const result = await handle(req)
      send(abort.signal.aborted ? CANCELLED(req.id) : { jsonrpc: '2.0', id: req.id, result })
    } catch (err) {
      send(
        abort.signal.aborted
          ? CANCELLED(req.id)
          : { jsonrpc: '2.0', id: req.id, error: { code: err?.code || -32603, message: err?.message ?? String(err) } }
      )
    } finally {
      aborts.delete(req.id)
      inFlight--
      exitIfDone()
    }
  })

  return rl
}
