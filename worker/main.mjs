// Pod Control worker. Runs in Orca's separate Node process (trusted-worker).
// Finds every Git repository inside the focused workspace folder (like VS Code's
// multi-repo Source Control) and runs `git` with fixed argument lists via spawn,
// never a shell. The panel only names an action, a repository from the last scan,
// repository-relative paths and names that are checked against git itself.
import { spawn } from 'node:child_process'
import { showDiffTab } from './orca-cli.mjs'
import { connectWorkspaces } from './paired.mjs'
import { access, appendFile, constants, lstat, mkdir, open, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import { registerCommitTools } from './commit-tools.mjs'
import { createRepositoryLog } from './history.mjs'
import { excludeLiteralConflictBlocks, parseConflictBlocks, replaceConflictBlock } from './conflicts.mjs'
import { selectHunkLines } from './selected-hunk.mjs'
import { IMAGE_CHUNK, imagePlan, imageSides, readImageBlob } from './image-preview.mjs'

const SKIP_DIRS = new Set([
  'node_modules', 'vendor', 'dist', 'build', 'out', 'target', 'Pods', 'venv',
  '__pycache__', 'bower_components', 'DerivedData'
])
const MAX_REPOS = 50
const MAX_DIFF = 200_000
const MAX_PREVIEW_SIZE = 12 * 1024 * 1024
const MAX_PREVIEW_CACHE = 64 * 1024 * 1024
const PREPARED_PREVIEW_TTL = 1_500
const CONTEXT_PAGE = 128
const MAX_OUTPUT = 300
const STATUS_METADATA_TTL = 30_000
const NET = 120_000
const CLONE = 600_000
const SEP = '\u001f' // field separator in our --format strings
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/ // remote names and clone folders

function fail(code, message) {
  return Object.assign(new Error(message), { code })
}
const exists = (p) => access(p).then(() => true, () => false)

export function git(cwd, args, { timeoutMs = 30_000, input, maxOutput = MAX_DIFF * 2, onStdout, binary = false } = {}) {
  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0', // fail instead of hanging on a credential prompt nobody can see
    GIT_EDITOR: 'true', // never open an editor (rebase --continue, merge)
    GIT_SEQUENCE_EDITOR: 'true',
    GIT_MERGE_AUTOEDIT: 'no',
    GIT_OPTIONAL_LOCKS: '0',
    LC_ALL: 'C'
  }
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn('git', args, { cwd, env, windowsHide: true })
    } catch (error) {
      reject(error)
      return
    }
    child.stdin.on('error', () => {}) // git may exit before reading it all
    child.stdin.end(input)
    let stdout = ''
    const chunks = []
    let size = 0
    let stderr = ''
    let satisfied = false
    const timer = setTimeout(() => child.kill(), timeoutMs)
    if (!binary) child.stdout.setEncoding('utf8')
    child.stdout.on('data', (c) => {
      if (satisfied) return
      if (onStdout?.(c) === false) {
        satisfied = true
        child.kill()
        return
      }
      if (binary && size < maxOutput) {
        const chunk = c.subarray(0, maxOutput - size)
        chunks.push(chunk)
        size += chunk.length
      } else if (!binary && stdout.length < maxOutput) stdout += c.slice(0, maxOutput - stdout.length)
    })
    child.stderr.on('data', (c) => { if (stderr.length < 100_000) stderr += c })
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error.code === 'ENOENT' ? fail('unavailable', 'git is not installed or not on PATH.') : error)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code: satisfied ? 0 : code, stdout: binary ? Buffer.concat(chunks, size) : stdout, stderr })
    })
  })
}

// Parse `git status --porcelain=v2 --branch -z`.
export function parseStatus(out, { includeIndex = false } = {}) {
  const r = { branch: null, detached: false, oid: null, upstream: null, ahead: 0, behind: 0, staged: [], changes: [], conflicts: [] }
  const recs = out.split('\0')
  for (let i = 0; i < recs.length; i++) {
    const rec = recs[i]
    if (!rec) continue
    if (rec.startsWith('# ')) {
      const [, key, ...rest] = rec.split(' ')
      const val = rest.join(' ')
      if (key === 'branch.oid') r.oid = val === '(initial)' ? null : val.slice(0, 7)
      else if (key === 'branch.head') {
        r.detached = val === '(detached)'
        r.branch = r.detached ? null : val
      } else if (key === 'branch.upstream') r.upstream = val
      else if (key === 'branch.ab') {
        const m = val.match(/^\+(\d+) -(\d+)$/)
        if (m) [r.ahead, r.behind] = [Number(m[1]), Number(m[2])]
      }
      continue
    }
    const type = rec[0]
    if (type === '?') {
      r.changes.push({ path: rec.slice(2), status: 'U', untracked: true })
      continue
    }
    if (type !== '1' && type !== '2' && type !== 'u') continue
    const parts = rec.split(' ')
    const xy = parts[1]
    const p = parts.slice(type === '1' ? 8 : type === '2' ? 9 : 10).join(' ')
    const orig = type === '2' ? recs[++i] : undefined
    if (type === 'u') {
      const conflictOids = includeIndex
        ? parts.slice(7, 10).filter((_, index) => /^100(?:644|755)$/.test(parts[3 + index]))
        : undefined
      r.conflicts.push({ path: p, status: '!', ...(conflictOids ? { conflictOids } : {}) })
      continue
    }
    const extra = includeIndex ? {
      head: { mode: parts[3], oid: parts[6] },
      index: { mode: parts[4], oid: parts[7] },
      modes: parts.slice(3, 6)
    } : {}
    if (xy[0] !== '.') r.staged.push({
      path: p, status: xy[0], ...(orig ? { orig } : {}),
      ...extra
    })
    if (xy[1] !== '.') r.changes.push({ path: p, status: xy[1], ...extra })
  }
  return r
}

// The final object ID participates in the revision without sending every ID to the panel.
export function parseRefs(out) {
  const local = []
  const remote = []
  for (const line of out.split('\n')) {
    if (!line) continue
    const [head, ref, upstream, track] = line.split(SEP)
    if (ref.startsWith('refs/heads/')) {
      local.push({ name: ref.slice(11), current: head === '*', upstream: upstream || null, gone: track === '[gone]' })
    } else if (ref.startsWith('refs/remotes/') && !ref.endsWith('/HEAD')) {
      remote.push({ name: ref.slice(13) })
    }
  }
  return { local, remote, revision: createHash('sha256').update(out).digest('hex') }
}

// `git stash list --format=%gdSEP%s`
export function parseStashes(out) {
  return out.split('\n').filter(Boolean).map((line) => {
    const [ref, message] = line.split(SEP)
    return { index: Number(ref.match(/\{(\d+)\}/)?.[1] ?? 0), message }
  })
}

// `git log --format=%hSEP%sSEP%anSEP%arSEP%D`
export function parseLog(out) {
  return out.split('\n').filter(Boolean).map((line) => {
    const [hash, subject, author, when, refs] = line.split(SEP)
    return { hash, subject, author, when, refs: refs || '' }
  })
}

// `--name-status -z`: status, path (renames and copies: status, old path, new path).
export function parseNameStatus(out) {
  const t = out.split('\0')
  const files = []
  for (let i = 0; i + 1 < t.length && t[i]; ) {
    const status = t[i][0]
    if (status === 'R' || status === 'C') { files.push({ status, orig: t[i + 1], path: t[i + 2] }); i += 3 }
    else { files.push({ status, path: t[i + 1] }); i += 2 }
  }
  return files
}

function parseFileLog(out) {
  const fields = out.split('\0')
  const commits = []
  for (let i = 0; i < fields.length;) {
    const [commit] = parseLog(fields[i++])
    if (!commit) continue
    while (/^\n?[A-Z][0-9]*$/.test(fields[i])) {
      const status = fields[i++].trim()[0]
      if (status === 'R' || status === 'C') commit.orig = fields[i++]
      commit.path = fields[i++]
    }
    if (commit.path) commits.push(commit)
  }
  return commits
}

// `git blame --line-porcelain`: one entry per line with its commit, author, time and summary.
export function parseBlame(out) {
  const lines = []
  const rows = out.split('\n')
  let cur = null
  for (const row of rows) {
    if (cur === null) {
      const m = /^([0-9a-f]{40,64}) \d+ \d+/.exec(row)
      if (m) cur = { hash: m[1] }
    } else if (row.startsWith('\t')) {
      lines.push({ hash: cur.hash, author: cur.author ?? '', time: Number(cur['author-time'] ?? 0), summary: cur.summary ?? '', text: row.slice(1) })
      cur = null
    } else {
      const sp = row.indexOf(' ')
      if (sp > 0) cur[row.slice(0, sp)] = row.slice(sp + 1)
    }
  }
  return lines
}

// A clone URL or path git may fetch from: no options, no whitespace, no
// command-running transports.
// Splits `git diff` output for one file into its header and hunks, each hunk ending in a newline.
export function splitHunks(diff) {
  const lines = diff.split('\n')
  const start = lines.findIndex((l) => l.startsWith('@@'))
  if (start < 0) return { header: '', hunks: [] }
  const hunks = []
  for (const l of lines.slice(start)) {
    if (l.startsWith('@@')) hunks.push([l])
    else hunks[hunks.length - 1].push(l)
  }
  for (const h of hunks) while (h.length > 1 && h[h.length - 1] === '') h.pop()
  return { header: lines.slice(0, start).join('\n') + '\n', hunks: hunks.map((h) => h.join('\n') + '\n') }
}

export function checkUrl(url) {
  if (typeof url !== 'string') return false
  return url.length > 0 && url.length <= 2000 && !url.startsWith('-') && !/[\s\0]/.test(url) && !/^(ext|fd)::/i.test(url)
}

// "git@github.com:org/repo.git" -> "repo"
export function cloneDirName(url) {
  const last = url.replace(/[/\\]+$/, '').split(/[/\\:]/).pop() || ''
  return last.replace(/\.git$/, '')
}

// Every repository at or under `root` (max `maxDepth` levels down), plus the one
// `root` itself sits in. Symlinked and hidden folders are not followed.
export async function findRepos(root, maxDepth) {
  const found = []
  const top = await git(root, ['rev-parse', '--show-toplevel']).catch(() => null)
  if (top && top.code === 0) found.push(await realpath(top.stdout.trim()).catch(() => top.stdout.trim()))
  async function walk(dir, depth) {
    if (found.length >= MAX_REPOS) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    if (entries.some((e) => e.name === '.git') && !found.includes(dir)) found.push(dir)
    if (depth >= maxDepth) return
    for (const e of entries) {
      if (e.isDirectory() && !e.name.startsWith('.') && !SKIP_DIRS.has(e.name)) await walk(path.join(dir, e.name), depth + 1)
    }
  }
  await walk(root, 0)
  return found
}

// A repository-relative path that stays inside the repository.
export function safeRelPath(repo, p) {
  if (typeof p !== 'string' || !p || p.length > 4096 || p.includes('\0') || path.isAbsolute(p)) return false
  if ((process.platform === 'win32' && p.includes(':')) ||
    p.split(process.platform === 'win32' ? /[\\/]/ : '/').includes('..')) return false
  const abs = path.resolve(repo, p)
  return abs.startsWith(repo + path.sep)
}

const fileKey = ({ dev, ino, mode, size, mtimeNs, ctimeNs, nlink }) => [dev, ino, mode, size, mtimeNs, ctimeNs, nlink].join(':')

