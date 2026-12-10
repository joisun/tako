import { execFile } from 'node:child_process'
import { access, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

import { runtimeError } from '../runtime-errors.mjs'
import { runtimeEvent } from '../runtime-event.mjs'

const execFileAsync = promisify(execFile)
const MODEL_CACHE_TTL_MS = 300_000
const MODEL_PROBE_TIMEOUT_MS = 10_000
const MAX_CONVERSATION_CHARS = 1024 * 1024
const REASONING_LEVELS = Object.freeze([])

const FALLBACK_MODELS = Object.freeze([
  Object.freeze({ id: 'default', displayName: 'Default (CLI config)', reasoningLevels: REASONING_LEVELS }),
  Object.freeze({ id: 'gemini-4-hydrogen-medium', displayName: 'Gemini 4 Hydrogen (Medium)', reasoningLevels: REASONING_LEVELS }),
  Object.freeze({ id: 'gemini-4-neon-medium', displayName: 'Gemini 4 Neon (Medium)', reasoningLevels: REASONING_LEVELS }),
  Object.freeze({ id: 'gemini-4-carbon-medium', displayName: 'Gemini 4 Carbon (Medium)', reasoningLevels: REASONING_LEVELS }),
])

function sandboxArgs(mode) {
  if (mode === 'danger-full-access') return ['--dangerously-skip-permissions', '--mode', 'auto']
  if (mode === 'workspace-write') return ['--mode', 'accept-edits', '--sandbox']
  return ['--mode', 'plan', '--sandbox']
}

export function parseAgyModelsOutput(stdout) {
  const models = []
  for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('Fetching ')) continue
    const tabIndex = line.indexOf('\t')
    const id = (tabIndex === -1 ? line : line.slice(0, tabIndex)).trim()
    const displayName = (tabIndex === -1 ? id : line.slice(tabIndex + 1)).trim() || id
    if (!/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(id)) continue
    models.push({ id, displayName, reasoningLevels: REASONING_LEVELS })
  }
  return models
}

export function extractAgyUserText(content) {
  if (typeof content !== 'string') return ''
  const match = content.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/)
  return (match ? match[1] : content).trim()
}

