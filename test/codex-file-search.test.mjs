import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { zstdCompressSync } from 'node:zlib'

import { createFileSearch } from '../server/src/runtime/adapters/codex-sessions/file-search.mjs'

const requiresRg = { skip: spawnSync('rg', ['--version']).error?.code === 'ENOENT' && 'ripgrep is not installed' }
const requiresZstd = { skip: requiresRg.skip || (spawnSync('zstd', ['--version']).error?.code === 'ENOENT' && 'zstd is not installed') }
const filters = { query: 'claude 配置', workspace: '', branch: '', archived: false, cursor: null, limit: 30 }
const event = message => ({ type: 'event_msg', payload: { type: 'agent_message', message } })
const ids = page => page.sessions.map(row => row.session_id)

async function fixture(t) {
  const root = await mkdtemp('/tmp/tako-file-search-')
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'sessions'))
  await mkdir(join(root, 'archived_sessions'))
  const rows = []
  async function add(id, records = [event(filters.query)], { compressed = false, archived = false, workspace = '/project', branch = 'main' } = {}) {
    const path = join(root, archived ? 'archived_sessions' : 'sessions', id + '.jsonl')
    const source = records.map(value => JSON.stringify(value)).join('\n') + '\n'
    if (compressed) await writeFile(path + '.zst', zstdCompressSync(source))
    else await writeFile(path, source)
    const row = { id, path, workspace, branch, archived, last_active_at: new Date(Date.UTC(2026, 0, 1) - rows.length * 1000).toISOString() }
    rows.push(row)
    return row
  }
  const load = t.mock.fn(async ({ cursor, limit, archived, useStateDbOnly }) => {
    assert.equal(useStateDbOnly, true)
    const list = rows.filter(row => row.archived === archived)
    const offset = cursor === null ? 0 : Number(cursor.slice('native:'.length))
    const end = offset + Math.min(limit, 16)
    return { data: list.slice(offset, end), cursor: end < list.length ? 'native:' + end : null }
  })
  const session = row => ({ session_id: row.id, workspace: row.workspace, branch: row.branch, last_active_at: row.last_active_at })
  const scanner = createFileSearch()
  t.after(scanner.close)
  const search = options => scanner.search({ ...filters, ...options }, { dataRoot: root, load, session })
  return { add, search, load }
}

test('first search batch stops before older metadata and an empty batch advances to the next native page', requiresZstd, async t => {
  const { add, search, load } = await fixture(t)
  for (let i = 0; i < 16; i++) await add('recent-' + i, [event('no match')])
  await add('older')
  const first = await search()
  assert.deepEqual(first.sessions, [])
  assert.equal(first.scanned_count, 16)
  assert.equal(load.mock.callCount(), 1)
  assert.ok(first.next_cursor)
  const second = await search({ cursor: first.next_cursor })
  assert.deepEqual(ids(second), ['older'])
  assert.equal(second.next_cursor, null)
  assert.equal(load.mock.calls[1].arguments[0].cursor, 'native:16')
})

test('a limit inside a metadata page preserves the remaining hits and binds the cursor to the search filters', requiresZstd, async t => {
  const { add, search } = await fixture(t)
  for (const id of ['newest', 'second', 'third', 'fourth', 'oldest']) await add(id)
  const first = await search({ limit: 2 })
  assert.deepEqual(ids(first), ['newest', 'second'])
  assert.ok(first.next_cursor)
  for (const changed of [{ query: 'other' }, { workspace: '/other' }, { branch: 'other' }, { archived: true }]) {
    await assert.rejects(search({ cursor: first.next_cursor, ...changed }), { code: 'SESSION_BROWSER_INPUT_INVALID' })
  }
  const second = await search({ limit: 2, cursor: first.next_cursor })
  assert.deepEqual(ids(second), ['third', 'fourth'])
  assert.ok(second.next_cursor)
  const third = await search({ limit: 2, cursor: second.next_cursor })
  assert.deepEqual(ids(third), ['oldest'])
  assert.equal(third.next_cursor, null)
})

test('original and compressed rollout paths find messages even in later zstd frames', requiresZstd, async t => {
  const { add, search } = await fixture(t)
  await add('plain')
  const original = await add('original-path', [event('no match')], { compressed: true })
  const secondFrame = zstdCompressSync(JSON.stringify(event('原始路径 Claude 配置')) + '\n')
  await writeFile(original.path + '.zst', secondFrame, { flag: 'a' })
  const direct = await add('compressed-path', [event('直接路径 claude 配置')], { compressed: true })
  direct.path += '.zst'
  const page = await search()
  assert.equal(page.search_scope, 'messages')
  assert.deepEqual(ids(page), ['plain', 'original-path', 'compressed-path'])
  assert.deepEqual(page.sessions.map(row => row.snippet), ['claude 配置', '原始路径 Claude 配置', '直接路径 claude 配置'])
})

test('corrupt compressed history reports a search failure instead of an empty result', requiresZstd, async t => {
  const { add, search } = await fixture(t)
  const broken = await add('broken', undefined, { compressed: true })
  await writeFile(broken.path + '.zst', 'not a zstd stream')
  await assert.rejects(search(), { code: 'SESSION_BROWSER_SEARCH_FAILED' })
})

test('literal candidates still require a visible message and only the first visible hit is shown', requiresRg, async t => {
  const { add, search } = await fixture(t)
  const hidden = [
    { type: 'response_item', payload: { type: 'function_call_output', output: filters.query } },
    { type: 'response_item', payload: { type: 'reasoning', text: filters.query } },
  ]
  const user = { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '移除 CLAUDE 配置' }] } }
  await add('hidden', hidden)
  await add('mixed', [...hidden, user, event('second claude 配置')])
  await add('wrong-spacing', [event('claude配置')])
  const page = await search()
  assert.deepEqual(ids(page), ['mixed'])
  assert.equal(page.sessions[0].snippet, '移除 CLAUDE 配置')
})

test('quotes, backslashes and regex characters stay literal in the candidate filter and snippet', requiresRg, async t => {
  const { add, search } = await fixture(t)
  const query = '配置 "C:\\a+b[0]"'
  await add('quoted', [event(query)])
  await add('regex-match', [event('配置 "C:\\aab0"')])
  const page = await search({ query })
  assert.deepEqual(ids(page), ['quoted'])
  assert.equal(page.sessions[0].snippet, query)
})

test('workspace, branch and archive scope exclude other sessions and symlinks escaping the root', requiresRg, async t => {
  const { add, load, search } = await fixture(t)
  await add('allowed')
  await add('other-branch', undefined, { branch: 'other' })
  await add('other-workspace', undefined, { workspace: '/other' })
  const archived = await add('archived', undefined, { archived: true })
  const escaped = await add('escaped')
  await rm(escaped.path)
  await symlink(archived.path, escaped.path)
  const scope = { workspace: '/project', branch: 'main' }
  assert.deepEqual(ids(await search(scope)), ['allowed'])
  assert.equal(load.mock.calls[0].arguments[0].cwd, scope.workspace)
  assert.deepEqual(ids(await search({ ...scope, archived: true })), ['archived'])
})

test('a compressed sibling must also resolve inside the active history directory', requiresZstd, async t => {
  const { add, search } = await fixture(t)
  await add('allowed')
  const compressed = await add('outside', undefined, { compressed: true, archived: true })
  const indirect = await add('escaped-compressed')
  await rm(indirect.path)
  await symlink(compressed.path + '.zst', indirect.path + '.zst')
  assert.deepEqual(ids(await search()), ['allowed'])
})
