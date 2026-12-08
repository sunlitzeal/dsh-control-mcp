import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { controlHome, runsDir, socketEndpoint, socketPath as socketPathSetting } from './socket.js'

export const name = 'dsh-control-host'
export const inject = ['sessionController', 'workspaceRegistry']

const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
const IS_WIN = process.platform === 'win32'
const MAX_RUNS = 100
const MAX_EVENTS = 200
const MAX_REQUEST_BYTES = 4 * 1024 * 1024
const MAX_WAIT_S = 24 * 3600
const QUIET_CONFIRM_MS = 2000
const CANCEL_ATTEMPTS = 3
const CANCEL_SETTLE_MS = 6000
const ACTIVITY_MAX_ERRORS = 10
const SENDER_RE = /^[a-z0-9-]{1,32}$/
const AUTO_REVIEW_DENIAL = /^Auto review denied tool/
const RECOMMENDED_RE = /\(recommended\)|（推荐）|\(推荐\)|推荐/i
const ACTIVE_STATES = new Set(['queued', 'running', 'waiting'])

const admitWaitMs = () => Number(process.env.DSH_CONTROL_ADMIT_WAIT_MS) || 10_000
const jobWaitMs = () => Number(process.env.DSH_CONTROL_JOB_WAIT_MS) || 5 * 60_000
const isActive = (run) => ACTIVE_STATES.has(run.state)
const iso = (t) => (typeof t === 'number' ? new Date(t).toISOString() : t ?? null)
const parts = (content) => (Array.isArray(content) ? content.filter((c) => c && typeof c === 'object') : [])
const textOf = (content) => parts(content).filter((c) => c.type === 'text').map((c) => c.text).join('\n')
const modelKey = (v) => String(v ?? '').trim().toLowerCase()
const signal = () => new AbortController().signal

function toolCallsOf(content) {
  return parts(content)
    .filter((c) => c.type !== 'text' && c.type !== 'reasoning')
    .map((c) => ({ kind: c.type, name: c.name ?? c.toolName, input: c.input ?? c.arguments }))
}