export function createAntigravityRuntimeDefinition({
  dataRoot = process.env.AGY_HOME ?? join(homedir(), '.gemini', 'antigravity-cli'),
  runCommand = execFileAsync,
  clock = Date.now,
} = {}) {
  const root = resolve(dataRoot)
  let modelCache = null
  let modelsExpireAt = 0

  return Object.freeze({
    id: 'antigravity',
    displayName: 'Antigravity',
    launch: Object.freeze({
      overrideEnv: 'AGY_BIN',
      executableNames: Object.freeze(['agy']),
      packagedCandidates: Object.freeze([]),
      platformResolvers: Object.freeze([]),
    }),
    versionProbe: Object.freeze({
      args: Object.freeze(['--version']),
      timeout_ms: 5_000,
    }),
    fallbackModels: FALLBACK_MODELS,
    capabilities: Object.freeze({
      modelSelection: true,
      reasoning: false,
      sessionResume: true,
      sandbox: true,
      interactiveSession: false,
      conversationHistory: true,
    }),
    async fetchModels({ launch }) {
      if (modelCache && clock() < modelsExpireAt) return modelCache
      const { stdout } = await runCommand(launch.executable, ['models'], {
        timeout: MODEL_PROBE_TIMEOUT_MS,
        maxBuffer: 1024 * 1024,
      })
      const models = parseAgyModelsOutput(stdout)
      if (!models.length) {
        throw runtimeError('MODEL_PROBE_FAILED', 'Antigravity 未返回可用模型。')
      }
      modelCache = { source: 'live', models }
      modelsExpireAt = clock() + MODEL_CACHE_TTL_MS
      return modelCache
    },
    async buildExecutionInvocation({ launch, spec }) {
      const args = ['--output-format', 'stream-json', ...sandboxArgs(spec.sandbox_mode)]
      if (spec.model && spec.model !== 'default') {
        args.push('--model', spec.model)
      }
      if (spec.reasoning_effort && spec.reasoning_effort !== 'default') {
        args.push('--effort', spec.reasoning_effort)
      }
      if (spec.resume_session_id) {
        args.push('--conversation', spec.resume_session_id)
      }
      args.push(`--print=${spec.prompt}`)
      return {
        command: launch.executable,
        args,
        cwd: spec.workspace,
        stdin: '',
        timeout_ms: null,
      }
    },
    normalizeResult(result) {
      if (result.status !== 'succeeded' || result.usage?.is_error !== true) return result
      return { ...result, status: 'failed', error_code: 'RUNTIME_PROVIDER_ERROR' }
    },
    parseEvent(line, context) {
      let value
      try { value = JSON.parse(line) } catch { return [] }
      const event = (type, payload) => runtimeEvent({
        runId: context.runId,
        sequence: context.sequence,
        observedAt: context.observedAt,
        type,
        payload,
      })
      if (value.event === 'init' && typeof value.conversation_id === 'string' && value.conversation_id) {
        return [event('session', { session_id: value.conversation_id })]
      }
      if (value.event === 'step_update' && value.step_update && typeof value.step_update === 'object') {
        const update = value.step_update
        const itemId = `step:${update.step_index ?? 0}`
        const state = update.state === 'DONE' ? 'completed' : 'in_progress'
        if (update.step_type === 'agent_response' && typeof update.text_delta === 'string' && update.text_delta.length > 0) {
          return [event('assistant_delta', { item_id: itemId, text: update.text_delta, delta: true, state })]
        }
        if ((update.step_type === 'thinking' || update.step_type === 'planner_response')
          && typeof update.text_delta === 'string' && update.text_delta.length > 0) {
          return [event('thinking', { item_id: itemId, text: update.text_delta, delta: true, state })]
        }
        if (update.step_type && update.step_type !== 'user_input' && update.step_type !== 'agent_response') {
          if (update.state === 'ACTIVE') {
            return [event('activity_started', { item_id: itemId, label: update.step_type })]
          }
          if (update.state === 'DONE' || update.state === 'ERROR') {
            return [event('activity_completed', {
              item_id: itemId,
              label: update.step_type,
              state: update.state === 'ERROR' ? 'failed' : 'completed',
            })]
          }
        }
        return []
      }
      if (value.event === 'result' && value.result && typeof value.result === 'object') {
        const result = value.result
        const isError = result.status !== 'SUCCESS'
        const responseText = typeof result.response === 'string' && result.response
          ? result.response
          : (typeof result.error === 'string' ? result.error : '')
        return [
          ...(isError && responseText ? [event('text_delta', { text: responseText.slice(-12_000) })] : []),
          event('usage', {
            ...(result.usage ?? {}),
            duration_seconds: result.duration_seconds ?? null,
            num_turns: result.num_turns ?? null,
            is_error: isError,
          }),
        ]
      }
      return []
    },
    async sessionExists({ sessionId }) {
      if (typeof sessionId !== 'string' || !/^[0-9a-f-]{36}$/i.test(sessionId)) return false
      try {
        await access(join(root, 'brain', sessionId, '.system_generated', 'logs', 'transcript.jsonl'))
        return true
      } catch {
        return false
      }
    },
    async readConversation({ run }) {
      const sessionId = run?.session_id
      if (typeof sessionId !== 'string' || !/^[0-9a-f-]{36}$/i.test(sessionId)) {
        throw runtimeError('RUNTIME_CONVERSATION_UNAVAILABLE', 'No Antigravity session')
      }
      const transcriptPath = join(root, 'brain', sessionId, '.system_generated', 'logs', 'transcript.jsonl')
      let raw
      try { raw = await readFile(transcriptPath, 'utf8') }
      catch { throw runtimeError('RUNTIME_CONVERSATION_UNAVAILABLE', '无法读取 Antigravity 会话记录') }
      const messages = []
      let totalChars = 0
      let truncated = false
      for (const line of raw.split(/\r?\n/)) {
        if (!line.trim()) continue
        let row
        try { row = JSON.parse(line) } catch { continue }
        const isUser = row.type === 'USER_INPUT'
        const isAssistant = row.source === 'MODEL' && (row.type === 'GENERIC' || row.type === 'PLANNER_RESPONSE')
        if (!isUser && !isAssistant) continue
        const text = isUser ? extractAgyUserText(row.content) : (typeof row.content === 'string' ? row.content.trim() : '')
        if (!text) continue
        if (totalChars + text.length > MAX_CONVERSATION_CHARS) { truncated = true; break }
        totalChars += text.length
        messages.push({
          id: `${sessionId}:${row.step_index ?? messages.length}`,
          role: isUser ? 'user' : 'assistant',
          text,
        })
      }
      return { session_id: sessionId, messages, truncated }
    },
  })
}
