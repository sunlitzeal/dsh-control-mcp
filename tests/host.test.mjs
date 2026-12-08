import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { apply } from '../host/lib/index.js'
import { hostCall } from '../src/ipc.mjs'

export function createMockHarness({ inspectMode = false } = {}) {
  const workspaces = new Map()
  const sessions = new Map()
  const listeners = new Map()
  const waterfalls = new Map()
  const disposers = []
  let defaultSelection = { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'medium' }
  let wsSeq = 0
  let sessSeq = 0

  const emit = (event, ...args) => {
    for (const fn of listeners.get(event) ?? []) fn(...args)
  }

  const runWaterfall = async (event, payload, fallback) => {
    const chain = waterfalls.get(event) ?? []
    let idx = 0
    const next = () => {
      if (idx < chain.length) return chain[idx++](payload, next)
      return fallback()
    }
    return next()
  }

  const normalizeKey = (p) => path.resolve(p).toLowerCase()

  const workspaceRegistry = {
    archivedSessionIds: new Set(),
    list: () => [...workspaces.values()],
    get: (id) => workspaces.get(id),
    resolveByPath: async (dir) => {
      const want = normalizeKey(dir)
      return [...workspaces.values()].find((w) => normalizeKey(w.path) === want)
    },
    create: async (dir, title) => {
      const id = `ws-${++wsSeq}`
      const ws = { id, path: dir, title: title || path.basename(dir), sessionIds: [] }
      workspaces.set(id, ws)
      return ws
    },
    stopSessionActivity: async (sessionId) => {
      const s = sessions.get(sessionId)
      if (s) s.running = false
    },
  }

  const appendEvent = (session, type, data) => {
    const ev = { seq: session.events.length + 1, time: Date.now(), type, data }
    session.events.push(ev)
    emit('session/event', { id: session.sessionId }, ev)
  }

  const sessionController = {
    list: async () => ({
      items: [...sessions.values()].map((s) => ({
        sessionId: s.sessionId,
        cwd: s.cwd,
        title: s.title,
        updatedAt: s.updatedAt,
        running: s.running,
        blank: s.events.length === 0,
        projections: { values: { title: s.title, modelSelection: s.modelSelection } },
      })),
    }),
    create: async ({ workspaceId }) => {
      const ws = workspaces.get(workspaceId)
      const sessionId = `sess-${++sessSeq}`
      ws.sessionIds.push(sessionId)
      const s = {
        sessionId,
        cwd: ws.path,
        title: null,
        updatedAt: Date.now(),
        running: false,
        events: [],
        modelSelection: { next: null, lastUsed: null },
      }
      sessions.set(sessionId, s)
      return { sessionId }
    },
    modelCatalog: async () => ({
      default: defaultSelection,
      groups: [
        {
          id: 'deepseek',
          models: [
            {
              id: 'deepseek-chat',
              name: 'DeepSeek Chat',
              reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }], defaultEffort: 'medium' },
            },
            {
              id: 'deepseek-reasoner',
              name: 'DeepSeek Reasoner',
              reasoning: { efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'high' },
            },
          ],
        },
      ],
    }),
    selectModel: async ({ sessionId, provider, model, reasoningEffort }) => {
      const s = sessions.get(sessionId)
      const selected = { provider, model, reasoningEffort: reasoningEffort ?? null }
      defaultSelection = selected
      if (s) s.modelSelection.next = selected
      return { selected }
    },
    projections: async ({ sessionId }) => {
      const s = sessions.get(sessionId)
      if (!s) return null
      return { values: { modelSelection: s.modelSelection } }
    },
    rename: async ({ sessionId, title }) => {
      const s = sessions.get(sessionId)
      s.title = title
      appendEvent(s, 'session/title', { title })
      return { title }
    },
    prompt: async ({ sessionId, requestId, content }) => {
      const s = sessions.get(sessionId)
      s.running = true
      s.updatedAt = Date.now()
      appendEvent(s, 'user/message', { source: { kind: 'user', rpcId: requestId }, content })
      return { ok: true }
    },
    ...(inspectMode
      ? {
          inspect: async (sessionId) => {
            const s = sessions.get(sessionId)
            return { meta: { cwd: s?.cwd ?? null }, events: s?.events ?? [] }
          },
        }
      : {
          events: async ({ address, maxMessages = 500, beforeSeq }) => {
            const s = sessions.get(address.sessionId)
            const all = s?.events ?? []
            const filtered = beforeSeq == null ? all : all.filter((e) => e.seq < beforeSeq)
            const slice = filtered.slice(-maxMessages)
            return {
              cursor: all.at(-1)?.seq ?? 0,
              hasMore: filtered.length > slice.length,
              records: slice.map((event) => ({ type: 'event', event })),
            }
          },
        }),
  }

  const agentDefaultModel = {
    currentSelection: () => defaultSelection,
    saveSelection: async (sel) => {
      defaultSelection = sel
    },
  }

  const ctx = {
    sessionController,
    workspaceRegistry,
    logger: { info: () => {}, error: () => {} },
    on: (event, fn) => {
      if (event === 'user-questions/request' || event === 'approval/request') {
        const list = waterfalls.get(event) ?? []
        list.unshift(fn)
        waterfalls.set(event, list)
        return
      }
      const list = listeners.get(event) ?? []
      list.push(fn)
      listeners.set(event, list)
    },
    waterfall: runWaterfall,
    inject: (deps, cb) => {
      if (deps.includes('agentDefaultModel')) {
        cb({ agentDefaultModel, effect: (fn) => disposers.push(fn()) })
      }
    },
    effect: (fn) => {
      disposers.push(fn())
    },
  }

  return {
    ctx,
    sessions,
    emit,
    runWaterfall,
    appendEvent,
    getDefaultModel: () => defaultSelection,
    dispose: () => {
      for (const d of disposers) if (typeof d === 'function') d()
    },
  }
}

