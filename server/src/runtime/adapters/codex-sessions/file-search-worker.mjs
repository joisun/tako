import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { accessSync, constants, realpathSync, statSync } from 'node:fs'
import { delimiter, isAbsolute, join, relative, sep } from 'node:path'

import { createRuntimeEnvironment } from '../../runtime-environment.mjs'

const MAX_ROW_BYTES = 16 * 1024
const MAX_ARGUMENT_BYTES = 48 * 1024
const SEARCH_THREADS = 4

function messageSearchPattern(query) {
  const literal = JSON.stringify(query).slice(1, -1).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const char = '(?:[^"\\\\]|\\\\(?:["\\\\/bfnrt]|u[0-9a-fA-F]{4}))'
  // Match Codex's envelope before inspecting payload text, so tool/image records fail early.
  const prefix = '^\\s*\\{\\s*(?:"timestamp"\\s*:\\s*"[^"]*"\\s*,\\s*)?(?:"ordinal"\\s*:\\s*\\d+\\s*,\\s*)?"type"\\s*:\\s*"(?<entry>response_item|event_msg)"\\s*,\\s*"payload"\\s*:\\s*\\{\\s*"type"\\s*:\\s*"(?<kind>message|user_message|agent_message)"'
  const field = '(?:.*?"role"\\s*:\\s*"(?<role>user|assistant)".*?"text"|.*?"message")\\s*:\\s*"'
  return prefix + field + char + '*?(?<excerpt>' + char + '{0,80}' + literal + char + '{0,160})' + char + '*"'
}

function executable(directories, name) {
  for (const dir of directories) {
    const path = join(dir, name)
    try { accessSync(path, constants.X_OK); return path } catch {}
  }
  return null
}

function rolloutPath(root, path) {
  // The state database can still point to foo.jsonl after Codex compressed it.
  for (const candidate of path.endsWith('.zst') ? [path] : [path, path + '.zst']) {
    try {
      const file = realpathSync.native(candidate)
      const inside = relative(root, file)
      if (isAbsolute(inside) || inside === '..' || inside.startsWith('..' + sep)) return null
      return statSync(file).isFile() ? file : null
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
  return null
}

// Both stages emit filename NUL value LF. A filename may itself contain LF.
async function records(rg, args, files, consume) {
  const child = spawn(rg, [...args, '--', ...files], { stdio: ['ignore', 'pipe', 'ignore'] })
  const exited = once(child, 'close')
  let pending = Buffer.alloc(0)
  for await (const chunk of child.stdout) {
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk
    while (pending.length) {
      const split = pending.indexOf(0)
      const end = split < 0 ? -1 : pending.indexOf(10, split + 1)
      if ((end < 0 ? pending.length : end) > MAX_ROW_BYTES) throw new Error('Oversized search record')
      if (end < 0) break
      consume(pending.toString('utf8', 0, split), pending.toString('utf8', split + 1, end))
      pending = pending.subarray(end + 1)
    }
  }
  const [code] = await exited
  if (pending.length || (code !== 0 && code !== 1)) throw new Error('Incomplete ripgrep search')
}

async function scan(rg, files, query, matches) {
  const args = ['--no-config', '--threads', String(SEARCH_THREADS), '--ignore-case', '--with-filename', '--no-heading', '--null']
  // Stopping at the first match can break zstd's output pipe and make rg exit with code 2.
  if (files.some(file => file.endsWith('.zst'))) args.push('--search-zip')
  else args.push('--max-count', '1')
  const candidates = new Set()
  const literal = JSON.stringify(query).slice(1, -1)
  await records(rg, [...args, '--count', '--fixed-strings', '-e', literal], files, file => candidates.add(file))
  const selected = files.filter(file => candidates.has(file))
  if (!selected.length) return
  const verify = [...args, '--only-matching', '--no-line-number', '--regexp', messageSearchPattern(query),
    '--replace', '$entry\t$kind\t$role\t$excerpt']
  await records(rg, verify, selected, (file, value) => {
    if (matches.has(file)) return
    const [entry, kind, role, excerpt] = value.split('\t')
    const visible = entry === 'response_item' && kind === 'message' && ['user', 'assistant'].includes(role)
      || entry === 'event_msg' && ['user_message', 'agent_message'].includes(kind)
    if (!visible) return
    const snippet = JSON.parse('"' + excerpt + '"')
    if (snippet.toLocaleLowerCase().includes(query.toLocaleLowerCase())) matches.set(file, snippet)
  })
}

const directories = createRuntimeEnvironment().searchDirectories()
const rg = executable(directories, 'rg')
const zstd = executable(directories, 'zstd')
process.env.PATH = directories.join(delimiter)

async function search({ root, paths, query, checkHistory }) {
  // Missing zstd makes rg silently search compressed bytes. Decide before
  // returning a file cursor, since a native search cannot resume that cursor.
  if (!rg || (checkHistory && !zstd)) return null
  let directory
  try { directory = realpathSync.native(root) }
  catch (error) { if (error.code === 'ENOENT') return null; throw error }
  const files = paths.map(path => rolloutPath(directory, path))
  if (!zstd && files.some(file => file?.endsWith('.zst'))) return null
  const matches = new Map()
  let batch = [], bytes = 0
  for (const file of files) {
    if (!file) continue
    const size = Buffer.byteLength(file) + 1
    if (bytes + size > MAX_ARGUMENT_BYTES) {
      await scan(rg, batch, query, matches)
      batch = []
      bytes = 0
    }
    batch.push(file)
    bytes += size
  }
  if (batch.length) await scan(rg, batch, query, matches)
  return {
    scanned: files.filter(Boolean).length,
    matches: files.flatMap((file, index) => matches.has(file) ? [{ index, snippet: matches.get(file) }] : []),
  }
}

process.on('message', input => {
  // The parent treats a closed channel as a failed page and discards this worker.
  search(input).then(result => process.send(result), () => process.exit(1))
})
