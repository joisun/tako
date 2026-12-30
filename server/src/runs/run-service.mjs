import { selectModel } from '../runtime/model-selection.mjs'
import { createAgentExecution } from '../agent-execution.mjs'
import { runtimeEvent } from '../runtime/runtime-event.mjs'
import { scheduleExecutionPrompt } from '../session-policy.mjs'
import { createRunFilePreviews, openRunFile } from './run-file-opener.mjs'
import {
  captureWorkspaceSnapshot,
  diffWorkspaceSnapshots,
  mergeFileChanges,
} from './workspace-change-tracker.mjs'

export function createRunService({
  runStore,
  registry,
  defaultFor = () => null,
  supervisor,
  eventHub,
  logStore,
  clock = () => new Date(),
  onChange = () => {},
  fileOpener = openRunFile,
  executeAgent = createAgentExecution({ registry, supervisor, clock }),
  resources = null,
} = {}) {
  if (!runStore?.create || !runStore?.get || !registry?.resolve || !registry?.get
    || !supervisor?.start || !eventHub?.publish || !eventHub?.subscribe
    || !eventHub?.replayState
    || !logStore?.open || typeof clock !== 'function' || typeof onChange !== 'function'
    || typeof fileOpener !== 'function') {
    throw new TypeError('RunService dependencies are invalid')
  }

  const active = new Map()
  const sequences = new Map()
  const filePreviews = createRunFilePreviews({ clock: () => clock().getTime() })
  let shuttingDown = false

  async function create(input) {
    if (shuttingDown) throw serviceError('RUN_SERVICE_STOPPING', 'RunService is stopping')
    if (input.schedule?.enabled === false || input.schedule?.enabled === 0) throw serviceError('ACTION_DISABLED', 'Action is disabled')
    const runtimeId = input.schedule?.agent ?? 'codex'
    const schedule = { ...input.schedule, agent_default: defaultFor(runtimeId) }
    const run = runStore.create({ ...input, schedule, runtime_id: runtimeId })
    scheduleLaunch(run)
    changed(run.id)
    return { run: publicRun(run) }
  }

  function rerun(runId, schedule) {
    const source = runStore.get(runId)
    if (['queued', 'claimed', 'running'].includes(source.status)) {
      throw serviceError('RUN_STATE_CONFLICT', '请等待当前运行结束后再重新运行。')
    }
    return create({
      schedule,
      data: source.data ?? null,
      origin: 'manual',
    })
  }

  async function followUp(runId, messaging, { text, request_id }) {
    const run = runStore.get(runId)
    if (!run.session_id) throw serviceError('RUN_STATE_CONFLICT', '此运行尚无会话。')
    const { providers } = await messaging.sources()
    const source = providers.find(provider => provider.id === run.runtime_id)
    if (!source) throw serviceError('RUN_STATE_CONFLICT', '当前执行器未提供会话消息服务。')
    return messaging.send({
      session: { provider: source.id, store_id: source.store_id, session_id: run.session_id },
      mode: 'queue', text, request_id,
    })
  }

  const scheduleTails = new Map()
  function scheduleLaunch(run) {
    if (active.has(run.id) || run.status !== 'queued') return
    const controller = new AbortController()
    const execution = { controller, promise: null, session: null, turnRevision: null }
    if (scheduleTails.has(run.schedule_id)) execution.queueReason = '等待同一 Action 的上一轮结束'
    const previous = scheduleTails.get(run.schedule_id) ?? Promise.resolve()
    active.set(run.id, execution)
    execution.promise = previous.catch(() => {}).then(() => {
      if (shuttingDown) return
      execution.queueReason = null
      return launch(run.id, controller.signal)
    }).catch(() => {}).finally(() => {
      active.delete(run.id)
      if (scheduleTails.get(run.schedule_id) === execution.promise) scheduleTails.delete(run.schedule_id)
    })
    scheduleTails.set(run.schedule_id, execution.promise)
    publishStatus(run.id, 'queued')
  }

  async function launch(runId, signal) {
    let logs = null
    let lease = null
    let pid = null
    let executionStopped = true
    let pendingTurnId = null
    try {
      let queued = runStore.get(runId)
      if (queued.status !== 'queued') return
      if (resources) lease = await resources.wait({ owner: 'schedule', runId,
        workspace: queued.snapshot.workspace, signal,
        onBlocked(blocker) {
          const reason = blocker.state === 'unknown'
            ? `等待确认旧执行已退出（${blocker.run_id}）`
            : '等待其他执行释放工作目录'
          const execution = active.get(runId)
          if (execution && execution.queueReason !== reason) {
            execution.queueReason = reason
            changed(runId)
          }
        } })
      if (signal.aborted) return shuttingDown ? undefined : cancelQueuedIfOpen(runStore, runId)
      const workspaceBefore = await safeWorkspaceSnapshot(queued.snapshot.workspace)

      logs = await logStore.open({
        scheduleId: queued.schedule_id,
        runId: queued.id,
      })
      let sequence = sequences.get(runId) ?? 0
      const emitEvent = (event) => {
        if (event.type === 'session' && event.payload.session_id) {
          runStore.recordSession?.(runId, event.payload.session_id)
          changed(runId)
        }
        sequences.set(runId, Math.max(sequences.get(runId) ?? 0, event.sequence))
        eventHub.publish(event)
      }
      queued = runStore.prepareQueued?.(runId) ?? queued
      runStore.markRunning(runId)
      const snapshot = queued.snapshot
      const selection = selectModel({ model: snapshot.model, effort: snapshot.reasoning_effort },
        snapshot.resume_session_id ? null : snapshot.agent_default)
      const spec = { ...snapshot, model: selection.model, reasoning_effort: selection.effort }
      const resultFromAgent = await executeAgent({
        runId, runtimeId: queued.runtime_id, invocationSpec: spec,
        spec: { ...spec, prompt: scheduleExecutionPrompt(queued.snapshot, queued.data, queued.origin) },
        signal, logs,
        nextSequence() {
          sequence = Math.max(sequence, sequences.get(runId) ?? 0)
          return ++sequence
        },
        onSpawn(value) {
          executionStopped = false
          pid = value.pid
          lease?.spawned(pid)
          runStore.recordSpawn?.(runId, value)
          publishStatus(runId, 'running')
          changed(runId)
        },
        onInteractive(session) { active.get(runId).session = session },
        emit(event) {
          if (event.type === 'turn_started') active.get(runId).turnRevision = event.payload.turn_revision
          emitEvent(event)
        },
      })
      executionStopped = resultFromAgent.execution_stopped
      pendingTurnId = resultFromAgent.pending_turn_id ?? null
      let result = resultFromAgent

      const workspaceAfter = await safeWorkspaceSnapshot(queued.snapshot.workspace)
      result = {
        ...result,
        file_changes: mergeFileChanges(
          result.file_changes,
          diffWorkspaceSnapshots(workspaceBefore, workspaceAfter),
        ),
      }

      const stdoutLogPath = logsPath(logs, 'stdout')
      const stderrLogPath = logsPath(logs, 'stderr')
      let logFailure = null
      try {
        await logs.close()
      } catch {
        logFailure = 'RUN_LOG_WRITE_FAILED'
      }
      logs = null
      const status = logFailure ? 'failed' : result.status
      const completed = runStore.complete(runId, {
        status,
        exit_code: result.exit_code,
        error_code: logFailure ?? mapProcessError(result.error_code),
        session_id: result.session_id,
        final_message: result.final_message,
        usage: result.usage,
        file_changes: result.file_changes,
        stdout_log_path: stdoutLogPath ?? logStorePath(queued, 'stdout'),
        stderr_log_path: stderrLogPath ?? logStorePath(queued, 'stderr'),
      })
      publishStatus(runId, completed.status)
      changed(runId)
    } catch (error) {
      try {
        const current = runStore.get(runId)
        if (shuttingDown && current.status === 'queued') return
        if (['queued', 'running'].includes(current.status)) {
          const failed = runStore.complete(runId, {
            status: signal.aborted ? 'canceled' : 'failed',
            error_code: signal.aborted
              ? 'RUN_CANCELED'
              : stableErrorCode(error),
          })
          publishStatus(runId, failed.status)
          changed(runId)
        }
      } catch {}
    } finally {
      await logs?.close().catch(() => {})
      await lease?.releaseWhenExited(pid, { executionStopped, pendingTurnId })
    }
  }

  function cancel(runId) {
    const run = runStore.get(runId)
    const execution = active.get(run.id)
    execution?.controller.abort()
    execution?.session?.close?.()
    if (run.status === 'queued') {
      const canceled = runStore.cancelQueued(run.id)
      publishStatus(run.id, canceled.status)
      changed(run.id)
      return publicRun(canceled)
    }
    return publicRun(run)
  }

  function recover() {
    const interrupted = runStore.interruptOpen()
    if (interrupted > 0) onChange({ kind: 'runs', recovery: true })
    for (const run of runStore.queued?.() ?? []) scheduleLaunch(run)
    return interrupted
  }

  async function whenIdle() {
    while (active.size > 0) {
      await Promise.allSettled([...active.values()].map(({ promise }) => promise))
    }
  }

  async function shutdown() {
    filePreviews.clear()
    if (shuttingDown) return whenIdle()
    shuttingDown = true
    for (const { controller } of active.values()) controller.abort()
    await whenIdle()
  }

  function publishStatus(runId, state) {
    const event = runtimeEvent({
      runId,
      sequence: (sequences.get(runId) ?? 0) + 1,
      observedAt: nowIso(clock),
      type: 'status',
      payload: { state },
    })
    sequences.set(runId, event.sequence)
    eventHub.publish(event)
  }

  function changed(id) {
    try { onChange({ kind: 'run', id }) } catch {}
  }

  async function steer(runId, input) {
    const { execution, revision } = currentInteractiveTurn(runId, input)
    await execution.session.steer({
      expectedTurnRevision: revision,
      text: input.text,
    })
    return { accepted: true, run_id: runId, turn_revision: revision }
  }

  async function stop(runId, input) {
    const { execution, revision } = currentInteractiveTurn(runId, input)
    await execution.session.interrupt({ expectedTurnRevision: revision })
    return { accepted: true, run_id: runId, turn_revision: revision }
  }

  async function conversation(runId) {
    const run = runStore.get(runId)
    const definition = registry.get(run.runtime_id)
    if (typeof definition.readConversation !== 'function') {
      throw serviceError(
        'RUNTIME_CONVERSATION_UNSUPPORTED',
        'This runtime does not expose local conversation history.',
      )
    }
    const launchTarget = await registry.resolve(run.runtime_id)
    const result = await definition.readConversation({ launch: launchTarget, run })
    return { run_id: run.id, ...result }
  }

  function currentInteractiveTurn(runId, input) {
    const run = runStore.get(runId)
    if (run.status !== 'running') throw serviceError('RUN_NOT_ACTIVE', 'Run is not active')
    const execution = active.get(runId)
    if (!execution?.session) {
      throw serviceError('RUNTIME_NOT_INTERACTIVE', 'Run does not support intervention')
    }
    const revision = input?.expected_turn_revision
    if (!Number.isSafeInteger(revision) || revision < 1) {
      throw serviceError('INTERVENTION_INVALID', 'Turn revision is invalid')
    }
    if (revision !== execution.turnRevision) {
      throw serviceError('TURN_CHANGED', 'The active Turn changed')
    }
    return { execution, revision }
  }

  function readPublicRun(id) {
    const run = publicRun(runStore.get(id))
    const execution = active.get(id)
    return {
      ...run,
      interactive: Boolean(execution?.session),
      ...(run.status === 'queued' && execution?.queueReason ? { queue_reason: execution.queueReason } : {}),
      turn_revision: execution?.turnRevision ?? null,
    }
  }

  return Object.freeze({
    create,
    rerun,
    followUp,
    get: readPublicRun,
    list: (query) => runStore.list(query).map((run) => {
      const result = publicRun(run)
      const execution = active.get(run.id)
      return {
        ...result,
        interactive: Boolean(execution?.session),
      ...(run.status === 'queued' && execution?.queueReason ? { queue_reason: execution.queueReason } : {}),
        turn_revision: execution?.turnRevision ?? null,
      }
    }),
    latestRun(scheduleId) {
      return runStore.list({ schedule_id: scheduleId, limit: 1 })[0] ?? null
    },
    latestOccurrence(scheduleId) {
      return runStore.list({ schedule_id: scheduleId, limit: 100 })
        .find(({ occurrence_key: occurrenceKey }) => occurrenceKey !== null) ?? null
    },
    cancel,
    steer,
    stop,
    conversation,
    openFile: (id, path) => fileOpener(runStore.get(id), path),
    previewFile: (id, path) => filePreviews.create(runStore.get(id), path),
    readPreview: (token, path) => filePreviews.read(token, path),
    markReviewed: (id) => publicRun(runStore.markReviewed(id)),
    isSessionActive: (runtimeId, sessionId) => runStore.isSessionActive(runtimeId, sessionId),
    resumeTarget(id, { allowActive = false } = {}) {
      const run = runStore.get(id)
      if (!allowActive && ['queued', 'running'].includes(run.status)) {
        throw serviceError('SCHEDULE_RUN_ACTIVE', 'Wait for the active Run to finish before resuming its session')
      }
      return {
        run_id: run.id,
        schedule_id: run.schedule_id,
        runtime_id: run.runtime_id,
        status: run.status,
        session_id: run.session_id,
        workspace: run.snapshot?.workspace ?? null,
        title: run.snapshot?.title ?? null,
      }
    },
    events: (runId, listener, options) => eventHub.subscribe(runId, listener, options),
    eventReplay: (runId, afterSequence) => eventHub.replayState(runId, afterSequence),
    recover,
    whenIdle,
    shutdown,
  })
}

