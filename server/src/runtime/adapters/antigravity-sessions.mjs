import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { watch } from 'node:fs'
import { readFile, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { sessionBrowserError } from '../../session-reference.mjs'
import { extractAgyUserText } from './antigravity.mjs'

const execFileAsync = promisify(execFile)

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MESSAGE_CHAR_LIMIT = 24 * 1024
const CONTEXT_CHAR_LIMIT = 256 * 1024

function bounded(value, max) {
  if (typeof value !== 'string') return ''
  return value.trim().slice(0, max)
}

function isoTimestamp(value) {
  if (typeof value !== 'string' || !value.trim() || value.startsWith('0001-01-01')) return null
  const normalized = value.includes('T') ? value : value.replace(' ', 'T')
  const parsed = Date.parse(normalized)
  return Number.isNaN(parsed) ? null : new Date(parsed).toISOString()
}

function parseWorkspace(workspaceUris) {
  if (typeof workspaceUris !== 'string' || !workspaceUris.trim()) return null
  try {
    const parsed = JSON.parse(workspaceUris)
    if (!Array.isArray(parsed)) return null
    for (const uri of parsed) {
      if (typeof uri !== 'string') continue
      if (uri.startsWith('file://')) {
        try { return fileURLToPath(uri) } catch { continue }
      }
      if (uri.startsWith('/')) return uri
    }
  } catch { /* ignore invalid JSON */ }
  return null
}

function parseOffsetCursor(cursor, prefix = 'offset:') {
  if (!cursor) return 0
  if (!cursor.startsWith(prefix)) throw sessionBrowserError('SESSION_BROWSER_INPUT_INVALID', '分页位置无效')
  const offset = Number(cursor.slice(prefix.length))
  if (!Number.isSafeInteger(offset) || offset < 0) throw sessionBrowserError('SESSION_BROWSER_INPUT_INVALID', '分页位置无效')
  return offset
}

function ftsPhrase(query) {
  const cleaned = query.replace(/"/g, ' ').trim()
  return cleaned ? `"${cleaned}"` : null
}

export function createAntigravitySessionAdapter({
  dataRoot = process.env.AGY_HOME ?? join(homedir(), '.gemini', 'antigravity-cli'),
  executable = process.env.AGY_BIN || 'agy',
  runCommand = execFileAsync,
  onChange,
} = {}) {
  const root = resolve(dataRoot)
  const dbPath = join(root, 'conversation_summaries.db')
  const storeId = createHash('sha256').update(root).digest('hex').slice(0, 20)
  let closed = false
  let watcher = null
  let debounceTimer = null

  if (typeof onChange === 'function') {
    try {
      watcher = watch(root, { persistent: false }, (_event, filename) => {
        if (closed) return
        if (filename && !/^(history\.jsonl|conversation_summaries\.db)/.test(String(filename))) return
        clearTimeout(debounceTimer)
        debounceTimer = setTimeout(() => { if (!closed) onChange() }, 400)
        debounceTimer.unref?.()
      })
      watcher.on?.('error', () => {})
    } catch { /* dataRoot may not exist yet */ }
  }

  function openDb() {
    if (closed) throw sessionBrowserError('SESSION_BROWSER_UNAVAILABLE', 'Session browser is closed', 503)
    try {
      return new DatabaseSync(dbPath, { readOnly: true })
    } catch {
      throw sessionBrowserError('SESSION_BROWSER_UNAVAILABLE', '无法读取 Antigravity 会话数据库，请确认已安装并运行过 agy。', 503)
    }
  }

  function formatSession(row, parentId = null) {
    const ref = (id) => typeof id === 'string' && UUID_RE.test(id)
      ? { provider: 'antigravity', store_id: storeId, session_id: id }
      : null
    const resolvedParent = row.parent_conversation_id || parentId || null
    const preview = bounded(row.preview, 2000)
    const updatedAt = isoTimestamp(row.last_modified_time) ?? isoTimestamp(row.last_user_input_time)
    const createdAt = isoTimestamp(row.last_user_input_time) ?? updatedAt
    return {
      provider: 'antigravity',
      store_id: storeId,
      session_id: row.conversation_id,
      title: bounded(row.title, 200) || preview.split('\n')[0].slice(0, 200) || '未命名会话',
      preview,
      workspace: parseWorkspace(row.workspace_uris),
      branch: null,
      created_at: createdAt,
      updated_at: updatedAt,
      last_active_at: updatedAt,
      state: row.not_fully_idle ? 'active' : 'idle',
      active_flags: [],
      is_subagent: Boolean(resolvedParent || Number(row.nesting_depth) > 0),
      native_parent: ref(resolvedParent),
      forked_from: null,
    }
  }

  function parentMap(db, ids) {
    if (!ids.length) return new Map()
    const placeholders = ids.map(() => '?').join(',')
    const rows = db.prepare(`SELECT conversation_id, parent_id FROM conversation_parents WHERE conversation_id IN (${placeholders})`).all(...ids)
    return new Map(rows.map((r) => [r.conversation_id, r.parent_id]))
  }

  function emptyPage() {
    return { sessions: [], next_cursor: null, search_scope: null, scanned_count: 0 }
  }

  async function list({ workspace, branch, query, archived, cursor, limit }) {
    if (archived || branch) return emptyPage()
    const offset = parseOffsetCursor(cursor)
    const db = openDb()
    try {
      if (query) {
        if (UUID_RE.test(query)) {
          const row = db.prepare('SELECT * FROM conversation_summaries WHERE conversation_id = ?').get(query)
          if (!row) return emptyPage()
          const parents = parentMap(db, [row.conversation_id])
          const session = formatSession(row, parents.get(row.conversation_id))
          if (workspace && session.workspace !== workspace) return emptyPage()
          return { sessions: [session], next_cursor: null, search_scope: null, scanned_count: 1 }
        }
        const phrase = ftsPhrase(query)
        if (!phrase) return emptyPage()
        let rows = db.prepare(`
          SELECT s.*
          FROM conversations_fts f
          JOIN conversation_summaries s ON s.conversation_id = f.conversation_id
          WHERE conversations_fts MATCH ?
          GROUP BY s.conversation_id
          ORDER BY s.last_modified_time DESC
          LIMIT ? OFFSET ?
        `).all(phrase, limit + 1, offset)
        if (!rows.length) {
          const pattern = `%${query.replace(/[\\%_]/g, '\\$&')}%`
          rows = db.prepare(`
            SELECT s.*
            FROM conversations_fts f
            JOIN conversation_summaries s ON s.conversation_id = f.conversation_id
            WHERE f.title LIKE ? ESCAPE '\\' OR f.user_body LIKE ? ESCAPE '\\' OR f.agent_body LIKE ? ESCAPE '\\'
            GROUP BY s.conversation_id
            ORDER BY s.last_modified_time DESC
            LIMIT ? OFFSET ?
          `).all(pattern, pattern, pattern, limit + 1, offset)
        }
        const hasMore = rows.length > limit
        const pageRows = rows.slice(0, limit)
        const parents = parentMap(db, pageRows.map((r) => r.conversation_id))
        const sessions = pageRows
          .map((r) => formatSession(r, parents.get(r.conversation_id)))
          .filter((s) => !workspace || s.workspace === workspace)
        return {
          sessions,
          next_cursor: hasMore ? `offset:${offset + limit}` : null,
          search_scope: null,
          scanned_count: pageRows.length,
        }
      }

      const allRows = db.prepare(`
        SELECT * FROM conversation_summaries
        WHERE killed = 0
        ORDER BY last_modified_time DESC
      `).all()
      const parents = parentMap(db, allRows.map((r) => r.conversation_id))
      const filtered = allRows
        .map((r) => formatSession(r, parents.get(r.conversation_id)))
        .filter((s) => !workspace || s.workspace === workspace)
      const slice = filtered.slice(offset, offset + limit)
      const hasMore = offset + limit < filtered.length
      return {
        sessions: slice,
        next_cursor: hasMore ? `offset:${offset + limit}` : null,
        search_scope: null,
        scanned_count: slice.length,
      }
    } finally {
      db.close()
    }
  }

  async function readSession(sessionId) {
    if (!UUID_RE.test(sessionId)) {
      throw sessionBrowserError('SESSION_BROWSER_SESSION_NOT_FOUND', 'Session not found', 404)
    }
    const db = openDb()
    try {
      const row = db.prepare('SELECT * FROM conversation_summaries WHERE conversation_id = ?').get(sessionId)
      if (!row) {
        throw sessionBrowserError('SESSION_BROWSER_SESSION_NOT_FOUND', 'Session no longer exists', 404)
      }
      const parents = parentMap(db, [sessionId])
      return formatSession(row, parents.get(sessionId))
    } finally {
      db.close()
    }
  }

  async function workspaces({ archived }) {
    if (archived) return { workspaces: [], next_cursor: null }
    const db = openDb()
    try {
      const rows = db.prepare('SELECT workspace_uris, last_modified_time FROM conversation_summaries WHERE killed = 0').all()
      const groups = new Map()
      for (const row of rows) {
        const ws = parseWorkspace(row.workspace_uris)
        if (!ws) continue
        const at = isoTimestamp(row.last_modified_time)
        const group = groups.get(ws) ?? { path: ws, observed_count: 0, branch_names: [], last_active_at: at }
        group.observed_count += 1
        if (at && (!group.last_active_at || at > group.last_active_at)) group.last_active_at = at
        groups.set(ws, group)
      }
      return { workspaces: [...groups.values()], next_cursor: null }
    } finally {
      db.close()
    }
  }

  async function children(sessionId, { cursor, limit }) {
    const offset = parseOffsetCursor(cursor)
    const db = openDb()
    try {
      const rows = db.prepare(`
        SELECT s.* FROM conversation_summaries s
        LEFT JOIN conversation_parents p ON p.conversation_id = s.conversation_id
        WHERE s.parent_conversation_id = ? OR p.parent_id = ?
        ORDER BY s.last_modified_time DESC
        LIMIT ? OFFSET ?
      `).all(sessionId, sessionId, limit + 1, offset)
      const hasMore = rows.length > limit
      const pageRows = rows.slice(0, limit)
      return {
        sessions: pageRows.map((r) => formatSession(r, sessionId)),
        next_cursor: hasMore ? `offset:${offset + limit}` : null,
        search_scope: null,
        scanned_count: pageRows.length,
      }
    } finally {
      db.close()
    }
  }

  async function messages(sessionId, { order = 'desc', limit = 30, cursor, query }) {
    const metadata = await readSession(sessionId)
    const offset = parseOffsetCursor(cursor)
    const transcriptPath = join(root, 'brain', sessionId, '.system_generated', 'logs', 'transcript.jsonl')
    let raw = ''
    try { raw = await readFile(transcriptPath, 'utf8') }
    catch {
      return { session: metadata, order, messages: [], match: null, seek: null, next_cursor: null, truncated: false }
    }

    const parsed = []
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue
      let row
      try { row = JSON.parse(line) } catch { continue }
      const isUser = row.type === 'USER_INPUT'
      const isAssistant = row.source === 'MODEL' && (row.type === 'GENERIC' || row.type === 'PLANNER_RESPONSE')
      if (!isUser && !isAssistant) continue
      const fullText = isUser ? extractAgyUserText(row.content) : (typeof row.content === 'string' ? row.content.trim() : '')
      if (!fullText) continue
      if (query && !fullText.toLocaleLowerCase().includes(query.toLocaleLowerCase())) continue
      const excerpt = fullText.slice(0, MESSAGE_CHAR_LIMIT)
      parsed.push({
        id: `${sessionId}:${row.step_index ?? parsed.length}`,
        turn_id: `step:${row.step_index ?? parsed.length}`,
        role: isUser ? 'user' : 'assistant',
        text: excerpt,
        truncated: excerpt.length !== fullText.length,
        at: isoTimestamp(row.created_at),
        time_precision: row.created_at ? 'message' : 'unknown',
      })
    }

    const ordered = order === 'asc' ? parsed : [...parsed].reverse()
    const slice = ordered.slice(offset, offset + limit)
    const hasMore = offset + limit < ordered.length
    const output = []
    let chars = 0
    let truncated = false
    for (const item of slice) {
      if (chars + item.text.length > CONTEXT_CHAR_LIMIT) { truncated = true; break }
      chars += item.text.length
      output.push(item)
    }

    return {
      session: metadata,
      order,
      messages: order === 'desc' ? output.reverse() : output,
      match: query && output.length ? { item_id: output[0].id } : null,
      seek: null,
      next_cursor: hasMore ? `offset:${offset + limit}` : null,
      truncated,
    }
  }

  return {
    id: 'antigravity',
    name: 'Antigravity',
    runtimeId: 'antigravity',
    storeId,
    resumeOptions: {},
    capabilities: {
      full_text_search: true,
      search_experimental: false,
      message_location: false,
      resume: true,
      delete: true,
      live_presence: false,
      timeline: false,
      relations: true,
      branch_groups: false,
    },
    async activity() {
      let available = true
      try { openDb().close() } catch { available = false }
      return { store_id: storeId, available, sessions: [], checked_at: new Date().toISOString() }
    },
    list,
    workspaces,
    async branches() { return { branches: [], next_cursor: null } },
    children,
    readSession,
    messages,
    async deleteSessions(sessionIds) {
      const valid = sessionIds.filter((id) => typeof id === 'string' && UUID_RE.test(id))
      if (!valid.length) return
      const appDirById = new Map()
      try {
        const db = openDb()
        try {
          const placeholders = valid.map(() => '?').join(',')
          const rows = db.prepare(`SELECT conversation_id, app_data_dir FROM conversation_summaries WHERE conversation_id IN (${placeholders})`).all(...valid)
          for (const row of rows) appDirById.set(row.conversation_id, row.app_data_dir || 'antigravity-cli')
        } finally {
          db.close()
        }
      } catch { /* fallback to cli */ }

      const cliIds = valid.filter((id) => (appDirById.get(id) ?? 'antigravity-cli') === 'antigravity-cli')
      const externalIds = valid.filter((id) => (appDirById.get(id) ?? 'antigravity-cli') !== 'antigravity-cli')

      if (cliIds.length) {
        await runCommand(executable, ['conversations', 'clean', '--yes', ...cliIds], {
          timeout: 30_000,
          maxBuffer: 4 * 1024 * 1024,
          env: { ...process.env, PATH: `${join(homedir(), '.local', 'bin')}:${process.env.PATH ?? ''}` },
        })
        await Promise.all(cliIds.map((id) => rm(join(root, 'brain', id), { recursive: true, force: true }).catch(() => {})))
      }

      if (externalIds.length) {
        const parentDir = dirname(root)
        for (const id of externalIds) {
          const appDir = appDirById.get(id)
          if (!appDir || !/^[A-Za-z0-9._-]+$/.test(appDir)) continue
          const extRoot = join(parentDir, appDir)
          await Promise.all([
            rm(join(extRoot, 'conversations', `${id}.pb`), { force: true }).catch(() => {}),
            rm(join(extRoot, 'conversations', `${id}.db`), { force: true }).catch(() => {}),
            rm(join(extRoot, 'conversations', `${id}.db-shm`), { force: true }).catch(() => {}),
            rm(join(extRoot, 'conversations', `${id}.db-wal`), { force: true }).catch(() => {}),
            rm(join(extRoot, 'brain', id), { recursive: true, force: true }).catch(() => {}),
          ])
        }
        const rwDb = new DatabaseSync(dbPath)
        try {
          const placeholders = externalIds.map(() => '?').join(',')
          rwDb.prepare(`DELETE FROM conversation_summaries WHERE conversation_id IN (${placeholders})`).run(...externalIds)
          rwDb.prepare(`DELETE FROM conversation_parents WHERE conversation_id IN (${placeholders})`).run(...externalIds)
          try {
            rwDb.prepare(`DELETE FROM conversations_fts WHERE conversation_id IN (${placeholders})`).run(...externalIds)
          } catch { /* FTS delete may fail on older schema */ }
        } finally {
          rwDb.close()
        }
      }

      onChange?.()
    },
    async deleteSession(sessionId) {
      await this.deleteSessions([sessionId])
    },
    close() {
      closed = true
      clearTimeout(debounceTimer)
      watcher?.close?.()
    },
  }
}
