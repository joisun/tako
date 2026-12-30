import { fork } from 'node:child_process'
import { createHash } from 'node:crypto'
import { join } from 'node:path'

import { sessionBrowserError } from '../../../session-reference.mjs'

const INITIAL_BATCH_SIZE = 16
const BATCH_SIZE = 100
const IDLE_TIMEOUT_MS = 15_000
const WORKER = new URL('./file-search-worker.mjs', import.meta.url)

function cursorScope({ query, workspace, branch, archived }) {
  return createHash('sha256').update(JSON.stringify([query, workspace, branch, archived])).digest('hex')
}

function readCursor(cursor, filters) {
  if (!cursor) return null
  try {
    if (!cursor.startsWith('files:')) throw new Error('invalid prefix')
    const value = JSON.parse(Buffer.from(cursor.slice(6), 'base64url').toString('utf8'))
    if (value.scope !== cursorScope(filters) || typeof value.next !== 'string' || !value.next) throw new Error('invalid cursor')
    return value.next
  } catch { throw sessionBrowserError('SESSION_BROWSER_INPUT_INVALID', 'Invalid file search cursor') }
}

// A search can span many pages. Reuse one idle process without sharing an
// active process between searches: cancelling a request kills its whole group.
export function createFileSearch() {
  let idle
  let expiry
  function close() {
    clearTimeout(expiry)
    if (idle?.connected) idle.disconnect()
    idle = null
  }

  async function scanPage(input, signal) {
    const child = idle?.connected ? idle : fork(WORKER, { execArgv: [], detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
    clearTimeout(expiry)
    idle = null
    const { promise, resolve, reject } = Promise.withResolvers()
    const failed = () => reject(sessionBrowserError('SESSION_BROWSER_SEARCH_FAILED', '会话文件搜索失败，请稍后重试。', 503))
    const abort = () => {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
      try { process.kill(-child.pid, 'SIGKILL') } catch (error) {
        if (error.code !== 'ESRCH') failed()
      }
    }
    child.once('error', failed)
    child.once('close', failed)
    child.once('message', resolve)
    signal?.addEventListener('abort', abort, { once: true })
    try {
      child.send(input)
      const result = await promise
      close()
      idle = child
      expiry = setTimeout(close, IDLE_TIMEOUT_MS)
      expiry.unref()
      return result
    } finally {
      signal?.removeEventListener('abort', abort)
      child.off('message', resolve)
      child.off('close', failed)
      child.off('error', failed)
      signal?.throwIfAborted()
    }
  }

  return { search: (filters, options) => searchCodexFiles(filters, options, scanPage), close }
}

async function searchCodexFiles(filters, { dataRoot, load, session, signal }, scanPage) {
  const cursor = readCursor(filters.cursor, filters)
  const root = join(dataRoot, filters.archived ? 'archived_sessions' : 'sessions')
  signal?.throwIfAborted()
  // Never inspect more threads than we can return, even when every file matches.
  const limit = Math.min(filters.limit, cursor ? BATCH_SIZE : INITIAL_BATCH_SIZE)
  const page = await load({
    cursor, limit, archived: filters.archived, sortKey: 'recency_at', sortDirection: 'desc',
    useStateDbOnly: true, ...(filters.workspace ? { cwd: filters.workspace } : {}),
  })
  signal?.throwIfAborted()
  if (page.cursor !== null && page.cursor === cursor) throw sessionBrowserError('SESSION_BROWSER_READ_FAILED', 'Codex returned a repeated cursor', 502)
  const candidates = []
  for (const row of page.data) {
    const metadata = session(row)
    if (filters.branch && metadata.branch !== filters.branch) continue
    if (filters.workspace && metadata.workspace !== filters.workspace) continue
    if (typeof row.path !== 'string' || !/\.jsonl(?:\.zst)?$/.test(row.path)) return null
    candidates.push({ path: row.path, metadata })
  }

  const result = await scanPage({
    root, paths: candidates.map(row => row.path), query: filters.query,
    checkHistory: !cursor && page.cursor !== null,
  }, signal)
  if (result === null) return null
  const sessions = result.matches.map(({ index, snippet }) => ({ ...candidates[index].metadata, snippet }))
  const next = page.cursor === null ? null : 'files:' + Buffer.from(JSON.stringify({ scope: cursorScope(filters), next: page.cursor })).toString('base64url')
  return { sessions, next_cursor: next, scanned_count: result.scanned, search_scope: 'messages' }
}