function cancelQueuedIfOpen(runStore, runId) {
  const run = runStore.get(runId)
  if (run.status === 'queued') runStore.cancelQueued(runId)
}

function publicRun(run) {
  const result = { ...run }
  delete result.snapshot
  return result
}

function stableErrorCode(error) {
  return /^[A-Z][A-Z0-9_]{1,95}$/.test(error?.code)
    ? error.code
    : 'RUN_LAUNCH_FAILED'
}

function mapProcessError(code) {
  if (code === 'RUNTIME_SPAWN_FAILED') return 'RUN_SPAWN_FAILED'
  return code
}

function nowIso(clock) {
  const value = clock()
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.valueOf())) throw serviceError('CLOCK_INVALID', 'clock is invalid')
  return date.toISOString()
}

function serviceError(code, message) {
  return Object.assign(new Error(message), { code })
}

function logsPath(logs, stream) {
  return logs?.[`${stream}_log_path`] ?? null
}

function logStorePath(run, stream) {
  const suffix = stream === 'stdout' ? 'stdout.jsonl' : 'stderr.log'
  return `${run.schedule_id}/${run.id}.${suffix}`
}

async function safeWorkspaceSnapshot(workspace) {
  try {
    return await captureWorkspaceSnapshot(workspace)
  } catch {
    return null
  }
}