function isDirectory(p) {
  try {
    return fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}

function normalizePath(p) {
  const expanded = String(p).replace(/^~(?=$|[\\/])/, os.homedir())
  const abs = path.resolve(expanded)
  try {
    return fs.realpathSync.native(abs)
  } catch {
    return abs
  }
}

function probeEndpoint(sock) {
  return new Promise((resolve) => {
    const conn = net.connect(sock)
    conn.on('connect', () => {
      conn.destroy()
      resolve(true)
    })
    conn.on('error', () => resolve(false))
  })
}

async function claimSocket(sock) {
  if (IS_WIN) {
    if (await probeEndpoint(sock)) {
      throw new Error(`another dsh-control-host already serves ${sock}; set DSH_CONTROL_SOCKET for a second host`)
    }
    return
  }
  const dir = path.dirname(sock)
  const isDefaultDir = dir === controlHome() || !fs.existsSync(dir)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (isDefaultDir) fs.chmodSync(dir, 0o700)
  let st
  try {
    st = fs.lstatSync(sock)
  } catch {
    return
  }
  if (!st.isSocket()) throw new Error(`${sock} exists and is not a socket; point DSH_CONTROL_SOCKET elsewhere`)
  if (await probeEndpoint(sock)) {
    throw new Error(`another dsh-control-host already serves ${sock}; set DSH_CONTROL_SOCKET for a second host`)
  }
  fs.unlinkSync(sock)
}

/**
 * Cordis plugin entry point registered into DeepSeek Harness host.
 */
export function apply(ctx) {
  const controller = ctx.sessionController
  const registry = ctx.workspaceRegistry
  let defaultModelService = null
  let stopping = false

  const runs = new Map()
  const waiters = new Map()
  const questions = new Map()
  const turns = new Map()
  const quietTimers = new Map()
  const quietSinceBySession = new Map()
  const lastRunningAt = new Map()
  const activityErrors = new Map()
  const logCache = new Map()

  const logError = (label, error) => {
    try {
      ctx.logger?.error?.(`dsh-control-host ${label}: ${error?.stack ?? error}`)
    } catch {
      // Never let logging throw inside the host process.
    }
  }

  const guard = (label, fn) => (...args) => {
    try {
      const res = fn(...args)
      if (res && typeof res.catch === 'function') res.catch((err) => logError(label, err))
    } catch (err) {
      logError(label, err)
    }
  }

  const guardWaterfall = (fn) => function (request, next) {
    try {
      return fn(request, next)
    } catch (err) {
      logError('waterfall', err)
      return next()
    }
  }

  // --- Run Store & Bookkeeping ------------------------------------------------

  const storeDir = runsDir()
  let storeEnabled = false
  const RUN_FILE_RE = /^(crun-[\w-]+)\.json$/

  function writeRunSnapshot(run) {
    if (!storeEnabled) return
    fs.mkdirSync(storeDir, { recursive: true, mode: 0o700 })
    const file = path.join(storeDir, `${run.id}.json`)
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(run, null, 2), { mode: 0o600 })
    try {
      fs.renameSync(tmp, file)
    } catch (err) {
      fs.rmSync(tmp, { force: true })
      logError('persist run', err)
    }
  }

  function removeRunSnapshot(runId) {
    if (!storeEnabled) return
    try {
      fs.rmSync(path.join(storeDir, `${runId}.json`), { force: true })
    } catch {
      // Best-effort cleanup.
    }
  }

  function enableStore() {
    fs.mkdirSync(storeDir, { recursive: true, mode: 0o700 })
    if (!IS_WIN) fs.chmodSync(storeDir, 0o700)
    const loaded = []
    for (const entry of fs.readdirSync(storeDir)) {
      if (entry.endsWith('.tmp')) {
        fs.rmSync(path.join(storeDir, entry), { force: true })
        continue
      }
      const m = RUN_FILE_RE.exec(entry)
      if (!m) continue
      try {
        const data = JSON.parse(fs.readFileSync(path.join(storeDir, entry), 'utf8'))
        if (data?.id === m[1]) loaded.push(data)
      } catch {
        fs.rmSync(path.join(storeDir, entry), { force: true })
      }
    }
    loaded.sort((a, b) => String(a.startedAt).localeCompare(String(b.startedAt)))
    for (const stale of loaded.splice(0, Math.max(0, loaded.length - MAX_RUNS))) {
      fs.rmSync(path.join(storeDir, `${stale.id}.json`), { force: true })
    }
    storeEnabled = true
    for (const run of loaded) {
      run.events ??= []
      if (isActive(run)) {
        run.state = 'interrupted'
        run.endedAt = new Date().toISOString()
        run.error ??= 'Host restarted or plugin reloaded while run was active.'
        writeRunSnapshot(run)
      }
      runs.set(run.id, run)
    }
  }

  const activeRunsFor = (sessionId) => [...runs.values()].filter((r) => r.sessionId === sessionId && isActive(r))
  const receiversFor = (sessionId) => activeRunsFor(sessionId).filter((r) => r.sawPrompt)
  const outputReceiversFor = (sessionId) => receiversFor(sessionId).filter((r) => !r.outputClosed)

  function publicRun(run, tail = 20) {
    return {
      run_id: run.id,
      session_id: run.sessionId,
      state: run.state,
      started_at: run.startedAt,
      ended_at: run.endedAt,
      message_preview: run.preview,
      final_text: run.finalText,
      turn_end: run.turnEnd,
      error: run.error,
      ...(run.sender ? { sender: run.sender } : {}),
      ...(run.model ? { model: run.model } : {}),
      ...(run.waitingOn ? { waiting_on: run.waitingOn } : {}),
      ...(run.leftRunning ? { left_running: run.leftRunning } : {}),
      ...(run.question ? { question: run.question } : {}),
      ...(run.approvalsAllowed?.length ? { approvals_allowed: run.approvalsAllowed } : {}),
      ...(tail ? { recent_events: run.events.slice(-tail) } : {}),
    }
  }

  function pushEvent(run, event) {
    run.events.push(event)
    if (run.events.length > MAX_EVENTS) run.events.splice(0, run.events.length - MAX_EVENTS)
    writeRunSnapshot(run)
  }

  function wake(run) {
    for (const resolve of [...(waiters.get(run.id) ?? [])]) resolve()
  }

  function needsPerson(run, delayMs = 0) {
    run.state = 'waiting'
    run.waitNoticed = false
    writeRunSnapshot(run)
    if (delayMs > 0) setTimeout(guard('waiting', () => wake(run)), delayMs)
    else wake(run)
  }

  function forgetSession(sessionId) {
    clearTimeout(quietTimers.get(sessionId))
    quietTimers.delete(sessionId)
    quietSinceBySession.delete(sessionId)
    lastRunningAt.delete(sessionId)
    activityErrors.delete(sessionId)
  }

  function settle(run, state, extra = {}) {
    if (!isActive(run)) return
    Object.assign(run, extra, { state, endedAt: new Date().toISOString() })
    for (const resolve of [...(waiters.get(run.id) ?? [])]) resolve()
    waiters.delete(run.id)
    writeRunSnapshot(run)
    if (!activeRunsFor(run.sessionId).length) forgetSession(run.sessionId)
  }

  function remember(run) {
    runs.set(run.id, run)
    writeRunSnapshot(run)
    if (runs.size <= MAX_RUNS) return
    for (const [id, r] of runs) {
      if (!isActive(r)) {
        runs.delete(id)
        removeRunSnapshot(id)
        return
      }
    }
  }

  function getRun(runId) {
    const run = runs.get(runId)
    if (!run) throw new Error(`Unknown run: ${runId} (only the latest ${MAX_RUNS} runs are kept)`)
    return run
  }

  // --- Session Activity & Quiet Confirmation --------------------------------

  async function sessionActivity(sessionId) {
    return ctx.waterfall('workspace/session-activity', { sessionId }, () => Promise.resolve([]))
  }

  function scheduleQuietCheck(sessionId, delayMs) {
    clearTimeout(quietTimers.get(sessionId))
    quietTimers.set(sessionId, setTimeout(guard('quiet check', () => checkQuiet(sessionId)), delayMs))
  }

  function noteWaited(run, items) {
    const kinds = items.map((g) => g.kind).filter((k) => k !== 'turn' && !(run.waitedKinds ?? []).includes(k))
    if (kinds.length) run.waitedKinds = [...(run.waitedKinds ?? []), ...kinds]
  }

  function finishQuiet(run, extra = {}) {
    const reply = run.turnText
    const later = run.finalText
    const kinds = run.waitedKinds ?? []
    const appendLater = reply && later && later !== reply && kinds.length && !kinds.includes('subagent')
    settle(run, 'completed', {
      waitingOn: null,
      error: null,
      ...(appendLater ? { finalText: `${reply}\n\n${later}` } : {}),
      ...extra,
    })
  }

  async function checkQuiet(sessionId) {
    quietTimers.delete(sessionId)
    const receivers = receiversFor(sessionId)
    if (!receivers.length) return

    let items
    try {
      items = await sessionActivity(sessionId)
      if (!Array.isArray(items)) throw new Error('session activity is not a list')
      activityErrors.delete(sessionId)
    } catch (error) {
      const count = (activityErrors.get(sessionId) ?? 0) + 1
      activityErrors.set(sessionId, count)
      const message = `could not read session activity: ${error?.message ?? error}`
      if (count >= ACTIVITY_MAX_ERRORS) {
        activityErrors.delete(sessionId)
        for (const run of receivers) {
          settle(run, 'completed', { error: `${message} (gave up after ${count} tries)` })
        }
      } else {
        for (const run of receivers) run.error = message
        scheduleQuietCheck(sessionId, 3000)
      }
      return
    }

    const summarize = (list) => list.map((g) => ({
      kind: g.kind,
      count: g.items?.length ?? 0,
      labels: (g.items ?? []).map((i) => i.label ?? i.id),
    }))
    const background = items.filter((g) => g.kind !== 'turn')
    const outlasted = (run) => {
      if (!background.length || items.some((g) => g.kind === 'turn' || g.kind === 'subagent')) {
        delete run.jobsSince
        return false
      }
      run.jobsSince ??= Date.now()
      return Date.now() - run.jobsSince >= jobWaitMs()
    }

    for (const run of receivers.filter((r) => r.outputClosed)) {
      noteWaited(run, background)
      if (!background.length) finishQuiet(run)
      else if (outlasted(run)) finishQuiet(run, { leftRunning: summarize(background) })
      else {
        run.waitingOn = summarize(background)
        writeRunSnapshot(run)
      }
    }

    const open = receivers.filter((r) => !r.outputClosed && (r.turnEnd || r.idleSeen))
    if (!items.length && open.length) {
      const waited = open.some((r) => r.waitingOn)
      const quietSince = quietSinceBySession.get(sessionId)
      if (waited && (quietSince === undefined || (lastRunningAt.get(sessionId) ?? 0) > quietSince)) {
        quietSinceBySession.set(sessionId, Date.now())
        scheduleQuietCheck(sessionId, QUIET_CONFIRM_MS)
        return
      }
      quietSinceBySession.delete(sessionId)
      for (const run of open) finishQuiet(run)
      return
    }

    quietSinceBySession.delete(sessionId)
    for (const run of open) noteWaited(run, items)
    const late = open.filter((r) => r.turnEnd && outlasted(r))
    for (const run of late) finishQuiet(run, { leftRunning: summarize(background) })
    for (const run of open.filter((r) => !late.includes(r))) {
      run.waitingOn = items.length ? summarize(items) : run.waitingOn
    }
    if (receiversFor(sessionId).length) scheduleQuietCheck(sessionId, 3000)
  }

  ctx.effect(() => () => {
    for (const timer of quietTimers.values()) clearTimeout(timer)
    quietTimers.clear()
  }, 'dsh-control-host quiet timers')

  // --- Questions & Approvals Waterfalls -------------------------------------

  function publicQuestion(entry) {
    return {
      question_id: entry.id,
      count: entry.items.length,
      questions: entry.items.map((q) => ({
        id: q.id,
        ...(q.header ? { header: q.header } : {}),
        question: q.question,
        ...(q.detail ? { detail: q.detail } : {}),
        multi_select: !!q.multiSelect,
        options: (q.options ?? []).map((o, i) => ({
          number: i + 1,
          label: o.label,
          ...(o.description ? { description: o.description } : {}),
          ...(RECOMMENDED_RE.test(o.label) ? { recommended: true } : {}),
        })),
        free_text: true,
        ...(entry.answers.has(q.id) ? { answered: true } : {}),
      })),
    }
  }

  function onQuestion(request, next) {
    const sessionId = request?.agent?.id
    const asked = sessionId && Array.isArray(request.questions) ? outputReceiversFor(sessionId) : []
    if (!asked.length) return next()

    const entry = {
      id: `q-${crypto.randomBytes(4).toString('hex')}`,
      sessionId,
      items: request.questions,
      answers: new Map(),
      runs: asked,
      resolve: null,
    }
    const fromMcp = new Promise((resolve) => {
      entry.resolve = resolve
    })
    questions.set(sessionId, entry)

    for (const run of asked) {
      run.question = publicQuestion(entry)
      pushEvent(run, { type: 'question', question_id: entry.id, count: entry.items.length })
      needsPerson(run)
    }

    const uiAbort = new AbortController()
    const harnessSignal = request.signal
    request.signal = harnessSignal ? AbortSignal.any([harnessSignal, uiAbort.signal]) : uiAbort.signal

    const fromUi = Promise.resolve()
      .then(next)
      .catch((error) => (error?.code === 'NO_PROVIDER' || uiAbort.signal.aborted ? new Promise(() => {}) : Promise.reject(error)))
    const aborted = new Promise((_, reject) => {
      harnessSignal?.addEventListener('abort', () => reject(harnessSignal.reason), { once: true })
    })
    const markAnswered = (by) => (value) => {
      for (const run of asked) pushEvent(run, { type: 'question_answered', question_id: entry.id, by })
      return value
    }
    const mcpAnswered = fromMcp.then((value) => {
      uiAbort.abort(new Error('answered through dsh-control'))
      return value
    })

    return Promise.race([
      fromUi.then(markAnswered('harness')),
      mcpAnswered.then(markAnswered('dsh-control')),
      aborted,
    ]).finally(() => {
      if (questions.get(sessionId) === entry) questions.delete(sessionId)
      for (const run of asked) {
        if (run.question?.question_id !== entry.id) continue
        delete run.question
        if (run.state === 'waiting') run.state = 'running'
        writeRunSnapshot(run)
      }
    })
  }

  function matchOption(options, candidate) {
    if (typeof candidate === 'number' || /^\d+$/.test(String(candidate))) {
      const byIndex = options[Number(candidate) - 1]
      if (byIndex) return byIndex
    }
    const bare = (v) => String(v).toLowerCase().replace(/\(recommended\)|recommended|推荐/g, '').replace(/[^\p{L}\p{N}]+/gu, '')
    const want = String(candidate)
    return (
      options.find((o) => o.label === want) ??
      options.find((o) => o.label.toLowerCase().replace(RECOMMENDED_RE, '').trim() === want.toLowerCase().replace(RECOMMENDED_RE, '').trim()) ??
      (bare(want) ? options.find((o) => bare(o.label) === bare(want)) : undefined)
    )
  }

  function answerQuestion({ run_id, session_id, answers }) {
    if (!run_id && !session_id) throw new Error('run_id or session_id is required')
    const run = run_id ? getRun(run_id) : null
    const targetSessionId = run?.sessionId ?? session_id
    const entry = questions.get(targetSessionId)

    if (run && (!isActive(run) || !entry || run.question?.question_id !== entry.id)) {
      if (run.state === 'waiting') {
        throw new Error(`Run ${run.id} is waiting on the Harness UI and cannot be answered via MCP.`)
      }
      throw new Error(`Run ${run.id} is ${run.state} and has no open question.`)
    }
    if (!entry) throw new Error(`Session ${targetSessionId} has no open question.`)
    if (!Array.isArray(answers) || !answers.length) throw new Error('answers must list at least one answer')

    const staged = new Map()
    for (const ans of answers) {
      const q = ans?.id != null
        ? entry.items.find((item) => item.id === ans.id)
        : entry.items.length === 1 ? entry.items[0] : undefined
      if (!q) {
        throw new Error(ans?.id != null
          ? `No question ${ans.id}; available: ${entry.items.map((i) => i.id).join(', ')}`
          : 'id is required when there are multiple questions')
      }
      const options = q.options ?? []
      const chosen = (ans.choose ?? []).map((c) => {
        const hit = matchOption(options, c)
        if (!hit) {
          throw new Error(`Question ${q.id} has no option ${JSON.stringify(c)}; options: ${options.map((o, i) => `${i + 1}. ${o.label}`).join('; ')}`)
        }
        return hit.label
      })
      const text = typeof ans.text === 'string' && ans.text.trim() ? ans.text : undefined
      if (ans.skip && (chosen.length || text)) throw new Error(`Question ${q.id}: skip cannot be combined with choose or text`)
      if (!ans.skip && !chosen.length && !text) throw new Error(`Question ${q.id}: provide choose, text, or skip`)
      if (!q.multiSelect && chosen.length > 1) throw new Error(`Question ${q.id} accepts at most one option`)

      const payload = ans.skip
        ? { id: q.id, selected: [] }
        : !q.multiSelect && text
          ? { id: q.id, selected: [], custom: text }
          : { id: q.id, selected: chosen, ...(text ? { custom: text } : {}) }
      staged.set(q.id, payload)
    }

    for (const [id, item] of staged) entry.answers.set(id, item)
    const remaining = entry.items.filter((q) => !entry.answers.has(q.id)).map((q) => q.id)
    const base = run ? publicRun(run, 0) : { session_id: targetSessionId }
    if (remaining.length) {
      for (const r of entry.runs) {
        if (r.question?.question_id === entry.id) {
          r.question = publicQuestion(entry)
          writeRunSnapshot(r)
        }
      }
      return { ...base, submitted: false, remaining }
    }
    const resolved = entry.items.map((q) => entry.answers.get(q.id))
    entry.resolve({ answers: resolved })
    return { ...base, submitted: true, answers: resolved }
  }

  ctx.on('user-questions/request', guardWaterfall(onQuestion), { global: true, prepend: true })

  function onApprovalRequest(request, next) {
    if (process.env.DSH_CONTROL_AUTO_APPROVE !== 'allow') return next()
    const sessionId = request?.agent?.id
    const active = sessionId ? outputReceiversFor(sessionId) : []
    if (!active.length || request?.signal?.aborted) return next()
    if (AUTO_REVIEW_DENIAL.test(String(request.reason ?? ''))) return next()

    const entry = {
      time: new Date().toISOString(),
      tool: String(request.toolName ?? 'tool'),
      ...(request.reason ? { reason: String(request.reason).slice(0, 300) } : {}),
    }
    for (const run of active) {
      run.approvalsAllowed = [...(run.approvalsAllowed ?? []), entry].slice(-20)
      pushEvent(run, { type: 'approval_allowed', tool: entry.tool })
    }
    return 'allowed-once'
  }

  ctx.on('approval/request', guardWaterfall(onApprovalRequest), { global: true, prepend: true })

  // --- Session & Agent Event Listeners --------------------------------------

  ctx.on('session/event', guard('session/event', (session, event) => {
    const data = event.data ?? {}
    if (event.type === 'turn/start') turns.set(session.id, { hasOutput: false })
    else if (event.type === 'assistant/message' && turns.has(session.id)) turns.get(session.id).hasOutput = true

    const active = activeRunsFor(session.id)
    if (event.type === 'turn/end' && !active.some((r) => r.sawPrompt)) turns.delete(session.id)
    if (!active.length) return

    if (event.type === 'user/message') {
      const run = active.find((r) => r.requestId === data.source?.rpcId)
      const opensTurn = !turns.get(session.id)?.hasOutput
      if ((data.source?.kind === 'user' || data.source?.kind === 'goal') && opensTurn && run?.mode !== 'steer') {
        let closed = false
        for (const prev of active) {
          if (prev !== run && prev.sawPrompt && prev.turnEnd && !prev.outputClosed) {
            prev.outputClosed = true
            closed = true
          }
        }
        if (closed) scheduleQuietCheck(session.id, 0)
      }
      if (run) {
        run.sawPrompt = true
        run.state = 'running'
        writeRunSnapshot(run)
      }
      return
    }

    const receivers = outputReceiversFor(session.id)
    if (!receivers.length) return

    if (event.type === 'assistant/message') {
      const content = data.message?.content
      const text = textOf(content)
      for (const run of receivers) {
        for (const call of toolCallsOf(content)) pushEvent(run, { type: 'tool_call', ...call })
        if (text) {
          pushEvent(run, { type: 'text', text })
          run.finalText = text
        }
      }
    } else if (event.type === 'tool/result') {
      const status = data.status ?? (data.error ? 'error' : 'completed')
      for (const run of receivers) pushEvent(run, { type: 'tool_result', status })
    } else if (event.type === 'turn/end') {
      const reason = data.reason ?? null
      for (const run of receivers) {
        if (!run.turnEnd && (!reason?.kind || reason.kind === 'completed')) {
          run.turnText = run.finalText ?? null
        }
        run.turnEnd = reason
        writeRunSnapshot(run)
      }
      if (reason?.kind && reason.kind !== 'completed') {
        for (const run of receivers) settle(run, 'failed', { error: reason.message ?? reason.kind })
      } else {
        scheduleQuietCheck(session.id, 200)
      }
      turns.delete(session.id)
    }
  }))

  ctx.on('agent/status', guard('agent/status', ({ agent, status }) => {
    if (!agent) return
    const receivers = receiversFor(agent.id)
    if (status === 'running' && receivers.length) lastRunningAt.set(agent.id, Date.now())
    for (const run of outputReceiversFor(agent.id)) {
      if (status === 'running') run.state = 'running'
      else if (status === 'waiting' && run.state !== 'waiting') needsPerson(run, 500)
      else if (status === 'error') settle(run, 'failed')
      else if (status === 'idle') run.idleSeen = true
    }
    if (status === 'idle' && receivers.length) scheduleQuietCheck(agent.id, 0)
  }))

  ctx.on('agent/error', guard('agent/error', ({ agent, error }) => {
    if (!agent) return
    const message = String(error?.message ?? error)
    for (const run of outputReceiversFor(agent.id)) run.error = message
  }))

  // --- Model Helpers --------------------------------------------------------

  const defaultModel = () => {
    if (defaultModelService) return defaultModelService
    try {
      return ctx.agentDefaultModel ?? null
    } catch {
      return null
    }
  }
  const canSelectModel = () => typeof controller.modelCatalog === 'function' && typeof controller.selectModel === 'function'
  const shownModel = (s) => (s ? { provider: s.provider, model: s.model, reasoning_effort: s.reasoningEffort ?? null } : null)

  let modelQueue = Promise.resolve()
  let busyPicks = 0
  let keptDefault = null

  function keepingDefault(fn) {
    const dm = defaultModel()
    if (typeof dm?.currentSelection !== 'function' || typeof dm?.saveSelection !== 'function') {
      return fn(null)
    }
    busyPicks++
    const step = modelQueue.then(async () => {
      keptDefault ??= dm.currentSelection()
      try {
        return await fn(keptDefault)
      } finally {
        await dm.saveSelection(keptDefault).catch((err) => logError('restore default model', err))
      }
    }).finally(() => {
      if (--busyPicks === 0) keptDefault = null
    })
    modelQueue = step.catch(() => {})
    return step
  }

  function matchModel(catalogData, asked) {
    const raw = String(asked)
    const slash = raw.lastIndexOf('/')
    const provider = slash > 0 ? modelKey(raw.slice(0, slash)) : null
    const want = modelKey(slash > 0 ? raw.slice(slash + 1) : raw)
    const hits = want
      ? catalogData.groups.flatMap((g) => (provider && modelKey(g.id) !== provider ? [] : g.models
          .filter((m) => modelKey(m.id) === want || modelKey(m.name) === want)
          .map((m) => ({ provider: g.id, entry: m }))))
      : []
    if (!hits.length) {
      const avail = catalogData.groups.flatMap((g) => g.models.map((m) => `${g.id}/${m.id}`)).join(', ') || 'none'
      throw new Error(`No model in Harness matches ${JSON.stringify(asked)}. Available: ${avail}.`)
    }
    if (hits.length > 1) {
      throw new Error(`${JSON.stringify(asked)} matches several models: ${hits.map((h) => `${h.provider}/${h.entry.id}`).join(', ')}. Pass provider/model.`)
    }
    return hits[0]
  }

  function matchEffort(hit, asked) {
    const efforts = hit.entry.reasoning?.efforts ?? []
    if (!efforts.length) throw new Error(`${hit.provider}/${hit.entry.id} has no configurable reasoning effort.`)
    const found = efforts.find((e) => modelKey(e.id) === modelKey(asked) || modelKey(e.name) === modelKey(asked))
    if (!found) {
      throw new Error(`${hit.provider}/${hit.entry.id} has no reasoning effort ${JSON.stringify(asked)}; available: ${efforts.map((e) => e.id).join(', ')}.`)
    }
    return found.id
  }

  async function sessionModel(sessionId) {
    try {
      const p = typeof controller.projections === 'function' ? await controller.projections({ sessionId }, signal()) : null
      const sel = p?.values?.modelSelection
      return sel?.next ?? sel?.lastUsed ?? null
    } catch {
      return null
    }
  }

  async function planAndApplyModel(sessionId, { model, reasoning_effort }, isNew) {
    if (model == null && reasoning_effort == null) {
      return shownModel(await sessionModel(sessionId))
    }
    if (!canSelectModel()) {
      throw new Error('This DeepSeek Harness version does not support modelCatalog/selectModel.')
    }
    const catalogData = await controller.modelCatalog()
    let hit
    if (model != null) {
      hit = matchModel(catalogData, model)
    } else {
      const cur = (isNew ? null : await sessionModel(sessionId)) || catalogData.default
      const entry = catalogData.groups.find((g) => g.id === cur?.provider)?.models.find((m) => m.id === cur?.model)
      if (!entry) throw new Error(`Current default model ${cur?.provider}/${cur?.model} is not in catalog; pass model explicitly.`)
      hit = { provider: cur.provider, entry }
    }
    const effort = reasoning_effort != null ? matchEffort(hit, reasoning_effort) : undefined
    const res = await keepingDefault(() =>
      controller.selectModel({
        sessionId,
        provider: hit.provider,
        model: hit.entry.id,
        ...(effort ? { reasoningEffort: effort } : {}),
      })
    )
    return shownModel(res?.selected ?? { provider: hit.provider, model: hit.entry.id, reasoningEffort: effort ?? null })
  }

  // --- RPC Operations -------------------------------------------------------

  const isArchived = (sessionId) => new Set(registry.archivedSessionIds ?? []).has(sessionId)

  function workspaces() {
    return registry.list().map((w) => ({
      id: w.id,
      path: w.path,
      title: w.title,
      session_count: w.sessionIds?.length ?? 0,
    }))
  }

  async function createWorkspace({ path: dir, title, create_dir = true } = {}) {
    if (!dir) throw new Error('path is required')
    const abs = normalizePath(dir)
    if (create_dir) fs.mkdirSync(abs, { recursive: true })
    if (!isDirectory(abs)) throw new Error(`Folder does not exist: ${abs}`)
    const existed = await registry.resolveByPath(abs).catch(() => undefined)
    const ws = existed ?? (await registry.create(abs, title))
    return { id: ws.id, path: ws.path, title: ws.title, created: !existed }
  }

  async function listSessions({ cwd, query, limit = 20, include_subagents = false } = {}) {
    const { items } = await controller.list({}, signal())
    const want = cwd ? normalizePath(cwd) : null
    const q = query?.toLowerCase()
    const archived = new Set(registry.archivedSessionIds ?? [])
    const out = []
    for (const item of items) {
      if (archived.has(item.sessionId)) continue
      if (item.parentSessionId && !include_subagents) continue
      const row = {
        session_id: item.sessionId,
        cwd: item.cwd ?? null,
        title: item.title ?? item.projections?.values?.title ?? null,
        updated_at: iso(item.updatedAt),
        running: !!item.running,
        blank: !!item.blank,
        active_runs: activeRunsFor(item.sessionId).map((r) => r.id),
        model: shownModel(item.projections?.values?.modelSelection?.next ?? item.projections?.values?.modelSelection?.lastUsed),
      }
      if (want && (!row.cwd || normalizePath(row.cwd) !== want)) continue
      if (q && !`${row.title ?? ''} ${row.cwd ?? ''} ${row.session_id}`.toLowerCase().includes(q)) continue
      out.push(row)
      if (out.length >= limit) break
    }
    return out
  }

  async function pagedLog(sessionId, known) {
    const address = { kind: 'session', sessionId }
    const pages = []
    let throughSeq
    let beforeSeq
    let joined = false
    for (;;) {
      const page = await controller.events(
        {
          address,
          maxMessages: 500,
          ...(throughSeq === undefined ? {} : { throughSeq }),
          ...(beforeSeq === undefined ? {} : { beforeSeq }),
        },
        signal()
      )
      throughSeq ??= page.cursor
      const events = (page.records ?? []).filter((r) => r?.type === 'event' && r.event).map((r) => r.event)
      pages.unshift(events)
      if (known && events.length && events[0].seq <= known.lastSeq) {
        joined = true
        break
      }
      if (!page.hasMore || !events.length || events[0].seq === beforeSeq) break
      beforeSeq = events[0].seq
    }
    const seen = new Set()
    let events = pages.flat().filter((e) => (seen.has(e.seq) ? false : (seen.add(e.seq), true)))
    if (joined) {
      if (!events.some((e) => e.seq === known.lastSeq)) return pagedLog(sessionId, null)
      events = [...known.events, ...events.filter((e) => e.seq > known.lastSeq)]
    }
    const lastSeq = events.at(-1)?.seq
    logCache.delete(sessionId)
    if (Number.isFinite(lastSeq) && events.length <= 50_000 && events.every((e, i) => i === 0 || e.seq > events[i - 1].seq)) {
      logCache.set(sessionId, { events, lastSeq })
      if (logCache.size > 8) logCache.delete(logCache.keys().next().value)
    }
    return events
  }

  async function sessionLog(sessionId) {
    if (typeof controller.inspect === 'function') return controller.inspect(sessionId, signal())
    if (typeof controller.events === 'function') {
      const events = await pagedLog(sessionId, logCache.get(sessionId))
      const { items } = await controller.list({}, signal())
      return { meta: { cwd: items.find((it) => it.sessionId === sessionId)?.cwd ?? null }, events }
    }
    throw new Error('This DeepSeek Harness version exposes neither inspect nor events.')
  }

  async function readSession({ session_id, last = 10 } = {}) {
    if (!session_id) throw new Error('session_id is required')
    const { meta, events } = await sessionLog(session_id)
    const messages = []
    let title = null
    for (const e of events ?? []) {
      if (e.type === 'session/title') {
        title = e.data?.title ?? title
      } else if (e.type === 'user/message') {
        messages.push({ role: 'user', time: iso(e.time), text: textOf(e.data?.content) })
      } else if (e.type === 'assistant/message') {
        const content = e.data?.message?.content
        const tools = toolCallsOf(content).map((t) => t.name ?? t.kind)
        const text = textOf(content)
        if (text || tools.length) {
          messages.push({ role: 'assistant', time: iso(e.time), text, ...(tools.length ? { tools } : {}) })
        }
      }
    }
    return {
      session_id,
      ...(isArchived(session_id) ? { archived: true } : {}),
      cwd: meta?.cwd ?? null,
      title,
      total_messages: messages.length,
      messages: messages.slice(-last),
    }
  }

  async function models() {
    if (typeof controller.modelCatalog !== 'function') {
      throw new Error('This DeepSeek Harness version has no modelCatalog.')
    }
    const c = await controller.modelCatalog()
    return {
      default: shownModel(c.default),
      models: c.groups.flatMap((g) =>
        g.models.map((m) => ({
          provider: g.id,
          model: m.id,
          name: m.name ?? m.id,
          ...(m.reasoning ? { reasoning_efforts: m.reasoning.efforts.map((e) => e.id), default_effort: m.reasoning.defaultEffort ?? null } : {}),
        }))
      ),
    }
  }

  async function send({ message, session_id, cwd, workspace_id, mode = 'followup', model, reasoning_effort, sender = 'antigravity' } = {}) {
    if (!message || !String(message).trim()) throw new Error('message is required')
    if (mode !== 'followup' && mode !== 'steer') throw new Error('mode must be followup or steer')
    if (sender != null && !SENDER_RE.test(sender)) throw new Error('sender must be 1-32 characters of a-z, 0-9 or -')
    if (session_id && isArchived(session_id)) {
      throw new Error(`Session ${session_id} is archived. Unarchive it in Harness or start a new session.`)
    }
    if (!session_id && !cwd && !workspace_id) {
      throw new Error('A new session requires cwd or workspace_id. Pass session_id to continue an existing session.')
    }

    const isNew = !session_id
    let sessionId = session_id
    let workspace = null

    if (isNew) {
      if (workspace_id) {
        const ws = registry.get?.(workspace_id)
        if (!ws) throw new Error(`Workspace not found: ${workspace_id}`)
        if (ws.path && !isDirectory(ws.path)) throw new Error(`Workspace folder does not exist: ${ws.path}`)
        workspace = { id: ws.id, path: ws.path, title: ws.title }
      } else {
        const abs = normalizePath(cwd)
        if (!isDirectory(abs)) throw new Error(`Folder does not exist: ${abs}`)
        workspace = await createWorkspace({ path: abs, create_dir: false })
      }
      sessionId = (await controller.create({ workspaceId: workspace.id })).sessionId
    }

    const chosenModel = await planAndApplyModel(sessionId, { model, reasoning_effort }, isNew)
    const requestId = sender ? `dsh-control.${sender}.${crypto.randomUUID()}` : crypto.randomUUID()
    const run = {
      id: `crun-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
      sessionId,
      requestId,
      sender,
      mode,
      state: 'queued',
      sawPrompt: false,
      startedAt: new Date().toISOString(),
      endedAt: null,
      preview: String(message).slice(0, 200),
      events: [],
      finalText: null,
      turnEnd: null,
      error: null,
      ...(chosenModel ? { model: chosenModel } : {}),
    }
    remember(run)

    const admitted = controller
      .prompt({ sessionId, requestId: run.requestId, content: [{ type: 'text', text: String(message) }], mode }, signal())
      .then(
        () => {
          run.admitted = true
          writeRunSnapshot(run)
          return true
        },
        (err) => {
          settle(run, 'failed', { error: String(err?.message ?? err) })
          return true
        }
      )

    let timer
    const answered = await Promise.race([
      admitted,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(false), admitWaitMs())
      }),
    ])
    clearTimeout(timer)
    if (!answered) pushEvent(run, { type: 'admission_pending' })

    return {
      ...(answered ? {} : { admission_pending: true }),
      ...publicRun(run),
      ...(workspace ? { workspace } : {}),
    }
  }

  async function wait({ run_id, timeout_s = 300 } = {}) {
    const run = getRun(run_id)
    const seconds = Number.isFinite(Number(timeout_s)) ? Math.min(Math.max(Number(timeout_s), 0), MAX_WAIT_S) : 300
    const unseenWait = () => run.state === 'waiting' && !run.waitNoticed
    const deadline = Date.now() + seconds * 1000

    while (isActive(run) && !unseenWait() && !stopping && Date.now() < deadline) {
      await new Promise((resolve) => {
        const set = waiters.get(run.id) ?? new Set()
        waiters.set(run.id, set)
        const done = () => {
          clearTimeout(timer)
          set.delete(done)
          resolve()
        }
        const timer = setTimeout(done, Math.max(0, deadline - Date.now()))
        set.add(done)
      })
    }

    const done = !isActive(run)
    if (!done && unseenWait()) {
      run.waitNoticed = true
      return { ...publicRun(run), needs_input: run.question ? 'answer' : 'harness-ui' }
    }
    return { ...publicRun(run), ...(done ? {} : { timed_out: true }) }
  }

  async function cancel({ run_id, session_id } = {}) {
    const run = run_id ? getRun(run_id) : null
    const sessionId = run?.sessionId ?? session_id
    if (!sessionId) throw new Error('run_id or session_id is required')

    let attempts = 0
    let stillBusy = false
    let activityItems = []
    while (attempts < CANCEL_ATTEMPTS) {
      attempts++
      await registry.stopSessionActivity(sessionId)
      for (const r of receiversFor(sessionId)) settle(r, 'cancelled')
      const deadline = Date.now() + CANCEL_SETTLE_MS
      do {
        await new Promise((resolve) => setTimeout(resolve, 500))
        activityItems = await sessionActivity(sessionId).catch(() => [])
        stillBusy = activityItems.length > 0
      } while (stillBusy && Date.now() < deadline)
      if (!stillBusy) break
    }
    if (run && isActive(run)) settle(run, 'cancelled')
    return {
      session_id: sessionId,
      ...(run ? { run: publicRun(run, 0) } : {}),
      attempts,
      still_busy: stillBusy,
      activity: activityItems,
    }
  }

  async function renameSession({ session_id, title } = {}) {
    if (!session_id || !title?.trim()) throw new Error('session_id and title are required')
    const result = await controller.rename({ sessionId: session_id, title: title.trim() })
    return { session_id, title: result?.title ?? title.trim() }
  }

  async function status({ run_id, session_id, tail = 20 } = {}) {
    if (run_id) return publicRun(getRun(run_id), tail)
    if (!session_id) throw new Error('run_id or session_id is required')
    const activityItems = await sessionActivity(session_id).catch(() => [])
    return {
      session_id,
      busy: activityItems.length > 0,
      activity: activityItems,
      active_runs: activeRunsFor(session_id).map((r) => publicRun(r, 5)),
      recent_runs: [...runs.values()].reverse().filter((r) => r.sessionId === session_id).slice(0, 5).map((r) => publicRun(r, 0)),
    }
  }

  const methods = {
    ping: () => ({
      name,
      version: VERSION,
      pid: process.pid,
      socket: socketEndpoint(socketPathSetting()),
    }),
    workspaces,
    create_workspace: createWorkspace,
    list_sessions: listSessions,
    read_session: readSession,
    models,
    send,
    status,
    wait,
    cancel,
    answer: answerQuestion,
    rename_session: renameSession,
    list_runs: ({ limit = 10, session_id } = {}) =>
      [...runs.values()]
        .reverse()
        .filter((r) => !session_id || r.sessionId === session_id)
        .slice(0, limit)
        .map((r) => publicRun(r, 0)),
  }

  // --- Optional Services (Default Model & Web Status) -----------------------

  if (typeof ctx.inject === 'function') {
    ctx.inject(['agentDefaultModel'], (child) => {
      defaultModelService = child.agentDefaultModel
      child.effect(() => () => {
        if (defaultModelService === child.agentDefaultModel) defaultModelService = null
      }, 'dsh-control-host default model')
    })

    ctx.inject(['webServer'], (web) => {
      web.effect(() => web.webServer.register({
        kind: 'exact',
        path: '/dsh-control/status',
        handler: (_request, response) => {
          const body = {
            name,
            version: VERSION,
            pid: process.pid,
            socket: socketEndpoint(socketPathSetting()),
            active_runs: [...runs.values()].filter(isActive).length,
            total_runs: runs.size,
          }
          response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
          response.end(JSON.stringify(body))
        },
      }), 'dsh-control-host status route')
    })
  }

  // --- NDJSON IPC Server ----------------------------------------------------

  const connections = new Set()

  function serve(conn) {
    let buf = ''
    connections.add(conn)
    conn.on('close', () => connections.delete(conn))
    conn.setEncoding('utf8')
    conn.on('error', () => {})

    const answerLine = async (line) => {
      let req
      try {
        req = JSON.parse(line)
      } catch {
        if (!conn.destroyed) conn.write(JSON.stringify({ id: null, error: 'parse error' }) + '\n')
        return
      }
      try {
        const fn = typeof req?.method === 'string' && Object.hasOwn(methods, req.method) ? methods[req.method] : undefined
        if (!fn) throw new Error(`Unknown method: ${req?.method}`)
        const result = await fn(req.params ?? {})
        if (!conn.destroyed) conn.write(JSON.stringify({ id: req.id, result }) + '\n')
      } catch (error) {
        if (!conn.destroyed) conn.write(JSON.stringify({ id: req?.id ?? null, error: String(error?.message ?? error) }) + '\n')
      }
    }

    conn.on('data', (chunk) => {
      buf += chunk
      if (buf.length > MAX_REQUEST_BYTES) {
        conn.destroy()
        return
      }
      let nl
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        if (line.trim()) answerLine(line).catch((err) => logError('socket request', err))
      }
    })
  }

  ctx.effect(() => {
    const sock = socketEndpoint(socketPathSetting())
    let server = null
    let disposed = false

    claimSocket(sock).then(() => {
      if (disposed) return
      try {
        enableStore()
      } catch (err) {
        logError('run store', err)
      }
      server = net.createServer(serve)
      server.on('error', (err) => ctx.logger?.error?.(`dsh-control-host socket error: ${err.message}`))
      server.listen(sock, () => {
        if (!IS_WIN) {
          try {
            fs.chmodSync(sock, 0o600)
          } catch {
            // Best effort.
          }
        }
        ctx.logger?.info?.(`dsh-control-host listening on ${sock}`)
      })
    }).catch((err) => ctx.logger?.error?.(`dsh-control-host not started: ${err.message}`))

    return () => {
      disposed = true
      storeEnabled = false
      stopping = true
      for (const set of waiters.values()) for (const done of [...set]) done()
      waiters.clear()
      for (const conn of connections) conn.destroy()
      connections.clear()
      if (!server) return
      server.close()
      if (!IS_WIN) {
        try {
          if (fs.lstatSync(sock).isSocket()) fs.unlinkSync(sock)
        } catch {
          // Already removed.
        }
      }
    }
  }, 'dsh-control-host socket')
}