async function existingPath(lookup) {
  try {
    return await lookup
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null
    throw error
  }
}

async function checkDiffPath(repo, file) {
  for (let absolute = path.join(repo, file); ; absolute = path.dirname(absolute)) {
    const canonical = await existingPath(realpath(absolute))
    if (canonical && path.relative(absolute, canonical) === '') return
    if (canonical || absolute === repo || (await existingPath(lstat(absolute)))?.isSymbolicLink()) {
      throw fail('unavailable', 'The working-tree diff path is unavailable or uses a symbolic link.')
    }
  }
}

async function workingFile(repo, file) {
  const absolute = path.join(repo, file)
  const info = await lstat(absolute, { bigint: true }).catch(() => null)
  if (!info?.isFile()) return null
  const canonical = await realpath(absolute).catch(() => null)
  if (!canonical || path.relative(absolute, canonical) !== '') return null
  return { absolute, info, key: fileKey(info) }
}

async function readWorkingBytes({ absolute, key }, start, length) {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
  const handle = await open(absolute, flags).catch(() => null)
  if (!handle) return null
  try {
    const canonical = await realpath(absolute).catch(() => null)
    if (!canonical || path.relative(absolute, canonical) !== '' ||
      fileKey(await handle.stat({ bigint: true })) !== key) return null
    const buffer = Buffer.alloc(length)
    let offset = 0
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, start + offset)
      if (bytesRead === 0) return null
      offset += bytesRead
    }
    if (fileKey(await handle.stat({ bigint: true })) !== key) return null
    return buffer
  } catch {
    return null
  } finally {
    await handle.close()
  }
}

async function readWorkingFile(file) {
  const bytes = await readWorkingBytes(file, 0, Number(file.info.size))
  try {
    return bytes ? new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) : null
  } catch {
    return null
  }
}

function indexLines(text) {
  if (text == null || text.includes('\0')) return null
  const offsets = [0]
  let lineCount = 0
  let start = 0
  for (let end = text.indexOf('\n', start); end !== -1; end = text.indexOf('\n', start)) {
    start = end + 1
    lineCount++
    if (lineCount % CONTEXT_PAGE === 0) offsets.push(start)
  }
  if (start < text.length) lineCount++
  return { text, offsets, lineCount }
}

function contextLines({ text, offsets, lineCount }, start, count) {
  if (start > lineCount) return []
  const page = Math.floor((start - 1) / CONTEXT_PAGE)
  let offset = offsets[page]
  const lines = []
  for (let line = page * CONTEXT_PAGE + 1; line <= lineCount && line < start + count; line++) {
    const end = text.indexOf('\n', offset)
    if (line >= start) lines.push(end === -1 ? text.slice(offset) : text.slice(offset, text[end - 1] === '\r' ? end - 1 : end))
    offset = end + 1
  }
  return lines
}

const isLowSurrogate = (text, offset) => {
  const code = text.charCodeAt(offset)
  return code >= 0xdc00 && code <= 0xdfff
}

function patchPage(text, offset) {
  const end = offset + MAX_DIFF
  return text.slice(offset, isLowSurrogate(text, end) ? end - 1 : end)
}

export default function activate(orca, showDiff = showDiffTab, runCli) {
  return connectWorkspaces(orca, api => registerScm(api, showDiff, new Set()), runCli)
}

