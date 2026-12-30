import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

import { sessionBrowserError } from '../../session-reference.mjs'
import { createCodexSharedClient } from '../codex-shared-client.mjs'
import { createCodexSessionStatus } from '../codex-session-status.mjs'
import { codexTimestamp, createCodexSessionTimeline } from '../codex-session-timeline.mjs'
import { messageTimestamp } from '../codex-message-timing.mjs'
import { createCodexRolloutTiming } from '../codex-rollout-timing.mjs'
import { createSessionMetadata } from './codex-sessions/metadata.mjs'
import { searchCodexSessions } from './codex-sessions/search.mjs'
import { createFileSearch } from './codex-sessions/file-search.mjs'
import { createCodexRolloutHistory } from '../codex-rollout-history.mjs'

const SOURCES = ['cli', 'vscode', 'appServer', 'exec']
const MESSAGE_LIMIT = 16 * 1024
const SEARCH_TIMEOUT_MS = 60_000
const METADATA_READ_CONCURRENCY = 4
const METHODS = ['initialize', 'thread/list', 'thread/read', 'thread/search', 'thread/searchOccurrences', 'thread/turns/list', 'thread/items/list', 'thread/items/read', 'thread/delete']

function timestamp(value) {
  if (!Number.isFinite(value)) return null
  const date = new Date(value * 1000)
  return Number.isNaN(date.valueOf()) ? null : date.toISOString()
}

function bounded(value, maximum) {
  return typeof value === 'string' ? value.slice(0, maximum) : ''
}

function nativePage(response) {
  if (!Array.isArray(response?.data)
    || (response.nextCursor != null && typeof response.nextCursor !== 'string')) {
    throw sessionBrowserError('SESSION_BROWSER_READ_FAILED', 'Codex returned an invalid page', 502)
  }
  return { data: response.data, cursor: response.nextCursor ?? null }
}

