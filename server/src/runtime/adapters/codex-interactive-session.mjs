import { isAbsolute, relative, resolve, sep } from 'node:path'

import { skillsThreadConfig } from '../codex-capability-policy.mjs'

const FINAL_MESSAGE_BYTES = 8 * 1024
const RETRY_DELAYS_MS = [10_000, 30_000, 90_000]
const RETRY_PROMPT = 'The previous turn failed because of a temporary model or network error. Continue the original task from this conversation. Check existing results and complete only unfinished work. Do not repeat successful file changes, commands, or external actions.'
const READ_ONLY_ITEMS = new Set(['userMessage', 'agentMessage', 'reasoning', 'plan', 'webSearch', 'imageView', 'contextCompaction', 'enteredReviewMode', 'exitedReviewMode'])
const FILE_CHANGE_KINDS = new Set(['add', 'update', 'delete'])

export function createCodexInteractiveSessionFactory({
  createClient,
  resolveCapabilityConfig = async () => ({}),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  random = Math.random,
} = {}) {
  if (typeof createClient !== 'function' || typeof setTimer !== 'function'
    || typeof clearTimer !== 'function' || typeof resolveCapabilityConfig !== 'function'
    || typeof random !== 'function') {
    throw new TypeError('Codex interactive session requires createClient')
  }

  return Object.freeze({
    create(options) {
      return createSession({
        ...options, createClient, resolveCapabilityConfig, setTimer, clearTimer, random,
      })
    },
  })
}

