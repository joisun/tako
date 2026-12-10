import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

import { messageError, unavailable } from '../common.mjs'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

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
      if (isAbsolute(uri)) return uri
    }
  } catch { /* ignore invalid JSON */ }
  return null
}

export function createAntigravityMessageProvider({
  dataRoot = process.env.AGY_HOME ?? join(homedir(), '.gemini', 'antigravity-cli'),
  terminal = null,
} = {}) {
  const root = resolve(dataRoot)
  const dbPath = join(root, 'conversation_summaries.db')
  const storeId = createHash('sha256').update(root).digest('hex').slice(0, 20)
  let closed = false

  function requireQueue(operation) {
    if (closed) throw unavailable('Antigravity 消息 provider 已关闭')
    if (operation !== 'queue') throw messageError('SESSION_MESSAGE_UNSUPPORTED', 'Antigravity 仅支持向已有终端会话排队发送消息')
  }

  const transports = terminal ? [{
    id: terminal.id,
    operations: ['queue'],
    async prepare(context, operation) { requireQueue(operation); await terminal.prepare(context, operation) },
    async execute(operation, context) { requireQueue(operation); return terminal.execute(operation, context) },
  }] : []

  async function metadata(session) {
    if (!UUID_RE.test(session.session_id)) {
      throw messageError('SESSION_MESSAGE_REFERENCE_INVALID', 'Antigravity Session ID 必须为 UUID')
    }
    let db
    try {
      db = new DatabaseSync(dbPath, { readOnly: true })
    } catch {
      throw messageError('SESSION_MESSAGE_REFERENCE_INVALID', 'Antigravity 会话数据库不可用')
    }
    try {
      const row = db.prepare('SELECT workspace_uris FROM conversation_summaries WHERE conversation_id = ?').get(session.session_id)
      const workspace = parseWorkspace(row?.workspace_uris)
      if (!workspace) {
        throw messageError('SESSION_MESSAGE_REFERENCE_INVALID', '在指定 Antigravity 数据源中找不到有效工作区')
      }
      return { workspace, path: dbPath }
    } finally {
      db.close()
    }
  }

  return {
    id: 'antigravity',
    dataRoot: root,
    storeId,
    transports,
    resolve: metadata,
    async capabilities() { return terminal && !closed ? [{ operation: 'queue', priority: [terminal.id] }] : [] },
    async describe(session) {
      const target = await metadata(session)
      return { workspace: target.workspace, active_turn_id: null, owned_connection: false, operations: await this.capabilities() }
    },
    async reconcile() { return null },
    async close() { closed = true },
  }
}