export function createCodexSessionAdapter({
  createClient = createCodexSharedClient,
  dataRoot = process.env.CODEX_HOME ?? join(homedir(), '.codex'),
  onChange,
  clock,
  watchImpl,
  createStatusClient,
} = {}) {
  const root = resolve(dataRoot)
  const storeId = createHash('sha256').update(root).digest('hex').slice(0, 20)
  const status = createCodexSessionStatus({ dataRoot: root, createClient: createStatusClient, onChange, clock })
  const readChannel = { connection: null }
  const fileSearch = createFileSearch()
  const searches = new Set()
  let closed = false
  let repairClient = null
  const metadataPages = createSessionMetadata({ load: listPage, reconcile, dataRoot: root, onChange, clock, watchImpl })
  const rolloutPaths = new WeakMap()
  const rolloutTiming = createCodexRolloutTiming({ dataRoot: root, resolvePath: metadata => rolloutPaths.get(metadata) })
  const historyRevision = createCodexRolloutHistory({ dataRoot: root, resolvePath: metadata => rolloutPaths.get(metadata) })
  const timeIndex = createCodexSessionTimeline({ request, readSession, hydrateEntries: rolloutTiming.hydrate, historyRevision })

  function closeConnection(channel = readChannel, expected = channel.connection) {
    if (channel.connection !== expected) return
    const previous = channel.connection
    channel.connection = null
    previous?.client.close()
  }

  async function connected(channel) {
    if (closed) throw sessionBrowserError('SESSION_BROWSER_UNAVAILABLE', 'Session browser is closed', 503)
    if (!channel.connection) {
      const client = createClient({
        dataRoot: root,
        allowedMethods: METHODS,
        requestTimeoutMs: channel.search ? SEARCH_TIMEOUT_MS : 20_000,
        maximumLineBytes: 8 * 1024 * 1024,
      })
      const connection = { client, ready: null }
      channel.connection = connection
      connection.ready = (async () => {
        try {
          await client.started
          await client.request('initialize', {
            clientInfo: { name: 'tako-sessions', version: '0.1.0' },
            capabilities: { experimentalApi: true },
          })
          client.notify('initialized')
          client.onNotification?.(({ method }) => {
            if (/^(thread\/(?:started|archived|unarchived|deleted|name\/updated|status\/changed)|turn\/completed)$/.test(method)) metadataPages.changed()
          })
          if (closed || client.closed) throw new Error('CODEX_SHARED_SERVER_CLOSED')
          return client
        } catch (error) {
          closeConnection(channel, connection)
          throw error
        }
      })()
      client.onClose?.(() => closeConnection(channel, connection))
      return connection.ready
    }
    return channel.connection.ready
  }

  async function reconcile() {
    if (closed) return
    // Log repair is slow and must not serialize interactive reads behind it.
    const client = createClient({ dataRoot: root, allowedMethods: METHODS, requestTimeoutMs: 20_000, maximumLineBytes: 8 * 1024 * 1024 })
    repairClient = client
    try {
      await client.started
      await client.request('initialize', { clientInfo: { name: 'tako-session-repair', version: '0.1.0' }, capabilities: { experimentalApi: true } })
      client.notify('initialized')
      for (const archived of [false, true]) nativePage(await client.request('thread/list', {
        cursor: null, limit: 100, archived, sortKey: 'recency_at', sortDirection: 'desc', useStateDbOnly: false,
      }))
    } catch {
      throw sessionBrowserError('SESSION_BROWSER_UNAVAILABLE', 'Codex 历史索引核验失败，请稍后重试。', 503)
    } finally {
      client.close()
      if (repairClient === client) repairClient = null
    }
  }

  async function listPage(params) {
    const result = nativePage(await request('thread/list', { ...params, useStateDbOnly: true }))
    if (result.cursor !== null && result.cursor === params.cursor) throw sessionBrowserError('SESSION_BROWSER_READ_FAILED', 'Codex returned a repeated cursor', 502)
    return hydrateRelations({ sessions: result.data.map(row => ({ ...session(row), snippet: null })).filter(row => !params.cwd || row.workspace === params.cwd), next_cursor: result.cursor, scanned_count: result.data.length, search_scope: null })
  }

  async function request(method, params, channel = readChannel) {
    let attempt = null
    try {
      const pendingClient = connected(channel)
      attempt = channel.connection
      const client = await pendingClient
      return await client.request(method, params)
    } catch (error) {
      if (error.code?.startsWith('SESSION_BROWSER_')) throw error
      if (error.code === 'RUNTIME_PROTOCOL_METHOD_UNAVAILABLE') {
        throw sessionBrowserError('SESSION_BROWSER_UNSUPPORTED', '当前 Codex 版本不支持此会话能力，请更新 Codex。正文搜索没有降级为标题搜索。', 501)
      }
      closeConnection(channel, attempt)
      const timeout = error.code === 'RUNTIME_PROTOCOL_TIMEOUT'
      if (channel.search) throw sessionBrowserError('SESSION_BROWSER_SEARCH_FAILED', timeout
        ? 'Codex 正文搜索超时，请稍后重试。'
        : 'Codex 正文搜索暂不可用，列表和对话仍可继续浏览。', timeout ? 504 : 503)
      throw sessionBrowserError('SESSION_BROWSER_UNAVAILABLE', timeout
        ? 'Codex 查询超时，请缩小搜索范围或稍后重试。'
        : '无法连接本机 Codex 共享服务，请先打开 Codex 并确认数据目录可用。', timeout ? 504 : 503)
    }
  }

  function session(thread) {
    if (typeof thread?.id !== 'string' || !thread.id) {
      throw sessionBrowserError('SESSION_BROWSER_READ_FAILED', 'Codex returned an invalid session', 502)
    }
    const preview = bounded(thread.preview, 2000)
    const ref = (id) => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(id)
      ? { provider: 'codex', store_id: storeId, session_id: id } : null
    return {
      provider: 'codex',
      store_id: storeId,
      session_id: thread.id,
      title: bounded(thread.name, 200) || preview.split('\n')[0].slice(0, 200) || '未命名会话',
      preview,
      workspace: bounded(thread.cwd, 4096) || null,
      branch: bounded(thread.gitInfo?.branch, 200) || null,
      created_at: timestamp(thread.createdAt),
      updated_at: timestamp(thread.updatedAt),
      last_active_at: timestamp(thread.recencyAt ?? thread.updatedAt ?? thread.createdAt),
      state: bounded(thread.status?.type, 64) || 'unknown',
      active_flags: (thread.status?.activeFlags ?? []).filter(flag => ['waitingOnApproval', 'waitingOnUserInput'].includes(flag)),
      is_subagent: Boolean(thread.parentThreadId || (thread.source && typeof thread.source === 'object' && Object.hasOwn(thread.source, 'subAgent'))),
      native_parent: ref(thread.parentThreadId ?? thread.source?.subAgent?.thread_spawn?.parent_thread_id),
      forked_from: ref(thread.forkedFromId),
    }
  }

  async function readSession(sessionId) {
    const response = await request('thread/read', { threadId: sessionId, includeTurns: false })
    if (response?.thread?.id !== sessionId) {
      throw sessionBrowserError('SESSION_BROWSER_SESSION_NOT_FOUND', 'Session no longer exists', 404)
    }
    const metadata = session(response.thread)
    rolloutPaths.set(metadata, response.thread.path)
    return metadata
  }

  async function hydrateRelations(page, signal) {
    const sessions = []
    // The state-db list omits fork ancestry. thread/read supplies native metadata without loading the thread or its turns.
    for (let offset = 0; offset < page.sessions.length; offset += METADATA_READ_CONCURRENCY) {
      signal?.throwIfAborted()
      const batch = await Promise.all(page.sessions.slice(offset, offset + METADATA_READ_CONCURRENCY).map(async row => {
        const metadata = await readSession(row.session_id)
        return { ...row, is_subagent: metadata.is_subagent, native_parent: metadata.native_parent, forked_from: metadata.forked_from }
      }))
      sessions.push(...batch)
    }
    signal?.throwIfAborted()
    return { ...page, sessions }
  }

  async function list({ workspace, branch, query, archived, cursor, limit }, options) {
    if (!query) {
      const page = await metadataPages.list({
        cursor, limit, archived, sortKey: 'recency_at', sortDirection: 'desc', sourceKinds: SOURCES,
        ...(workspace ? { cwd: workspace } : {}),
      })
      return branch ? { ...page, sessions: page.sessions.filter(row => row.branch === branch) } : page
    }
    const filters = { workspace, branch, query, archived, cursor, limit }
    const channel = { connection: null, search: true }
    const controller = new AbortController()
    const signal = options?.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal
    signal.throwIfAborted()
    searches.add(controller)
    const budget = setTimeout(() => controller.abort(
      sessionBrowserError('SESSION_BROWSER_SEARCH_FAILED', 'Codex 正文搜索超时，请稍后重试。', 504),
    ), SEARCH_TIMEOUT_MS)
    budget.unref()
    // A pending request on the shared read connection must not hold the HTTP
    // response open past the deadline, or disconnect unrelated readers.
    const cancelled = Promise.withResolvers()
    const abort = () => cancelled.reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    try {
      return await Promise.race([search(filters, channel, signal), cancelled.promise])
    } catch (error) {
      signal.throwIfAborted()
      if (!error.code?.startsWith('SESSION_BROWSER_')) throw sessionBrowserError('SESSION_BROWSER_SEARCH_FAILED', 'Codex 正文搜索暂不可用，列表和对话仍可继续浏览。', 503)
      throw error
    } finally {
      clearTimeout(budget)
      signal.removeEventListener('abort', abort)
      closeConnection(channel)
      searches.delete(controller)
    }
  }

  async function search(filters, channel, signal) {
    if (!filters.cursor || filters.cursor.startsWith('files:')) {
      const files = await fileSearch.search(filters, {
        dataRoot: root, signal, session,
        load: async params => nativePage(await request('thread/list', { ...params, sourceKinds: SOURCES })),
      })
      signal.throwIfAborted()
      if (files) return hydrateRelations(files, signal)
      if (filters.cursor) throw sessionBrowserError('SESSION_BROWSER_SEARCH_FAILED', '文件搜索暂不可用，请重新搜索。', 503)
    }
    const page = await searchCodexSessions(filters, {
      signal, session,
      load: async params => nativePage(await request('thread/search', { ...params, sourceKinds: SOURCES }, channel)),
    })
    return hydrateRelations(page, signal)
  }

  async function workspaces(input) {
    const page = await list({ ...input, workspace: '', branch: '', query: '' })
    const groups = new Map()
    for (const row of page.sessions) {
      if (!row.workspace) continue
      const group = groups.get(row.workspace) ?? { path: row.workspace, observed_count: 0, branch_names: [], last_active_at: row.last_active_at }
      group.observed_count += 1
      if (row.branch && !group.branch_names.includes(row.branch)) group.branch_names.push(row.branch)
      if (row.last_active_at && (!group.last_active_at || row.last_active_at > group.last_active_at)) group.last_active_at = row.last_active_at
      groups.set(row.workspace, group)
    }
    return { workspaces: [...groups.values()], next_cursor: page.next_cursor }
  }

  async function branches(input) {
    const page = await list({ ...input, workspace: '', branch: '', query: '' })
    const groups = new Map()
    for (const row of page.sessions) {
      if (!row.branch) continue
      const group = groups.get(row.branch) ?? { name: row.branch, observed_count: 0, workspace_paths: [], session_ids: [], last_active_at: row.last_active_at }
      group.observed_count += 1
      if (row.workspace && !group.workspace_paths.includes(row.workspace)) group.workspace_paths.push(row.workspace)
      group.session_ids.push(row.session_id)
      if (row.last_active_at && (!group.last_active_at || row.last_active_at > group.last_active_at)) group.last_active_at = row.last_active_at
      groups.set(row.branch, group)
    }
    return { branches: [...groups.values()], next_cursor: page.next_cursor }
  }

  async function children(sessionId, { cursor, limit }) {
    const result = await metadataPages.list({
      parentThreadId: sessionId, cursor, limit, archived: false, sortKey: 'recency_at', sortDirection: 'desc',
      sourceKinds: ['subAgent', 'subAgentReview', 'subAgentCompact', 'subAgentThreadSpawn', 'subAgentOther'],
    })
    return { ...result, sessions: result.sessions.filter((row) => row.native_parent?.session_id === sessionId) }
  }

  async function messages(sessionId, { cursor, query = '', limit = 5, at = null, item_id = null, order = 'desc' }) {
    const metadata = await readSession(sessionId)
    const itemPrefix = order === 'asc' ? 'items-asc:' : 'items:'
    if ((!query && !cursor) || cursor?.startsWith(itemPrefix)) {
      try {
        const nativeCursor = cursor?.startsWith(itemPrefix) ? Buffer.from(cursor.slice(itemPrefix.length), 'base64url').toString('utf8') : null
        let page
        if (order === 'asc') {
          const result = nativePage(await request('thread/items/list', { threadId: sessionId, cursor: nativeCursor, limit: 100, sortDirection: 'asc' }))
          page = { entries: result.data, next: result.cursor, state: 'ready', target: null }
        } else page = await timeIndex.messagePage(metadata, { cursor: nativeCursor, at, itemId: item_id })
        if (page.state !== 'unavailable') {
          const output = []
          let characters = 0
          let truncated = false
          for (const entry of order === 'asc' ? page.entries : [...page.entries].reverse()) {
            const item = entry.item
            let role, body = ''
            if (item?.type === 'userMessage') { role = 'user'; body = (item.content ?? []).filter((part) => part.type === 'text').map((part) => part.text ?? '').join('\n') }
            if (item?.type === 'agentMessage') { role = 'assistant'; body = typeof item.text === 'string' ? item.text : '' }
            if (!role) continue
            if (!body.trim()) body = role === 'user' ? '[这条消息包含图片或附件，没有可显示的文字]' : '[这条助手消息尚无可显示的文字]'
            const excerpt = body.slice(0, MESSAGE_LIMIT)
            const budget = page.target ? 256 * 1024 - MESSAGE_LIMIT : 256 * 1024
            if (item.id !== page.target?.item_id && characters + excerpt.length > budget) { truncated = true; continue }
            characters += excerpt.length
            const time = messageTimestamp(entry)
            output.push({ id: item.id, turn_id: entry.turnId, role, text: excerpt, truncated: excerpt.length !== body.length, at: time, time_precision: time ? 'message' : 'unknown' })
          }
          if (page.target && !output.some((item) => item.id === page.target.item_id)) throw sessionBrowserError('SESSION_BROWSER_READ_FAILED', '会话消息已变化，请刷新后重新定位', 409)
          return { session: metadata, order, messages: output, match: null,
            seek: at ? { at: page.target?.at ?? at, precision: page.target ? 'message' : 'unknown', turn_id: page.target?.turn_id ?? null, item_id: page.target?.item_id ?? null, state: page.state } : null,
            next_cursor: page.next ? itemPrefix + Buffer.from(page.next).toString('base64url') : null, truncated }
        }
      } catch (error) {
        if (error.code !== 'SESSION_BROWSER_UNSUPPORTED' || item_id) throw error
      }
    }
    let match = null
    let anchor = cursor
    let seek = null
    let targetTurn = null
    let itemTimes = null
    if (at && !cursor) {
      const location = await timeIndex.locate(metadata, at)
      if (!location.turn) return { session: metadata, messages: [], match: null, seek: { at, precision: 'unknown', turn_id: null, item_id: null, state: location.state }, next_cursor: null, truncated: false }
      targetTurn = location.turn
      anchor = location.cursor
      itemTimes = await timeIndex.itemTimes(sessionId, targetTurn.id, at)
      seek = { at, precision: itemTimes?.selected ? 'message' : 'turn', turn_id: targetTurn.id, item_id: itemTimes?.selected?.id ?? null, state: 'ready' }
    }
    if (query && !cursor) {
      const response = nativePage(await request('thread/searchOccurrences', { threadId: sessionId, searchTerm: query, limit: 1 }))
      const found = response.data[0]
      if (found) {
        match = { item_id: found.itemId, turn_id: found.turnId, snippet: bounded(found.snippet, 4000), range: found.snippetMatchRange }
        anchor = found.turnCursor
      }
    }
    const page = nativePage(await request('thread/turns/list', {
      threadId: sessionId,
      cursor: anchor,
      limit: Math.min(limit, 5),
      sortDirection: order,
      itemsView: 'full',
    }))
    const output = []
    let characters = 0
    let truncated = false
    // Reserve room for the located message even when earlier context fills the page.
    const locatedItem = match?.item_id ?? seek?.item_id ?? (seek
      ? page.data.find((turn) => turn.id === seek.turn_id)?.items?.find((item) =>
        item.type === 'agentMessage' && item.text?.trim()
        || item.type === 'userMessage' && item.content?.some((part) => part.type === 'text' && part.text?.trim()))?.id
      : null)
    const contextLimit = locatedItem ? 256 * 1024 - MESSAGE_LIMIT : 256 * 1024
    for (const turn of order === 'asc' ? page.data : [...page.data].reverse()) {
      for (const item of Array.isArray(turn.items) ? turn.items : []) {
        let text = ''
        let role
        if (item.type === 'userMessage') {
          role = 'user'
          text = (item.content ?? []).filter((part) => part.type === 'text' && typeof part.text === 'string').map((part) => part.text).join('\n')
        } else if (item.type === 'agentMessage') {
          role = 'assistant'
          text = typeof item.text === 'string' ? item.text : ''
        }
        if (!text.trim()) continue
        const timedItem = turn.id === targetTurn?.id ? itemTimes?.rows.find((entry) => entry.id === item.id) : null
        const itemAt = timedItem?.at ?? codexTimestamp(turn.startedAt)
        const position = item.id === match?.item_id ? text.toLocaleLowerCase().indexOf(query.toLocaleLowerCase()) : -1
        const start = position > MESSAGE_LIMIT / 2 ? position - MESSAGE_LIMIT / 2 : 0
        const excerpt = text.slice(start, start + MESSAGE_LIMIT)
        if (item.id !== locatedItem && characters + excerpt.length > contextLimit) {
          truncated = true
          continue
        }
        characters += excerpt.length
        output.push({ id: item.id, turn_id: turn.id, role, text: excerpt, truncated: excerpt.length !== text.length,
          at: itemAt, time_precision: timedItem?.at ? 'message' : itemAt ? 'turn' : 'unknown' })
      }
    }
    if (seek && !seek.item_id) seek.item_id = output.find((item) => item.turn_id === seek.turn_id)?.id ?? null
    return { session: metadata, order, messages: output, match, seek, next_cursor: page.cursor, truncated }
  }

  return {
    id: 'codex',
    name: 'Codex',
    runtimeId: 'codex',
    storeId,
    resumeOptions: { codexHome: root },
    capabilities: { full_text_search: true, search_experimental: true, message_location: true, resume: true, delete: true, live_presence: true, timeline: true, relations: true, branch_groups: true },
    async activity(options) {
      const snapshot = await status.snapshot(options)
      return { store_id: storeId, available: snapshot.available, sessions: snapshot.threads.map(session), checked_at: snapshot.checked_at }
    },
    list,
    workspaces,
    branches,
    children,
    timeline: timeIndex.timeline,
    readSession,
    messages,
    async deleteSession(sessionId) {
      await request('thread/delete', { threadId: sessionId })
      metadataPages.changed()
    },
    close() {
      closed = true
      status.close()
      metadataPages.close()
      repairClient?.close()
      closeConnection()
      for (const controller of searches) controller.abort()
      fileSearch.close()
      timeIndex.clear()
      rolloutTiming.clear()
    },
  }
}