function createSession({
  launch, run, signal, emit, onSpawn, createClient, resolveCapabilityConfig,
  setTimer, clearTimer, random, logs,onContinuation=()=>{},
}) {
  if (typeof launch?.executable !== 'string' || !run || typeof run !== 'object'
    || typeof run.workspace !== 'string' || typeof run.prompt !== 'string'
    || !signal || typeof emit !== 'function' || typeof onSpawn !== 'function') {
    throw new TypeError('Codex interactive session options are invalid')
  }

  const capabilities = normalizedCapabilities(run.capabilities)
  let client = null
  let unsubscribe = () => {}
  let unsubscribeClosed = () => {}
  let threadId = null
  let turnId = null
  let turnRevision = 0
  let finalMessage = ''
  const formalMessages=new Map(),hookMessages=new Map()
  let automaticContinuation = false
  let usage = null
  let retryTimer = null
  let retries = 0
  let requestRevision = 0
  let providerError = null
  let uncertainOperation = false
  const pendingOperations = new Set()
  const fileChanges = new Map()
  let settled = false
  let stopping = false
  let stopTimer = null
  let turnRequestPending = false
  let turnMayBeRunning = false
  let initialized = false
  let resolveCompletion
  const completion = new Promise((resolve) => { resolveCompletion = resolve })

  const handleNotification = ({ method, params }) => {
    if (settled) return
    if (method === 'error' && params?.threadId === threadId
      && turnId !== null && (!params.turnId || params.turnId === turnId)) {
      providerError = params.error
      return
    }
    if (method === 'turn/started') {
      if (retryTimer !== null) return
      const nextTurnId = params?.turn?.id
      if (params?.threadId !== threadId || typeof nextTurnId !== 'string') return
      turnMayBeRunning = true
      if (turnId !== nextTurnId) {
        turnId = nextTurnId
        turnRevision += 1
        safeEmit(emit, { type: 'turn_started', payload: { turn_revision: turnRevision } })
      }
      return
    }
    if(method==='thread/tokenUsage/updated'){
      if(params?.threadId!==threadId||params?.turnId!==turnId)return
      usage=publicUsage(params.tokenUsage)
      if(usage)safeEmit(emit,{type:'usage_updated',payload:{usage}})
      return
    }
    if(method==='item/reasoning/summaryPartAdded'){
      if(params?.threadId===threadId&&params?.turnId===turnId&&typeof params?.itemId==='string'&&Number.isSafeInteger(params.summaryIndex)&&params.summaryIndex>=0)safeEmit(emit,{type:'thinking',payload:{item_id:params.itemId,summary_index:params.summaryIndex,text:'',delta:true,state:'running'}})
      return
    }
    if (method === 'item/reasoning/summaryTextDelta' || method === 'item/commandExecution/outputDelta') {
      if(params?.threadId!==threadId || params?.turnId!==turnId || typeof params?.itemId!=='string' || typeof params?.delta!=='string')return
      safeEmit(emit,{type:method==='item/reasoning/summaryTextDelta'?'thinking':'tool_result',payload:{item_id:params.itemId,text:params.delta,delta:true,...(method==='item/reasoning/summaryTextDelta'?{summary_index:Number.isSafeInteger(params.summaryIndex)&&params.summaryIndex>=0?params.summaryIndex:0}:{})}})
      return
    }
    if (method === 'item/agentMessage/delta') {
      if (params?.threadId !== threadId || params?.turnId !== turnId
        || typeof params?.itemId !== 'string' || typeof params?.delta !== 'string') return
      if (!automaticContinuation) finalMessage = appendBounded(finalMessage, params.delta, FINAL_MESSAGE_BYTES)
      safeEmit(emit, {
        type: 'assistant_delta',
        payload: {
          turn_revision: turnRevision,
          item_id: params.itemId,
          delta: params.delta,
        },
      })
      return
    }
    if (method === 'item/started' || method === 'item/completed') {
      if (params?.threadId !== threadId || params?.turnId !== turnId
        || typeof params?.item?.id !== 'string') return
      const item = params.item
      if (item.type==='hookPrompt') { automaticContinuation = true;onContinuation({origin:'hook'});return }
      if (method==='item/started' && item.type==='agentMessage') safeEmit(emit,{type:'assistant_delta',payload:{item_id:item.id,text:'',delta:false,phase:item.phase,origin:automaticContinuation?'hook':'agent'}})
      if (!READ_ONLY_ITEMS.has(item.type)) {
        if (method === 'item/started') pendingOperations.add(item.id)
        else {
          pendingOperations.delete(item.id)
          if (item.status !== 'completed' && item.success !== true) uncertainOperation = true
        }
      }
      if (method === 'item/completed' && item.type === 'agentMessage'
        && typeof item.text === 'string') {
        if(automaticContinuation)hookMessages.set(item.id,{id:item.id,text:item.text,phase:item.phase,origin:'hook'})
        else{
          if(item.phase==='final_answer'||!item.phase)formalMessages.set(item.id,{id:item.id,text:item.text,phase:item.phase,origin:'agent',observed_at:new Date().toISOString()})
          finalMessage = appendBounded('', item.text, FINAL_MESSAGE_BYTES)
        }
        safeEmit(emit,{type:'assistant_delta',payload:{item_id:item.id,text:item.text,delta:false,state:'completed',phase:item.phase,origin:automaticContinuation?'hook':'agent'}})
      }
      if (method === 'item/completed' && item.type === 'fileChange'
        && item.status === 'completed' && Array.isArray(item.changes)) {
        for (const candidate of item.changes) {
          const change = containedFileChange(candidate, run.workspace)
          if (change && (fileChanges.has(change.path) || fileChanges.size < 128)) {
            fileChanges.set(change.path, change)
          }
        }
      }
      if(item.type==='reasoning'){
        const summary=Array.isArray(item.summary)?item.summary.map(value=>typeof value==='string'?value:value.text??'').join('\n'):''
        safeEmit(emit,{type:'thinking',payload:{item_id:item.id,state:method==='item/started'?'running':'completed',...(summary?{text:summary,delta:false,summary:item.summary.map(value=>typeof value==='string'?value:value.text??'')}:{})}})
      }
      const label = activityLabel(item)
      if (label) {
        safeEmit(emit, {
          type: method === 'item/started' ? 'activity_started' : 'activity_completed',
          payload: {
            turn_revision: turnRevision,
            item_id: item.id,
            label,
            input:item.type==='commandExecution'?item.command:item.type==='mcpToolCall'?item.arguments:undefined,
            output:method==='item/completed'&&item.type!=='fileChange' ? (item.aggregatedOutput??item.result??item.error) : undefined,
            ...(item.type==='fileChange'?{files:(Array.isArray(item.changes)?item.changes:[]).slice(0,24).map(change=>containedFileChange(change,run.workspace)).filter(Boolean)}:{}),
            ...(method === 'item/completed' ? { state: activityState(item) } : {}),
          },
        })
      }
      return
    }
    if (method === 'turn/completed') {
      if (params?.threadId !== threadId || params?.turn?.id !== turnId) return
      turnMayBeRunning = false
      turnRequestPending = false
      if (stopping) return
      const failure = providerFailure(params.turn.error ?? providerError, finalMessage)
      if (params.turn.status === 'failed') {
        for (const item of params.turn.items ?? []) {
          if (!READ_ONLY_ITEMS.has(item.type) && item.status !== 'completed' && item.success !== true) uncertainOperation = true
        }
        if (failure.retryable && pendingOperations.size === 0 && !uncertainOperation
          && retries < RETRY_DELAYS_MS.length) {
          scheduleRetry(failure)
          return
        }
        writeRetryLog({ event: 'turn_failed', attempt: retries + 1, code: failure.code, message: failure.message })
      }
      finish(turnResult(params.turn, {
        threadId,
        finalMessage,
        failure,
        fileChanges: [...fileChanges.values()],
        usage,
      }))
    }
  }
  const onAbort = () => { void stop(failedResult(sessionError('RUN_CANCELED'))) }
  const timeout = run.timeout_seconds == null ? null : setTimer(() => { void stop(timeoutResult()) }, run.timeout_seconds * 1_000)
  timeout?.unref?.()
  signal.addEventListener('abort', onAbort, { once: true })
  if (signal.aborted) onAbort()

  async function start() {
    if (settled) return completion
    try {
      client = createClient()
      unsubscribe = client.onNotification(handleNotification)
      unsubscribeClosed = client.onClose?.((error) => finish({
        ...failedResult(initialized ? error : sessionError('RUNTIME_SHARED_SERVER_UNAVAILABLE')),
        session_id: threadId,
        file_changes: [...fileChanges.values()],
      })) ?? (() => {})
      await client.started
      if (settled || stopping) return completion
      onSpawn({ pid: null })
      await client.request('initialize', {
        clientInfo: { name: 'tako', title: 'TAKO', version: 'source' },
        capabilities: { experimentalApi: true },
      })
      client.notify?.('initialized')
      initialized = true
      const capabilityConfig = await resolveCapabilityConfig({ client, cwd: run.workspace, capabilities })
      if (settled || stopping) return completion
      const threadConfig = capabilities.skills === 'disabled'
        ? skillsThreadConfig(await client.request('skills/list', {
          cwds: [run.workspace],
          forceReload: true,
        }), { cwd: run.workspace })
        : null
      const config = {
        ...capabilityConfig,
        ...threadConfig,
        ...executionConfig(run),
        thread_unload_delay_secs: 0,
        ...(run.network_access == null ? {} : { 'sandbox_workspace_write.network_access': run.network_access }),
      }
      if (run.resume_session_id && await isLoaded(run.resume_session_id)) {
        throw sessionError('RUNTIME_SESSION_IN_USE')
      }
      const startedThread = await client.request(run.resume_session_id ? 'thread/resume' : 'thread/start', compact({
        ...(run.resume_session_id ? { threadId: run.resume_session_id } : { ephemeral: run.ephemeral === true }),
        cwd: run.workspace,
        model: run.model,
        approvalPolicy: 'never',
        sandbox: run.sandbox_mode,
        ...(run.resume_session_id ? { excludeTurns: true } : {}),
        config: Object.keys(config).length ? config : null,
      }))
      if (settled || stopping) return completion
      threadId = startedThread?.thread?.id
      if (typeof threadId !== 'string' || threadId.length === 0) {
        throw sessionError('RUNTIME_PROTOCOL_INVALID')
      }
      if (run.resume_session_id && threadId !== run.resume_session_id) throw sessionError('RUNTIME_PROTOCOL_INVALID')
      const sandboxType = { 'read-only': 'readOnly', 'workspace-write': 'workspaceWrite', 'danger-full-access': 'dangerFullAccess' }[run.sandbox_mode]
      if (startedThread.sandbox?.type !== sandboxType) throw sessionError('RUNTIME_SANDBOX_MISMATCH')
      safeEmit(emit, { type: 'session', payload: { session_id: threadId } })
      await startTurn(run.prompt, 'prompt')
    } catch (error) {
      finish(failedResult(initialized ? error : sessionError('RUNTIME_SHARED_SERVER_UNAVAILABLE')))
    }
    return completion
  }

  async function startTurn(text, kind) {
    if (settled || stopping) return
    const request = ++requestRevision
    turnRequestPending = true
    turnMayBeRunning = true
    try {
      providerError = null
      finalMessage = ''
      automaticContinuation = false
      safeEmit(emit, { type: 'user_message', payload: { kind, text } })
      const result = await client.request('turn/start', compact({
        threadId, input: [{ type: 'text', text }, ...(kind==='prompt'?(run.images??[]).map(path=>({type:'localImage',path})):[])], cwd: run.workspace,
        model: run.model, effort: run.reasoning_effort, summary:run.reasoning_summary,
        ...(run.sandbox_mode==='danger-full-access'?{approvalPolicy:'never',sandboxPolicy:{type:'dangerFullAccess'}}:{}),
        serviceTier: run.fast_mode == null ? undefined : run.fast_mode ? 'fast' : 'default',
      }))
      const nextTurnId = result?.turn?.id
      if (typeof nextTurnId !== 'string' || !nextTurnId) throw sessionError('RUNTIME_PROTOCOL_INVALID')
      if (settled || request !== requestRevision || retryTimer !== null) return
      if (turnId === null) {
        turnId = nextTurnId
        turnRevision += 1
        safeEmit(emit, { type: 'turn_started', payload: { turn_revision: turnRevision } })
      }
    } catch (error) {
      if ([-32600, -32601, -32602, -32001].includes(error.rpcCode)) {
        turnMayBeRunning = false
        turnRequestPending = false
      }
      if (!settled && !stopping && request === requestRevision && retryTimer === null) finish(failedResult(error))
    } finally { turnRequestPending = false }
  }

  function scheduleRetry(failure) {
    const delay = Math.ceil(RETRY_DELAYS_MS[retries] * (1 + random() * 0.2))
    retries += 1
    requestRevision += 1
    turnId = null
    const activity = { item_id: `runtime-retry-${retries}`, turn_revision: turnRevision,
      label: `${Math.ceil(delay / 1000)} 秒后重试（${retries}/${RETRY_DELAYS_MS.length}）`,
      attempt: retries, delay_ms: delay, error_code: failure.code }
    writeRetryLog({ event: 'retry_scheduled', ...activity, message: failure.message })
    safeEmit(emit, { type: 'activity_started', payload: activity })
    retryTimer = setTimer(() => {
      retryTimer = null
      if (settled || signal.aborted) return
      safeEmit(emit, { type: 'activity_completed', payload: { ...activity, state: 'completed' } })
      void startTurn(RETRY_PROMPT, 'retry')
    }, delay)
    retryTimer?.unref?.()
  }

  function writeRetryLog(value) {
    try { Promise.resolve(logs?.writeStderr?.(JSON.stringify(value) + '\n')).catch(() => {}) } catch {}
  }

  async function steer({ expectedTurnRevision, text, images=[] } = {}) {
    assertCurrentTurn(expectedTurnRevision)
    if (typeof text !== 'string' || text.trim() === '') {
      throw sessionError('INTERVENTION_INVALID')
    }
    const expectedTurnId=turnId
    try{
      const response=await client.request('turn/steer', {
        threadId,expectedTurnId,input:[{type:'text',text},...images.map(path=>({type:'localImage',path}))],
      })
      if(response?.turnId!==expectedTurnId)throw sessionError('RUNTIME_PROTOCOL_INVALID')
    }catch(error){error.delivery_unknown=true;throw error}
    safeEmit(emit, {
      type: 'intervention_accepted',
      payload: { turn_revision: turnRevision, text: text.trim() },
    })
    return { accepted: true, turnRevision }
  }

  async function interrupt({ expectedTurnRevision } = {}) {
    if (!settled && retryTimer !== null) {
      if (expectedTurnRevision !== turnRevision) throw sessionError('TURN_CHANGED')
      finish(failedResult(sessionError('RUN_CANCELED')))
      return { accepted: true, turnRevision }
    }
    assertCurrentTurn(expectedTurnRevision)
    await client.request('turn/interrupt', { threadId, turnId })
    return { accepted: true, turnRevision }
  }

  function assertCurrentTurn(expectedTurnRevision) {
    if (settled || threadId === null || turnId === null || turnRevision < 1) {
      throw sessionError('RUN_NOT_ACTIVE')
    }
    if (expectedTurnRevision !== turnRevision) throw sessionError('TURN_CHANGED')
  }

  async function isLoaded(id) {
    let cursor = null
    const seen = new Set()
    do {
      const response = await client.request('thread/loaded/list', { limit: 100, cursor })
      if (!Array.isArray(response?.data) || (response.nextCursor && seen.has(response.nextCursor))) throw sessionError('RUNTIME_PROTOCOL_INVALID')
      if (response.data.includes(id)) return true
      cursor = response.nextCursor
      seen.add(cursor)
    } while (cursor && seen.size < 100)
    if (cursor) throw sessionError('RUNTIME_PROTOCOL_INVALID')
    return false
  }

  async function stop(result) {
    if (settled || stopping) return completion
    stopping = true
    if (!turnMayBeRunning && !turnRequestPending) { finish(result); return completion }
    stopTimer = setTimer(() => finish({ ...result, execution_stopped: false }), 5_000)
    try {
      while (!settled && turnRequestPending && turnId === null) await new Promise(resolve => setTimeout(resolve, 50))
      if (settled) return completion
      if (turnId && turnMayBeRunning) await client.request('turn/interrupt', { threadId, turnId })
      while (!settled && turnMayBeRunning) {
        const response = await client.request('thread/turns/list', { threadId, limit: 1, sortDirection: 'desc', itemsView: 'summary' })
        if (response?.data?.some(turn => turn.id === turnId && turn.status !== 'inProgress')) {
          turnMayBeRunning = false
          break
        }
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      if (!settled) finish(result)
    } catch { finish({ ...result, execution_stopped: false }) }
    return completion
  }

  function finish(result) {
    if (settled) return
    settled = true
    clearTimer(timeout)
    if (stopTimer !== null) clearTimer(stopTimer)
    if (retryTimer !== null) clearTimer(retryTimer)
    retryTimer = null
    signal.removeEventListener('abort', onAbort)
    unsubscribe()
    unsubscribeClosed()
    const completed = {
      ...result,
      ...(turnMayBeRunning && turnId ? { pending_turn_id: turnId } : {}),
      ...((result.execution_stopped === false || turnMayBeRunning || turnRequestPending) ? { execution_stopped: false } : {}),
      ...(formalMessages.size?{formal_messages:[...formalMessages.values()]}:{}),...(hookMessages.size?{hook_messages:[...hookMessages.values()]}:{}),
      session_id: threadId ?? result.session_id,
      final_message: result.final_message ?? (finalMessage || null),
      file_changes: [...fileChanges.values()],
    }
    let cleanupTimer
    const complete = () => { clearTimeout(cleanupTimer); client?.close(); resolveCompletion(completed) }
    cleanupTimer = setTimeout(complete, 2_000)
    void (async () => {
      try {
        if (threadId && client && !client.closed) {
          await client.request('thread/unsubscribe', { threadId })
          if (completed.execution_stopped !== false) {
            const deadline = Date.now() + 2_000
            while (!client.closed && await isLoaded(threadId) && Date.now() < deadline) {
              await new Promise(resolve => setTimeout(resolve, 50))
            }
          }
        }
      } catch {} finally { complete() }
    })()
  }

  return Object.freeze({
    start,
    steer,
    interrupt,
    close: () => { void stop(failedResult(sessionError('RUN_CANCELED'))) },
    completion,
    get turnRevision() { return turnRevision },
    get steerable() { return !settled && turnId !== null && turnRevision > 0 },
  })
}

function executionConfig(run) {
  return Object.fromEntries(Object.entries(run.execution_config ?? {}).map(([key, value]) => {
    if (!key.startsWith('mcp_servers.') || !value || typeof value !== 'object' || !Array.isArray(value.env_vars)) return [key, value]
    const { env_vars: names, ...config } = value
    const env = { ...config.env }
    for (const name of names) {
      if (typeof run.execution_env?.[name] !== 'string') throw sessionError('RUNTIME_CAPABILITY_DISCOVERY_INVALID')
      env[name] = run.execution_env[name]
    }
    return [key, { ...config, env }]
  }))
}

function normalizedCapabilities(value) {
  const mode = (field) => value?.[field] === 'disabled' ? 'disabled' : 'inherit'
  return { skills: mode('skills'), integrations: mode('integrations') }
}

function turnResult(turn, { threadId, finalMessage, fileChanges, failure, usage }) {
  const succeeded = turn?.status === 'completed'
  return {
    status: succeeded ? 'succeeded' : (turn?.status === 'interrupted' ? 'canceled' : 'failed'),
    exit_code: succeeded ? 0 : null,
    error_code: succeeded ? null : (turn?.status === 'interrupted' ? 'RUN_CANCELED' : failure.code),
    session_id: threadId,
    final_message: succeeded ? (finalMessage || null) : (failure.message || finalMessage || null),
    usage,
    file_changes: fileChanges,
  }
}

function providerFailure(error, fallbackMessage) {
  const message = appendBounded('', typeof error?.message === 'string' ? error.message : fallbackMessage, FINAL_MESSAGE_BYTES)
  const info = error?.codexErrorInfo
  const kind = typeof info === 'string' ? info : Object.keys(info ?? {})[0] ?? ''
  const normalized = kind.toLowerCase()
  const detail = typeof info?.[kind] === 'object' ? info[kind] : info
  const status = detail?.httpStatusCode
  const permanent = ['contextwindowexceeded', 'usagelimitexceeded', 'badrequest', 'unauthorized', 'sandboxerror'].includes(normalized)
    || /insufficient.quota|exceeded.{0,40}quota|quota.{0,40}exceeded|credit.balance|billing|usage.limit|spend.limit|account.deactivated|payment.required|invalid.api.key|unauthorized|authentication|permission.denied/i.test(message)
    || (Number.isInteger(status) && status >= 400 && ![408, 429, 500, 502, 503, 504, 529].includes(status))
  if (permanent) return { code: 'RUNTIME_PROVIDER_ERROR', message, retryable: false }
  if (/selected model is at capacity|server.is.overloaded|model.{0,40}(?:overloaded|at capacity)/i.test(message)) {
    return { code: 'RUNTIME_MODEL_AT_CAPACITY', message, retryable: true }
  }
  if (status === 429 || /rate.limit|too many requests/i.test(message)) return { code: 'RUNTIME_RATE_LIMITED', message, retryable: true }
  const retryable = [408, 500, 502, 503, 504, 529].includes(status)
    || ['httpconnectionfailed', 'responsestreamconnectionfailed', 'responsestreamdisconnected', 'responsetoomanyfailedattempts', 'internalservererror'].includes(normalized)
    || /^(?:error: )?(?:error sending request|stream disconnected before completion|request timed out|connection (?:reset|refused|timed out))/i.test(message)
  return { code: error ? 'RUNTIME_PROVIDER_ERROR' : 'RUNTIME_PROCESS_FAILED', message, retryable }
}

function failedResult(error) {
  return {
    status: error?.code === 'RUN_CANCELED' ? 'canceled' : 'failed',
    exit_code: Number.isSafeInteger(error?.exit_code) ? error.exit_code : null,
    error_code: error?.code ?? 'RUNTIME_PROTOCOL_ERROR',
    session_id: null,
    final_message: ['RUNTIME_SHARED_SERVER_UNAVAILABLE', 'RUNTIME_SESSION_IN_USE', 'RUNTIME_SANDBOX_MISMATCH'].includes(error?.code) ? error.message : null,
    usage: null,
    file_changes: [],
  }
}

function timeoutResult() {
  return {
    status: 'timed_out',
    exit_code: null,
    error_code: 'RUNTIME_TIMEOUT',
    session_id: null,
    final_message: null,
    usage: null,
    file_changes: [],
  }
}

function compact(value) {
  return Object.fromEntries(Object.entries(value).filter(([, nested]) => nested !== null && nested !== undefined))
}

function appendBounded(current, delta, maximumBytes) {
  const next = `${current}${delta}`
  if (Buffer.byteLength(next) <= maximumBytes) return next
  const bytes = Buffer.from(next)
  return bytes.subarray(bytes.byteLength - maximumBytes).toString('utf8').replace(/^\uFFFD/, '')
}

function containedFileChange(change, workspace) {
  const kind=typeof change?.kind==='string'?change.kind:change?.kind?.type
  if (!change || typeof change !== 'object' || !FILE_CHANGE_KINDS.has(kind)
    || typeof change.path !== 'string' || change.path.length === 0
    || Buffer.byteLength(change.path) > 2048) return null
  const root = resolve(workspace)
  const absolute = isAbsolute(change.path) ? resolve(change.path) : resolve(root, change.path)
  const child = relative(root, absolute)
  if (child === '' || isAbsolute(child) || child === '..' || child.startsWith(`..${sep}`)) return null
  return { path: child.split(sep).join('/'), kind }
}

function activityLabel(item) {
  if (item.type === 'commandExecution' && typeof item.command === 'string') {
    return `Command · ${item.command.slice(0, 160)}`
  }
  if (item.type === 'fileChange') {
    const count = Array.isArray(item.changes) ? item.changes.length : 0
    return count === 1 ? '1 file changed' : `${count} files changed`
  }
  if (item.type === 'mcpToolCall' && typeof item.tool === 'string') {
    return `${item.server || 'MCP'} · ${item.tool}`.slice(0, 180)
  }
  if (item.type === 'webSearch') return 'Web search'
  if (item.type === 'imageView') return 'View image'
  return null
}

function activityState(item) {
  if (item.status === 'failed' || item.status === 'declined') return 'failed'
  return 'completed'
}

function safeEmit(emit, event) {
  try { emit(event) } catch(error) {
    // Preserve lifecycle completion when a large final item exceeds the public event limit.
    if(error?.message!=='runtime event payload is too large')return
    const payload={...event.payload,truncated:true}
    for(const key of ['text','delta','input','output'])if(payload[key]!=null){
      const text=typeof payload[key]==='string'?payload[key]:JSON.stringify(payload[key],(field,value)=>/token|authorization|password|secret|api.?key/i.test(field)?'[redacted]':value)
      payload[key]=text.slice(-4096)
    }
    if(Array.isArray(payload.summary))payload.summary=payload.summary.slice(-32).map(text=>String(text).slice(-256))
    if(Array.isArray(payload.files))payload.files=payload.files.slice(0,16)
    try{emit({...event,payload})}catch{}
  }
}

function sessionError(code) {
  const messages = {
    RUNTIME_SHARED_SERVER_UNAVAILABLE: '无法连接现有 Codex 共享 app-server。请先打开 Codex 并启动共享服务；TAKO 不会创建新实例。',
    RUNTIME_SESSION_IN_USE: '该会话仍被 Codex 客户端加载，无法安全应用本轮任务配置。请先退出占用它的客户端，或改为新建会话。',
    RUNTIME_SANDBOX_MISMATCH: 'Codex 返回的实际权限与本轮任务要求不一致，已停止执行。',
  }
  return Object.assign(new Error(messages[code] ?? code), { code })
}

function publicUsage(value){
  if(!value||typeof value!=='object')return null
  const fields=['inputTokens','cachedInputTokens','cacheWriteInputTokens','outputTokens','reasoningOutputTokens','totalTokens']
  const breakdown=input=>input&&typeof input==='object'?Object.fromEntries(fields.filter(key=>Number.isSafeInteger(input[key])&&input[key]>=0).map(key=>[key,input[key]])):null
  const total=breakdown(value.total),last=breakdown(value.last)
  if(!total||!last||!Object.keys(total).length||!Object.keys(last).length)return null
  return {total,last,modelContextWindow:Number.isSafeInteger(value.modelContextWindow)&&value.modelContextWindow>0?value.modelContextWindow:null}
}