export function registerScm(orca, showDiff, busy, session) {
  let knownRepos = new Set()
  let root = null
  let workspaceId = null // ...and its Orca id, for editor.open
  let discovery
  let statusRequest = 0
  const metadata = new Map()
  const commitFileLists = new Map()
  const previews = new Map()
  const previewCache = new Map()
  let previewCacheBytes = 0
  const reverts = new Map()
  let revertBytes = 0
  const output = [] // every command we ran, for "Show Git Output"

  function record(cwd, args, r) {
    output.push({ at: Date.now(), repo: cwd, cmd: `git ${args.join(' ')}`, code: r.code, text: (r.stdout + r.stderr).trim().slice(-4000) })
    if (output.length > MAX_OUTPUT) output.splice(0, output.length - MAX_OUTPUT)
  }

  async function readSettings() {
    try {
      const { settings } = await orca.host.call('settings.get', {})
      return settings ?? {}
    } catch {
      return {}
    }
  }

  async function operationPaths(repo) {
    const r = await git(repo, ['rev-parse', '--git-path', 'MERGE_HEAD', '--git-path', 'rebase-merge', '--git-path', 'rebase-apply',
      '--git-path', 'CHERRY_PICK_HEAD', '--git-path', 'REVERT_HEAD'])
    return r.code === 0 ? r.stdout.trim().split('\n').map(p => path.resolve(repo, p)) : []
  }

  async function repoState(paths) {
    const [merge, rebaseMerge, rebaseApply, pick, revert] = await Promise.all(paths.map(exists))
    if (rebaseMerge || rebaseApply) return 'rebase'
    if (pick) return 'cherry-pick'
    if (revert) return 'revert'
    return merge ? 'merge' : null
  }

  async function readMetadata(repo, status) {
    const [refs, stash, remoteList, paths] = await Promise.all([
      git(repo, ['for-each-ref', `--format=%(HEAD)${SEP}%(refname)${SEP}%(upstream:short)${SEP}%(upstream:track)${SEP}%(objectname)`, 'refs/heads', 'refs/remotes'], { maxOutput: MAX_PREVIEW_SIZE }),
      git(repo, ['stash', 'list', `--format=%gd${SEP}%s`]),
      git(repo, ['remote']),
      operationPaths(repo)
    ])
    const remotes = remoteList.code === 0 ? remoteList.stdout.split('\n').filter(Boolean) : []
    let unpublishedCommits = 0
    if (status.branch && status.oid && !status.upstream && remotes.length) {
      const unpublished = await git(repo, ['--no-lazy-fetch', 'rev-list', '--count', 'HEAD', '--not', '--remotes'])
      if (unpublished.code === 0) unpublishedCommits = Number(unpublished.stdout.trim())
    }
    return {
      paths,
      branches: refs.code === 0 ? parseRefs(refs.stdout) : { local: [], remote: [] },
      stashes: stash.code === 0 ? parseStashes(stash.stdout) : [],
      remotes,
      unpublishedCommits
    }
  }

  async function repoStatus(repo, force) {
    const { code, stdout, stderr } = await git(repo, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all'])
    if (code !== 0) return { path: repo, error: stderr.trim() || `git status exited with ${code}` }
    const status = parseStatus(stdout)
    const key = JSON.stringify([status.branch, status.oid, status.upstream, status.ahead, status.behind])
    let cached = metadata.get(repo)
    if (force || cached?.key !== key || cached.until <= Date.now()) {
      cached = { key, until: Date.now() + STATUS_METADATA_TTL, result: readMetadata(repo, status) }
      metadata.set(repo, cached)
    }
    const { paths, ...details } = await cached.result
    return { path: repo, ...status, state: await repoState(paths), ...details }
  }

  async function discoverRepos(dir, depth, force = false) {
    if (!force && discovery?.dir === dir && discovery.depth === depth && discovery.until > Date.now()) {
      const repos = await discovery.result
      const valid = await Promise.all(repos.map(async repo => {
        const canonical = await realpath(repo).catch(() => null)
        return canonical === repo && await exists(path.join(repo, '.git'))
      }))
      if (valid.every(Boolean)) return repos
    }
    discovery = { dir, depth, until: Date.now() + STATUS_METADATA_TTL, result: findRepos(dir, depth) }
    return discovery.result
  }

  function invalidate(repo) {
    if (repo) metadata.delete(repo)
    else discovery = undefined
    orca.panels.post('scm.refresh', repo ? { repo } : {})
  }

  function clear() {
    // Revoke action targets immediately. Discovery and metadata have their own path checks and expiry.
    statusRequest++
    knownRepos.clear()
    root = workspaceId = null
  }

  // Collapsed repositories come back as { path, stale: true } between full checks.
  async function status(workspace, { skip, force = false, refreshRepos = [] }, settings) {
    const request = ++statusRequest
    const { scanDepth = 3, autoFetchMinutes = 0 } = settings ?? await readSettings()
    const depth = Math.max(0, Math.min(8, Number(scanDepth) || 0))
    const dir = await realpath(workspace.path).catch(() => workspace.path)
    const found = await discoverRepos(dir, depth, force === true)
    const skipped = new Set(!force && Array.isArray(skip) ? skip : [])
    const refreshed = new Set(refreshRepos)
    const repos = await Promise.all(found.map(r => skipped.has(r) ? { path: r, stale: true } : repoStatus(r, force === true || refreshed.has(r))))
    if (request === statusRequest) {
      root = dir
      workspaceId = workspace.id ?? null
      knownRepos = new Set(found)
      for (const repo of metadata.keys()) if (!knownRepos.has(repo)) metadata.delete(repo)
      autoFetch(repos, Number(autoFetchMinutes) || 0)
    }
    return { workspace, root: dir, repos, truncated: found.length >= MAX_REPOS }
  }

  // ---------- status bar ----------
  // Branch and change count of the focused folder's repositories. Panel polls keep it fresh; while
  // the panel is closed the worker re-checks every minute with a plain `git status`.
  const summaries = new Map() // repo -> { branch, changes, conflicts, ahead, behind }
  let summaryRoot
  let barKey = ''

  function repoSummary(r) {
    return {
      branch: r.detached ? `${r.oid ?? 'HEAD'} (detached)` : r.branch ?? 'HEAD',
      changes: r.staged.length + r.changes.length + r.conflicts.length,
      conflicts: r.conflicts.length,
      ahead: r.ahead,
      behind: r.behind
    }
  }

  function updateStatusBar({ workspace, root: dir, repos }) {
    summaryRoot = dir
    const found = repos.map(r => r.path)
    for (const r of repos) {
      if (!r.stale) summaries.set(r.path, r.error ? null : r.summary ?? repoSummary(r))
    }
    for (const p of summaries.keys()) if (!found.includes(p)) summaries.delete(p)
    const list = found.map((p) => summaries.get(p)).filter(Boolean)
    const changes = list.reduce((n, s) => n + s.changes, 0)
    const ahead = list.reduce((n, s) => n + s.ahead, 0)
    const behind = list.reduce((n, s) => n + s.behind, 0)
    const sync = ahead || behind ? ` ${behind}↓ ${ahead}↑` : ''
    const text = list.length === 1
      ? `${list[0].branch}${changes ? ` · ${changes}` : ''}${sync}`
      : `${list.length} repos${changes ? ` · ${changes} changes` : ''}${sync}`
    const item = {
      id: 'scm',
      visible: list.length > 0,
      text,
      icon: 'branch',
      tone: list.some((s) => s.conflicts) ? 'warning' : 'neutral',
      tooltip: list.length ? `Pod Control · ${workspace?.name ?? ''}. Click for every repository.` : 'Pod Control — Git for Orca'
    }
    const key = JSON.stringify(item)
    if (key === barKey) return
    barKey = key
    orca.host.call('statusBar.update', item).catch(() => {})
  }

  async function pollStatusBar(workspace, settings) {
    const { scanDepth = 3 } = settings ?? await readSettings()
    const dir = await realpath(workspace.path).catch(() => workspace.path)
    const found = await discoverRepos(dir, Math.max(0, Math.min(8, Number(scanDepth) || 0)))
    const repos = await Promise.all(found.map(async (r) => {
      const { code, stdout } = await git(r, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all'])
      return code === 0 ? { path: r, summary: repoSummary(parseStatus(stdout)) } : { path: r, error: true }
    }))
    return { workspace, root: dir, repos }
  }

  // Clicking the status bar item: one line per repository.
  orca.commands?.register('scm.summary', async () => {
    const rows = [...summaries].filter(([, s]) => s)
    if (!rows.length) return 'No Git repositories in the focused folder.'
    return rows.map(([p, s]) => {
      const paths = summaryRoot?.includes('\\') ? path.win32 : path.posix
      const name = summaryRoot && p.startsWith(summaryRoot + paths.sep) ? p.slice(summaryRoot.length + 1) : paths.basename(p)
      const bits = [s.changes ? `${s.changes} changed` : 'clean', s.conflicts ? `${s.conflicts} conflicts` : '', s.behind || s.ahead ? `${s.behind}↓ ${s.ahead}↑` : ''].filter(Boolean)
      return `${name}  ${s.branch}  ${bits.join(', ')}`
    }).join('\n')
  })

  // Opt-in (setting "autoFetchMinutes"): fetch repositories that have a remote in the background, at
  // most once per interval each, while the panel polls. The next poll shows the new behind counts.
  const lastFetch = new Map()
  function autoFetch(repos, minutes) {
    if (!(minutes > 0)) return
    const due = Date.now() - Math.max(1, Math.min(1440, minutes)) * 60_000
    for (const r of repos) {
      if (r.stale || r.error || !r.remotes?.length || busy.has(r.path) || (lastFetch.get(r.path) ?? 0) > due) continue
      lastFetch.set(r.path, Date.now())
      busy.add(r.path)
      const args = ['fetch', '--all', '--prune', '--quiet']
      git(r.path, args, { timeoutMs: NET })
        .then((res) => record(r.path, args, res), () => {})
        .finally(() => {
          busy.delete(r.path)
          invalidate(r.path)
        })
    }
  }

  function checkRepo(repo) {
    if (typeof repo !== 'string' || !knownRepos.has(repo)) throw fail('invalid_params', 'Unknown repository. Press Refresh.')
  }
  function checkPaths(repo, paths) {
    if (paths == null) return []
    if (!Array.isArray(paths) || paths.length > 5000 || !paths.every((p) => safeRelPath(repo, p))) {
      throw fail('invalid_params', 'Bad file path.')
    }
    return paths
  }
  const plainName = (name) => typeof name === 'string' && name.length > 0 && name.length <= 250 && !name.startsWith('-')
  async function checkNewBranch(repo, name) {
    if (!plainName(name)) throw fail('invalid_params', 'Invalid branch name.')
    if ((await git(repo, ['check-ref-format', '--branch', name])).code !== 0) throw fail('invalid_params', `"${name}" is not a valid branch name.`)
    return name
  }
  async function checkNewTag(repo, name) {
    if (!plainName(name)) throw fail('invalid_params', 'Invalid tag name.')
    if ((await git(repo, ['check-ref-format', `refs/tags/${name}`])).code !== 0) throw fail('invalid_params', `"${name}" is not a valid tag name.`)
    return name
  }
  // An existing ref under refs/<kind>/; returns the kind that matched.
  async function checkRef(repo, name, kinds) {
    if (!plainName(name)) throw fail('invalid_params', 'Invalid name.')
    for (const kind of kinds) {
      if ((await git(repo, ['show-ref', '--verify', '--quiet', `refs/${kind}/${name}`])).code === 0) return kind
    }
    throw fail('invalid_params', `"${name}" doesn't exist. Press Refresh.`)
  }
  // A commit named by its (short) hash; returns the full hash.
  async function checkCommit(repo, hash) {
    if (typeof hash !== 'string' || !/^[0-9a-f]{4,64}$/i.test(hash)) throw fail('invalid_params', 'Invalid commit.')
    const r = await git(repo, ['rev-parse', '--verify', '--quiet', `${hash}^{commit}`])
    const commit = r.stdout.trim()
    if (r.code !== 0 || !commit.startsWith(hash.toLowerCase())) {
      throw fail('invalid_params', `Commit ${hash} doesn't exist. Press Refresh.`)
    }
    return commit
  }
  async function remotesOf(repo) {
    return (await git(repo, ['remote'])).stdout.split('\n').filter(Boolean)
  }
  async function checkRemote(repo, name) {
    if (!(await remotesOf(repo)).includes(name)) throw fail('invalid_params', `There is no remote "${name}".`)
    return name
  }
  // "origin/feature/x" -> ["origin", "feature/x"]
  async function splitRemoteRef(repo, ref) {
    await checkRef(repo, ref, ['remotes'])
    const remote = (await remotesOf(repo)).sort((a, b) => b.length - a.length).find((r) => ref.startsWith(`${r}/`))
    if (!remote) throw fail('invalid_params', `Can't tell which remote "${ref}" belongs to.`)
    return [remote, ref.slice(remote.length + 1)]
  }
  const stashRef = (i = 0) => {
    if (!Number.isInteger(i) || i < 0 || i > 10_000) throw fail('invalid_params', 'Invalid stash.')
    return `stash@{${i}}`
  }
  const message = (m, max = 20_000) => (typeof m === 'string' && m.trim() && m.length <= max ? m : null)

  async function hasUpstream(repo) {
    return (await git(repo, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'])).code === 0
  }
  async function defaultRemote(repo) {
    const remotes = await remotesOf(repo)
    if (!remotes.length) throw fail('action_failed', 'This repository has no remote. Add one under Remote › Add Remote.')
    return remotes.includes('origin') ? 'origin' : remotes[0]
  }

  async function checkSyncTarget(repo, target) {
    if (typeof target?.branch !== 'string' || !target.branch ||
        (target.upstream !== null && (typeof target.upstream !== 'string' || !target.upstream))) {
      throw fail('invalid_params', 'Confirm a branch and upstream before syncing.')
    }
    const status = await git(repo, ['status', '--porcelain=v2', '--branch', '--no-ahead-behind', '-z', '--untracked-files=no'])
    if (status.code !== 0) throw fail('action_failed', status.stderr.trim() || 'Could not read the current branch.')
    const { branch, upstream } = parseStatus(status.stdout)
    if (target.branch !== branch || target.upstream !== upstream) {
      throw fail('conflict', 'The branch or upstream changed. Refresh and confirm the sync again.')
    }
  }

  // Each action gets the panel's params, `run` (logs and throws on failure) and the repo.
  const push = async (p, run, repo, extra = []) =>
    (await hasUpstream(repo)) ? run(['push', ...extra], NET) : run(['push', '-u', await defaultRemote(repo), 'HEAD'], NET)
  const sync = async ({ syncTarget }, run, repo) => {
    await checkSyncTarget(repo, syncTarget)
    if (syncTarget.upstream === null) {
      const remote = await defaultRemote(repo)
      await checkSyncTarget(repo, syncTarget)
      return run(['push', '-u', remote, 'HEAD'], NET)
    }
    // An explicit --no-rebase overrides the configured fast-forward-only policy.
    const ff = await git(repo, ['config', '--get', 'pull.ff'])
    if (ff.code !== 0 && ff.code !== 1) throw fail('action_failed', ff.stderr.trim() || 'Could not read the Git pull configuration.')
    await checkSyncTarget(repo, syncTarget)
    await run(['pull', ff.stdout.trim() === 'only' ? '--ff-only' : '--no-rebase'], NET)
    await checkSyncTarget(repo, syncTarget)
    return run(['push'], NET)
  }

  const ACTIONS = {
    // Changes
    stage: ({ paths }, run, repo) => run(['add', '-A', '--', ...(checkPaths(repo, paths).length ? paths : ['.'])]),
    unstage: ({ paths }, run, repo) => run(['reset', '-q', '--', ...(checkPaths(repo, paths).length ? paths : ['.'])]),
    discard: async ({ paths, untracked }, run, repo) => {
      // Tracked files go back to the index; untracked files are deleted. The panel confirms first.
      if (checkPaths(repo, paths).length) await run(['restore', '--worktree', '--', ...paths])
      if (checkPaths(repo, untracked).length) await run(['clean', '-f', '-q', '--', ...untracked])
    },
    // Settle merge conflicts by taking one whole side ('ours' = current, 'theirs' = incoming), then stage.
    // When that side deleted the file, the file is removed.
    resolve: async ({ paths, side }, run, repo) => {
      if (side !== 'ours' && side !== 'theirs') throw fail('invalid_params', 'Pick ours or theirs.')
      for (const p of checkPaths(repo, paths)) {
        try {
          await run(['checkout', `--${side}`, '--', p])
          await run(['add', '--', p])
        } catch (e) {
          if (!/does not have (our|their) version/.test(e.message)) throw e
          await run(['rm', '-q', '--', p])
        }
      }
    },
    // One hunk, named by its exact text so a diff that changed since the panel showed it is refused.
    // Unstaged hunks are staged or discarded; staged hunks are unstaged.
    hunk: async ({ path: file, hunk, staged = false, discard = false }, run, repo) => {
      checkPaths(repo, [file])
      if (typeof hunk !== 'string' || !hunk.startsWith('@@')) throw fail('invalid_params', 'Bad hunk.')
      if (staged && discard) throw fail('invalid_params', 'Unstage the hunk before discarding it.')
      const selection = { repo, file, staged }
      const source = await previewSource(selection)
      const patch = await diffText(source.change, MAX_PREVIEW_SIZE + 1)
      const { header, hunks } = splitHunks(patch)
      if (!editableHunks(source, patch) || !hunks.includes(hunk) || (await previewSource(selection)).key !== source.key) {
        throw fail('conflict', 'This change moved on since it was shown. Open the diff again.')
      }
      await applyHunk(run, header, hunk, staged ? 'unstage' : discard ? 'discard' : 'stage')
    },
    // Adds one pattern (e.g. "/build/out.log" or "*.log") to the repository's top .gitignore.
    ignore: async ({ pattern }, run, repo) => {
      if (typeof pattern !== 'string' || !pattern.trim() || pattern.length > 500 || /[\r\n\0]/.test(pattern) || /^[#!]/.test(pattern)) {
        throw fail('invalid_params', 'Invalid .gitignore pattern.')
      }
      const file = path.join(repo, '.gitignore')
      const st = await lstat(file).catch(() => null)
      if (st && !st.isFile()) throw fail('action_failed', '.gitignore is not a regular file.')
      const current = st ? await readFile(file, 'utf8') : ''
      if (current.split(/\r?\n/).includes(pattern)) return
      await appendFile(file, `${current && !current.endsWith('\n') ? '\n' : ''}${pattern}\n`)
      output.push({ at: Date.now(), repo, cmd: `append "${pattern}" to .gitignore`, code: 0, text: '' })
    },
    discardAll: async (p, run, repo) => {
      if ((await git(repo, ['diff', '--quiet'])).code === 1) await run(['restore', '--worktree', '--', '.'])
      await run(['clean', '-f', '-d', '-q']) // nested repositories are kept (no -ff)
    },

    // Commit
    commit: async ({ message: m, all = false, amend = false, then, syncTarget }, run, repo) => {
      const msg = message(m)
      if (!msg && !amend) throw fail('invalid_params', 'Write a commit message first.')
      if (then === 'sync') await checkSyncTarget(repo, syncTarget)
      if (all) await run(['add', '-A'])
      await run(['commit', ...(amend ? ['--amend'] : []), ...(msg ? ['-m', msg] : ['--no-edit'])], NET)
      if (then === 'push') await push({}, run, repo)
      else if (then === 'sync') await sync({ syncTarget }, run, repo)
    },

    // Pull, push, fetch
    pull: (p, run) => run(['pull', '--ff-only'], NET),
    pullRebase: (p, run) => run(['pull', '--rebase'], NET),
    pullFrom: async ({ ref }, run, repo) => run(['pull', '--ff-only', ...(await splitRemoteRef(repo, ref))], NET),
    push: (p, run, repo) => push(p, run, repo),
    pushForce: (p, run, repo) => push(p, run, repo, ['--force-with-lease']),
    pushTo: async ({ remote }, run, repo) => {
      await checkRemote(repo, remote)
      return run(['push', ...((await hasUpstream(repo)) ? [] : ['-u']), remote, 'HEAD'], NET)
    },
    publish: async ({ remote }, run, repo) => run(['push', '-u', await checkRemote(repo, remote ?? (await defaultRemote(repo))), 'HEAD'], NET),
    sync,
    fetch: (p, run) => run(['fetch'], NET),
    fetchPrune: (p, run) => run(['fetch', '--prune'], NET),
    fetchAll: (p, run) => run(['fetch', '--all', '--prune'], NET),

    // Branches
    switch: async ({ branch }, run, repo) => {
      const kind = await checkRef(repo, branch, ['heads', 'remotes', 'tags'])
      // A remote branch gets a local tracking branch; a tag is checked out detached.
      return run(kind === 'heads' ? ['switch', branch] : kind === 'remotes' ? ['switch', '--track', branch] : ['switch', '--detach', branch])
    },
    createBranch: async ({ branch, base, hash }, run, repo) => {
      await checkNewBranch(repo, branch)
      const from = hash != null ? await checkCommit(repo, hash) : base
      if (base != null) await checkRef(repo, base, ['heads', 'remotes', 'tags'])
      return run(['switch', '-c', branch, ...(from != null ? [from] : [])])
    },
    renameBranch: async ({ branch }, run, repo) => run(['branch', '-m', await checkNewBranch(repo, branch)]),
    deleteBranch: async ({ branch, force = false }, run, repo) => {
      await checkRef(repo, branch, ['heads'])
      return run(['branch', force ? '-D' : '-d', branch])
    },
    deleteRemoteBranch: async ({ branch }, run, repo) => {
      const [remote, name] = await splitRemoteRef(repo, branch)
      return run(['push', remote, '--delete', name], NET)
    },
    merge: async ({ branch }, run, repo) => {
      await checkRef(repo, branch, ['heads', 'remotes', 'tags'])
      return run(['merge', '--no-edit', branch], NET)
    },
    mergeAbort: (p, run) => run(['merge', '--abort']),

    // Commits from the history list
    cherryPick: async ({ hash }, run, repo) => run(['cherry-pick', await checkCommit(repo, hash)]),
    cherryPickContinue: (p, run) => run(['cherry-pick', '--continue']),
    cherryPickAbort: (p, run) => run(['cherry-pick', '--abort']),
    revertCommit: async ({ hash }, run, repo) => run(['revert', '--no-edit', await checkCommit(repo, hash)]),
    revertContinue: (p, run) => run(['revert', '--continue']),
    revertAbort: (p, run) => run(['revert', '--abort']),
    checkoutCommit: async ({ hash }, run, repo) => run(['switch', '--detach', await checkCommit(repo, hash)]),
    // Soft keeps the undone commits' changes staged, mixed keeps them unstaged. No hard reset.
    resetTo: async ({ hash, mode, branch }, run, repo) => {
      if (mode !== 'soft' && mode !== 'mixed') throw fail('invalid_params', 'Reset mode must be soft or mixed.')
      const commit = await checkCommit(repo, hash)
      const head = await git(repo, ['symbolic-ref', '--quiet', 'HEAD'])
      if (!branch || head.code !== 0 || head.stdout.trim() !== `refs/heads/${branch}`) {
        throw fail('unavailable', 'The checked-out branch changed. Refresh and select the commit again.')
      }
      return run(['reset', '-q', `--${mode}`, commit])
    },
    rebase: async ({ branch }, run, repo) => {
      await checkRef(repo, branch, ['heads', 'remotes', 'tags'])
      return run(['rebase', branch], NET)
    },
    rebaseContinue: (p, run) => run(['rebase', '--continue'], NET),
    rebaseAbort: (p, run) => run(['rebase', '--abort']),

    // Remotes
    addRemote: async ({ name, url }, run, repo) => {
      if (typeof name !== 'string' || !NAME_RE.test(name)) throw fail('invalid_params', 'Use letters, digits, ".", "_" or "-" for the remote name.')
      if (!checkUrl(url)) throw fail('invalid_params', 'That is not a URL git can use.')
      if ((await remotesOf(repo)).includes(name)) throw fail('invalid_params', `Remote "${name}" already exists.`)
      return run(['remote', 'add', name, url])
    },
    removeRemote: async ({ name }, run, repo) => run(['remote', 'remove', await checkRemote(repo, name)]),

    // Stash
    stash: ({ mode = 'tracked', message: m }, run) => {
      const flag = { tracked: [], untracked: ['-u'], staged: ['--staged'] }[mode]
      if (!flag) throw fail('invalid_params', 'Unknown stash mode.')
      const msg = message(m, 1000)
      return run(['stash', 'push', ...flag, ...(msg ? ['-m', msg.trim()] : [])])
    },
    stashApply: ({ index }, run) => run(['stash', 'apply', stashRef(index)]),
    stashPop: ({ index }, run) => run(['stash', 'pop', stashRef(index)]),
    stashDrop: ({ index }, run) => run(['stash', 'drop', stashRef(index)]),
    stashClear: (p, run) => run(['stash', 'clear']),

    // Tags
    createTag: async ({ name, message: m, hash }, run, repo) => {
      await checkNewTag(repo, name)
      const msg = message(m, 5000)
      const commit = hash == null ? null : await checkCommit(repo, hash)
      return run(['tag', ...(msg ? ['-a', '-m', msg] : []), '--', name, ...(commit ? [commit] : [])])
    },
    deleteTag: async ({ name }, run, repo) => {
      await checkRef(repo, name, ['tags'])
      return run(['tag', '-d', name])
    },
    deleteRemoteTag: async ({ remote, name }, run, repo) => {
      await checkRemote(repo, remote)
      await checkNewTag(repo, name)
      return run(['push', remote, '--delete', `refs/tags/${name}`], NET)
    },
    pushTags: async ({ remote }, run, repo) => run(['push', await checkRemote(repo, remote ?? (await defaultRemote(repo))), '--tags'], NET)
  }

  const hash = value => createHash('sha256').update(value).digest('hex')

  async function ensurePreviewFolder(folder) {
    await mkdir(folder).catch(error => { if (error.code !== 'EEXIST') throw error })
    if ((await lstat(folder)).isSymbolicLink() || await realpath(folder) !== folder) {
      throw fail('invalid_params', 'Cannot use a linked preview directory.')
    }
  }

  async function diffDocument(dir, identity, label, suffix) {
    const folder = path.join(dir, '.orca-workspace-changes')
    await ensurePreviewFolder(folder)
    if (knownRepos.has(dir)) {
      await writeFile(path.join(folder, '.gitignore'), '*.orcadiff\n.gitignore\n', { flag: 'wx' })
        .catch(error => { if (error.code !== 'EEXIST') throw error })
    }
    // Orca uses the document basename as the tab title and its full path as the tab identity.
    const id = hash(JSON.stringify(session ? [session, ...identity] : identity))
    const tabFolder = path.join(folder, id.slice(0, 16))
    await ensurePreviewFolder(tabFolder)
    let name = ''
    let remaining = 255 - Buffer.byteLength(suffix)
    for (const character of label) {
      remaining -= Buffer.byteLength(character)
      if (remaining < 0) break
      name += character
    }
    const target = path.join(tabFolder, name + suffix)
    const content = JSON.stringify({ id })
    try {
      await writeFile(target, content, { flag: 'wx' })
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      const info = await lstat(target)
      if (!info.isFile() || info.size !== content.length || await readFile(target, 'utf8') !== content) {
        throw fail('unavailable', 'The diff tab path is occupied by another file.')
      }
    }
    return { id, target }
  }

  let opening = Promise.resolve()
  let preparedDiff
  let previewBeforeClick
  function queueOpen(open) {
    const request = opening.then(open)
    opening = request.catch(() => {})
    return request
  }
  orca.panels.handle('scm.openDiff', params => queueOpen(() => openDiff(params)))
  orca.panels.handle('scm.openReview', ({ repo, hash } = {}) => queueOpen(() => openDiff({ repo, hash }, true)))

  function previewWorkspace(repo) {
    const dir = root
    const current = workspaceId
    if (!current || (repo !== dir && !safeRelPath(dir, path.relative(dir, repo)))) {
      throw fail('unavailable', 'Open the folder containing this repository.')
    }
    return { dir, current }
  }

  function prepareKey({ repo, file, staged, orig }, dir, current) {
    return JSON.stringify([dir, current, repo, file, staged, orig ?? null])
  }

  async function readPreparedDiff(selection, untracked, dir, current, started) {
    const source = await previewSource(selection, { expectUntracked: untracked, localOnly: true })
    if (performance.now() - started >= PREPARED_PREVIEW_TTL || workspaceId !== current || root !== dir ||
      !source.available || !source.reusable || source.change.status === '!' || imagePlan(source.change)) return null
    const patch = await diffText(source.change, MAX_PREVIEW_SIZE + 1, true)
    const context = patch.length <= MAX_PREVIEW_SIZE ? await previewContext(source, patch, true) : null
    return { key: source.key, patch, context }
  }

  orca.panels.handle('scm.previewActive', ({ id, token }) => {
    const probe = preparedDiff?.probe
    if (probe && probe.id === id && probe.token === token) probe.active = true
    return { ok: true }
  })

  orca.panels.handle('scm.prepareDiff', async ({ repo, path: file, staged = false, orig, untracked = false } = {}) => {
    checkRepo(repo)
    checkPaths(repo, orig == null ? [file] : [file, orig])
    const { dir, current } = previewWorkspace(repo)
    if (imagePlan({ path: file, orig })) return { ok: false }
    const selection = { repo, file, staged: !!staged, orig }
    const key = prepareKey(selection, dir, current)
    if (preparedDiff?.key === key && performance.now() - preparedDiff.started < PREPARED_PREVIEW_TTL) {
      return { ok: !!await preparedDiff.result }
    }
    if (preparedDiff?.pending) return { ok: false }
    clearTimeout(preparedDiff?.expiry)
    const preparation = { key, started: performance.now(), pending: true }
    preparation.expiry = setTimeout(() => {
      preparation.expired = true
      if (preparedDiff === preparation && !preparation.pending) preparedDiff = undefined
    }, PREPARED_PREVIEW_TTL).unref()
    preparation.result = readPreparedDiff(selection, untracked === true, dir, current, preparation.started)
      .then(result => !preparation.expired && performance.now() - preparation.started < PREPARED_PREVIEW_TTL ? result : null,
        () => null).finally(() => {
        preparation.pending = false
        if (preparation.expired && preparedDiff === preparation) preparedDiff = undefined
      })
    preparedDiff = preparation
    // A saved document survives closing the tab. Ask the editor while Git reads the patch.
    if (!session) {
      const id = hash(JSON.stringify([dir]))
      if (previews.get(id)?.workspaceId === current) {
        const token = randomUUID()
        preparation.probe = { id, token }
        orca.panels.post('scm.previewProbe', { id, token })
      }
    }
    const ok = !!await preparation.result
    return ok && preparation.probe?.active ? { ok, shared: true } : { ok }
  })

  async function takePreparedDiff(selection, dir, current) {
    const preparation = preparedDiff
    if (!preparation || preparation.key !== prepareKey(selection, dir, current)) return null
    const remaining = PREPARED_PREVIEW_TTL - (performance.now() - preparation.started)
    if (remaining <= 0) return null
    let timeout
    const result = preparation.pending
      ? await Promise.race([preparation.result, new Promise(resolve => { timeout = setTimeout(resolve, remaining, null) })])
      : await preparation.result
    clearTimeout(timeout)
    if (preparedDiff === preparation && !preparation.pending) {
      clearTimeout(preparation.expiry)
      preparedDiff = undefined
    }
    return result
  }

  async function openDiff({ repo, path: file, staged = false, pinned = false, orig, untracked = false, click,
    hash: commitHash, base: baseHash } = {}, review = false) {
    checkRepo(repo)
    if (!review) checkPaths(repo, orig == null ? [file] : [file, orig])
    const { dir, current } = previewWorkspace(repo)
    if (baseHash != null && commitHash == null) throw fail('invalid_params', 'Select a commit to compare.')
    const [commit, base] = await Promise.all([
      commitHash == null && !review ? null : checkCommit(repo, commitHash),
      baseHash == null ? null : checkCommit(repo, baseHash)
    ])
    let selection
    let prepared
    if (review) {
      const [meta, files] = await Promise.all([readCommitMeta(repo, commit), commitFiles(repo, commit)])
      if (!files.length) return { empty: true }
      selection = reviewSelection(repo, commit, meta.message.split('\n', 1)[0], files, 0)
    } else if (commit) {
      const change = await commitChange(repo, commit, file, orig, base)
      if (!change) throw fail('unavailable', base
        ? 'This file does not change between the selected commits.'
        : 'This file does not change in the selected commit.')
      selection = { repo, file, commit, change }
    } else {
      const working = { repo, file, staged: !!staged, orig }
      prepared = await takePreparedDiff(working, dir, current)
      if (current !== workspaceId || dir !== root) throw fail('unavailable', 'Workspace changed. Select the file again.')
      // Read the current source after the prepared patch so opening uses the same verification as a fresh diff.
      const initial = await previewSource(working, { expectUntracked: untracked === true })
      if (!initial.available) throw fail('unavailable', 'This change is no longer available. Refresh the changes list.')
      selection = { ...working, orig: initial.change.orig, initial }
    }
    const changesPreview = !commit && !pinned && selection.initial.change.status !== '!'
    const identity = changesPreview ? [dir] : review ? [dir, repo, null, commit] : [dir, repo, file]
    if (pinned) identity.push(commit ?? !!staged, ...(base ? [base] : []))
    const label = changesPreview ? 'Changes'
      : review ? 'Commit ' + commit.slice(0, 8) : path.basename(file).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    const scope = commit ? commit.slice(0, 7) : staged ? 'staged' : 'working'
    if (current !== workspaceId || dir !== root) throw fail('unavailable', 'Workspace changed. Select the file again.')
    const { id, target } = await diffDocument(dir, identity, label, (pinned ? ' (' + scope + ')' : '') + '.orcadiff')
    if (current !== workspaceId || dir !== root) throw fail('unavailable', 'Workspace changed. Select the file again.')
    dropPreview(id)
    selection.workspaceId = current
    selection.token = randomUUID()
    if (changesPreview) {
      const previous = previews.get(id)
      previewBeforeClick = click && previous?.workspaceId === current ? { click, id, previous, selection } : null
    } else if (pinned && click && click === previewBeforeClick?.click) {
      const shared = previewBeforeClick
      previewBeforeClick = null
      if (shared.selection === previews.get(shared.id) && shared.selection.workspaceId === current &&
        shared.selection.repo === repo && shared.selection.file === file && shared.selection.staged === !!staged) {
        // The second click arrived after the shared preview was already shown.
        const { repo, file, staged, orig } = shared.previous
        previews.set(shared.id, { repo, file, staged, orig, workspaceId: current, token: randomUUID() })
        dropPreview(shared.id)
        orca.panels.post('scm.changed', { id: shared.id })
      }
    }
    previews.set(id, selection)
    if (prepared && selection.initial.reusable && prepared.key === selection.initial.key) {
      storePreview(id, selection, selection.initial, prepared)
      selection.initial = undefined
    }
    orca.panels.post('scm.changed', { id })
    return session ? { openPath: path.relative(dir, target).split(path.sep).join('/') } : showDiff(target)
  }

  function selectedPreview(id) {
    const selection = previews.get(id)
    if (!selection || selection.workspaceId !== workspaceId) {
      throw fail('unavailable', 'Select a file in Pod Control to start reviewing.')
    }
    checkRepo(selection.repo)
    return selection
  }

  function dropPreview(id) {
    const cached = previewCache.get(id)
    if (!cached) return
    previewCacheBytes -= cached.bytes
    previewCache.delete(id)
  }

  function invalidateEditedPreview(id, selection) {
    const current = previews.get(id)
    if (!current || current.commit || workspaceId !== selection.workspaceId || current.workspaceId !== selection.workspaceId ||
      current.repo !== selection.repo || current.file !== selection.file) return
    dropPreview(id)
    orca.panels.post('scm.changed', { id })
  }

  function cachePreview(id, cached) {
    dropPreview(id)
    while (previewCacheBytes + cached.bytes > MAX_PREVIEW_CACHE || previewCache.size >= 8) {
      dropPreview(previewCache.keys().next().value)
    }
    previewCache.set(id, cached)
    previewCacheBytes += cached.bytes
  }

  async function previewSource({ repo, file, staged, orig }, { expectUntracked, localOnly } = {}) {
    checkRepo(repo)
    const paths = checkPaths(repo, orig ? [orig, file] : [file])
    const flags = localOnly ? ['--no-lazy-fetch'] : []
    const readAttributes = () => git(repo, [...flags, 'check-attr', '-z', '--all', '--', file])
    const [result, prefetched, fileOnDisk] = await Promise.all([
      git(repo, [...flags, '--literal-pathspecs', 'status', '--porcelain=v2', '-z', '--untracked-files=all', '--', ...paths]),
      expectUntracked ? null : readAttributes(),
      staged ? null : workingFile(repo, file)
    ])
    if (result.code !== 0) throw fail('action_failed', result.stderr.trim() || 'Could not read Git status.')
    const status = result.stdout
    const state = parseStatus(status, { includeIndex: true })
    const entry = (staged ? state.staged : [...state.changes, ...state.conflicts]).find(f => f.path === file)
    const { head, index, modes, conflictOids, ...details } = entry ?? {}
    const fromDisk = !!entry && !staged && entry.status !== 'D'
    const disk = fromDisk ? fileOnDisk : null
    const attributeResult = entry && !entry.untracked ? prefetched ?? await readAttributes() : null
    const attributes = attributeResult?.code === 0 ? attributeResult.stdout : null
    return {
      change: { repo, path: file, staged, ...details, untracked: !!entry?.untracked },
      available: !!entry,
      reusable: !fromDisk || !!disk,
      key: JSON.stringify([status, disk?.key, attributes]),
      head,
      index,
      modes,
      conflictOids,
      disk,
      attributes
    }
  }

  async function previewContext({ change, index, disk, attributes }, patch, localOnly = false) {
    if (!patch || change.status === '!' || change.status === 'T' ||
      /^(?:Binary files .+ differ|GIT binary patch)$/m.test(patch)) return null
    if (change.status === 'D') return /^deleted file mode 100(?:644|755)$/m.test(patch) ? indexLines('') : null
    if (change.commit) {
      const tree = await git(change.repo, [...(localOnly ? ['--no-lazy-fetch'] : []),
        '--literal-pathspecs', 'ls-tree', '-z', '--format=%(objectmode) %(objecttype) %(objectname)',
        change.commit, '--', change.path])
      const blob = /^100(?:644|755) blob ([0-9a-f]{40,64})\0$/.exec(tree.stdout)?.[1]
      return tree.code === 0 && blob ? blobContext(change.repo, blob, localOnly) : null
    }
    if (change.staged && !/^100(?:644|755)$/.test(index?.mode)) return null
    if (!change.staged && (!disk || disk.info.size > MAX_PREVIEW_SIZE)) return null
    if (!change.untracked && attributes == null) return null
    const fields = attributes?.split('\0') ?? []
    for (let i = 1; i < fields.length; i += 3) {
      const name = fields[i]
      const value = fields[i + 1]
      if (name === 'diff' && value === 'unset') return null
      if (!change.staged && value !== 'unset' && ['filter', 'ident', 'working-tree-encoding'].includes(name)) return null
    }
    if (!change.staged) return indexLines(await readWorkingFile(disk))
    return blobContext(change.repo, index.oid, localOnly)
  }

  async function blobContext(repo, oid, localOnly) {
    const { code, stdout } = await git(repo, [...(localOnly ? ['--no-lazy-fetch'] : []), 'cat-file', 'blob', oid],
      { maxOutput: MAX_PREVIEW_SIZE + 1 })
    return code === 0 && stdout.length <= MAX_PREVIEW_SIZE ? indexLines(stdout) : null
  }

  async function conflictStages(repo, conflictOids) {
    const oids = [...new Set(conflictOids)]
    if (!oids.length) return []
    const maxOutput = oids.length * (MAX_PREVIEW_SIZE + 100)
    const { code, stdout } = await git(repo, ['--no-lazy-fetch', '--no-replace-objects', 'cat-file', '--batch'], {
      input: oids.join('\n') + '\n', maxOutput: maxOutput + 1
    })
    if (code !== 0 || stdout.length > maxOutput) return null
    const data = Buffer.from(stdout)
    const stages = []
    let offset = 0
    for (const oid of oids) {
      const headerEnd = data.indexOf(10, offset)
      if (headerEnd < 0) return null
      const [name, type, sizeText] = data.toString('utf8', offset, headerEnd).split(' ')
      const size = Number(sizeText)
      if (name !== oid || type !== 'blob' || !Number.isSafeInteger(size) || size < 0 || size > MAX_PREVIEW_SIZE) return null
      const start = headerEnd + 1
      const end = start + size
      if (data[end] !== 10) return null
      stages.push(data.toString('utf8', start, end))
      offset = end + 1
    }
    return offset === data.length ? stages : null
  }

  async function previewConflicts({ change, disk, attributes, conflictOids }) {
    if (change.status !== '!' || !disk || disk.info.nlink > 1n || attributes == null || disk.info.size > MAX_PREVIEW_SIZE) return null
    const fields = attributes.split('\0')
    let markerSize = 7
    for (let i = 1; i < fields.length; i += 3) {
      const name = fields[i]
      const value = fields[i + 1]
      if (name === 'diff' && value === 'unset') return null
      if (value !== 'unset' && ['filter', 'ident', 'working-tree-encoding'].includes(name)) return null
      if (name === 'conflict-marker-size' && /^\d+$/.test(value)) {
        const configured = Number(value)
        if (Number.isSafeInteger(configured) && configured > 0) markerSize = configured
      }
    }
    const text = await readWorkingFile(disk)
    const blocks = text == null ? null : parseConflictBlocks(text, markerSize)
    if (!blocks) return null
    if (!blocks.length) return { disk, text, blocks }
    const stages = await conflictStages(change.repo, conflictOids)
    return stages ? { disk, text, blocks: excludeLiteralConflictBlocks(text, blocks, stages, markerSize) } : null
  }

  async function refreshPreview(id, selection, { verify = false, previous = selection } = {}) {
    const initial = verify ? undefined : selection.initial
    selection.initial = undefined
    const displayed = previewCache.get(id)?.response
    const source = selection.commit ? { change: selection.change, available: true, reusable: true,
      key: JSON.stringify([selection.change.base, selection.commit, selection.file]) }
      : initial ?? await previewSource(selection, { expectUntracked: displayed?.untracked })
    if (selectedPreview(id) !== previous) throw fail('unavailable', 'The selected file changed. Refresh the diff.')
    const existing = previewCache.get(id)
    if (!verify && source.reusable && existing?.reusable && existing.key === source.key) {
      cachePreview(id, existing)
      return existing
    }
    if (previous === selection) dropPreview(id)
    const plan = source.available ? imagePlan(source.change) : null
    const readingPatch = source.available && (!plan || plan.sourceDiff)
      ? (selection.commit ? commitDiff(source.change, MAX_PREVIEW_SIZE + 1, Boolean(plan))
        : diffText(source.change, MAX_PREVIEW_SIZE + 1, Boolean(plan)))
      : null
    const [patch, images] = await Promise.all([
      plan?.sourceDiff ? readingPatch.catch(() => '') : readingPatch ?? '',
      plan ? imageSides(git, source, plan) : null
    ])
    const complete = patch.length <= MAX_PREVIEW_SIZE
    const [context, conflict] = await Promise.all([
      complete ? previewContext(source, patch, Boolean(plan)) : null,
      previewConflicts(source)
    ])
    if (!selection.commit && source.available &&
      (await previewSource(selection, { expectUntracked: source.change.untracked })).key !== source.key) {
      if (initial) return refreshPreview(id, selection)
      throw fail('unavailable', 'The file changed while reading the diff. Refresh the diff.')
    }
    if (selectedPreview(id) !== previous) throw fail('unavailable', 'The selected file changed. Refresh the diff.')
    if (previous !== selection) previews.set(id, selection)
    return storePreview(id, selection, source, { patch, context, conflict, images })
  }

  function storePreview(id, selection, source, { patch, context, conflict, images }) {
    const complete = patch.length <= MAX_PREVIEW_SIZE
    const truncated = patch.length > MAX_DIFF
    const patchLength = truncated && complete ? patch.length : undefined
    const image = images ? { before: images.before?.info ?? null, after: images.after?.info ?? null } : null
    const response = {
      ...source.change,
      text: patchPage(patch, 0),
      truncated,
      ...(patchLength ? { patchLength } : {}),
      ...(context ? { lineCount: context.lineCount } : {}),
      ...(complete && context && editableHunks(source, patch) ? {
        canEditHunks: true,
        ...(!selection.staged && source.disk?.info.nlink === 1n ? { canRevertBlocks: true } : {})
      } : {}),
      ...(conflict ? { conflicts: conflict.blocks.map(({ start, end, eol, ...details }) => details) } : {}),
      ...(image ? { image } : {}),
      revision: createHash('sha256').update(selection.token).update(source.key).update(patch)
        .update(conflict?.text ?? '').update(image ? JSON.stringify(image) : '').digest('hex')
    }
    const bytes = 2 * (patch.length + (context?.text.length ?? 0) + (conflict?.text.length ?? 0)) + 8 * (context?.offsets.length ?? 0)
    const cached = { key: source.key, response, context, conflict, images, patch: complete ? patch : '', bytes,
      reusable: !images?.before?.retry && !images?.after?.retry }
    if (selection.review) selection.revision = response.revision
    cachePreview(id, cached)
    return cached
  }

  function loadPreview(id, selection, options) {
    selection.pending ??= refreshPreview(id, selection, options).finally(() => { selection.pending = null })
    return selection.pending
  }

  function reviewSelection(repo, commit, subject, files, index) {
    const file = files[index]
    if (!Number.isSafeInteger(index) || !file) throw fail('invalid_params', 'Choose a file in this commit.')
    checkPaths(repo, file.orig ? [file.orig, file.path] : [file.path])
    return { repo, commit, file: file.path, change: { ...file, repo, commit }, review: { hash: commit, subject, index } }
  }

  orca.panels.handle('scm.preview', async ({ id, revision } = {}) => {
    const selection = selectedPreview(id)
    const { response } = await loadPreview(id, selection)
    const undoToken = reverts.has(selection.undoToken) ? selection.undoToken : undefined
    if (revision === response.revision) return { unchanged: true }
    if (undoToken) return { ...response, undoToken }
    if (selection.review) {
      const files = await commitFiles(selection.repo, selection.commit)
      if (selection !== selectedPreview(id)) throw fail('unavailable', 'The selected file changed. Refresh the diff.')
      return { ...response, review: { ...selection.review, files } }
    }
    return response
  })

  orca.panels.handle('scm.reviewFile', async ({ id, revision, index } = {}) => {
    const previous = selectedPreview(id)
    if (!previous.review || !revision || previous.revision !== revision) {
      throw fail('unavailable', 'The commit review changed. Refresh the diff.')
    }
    const { repo, commit, workspaceId } = previous
    const files = await commitFiles(repo, commit)
    const next = reviewSelection(repo, commit, previous.review.subject, files, index)
    next.workspaceId = workspaceId
    next.token = randomUUID()
    const { response } = index === previous.review.index ? await loadPreview(id, previous)
      : await refreshPreview(id, next, { previous })
    if (index !== previous.review.index) orca.panels.post('scm.changed', { id, revision: response.revision })
    return { ...response, review: { index } }
  })

  function previewRevision(id, revision) {
    selectedPreview(id)
    const cached = previewCache.get(id)
    if (!cached || cached.response.revision !== revision) {
      throw fail('unavailable', 'The diff changed. Refresh the diff.')
    }
    cachePreview(id, cached)
    return cached
  }

  function withPreviewRevision(id, revision, read) {
    const selection = selectedPreview(id)
    if (selection.commit && !previewCache.has(id)) {
      return loadPreview(id, selection).then(() => read(previewRevision(id, revision)))
    }
    return read(previewRevision(id, revision))
  }

  let readingImageBlob = Promise.resolve()
  function imageBlobForPreview(id, revision, cached, image) {
    if (image.buffer) return image.buffer
    if (!image.loading) {
      const request = readingImageBlob.then(async () => {
        if (previewRevision(id, revision) !== cached) throw fail('unavailable', 'The diff changed. Refresh the diff.')
        const blob = await readImageBlob(git, cached.response.repo, image)
        if (previewRevision(id, revision) !== cached) throw fail('unavailable', 'The diff changed. Refresh the diff.')
        if (blob && cached.bytes + blob.length <= MAX_PREVIEW_CACHE) {
          dropPreview(id)
          image.buffer = blob
          cached.bytes += blob.length
          cachePreview(id, cached)
        }
        return blob
      })
      image.loading = request.finally(() => { image.loading = null })
      readingImageBlob = request.then(() => {}, () => {})
    }
    return image.loading
  }

  orca.panels.handle('scm.imageChunk', ({ id, revision, side, offset } = {}) => {
    if (!['before', 'after'].includes(side) || !Number.isSafeInteger(offset) || offset < 0) {
      throw fail('invalid_params', 'Invalid image chunk.')
    }
    return withPreviewRevision(id, revision, async cached => {
      const image = cached.images?.[side]
      if (!image || image.info.error) throw fail('unavailable', image?.info.error ?? 'This image side is unavailable.')
      if (offset >= image.info.size) throw fail('invalid_params', 'Invalid image offset.')
      const length = Math.min(IMAGE_CHUNK, image.info.size - offset)
      const bytes = image.disk ? await readWorkingBytes(image.disk, offset, length)
        : (await imageBlobForPreview(id, revision, cached, image))?.subarray(offset, offset + length)
      if (!bytes || previewRevision(id, revision) !== cached) {
        throw fail('unavailable', 'The image changed or could not be read. Refresh the diff.')
      }
      return { data: bytes.toString('base64') }
    })
  })

  async function replaceWorkingFile(id, selection, disk, replacement, verify, markMutation) {
    const { absolute } = disk
    const temporary = path.join(path.dirname(absolute), `.orca-edit-${randomUUID()}.tmp`)
    await checkDiffPath(selection.repo, selection.file)
    const handle = await open(temporary, 'wx', 0o600)
    let replaced = false
    try {
      try {
        await handle.writeFile(replacement)
        await handle.chmod(Number(disk.info.mode & 0o777n))
      } finally {
        await handle.close()
      }
      await verify()
      if ((await workingFile(selection.repo, selection.file))?.key !== disk.key || selectedPreview(id) !== selection) {
        throw fail('conflict', 'The selected file changed. Refresh the diff.')
      }
      markMutation()
      await rename(temporary, absolute)
      replaced = true
    } finally {
      if (!replaced) await rm(temporary, { force: true })
    }
  }

  orca.panels.handle('scm.resolveConflict', async ({ id, revision, index, choice, text } = {}) => {
    if (!Number.isSafeInteger(index) || index < 0 || !['current', 'incoming', 'both', 'manual'].includes(choice) ||
      (choice === 'manual' && (typeof text !== 'string' || text.length > MAX_PREVIEW_SIZE || text.includes('\0')))) {
      throw fail('invalid_params', 'Invalid conflict resolution.')
    }
    const selection = selectedPreview(id)
    const cached = previewRevision(id, revision)
    if (!cached.conflict?.blocks[index]) throw fail('invalid_params', 'Invalid conflict block.')
    return runAction(selection.repo, 'resolveConflict', async (_, markMutation) => {
      await selection.pending
      if (selectedPreview(id) !== selection) throw fail('conflict', 'The selected file changed. Refresh the diff.')
      const { blocks, text: contents } = cached.conflict
      const replacement = replaceConflictBlock(contents, blocks[index], choice, text)
      if (Buffer.byteLength(replacement) > MAX_PREVIEW_SIZE) throw fail('invalid_params', 'The resolved file is too large.')
      await replaceWorkingFile(id, selection, cached.conflict.disk, replacement, async () => {
        const current = await previewSource(selection)
        if (current.key !== cached.key || !current.disk || current.disk.info.nlink > 1n || await readWorkingFile(current.disk) !== contents) {
          throw fail('conflict', 'The conflict changed. Refresh the diff.')
        }
      }, markMutation)
      invalidateEditedPreview(id, selection)
    })
  })

  function editableHunks({ change, modes, disk }, patch) {
    if (change.commit || change.status !== 'M' || change.orig || patch.length > MAX_PREVIEW_SIZE ||
      patch.includes('\uFFFD') || patch.includes('\ndiff --git ')) return false
    const [head, index, worktree] = modes ?? []
    if (!/^100(?:644|755)$/.test(index) || head !== index || (!change.staged && (worktree !== index || !disk))) return false
    return /^diff --git [^\n]+\nindex [0-9a-f]+\.\.[0-9a-f]+ 100(?:644|755)\n--- [^\n]+\n\+\+\+ [^\n]+\n@@ /u.test(patch)
  }

  function applyHunk(run, header, hunk, action) {
    const args = ['apply', '-p1', '--whitespace=nowarn', ...(action === 'discard' ? [] : ['--cached']),
      ...(action === 'stage' ? [] : ['-R']), '-']
    return run(args, undefined, header + hunk)
  }

  function lineOffset({ text, offsets, lineCount }, line) {
    if (line < 1 || line > lineCount + 1) throw fail('conflict', 'The block no longer matches the file.')
    if (line === lineCount + 1) return text.length
    const page = Math.floor((line - 1) / CONTEXT_PAGE)
    let offset = offsets[page]
    for (let i = page * CONTEXT_PAGE + 1; i < line; i++) offset = text.indexOf('\n', offset) + 1
    return offset
  }

  async function verifyBlockBase({ repo, file }, base) {
    const [index, attrs] = await Promise.all([
      git(repo, ['--literal-pathspecs', 'ls-files', '--stage', '-z', '--', file]),
      git(repo, ['check-attr', '-z', '--all', '--', file])
    ])
    if (index.code || attrs.code || index.stdout !== `${base.mode} ${base.oid} 0\t${file}\0` || attrs.stdout !== base.attributes) {
      throw fail('conflict', 'The index or file attributes changed. Refresh the diff.')
    }
  }

  const digest = text => createHash('sha256').update(text).digest('hex')

  orca.panels.handle('scm.undoBlock', async ({ id, token } = {}) => {
    const selection = selectedPreview(id)
    const edit = reverts.get(token)
    if (!edit || selection.undoToken !== token) throw fail('unavailable', 'This revert is no longer available to undo.')
    return runAction(selection.repo, 'undoBlock', async (_, markMutation) => {
      await selection.pending
      const disk = await workingFile(selection.repo, selection.file)
      const text = disk?.info.nlink === 1n && disk.info.mode === edit.mode && disk.info.size <= MAX_PREVIEW_SIZE
        ? await readWorkingFile(disk) : null
      if (text == null || digest(text) !== edit.expected) {
        throw fail('conflict', 'The file changed after the revert. Undo would overwrite newer edits.')
      }
      const restored = text.slice(0, edit.start) + edit.removed.toString() + text.slice(edit.end)
      await replaceWorkingFile(id, selection, disk, restored, () => verifyBlockBase(selection, edit.base), markMutation)
      reverts.delete(token)
      revertBytes -= edit.bytes
      selection.undoToken = edit.previous
      invalidateEditedPreview(id, selection)
    })
  })

  orca.panels.handle('scm.revertBlock', async ({ id, revision, index, lines } = {}) => {
    const selection = selectedPreview(id)
    if (!previewRevision(id, revision).response.canRevertBlocks || !Number.isSafeInteger(index) || index < 0) {
      throw fail('invalid_params', 'Block revert is unavailable for this diff.')
    }
    return runAction(selection.repo, 'revertBlock', async (_, markMutation) => {
      await selection.pending
      const live = await loadPreview(id, selection, { verify: true })
      if (live.response.revision !== revision || !live.response.canRevertBlocks || selectedPreview(id) !== selection) {
        throw fail('conflict', 'The block changed. Refresh the diff.')
      }
      const hunk = splitHunks(live.patch).hunks[index]
      const range = selectHunkLines(hunk, lines, 'revert')
      if (!range) throw fail('invalid_params', 'Select one complete changed block.')
      const source = await previewSource(selection)
      if (source.key !== live.key || source.disk?.info.nlink !== 1n) throw fail('conflict', 'The file changed. Refresh the diff.')
      const base = { ...source.index, attributes: source.attributes }
      const blob = await git(selection.repo, ['cat-file', '--filters', `--path=${selection.file}`, base.oid],
        { maxOutput: MAX_PREVIEW_SIZE + 1 })
      const before = blob.code === 0 && blob.stdout.length <= MAX_PREVIEW_SIZE && !blob.stdout.includes('\uFFFD')
        ? indexLines(blob.stdout) : null
      if (!before) throw fail('unavailable', 'Cannot safely read the Before version of this block.')
      const original = before.text.slice(lineOffset(before, range.oldStart), lineOffset(before, range.oldEnd))
      const start = lineOffset(live.context, range.newStart)
      const end = lineOffset(live.context, range.newEnd)
      const { text } = live.context
      const replacement = text.slice(0, start) + original + text.slice(end)
      if (Buffer.byteLength(replacement) > MAX_PREVIEW_SIZE) throw fail('unavailable', 'This block is too large to undo safely.')
      const token = randomUUID()
      // Keep only the inverse splice, not the backing string of the entire preview.
      const removed = Buffer.from(text.slice(start, end))
      const edit = {
        start, end: start + original.length, removed, expected: digest(replacement),
        mode: source.disk.info.mode, base, bytes: removed.length + 2 * base.attributes.length,
        previous: selection.undoToken
      }
      await replaceWorkingFile(id, selection, source.disk, replacement, () => verifyBlockBase(selection, base), markMutation)
      while (reverts.size >= 32 || revertBytes + edit.bytes > MAX_PREVIEW_CACHE) {
        const oldest = reverts.keys().next().value
        revertBytes -= reverts.get(oldest).bytes
        reverts.delete(oldest)
      }
      reverts.set(token, edit)
      revertBytes += edit.bytes
      selection.undoToken = token
      invalidateEditedPreview(id, selection)
    })
  })

  orca.panels.handle('scm.hunk', async ({ id, revision, index, action, lines } = {}) => {
    if (!Number.isSafeInteger(index) || index < 0 || !['stage', 'unstage', 'discard'].includes(action) ||
      (lines !== undefined && (action === 'discard' || !Array.isArray(lines) || !lines.length))) {
      throw fail('invalid_params', 'Invalid hunk action.')
    }
    const selection = selectedPreview(id)
    const { response } = previewRevision(id, revision)
    if (!response.canEditHunks || selection.staged !== (action === 'unstage')) {
      throw fail('invalid_params', 'This hunk action is unavailable for the selected diff.')
    }
    return runAction(selection.repo, action, async run => {
      await selection.pending
      if (selectedPreview(id) !== selection) throw fail('conflict', 'The selected file changed. Refresh the diff.')
      const live = await loadPreview(id, selection, { verify: true })
      if (live.response.revision !== revision || !live.response.canEditHunks) {
        throw fail('conflict', 'The hunk changed. Refresh the diff.')
      }
      const { header, hunks } = splitHunks(live.patch)
      if (index >= hunks.length) throw fail('invalid_params', 'Invalid hunk index.')
      const hunk = lines === undefined ? hunks[index] : selectHunkLines(hunks[index], lines, action)
      if (!hunk) throw fail('invalid_params', 'These lines cannot be applied on their own.')
      if (selectedPreview(id) !== selection) throw fail('conflict', 'The selected file changed. Refresh the diff.')
      await applyHunk(run, header, hunk, action)
      invalidateEditedPreview(id, selection)
    })
  })

  orca.panels.handle('scm.navigate', ({ id, revision, direction } = {}) => {
    if (direction !== -1 && direction !== 1) throw fail('invalid_params', 'Invalid diff direction.')
    const { repo, file, staged, commit } = selectedPreview(id)
    previewRevision(id, revision)
    if (commit) throw fail('invalid_params', 'Navigation is unavailable for a commit diff.')
    orca.panels.post('scm.navigate', { repo, path: file, staged, direction })
    return { ok: true }
  })

  orca.panels.handle('scm.context', ({ id, revision, start, count } = {}) => {
    if (!Number.isSafeInteger(start) || start < 1 || !Number.isInteger(count) || count < 1 || count > CONTEXT_PAGE) {
      throw fail('invalid_params', 'Invalid context line range.')
    }
    return withPreviewRevision(id, revision, ({ context }) => {
      if (!context) throw fail('unavailable', 'Context is unavailable for this diff.')
      return { lines: contextLines(context, start, count) }
    })
  })

  orca.panels.handle('scm.patchPage', ({ id, revision, offset } = {}) => {
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw fail('invalid_params', 'Invalid patch offset.')
    }
    return withPreviewRevision(id, revision, ({ patch, response }) => {
      if (!response.patchLength || offset >= patch.length || isLowSurrogate(patch, offset)) throw fail('invalid_params', 'Invalid patch offset.')
      return { text: patchPage(patch, offset) }
    })
  })

  async function diffText({ repo, path: file, staged = false, untracked = false, orig } = {}, maxOutput, localOnly = false) {
    checkRepo(repo)
    const paths = checkPaths(repo, orig ? [orig, file] : [file])
    const flags = [...(localOnly ? ['--no-lazy-fetch'] : []),
      '--literal-pathspecs', 'diff', '--unified=3', '--no-color', '--no-ext-diff', '--no-textconv',
      '--src-prefix=a/', '--dst-prefix=b/']
    const args = untracked
      ? [...flags, '--no-index', '--', process.platform === 'win32' ? 'NUL' : '/dev/null', file]
      : [...flags, ...(staged ? ['--cached', '--find-renames'] : []), '--', ...paths]
    if (!staged) await Promise.all(paths.map(file => checkDiffPath(repo, file)))
    const { code, stdout, stderr } = await git(repo, args, { maxOutput })
    if (code !== 0 && !(untracked && code === 1)) throw fail('action_failed', stderr.trim() || `git diff exited with ${code}`)
    if (!staged) await Promise.all(paths.map(file => checkDiffPath(repo, file)))
    return stdout
  }
  async function readDiff(params) {
    const text = await diffText(params)
    return { text: patchPage(text, 0), truncated: text.length > MAX_DIFF }
  }
  orca.panels.handle('scm.diff', readDiff)

  // Opens a changed file in an Orca editor tab (needs workspace:write); paths are workspace-relative.
  orca.panels.handle('scm.open', async ({ repo, path: file } = {}) => {
    checkRepo(repo)
    checkPaths(repo, [file])
    if (!workspaceId) throw fail('unavailable', 'Orca cannot tell which workspace this folder is.')
    const rel = path.relative(root, path.join(repo, file))
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw fail('invalid_params', 'Bad file path.')
    const openPath = rel.split(path.sep).join('/')
    return session ? { openPath } : orca.host.call('editor.open', { workspaceId, path: openPath })
  })

  // ---------- commit message from an agent ----------
  // The agent (setting "commitAgent", needs agent:launch) starts in a new terminal of this workspace and
  // writes only a message file inside .git; the panel polls scm.readMessage and fills the commit box,
  // so the person still reviews and commits.
  async function messageFile(repo) {
    const r = await git(repo, ['rev-parse', '--git-path', 'ORCA_COMMIT_MSG'])
    if (r.code !== 0) throw fail('action_failed', 'Not a Git repository.')
    return path.resolve(repo, r.stdout.trim())
  }
  orca.panels.handle('scm.generateMessage', async ({ repo } = {}) => {
    checkRepo(repo)
    if (!workspaceId) throw fail('unavailable', 'Orca cannot tell which workspace this folder is.')
    const file = await messageFile(repo)
    await rm(file, { force: true })
    const { commitAgent } = await readSettings()
    const agent = typeof commitAgent === 'string' && /^[a-z0-9-]{1,40}$/.test(commitAgent) ? commitAgent : 'claude'
    const prompt = [
      `Write a Git commit message for the repository at ${repo}.`,
      `Describe the staged changes (git -C "${repo}" diff --cached). If nothing is staged, describe all uncommitted changes (git -C "${repo}" status and git -C "${repo}" diff).`,
      `Match the style of the recent subjects (git -C "${repo}" log -n 15 --format=%s): a short subject line, then a blank line and a brief body only if it helps.`,
      `Write only the message to this file and nothing else: ${file}`,
      'Do not commit, stage, push or change any other file. Stop once the file is written.'
    ].join('\n')
    await orca.host.call('agent.launch', { workspaceId, agent, prompt })
    return { agent }
  })
  // The message once the agent has written it (left alone for a second, so it is complete); then removed.
  orca.panels.handle('scm.readMessage', async ({ repo } = {}) => {
    checkRepo(repo)
    const file = await messageFile(repo)
    const st = await stat(file).catch(() => null)
    if (!st || !st.isFile() || Date.now() - st.mtimeMs < 1000) return { message: null }
    const text = (await readFile(file, 'utf8')).trim().slice(0, 20_000)
    await rm(file, { force: true })
    return { message: text || null }
  })

  const repositoryLog = createRepositoryLog({ git, fail, maxOutput: MAX_PREVIEW_SIZE })
  orca.panels.handle('scm.log', async ({ repo, limit = 50, path: file, cursor, scope, search } = {}) => {
    checkRepo(repo)
    const n = Math.max(1, Math.min(500, Number(limit) || 50))
    if (file != null) {
      checkPaths(repo, [file])
      const fields = ['%h', '%s', '%an', '%ar', '%D']
      const { code, stdout } = await git(repo, ['--literal-pathspecs', 'log', `-n${n}`, `--format=${fields.join(SEP)}`,
        '--follow', '--diff-merges=first-parent', '--name-status', '-z', '--', file], { maxOutput: MAX_PREVIEW_SIZE })
      return { commits: code === 0 ? parseFileLog(stdout) : [] }
    }
    return repositoryLog({ repo, limit: n, cursor, scope, search })
  })

  const commitTree = ['--literal-pathspecs', 'diff-tree', '--no-commit-id', '--root', '-r', '-M', '--diff-merges=first-parent',
    '--no-color', '--no-ext-diff', '--no-textconv']

  async function readCommitTree(repo, commit, args, maxOutput, localOnly = false) {
    const { code, stdout, stderr } = await git(repo, [...(localOnly ? ['--no-lazy-fetch'] : []),
      `--attr-source=${commit}`, ...commitTree, ...args], { maxOutput })
    if (code !== 0) throw fail('action_failed', stderr.trim() || 'Could not read the selected commit.')
    return stdout
  }

  function commitFiles(repo, commit, base = null) {
    const key = JSON.stringify([repo, commit, base])
    if (commitFileLists.has(key)) return commitFileLists.get(key)
    if (commitFileLists.size >= 8) commitFileLists.delete(commitFileLists.keys().next().value)
    const trees = base ? [base, commit] : [commit]
    const result = readCommitTree(repo, commit, ['--name-status', '-z', ...trees, '--'], MAX_PREVIEW_SIZE + 1, true).then(stdout => {
      if (stdout.length > MAX_PREVIEW_SIZE) throw fail('unavailable', 'There are too many changed files to list.')
      return parseNameStatus(stdout)
    }).catch(error => {
      if (commitFileLists.get(key) === result) commitFileLists.delete(key)
      throw error
    })
    commitFileLists.set(key, result)
    return result
  }

  async function commitChange(repo, commit, file, orig, base) {
    const change = (await commitFiles(repo, commit, base)).find(entry => entry.path === file)
    if (!change || (orig != null && orig !== change.orig)) return null
    if (change.orig) checkPaths(repo, [change.orig])
    return { repo, ...change, commit, ...(base ? { base } : {}) }
  }

  function commitDiff({ repo, commit, base, path: file, orig }, maxOutput, localOnly = false) {
    const trees = base ? [base, commit] : [commit]
    return readCommitTree(repo, commit, ['-p', ...trees, '--', ...(orig ? [orig, file] : [file])], maxOutput, localOnly)
  }

  async function resolveCommitRef(repo, ref) {
    const result = await git(repo, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`])
    if (result.code !== 0) throw fail('invalid_params', `"${ref}" does not point to a commit.`)
    return result.stdout.trim()
  }

  async function comparisonRef(repo, ref) {
    if (!plainName(ref)) throw fail('invalid_params', 'Enter a branch, tag, or commit ID to compare.')
    if (ref === 'HEAD') return resolveCommitRef(repo, ref)
    if (/^[0-9a-f]{4,64}$/i.test(ref)) return checkCommit(repo, ref)
    const qualified = /^refs\/(heads|remotes|tags)\/(.+)$/.exec(ref)
    if (qualified) {
      await checkRef(repo, qualified[2], [qualified[1]])
      return resolveCommitRef(repo, ref)
    }
    const kind = await checkRef(repo, ref, ['heads', 'remotes', 'tags'])
    return resolveCommitRef(repo, `refs/${kind}/${ref}`)
  }

  orca.panels.handle('scm.compare', async ({ repo, hash, mode, ref } = {}) => {
    checkRepo(repo)
    if (!['remote', 'mergeBase', 'ref'].includes(mode)) throw fail('invalid_params', 'Unknown commit comparison mode.')
    const commit = await checkCommit(repo, hash)
    let base
    let baseLabel
    if (mode === 'ref') {
      base = await comparisonRef(repo, ref)
      baseLabel = ref
    } else {
      const upstream = await git(repo, ['rev-parse', '--symbolic-full-name', '@{upstream}'])
      if (upstream.code !== 0) throw fail('unavailable', 'The current branch has no available upstream.')
      const upstreamRef = upstream.stdout.trim()
      base = await resolveCommitRef(repo, upstreamRef)
      baseLabel = upstreamRef.replace(/^refs\/(?:heads|remotes)\//, '')
      if (mode === 'mergeBase') {
        const common = await git(repo, ['merge-base', commit, base])
        if (common.code !== 0) throw fail('unavailable', common.stderr.trim() || 'No merge base exists with the current upstream.')
        base = common.stdout.trim()
        baseLabel = `Merge base with ${baseLabel}`
      }
    }
    return { base, hash: commit, baseLabel, files: await commitFiles(repo, commit, base) }
  })

  async function readCommitMeta(repo, commit) {
    const { code, stdout, stderr } = await git(repo, ['show', '-s', '--no-show-signature', '--no-notes',
      '--format=format:%an%x00%ae%x00%ad%x00%B', '--date=format:%Y-%m-%d %H:%M', commit, '--'],
    { maxOutput: MAX_PREVIEW_SIZE + 1 })
    if (code !== 0) throw fail('action_failed', stderr.trim() || 'Could not read the selected commit.')
    if (stdout.length > MAX_PREVIEW_SIZE) throw fail('unavailable', 'The commit message is too large to read.')
    const [author, email, date, ...body] = stdout.split('\0')
    return { hash: commit, author, email, date, message: body.join('\0') }
  }

  orca.panels.handle('scm.commitMeta', async ({ repo, hash } = {}) => {
    checkRepo(repo)
    const { hash: full, message } = await readCommitMeta(repo, await checkCommit(repo, hash))
    return { hash: full, message }
  })

  // One commit: its message and changed files, or with `path` that file's diff in it (against the
  // first parent, so merges show what they brought in).
  orca.panels.handle('scm.show', async ({ repo, hash, path: file } = {}) => {
    checkRepo(repo)
    const full = await checkCommit(repo, hash)
    if (file != null) {
      checkPaths(repo, [file])
      const change = await commitChange(repo, full, file)
      const stdout = change ? await commitDiff(change) : ''
      return { text: stdout.length > MAX_DIFF ? patchPage(stdout, 0) + '\n… (diff truncated)' : stdout }
    }
    const [meta, files] = await Promise.all([
      readCommitMeta(repo, full),
      commitFiles(repo, full)
    ])
    return { ...meta, message: meta.message.trim(), files }
  })

  // Who last changed each line of the file as it is on disk (uncommitted lines have an all-zero hash).
  orca.panels.handle('scm.blame', async ({ repo, path: file } = {}) => {
    checkRepo(repo)
    checkPaths(repo, [file])
    const { code, stdout, stderr } = await git(repo, ['blame', '--line-porcelain', '--', file], { maxOutput: 8_000_000 })
    if (code !== 0) throw fail('action_failed', stderr.trim().split('\n').slice(-2).join('\n') || 'git blame failed')
    const lines = parseBlame(stdout)
    return { lines: lines.slice(0, 5000), truncated: lines.length > 5000 }
  })

  orca.panels.handle('scm.tags', async ({ repo } = {}) => {
    checkRepo(repo)
    const { code, stdout } = await git(repo, ['tag', '--sort=-creatordate', '--format=%(refname:short)'])
    return { tags: code === 0 ? stdout.split('\n').filter(Boolean).slice(0, 500) : [] }
  })

  orca.panels.handle('scm.output', async () => ({ entries: output.slice(-100) }))

  async function runAction(repo, action, fn) {
    if (busy.has(repo)) throw fail('conflict', 'Another Git command is still running in this repository.')
    busy.add(repo)
    let attemptedMutation = action === 'ignore'
    const markMutation = () => { attemptedMutation = true }
    const run = async (args, timeoutMs, input) => {
      markMutation()
      const r = await git(repo, args, { timeoutMs, input })
      record(repo, args, r)
      if (r.code !== 0) throw fail('action_failed', (r.stderr || r.stdout).trim().split('\n').slice(-4).join('\n') || `git ${args[0]} failed (${r.code})`)
      return r
    }
    try {
      await fn(run, markMutation)
      orca.log(`git ${action} in ${repo}: ok`)
      return { ok: true }
    } finally {
      busy.delete(repo)
      if (attemptedMutation) invalidate(repo)
    }
  }

  orca.panels.handle('scm.run', async (params = {}) => {
    const { repo, action } = params
    checkRepo(repo)
    const fn = Object.hasOwn(ACTIONS, action) ? ACTIONS[action] : null
    if (!fn) throw fail('invalid_params', `Unknown action "${action}"`)
    return runAction(repo, action, run => fn(params, run, repo))
  })

  // Clone into the focused folder; the next scan picks the new repository up.
  orca.panels.handle('scm.clone', async ({ url, dir } = {}) => {
    if (!root) throw fail('invalid_params', 'Open a folder on this computer first.')
    const folder = root
    if (!checkUrl(url)) throw fail('invalid_params', 'That is not a URL git can use.')
    const name = dir || cloneDirName(url)
    if (typeof name !== 'string' || !NAME_RE.test(name)) throw fail('invalid_params', 'Use letters, digits, ".", "_" or "-" for the folder name.')
    if (await exists(path.join(folder, name))) throw fail('invalid_params', `${name} already exists in this folder.`)
    if (busy.has('clone')) throw fail('conflict', 'A clone is already running.')
    busy.add('clone')
    try {
      const args = ['-c', 'protocol.ext.allow=never', 'clone', '--', url, name]
      const r = await git(folder, args, { timeoutMs: CLONE })
      record(folder, args, r)
      if (r.code !== 0) throw fail('action_failed', r.stderr.trim().split('\n').slice(-4).join('\n') || 'git clone failed')
      return { ok: true, path: path.join(folder, name) }
    } finally {
      busy.delete('clone')
      invalidate()
    }
  })

  registerCommitTools({ orca, git, fail, checkRepo, checkCommit, readSettings, getWorkspaceId: () => workspaceId, session })

  return { status, clear, updateStatusBar, pollStatusBar, readSettings }
}