async function waitForPipe(endpoint, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      return await hostCall('ping', {}, { endpoint, timeoutMs: 500 })
    } catch {
      await new Promise((r) => setTimeout(r, 40))
    }
  }
  throw new Error(`Timed out waiting for host pipe ${endpoint}`)
}

test('dsh-control-host full lifecycle: ping, workspaces, send, wait, question/answer, read_session, cancel, and cleanup', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ctrl-host-'))
  const workDir = path.join(tmpDir, 'proj')
  fs.mkdirSync(workDir, { recursive: true })
  const prevHome = process.env.DSH_CONTROL_HOME
  const prevSocket = process.env.DSH_CONTROL_SOCKET
  const endpoint = process.platform === 'win32'
    ? `\\\\.\\pipe\\dsh-ctrl-test-${crypto.randomBytes(6).toString('hex')}`
    : path.join(tmpDir, 'host.sock')

  process.env.DSH_CONTROL_HOME = tmpDir
  process.env.DSH_CONTROL_SOCKET = endpoint

  const harness = createMockHarness({ inspectMode: false })
  apply(harness.ctx)

  try {
    const pong = await waitForPipe(endpoint)
    assert.equal(pong.name, 'dsh-control-host')
    assert.equal(pong.socket, endpoint)

    const ws = await hostCall('create_workspace', { path: workDir, title: 'Demo Project' }, { endpoint })
    assert.equal(ws.created, true)
    const wsList = await hostCall('workspaces', {}, { endpoint })
    assert.equal(wsList.length, 1)
    assert.equal(wsList[0].title, 'Demo Project')

    const catalog = await hostCall('models', {}, { endpoint })
    assert.equal(catalog.models.length, 2)

    const sent = await hostCall(
      'send',
      { cwd: workDir, message: 'Reply pong', model: 'deepseek/deepseek-reasoner', reasoning_effort: 'high' },
      { endpoint }
    )
    assert.ok(sent.run_id.startsWith('crun-'))
    assert.equal(sent.model.model, 'deepseek-reasoner')
    assert.equal(harness.getDefaultModel().model, 'deepseek-chat')

    const session = harness.sessions.get(sent.session_id)
    harness.appendEvent(session, 'turn/start', { turn: 1 })

    const qPromise = harness.runWaterfall(
      'user-questions/request',
      {
        agent: { id: sent.session_id },
        questions: [
          {
            id: 'q1',
            question: 'Pick format',
            options: [{ label: 'JSON' }, { label: 'Markdown (Recommended)' }],
          },
        ],
      },
      () => new Promise(() => {})
    )

    const waitQuestion = await hostCall('wait', { run_id: sent.run_id, timeout_s: 5 }, { endpoint })
    assert.equal(waitQuestion.state, 'waiting')
    assert.equal(waitQuestion.needs_input, 'answer')
    assert.equal(waitQuestion.question.questions[0].options[1].recommended, true)

    const ansRes = await hostCall(
      'answer',
      { run_id: sent.run_id, answers: [{ choose: ['2'] }] },
      { endpoint }
    )
    assert.equal(ansRes.submitted, true)
    assert.deepEqual((await qPromise).answers, [{ id: 'q1', selected: ['Markdown (Recommended)'] }])

    harness.appendEvent(session, 'assistant/message', {
      message: { content: [{ type: 'text', text: 'pong' }] },
    })
    harness.appendEvent(session, 'turn/end', { reason: { kind: 'completed' } })

    const completed = await hostCall('wait', { run_id: sent.run_id, timeout_s: 5 }, { endpoint })
    assert.equal(completed.state, 'completed')
    assert.equal(completed.final_text, 'pong')

    const renamed = await hostCall('rename_session', { session_id: sent.session_id, title: 'Ping Test' }, { endpoint })
    assert.equal(renamed.title, 'Ping Test')

    const readBack = await hostCall('read_session', { session_id: sent.session_id, last: 10 }, { endpoint })
    assert.equal(readBack.title, 'Ping Test')
    assert.equal(readBack.messages.length, 2)
    assert.equal(readBack.messages[1].text, 'pong')

    const runs = await hostCall('list_runs', { session_id: sent.session_id }, { endpoint })
    assert.equal(runs.length, 1)
    assert.equal(runs[0].state, 'completed')

    const second = await hostCall('send', { session_id: sent.session_id, message: 'Long task' }, { endpoint })
    const cancelled = await hostCall('cancel', { run_id: second.run_id }, { endpoint })
    assert.equal(cancelled.run.state, 'cancelled')
  } finally {
    harness.dispose()
    if (prevHome === undefined) delete process.env.DSH_CONTROL_HOME
    else process.env.DSH_CONTROL_HOME = prevHome
    if (prevSocket === undefined) delete process.env.DSH_CONTROL_SOCKET
    else process.env.DSH_CONTROL_SOCKET = prevSocket
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
