import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, realpath, readFile, rm, rename, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import './git-env.mjs'
import activate, { findRepos, git, parseStatus, safeRelPath, splitHunks } from '../worker/main.mjs'

test('parseStatus', () => {
  const out = [
    '# branch.oid 1234567890abcdef',
    '# branch.head main',
    '# branch.upstream origin/main',
    '# branch.ab +2 -1',
    '1 M. N... 100644 100644 100644 aaa bbb src/a b.js',
    '1 .M N... 100644 100644 100644 aaa aaa README.md',
    '2 R. N... 100644 100644 100644 aaa aaa R100 new.txt',
    'old.txt',
    'u UU N... 100644 100644 100644 100644 a b c conflict.txt',
    '? notes.md',
    ''
  ].join('\0')
  const r = parseStatus(out)
  assert.equal(r.branch, 'main')
  assert.equal(r.upstream, 'origin/main')
  assert.deepEqual([r.ahead, r.behind], [2, 1])
  assert.deepEqual(r.staged, [{ path: 'src/a b.js', status: 'M' }, { path: 'new.txt', status: 'R', orig: 'old.txt' }])
  assert.deepEqual(r.changes, [{ path: 'README.md', status: 'M' }, { path: 'notes.md', status: 'U', untracked: true }])
  assert.deepEqual(r.conflicts, [{ path: 'conflict.txt', status: '!' }])
})

test('safeRelPath', () => {
  assert.ok(safeRelPath(path.resolve('/r'), 'a/b.txt'))
  assert.ok(!safeRelPath('/r', '../x'))
  assert.ok(!safeRelPath('/r', '/etc/passwd'))
  assert.ok(!safeRelPath('/r', ''))
})

test('folder changes reuse one preview across files, stages and repositories and isolate pins', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'workspace-diff-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const handlers = {}
  const opened = []
  const worker = activate({
    log() {},
    panels: { handle: (name, fn) => { handlers[name] = fn }, post() {} },
    host: {
      async call(method, params) {
        if (method === 'workspace.readContext') return { workspaceId: 'w' }
        if (method === 'workspace.list') return { workspaces: [{ id: 'w', kind: 'folder', path: root }] }
        if (method === 'settings.get') return { settings: {} }
      }
    }
  }, async target => {
    assert.equal(path.dirname(path.dirname(target)), path.join(root, '.orca-workspace-changes'))
    opened.push(target)
    return JSON.parse(await readFile(target, 'utf8'))
  })
  t.after(() => worker.dispose())
  const file = '[page] café.txt'
  const notes = 'notes.txt'
  const [one, two] = ['api', 'web'].map(name => path.join(root, name))
  for (const repo of [one, two]) {
    await mkdir(repo)
    await git(repo, ['init', '-q'])
    await writeFile(path.join(repo, file), path.basename(repo) + '\n')
  }
  await git(one, ['add', '.'])
  await writeFile(path.join(one, file), 'modified\n')
  await writeFile(path.join(one, notes), 'notes\n')
  await handlers['scm.status']()
  const open = handlers['scm.openDiff']
  const read = handlers['scm.preview']
  const preview = await open({ repo: one, path: file })
  const previewPath = opened[0]
  assert.equal(path.basename(previewPath), 'Changes.orcadiff')
  const working = await read(preview)
  assert.match(working.text, /-api\n\+modified/)
  assert.deepEqual(await read({ ...preview, revision: working.revision }), { unchanged: true })

  const pins = []
  const pinPaths = []
  for (const [repo, name, staged, text] of [
    [one, file, false, /\+modified/], [one, file, true, /\+api/],
    [one, notes, false, /\+notes/], [two, file, false, /\+web/]
  ]) {
    const tab = await open({ repo, path: name, staged, pinned: true })
    const target = opened.at(-1)
    assert.equal(path.basename(target), `${name} (${staged ? 'staged' : 'working'}).orcadiff`)
    pins.push({ tab, text })
    pinPaths.push(target)
  }
  assert.equal(new Set([preview.id, ...pins.map(({ tab }) => tab.id)]).size, 5)
  assert.equal(new Set([previewPath, ...pinPaths]).size, 5)
  assert.deepEqual(await open({ repo: one, path: file, pinned: true }), pins[0].tab)
  assert.equal(opened.at(-1), pinPaths[0])

  for (const [repo, name, staged, text] of [[one, notes, false, /\+notes/], [one, file, true, /\+api/], [two, file, false, /\+web/]]) {
    assert.deepEqual(await open({ repo, path: name, staged }), preview)
    assert.equal(opened.at(-1), previewPath)
    const current = await read({ ...preview, revision: working.revision })
    assert.equal(current.repo, repo)
    assert.equal(current.path, name)
    assert.equal(current.staged, staged)
    assert.match(current.text, text)
  }
  for (const { tab, text } of pins) assert.match((await read(tab)).text, text)
  await writeFile(path.join(two, file), 'second edit\n')
  assert.match((await read(preview)).text, /\+second edit/)
  await git(two, ['add', '.'])
  assert.equal((await read(preview)).text, '')
  await Promise.all([open({ repo: one, path: file }), open({ repo: two, path: file, staged: true })])
  assert.deepEqual(opened.slice(-2), [previewPath, previewPath])
  assert.match((await read(preview)).text, /\+second edit/)
  assert.match((await read(pins[0].tab)).text, /\+modified/)
  await assert.rejects(open({ repo: one, path: '../web/wrong' }), /Bad file path/)
  await assert.rejects(open({ repo: root, path: 'api/file' }), /Unknown repository/)
  await assert.rejects(open({ repo: one, path: 'absent' }), /no longer available/)
  const slot = path.dirname(previewPath)
  await rename(slot, slot + '-moved')
  await symlink(slot + '-moved', slot, process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(open({ repo: one, path: file }), /linked preview directory/)
})

async function previewRepo(t) {
  const repo = await realpath(await mkdtemp(path.join(tmpdir(), 'workspace-context-')))
  t.after(() => rm(repo, { recursive: true, force: true }))
  const handlers = {}
  const events = []
  const run = async (args, options) => {
    const { code, stdout, stderr } = await git(repo, args, options)
    assert.equal(code, 0, stderr)
    return stdout
  }
  await run(['init', '-q'])
  await run(['config', 'core.autocrlf', 'false'])
  await run(['config', 'commit.gpgsign', 'false'])
  await run(['config', 'core.hooksPath', process.platform === 'win32' ? 'NUL' : '/dev/null'])
  await run(['config', 'user.name', 'Test'])
  await run(['config', 'user.email', 'test@example.invalid'])
  const worker = activate({
    log() {},
    panels: { handle: (name, fn) => { handlers[name] = fn }, post: (name, payload) => events.push({ name, payload }) },
    host: {
      async call(method) {
        if (method === 'workspace.readContext') return { workspaceId: 'w' }
        if (method === 'workspace.list') return { workspaces: [{ id: 'w', kind: 'folder', path: repo }] }
        if (method === 'settings.get') return { settings: {} }
      }
    }
  }, async target => JSON.parse(await readFile(target, 'utf8')))
  t.after(() => worker.dispose())
  await handlers['scm.status']()
  return { repo, handlers, events, run, open: (file, options) => handlers['scm.openDiff']({ repo, path: file, ...options }) }
}

test('prepared diffs reuse one patch across pinning and verify the current file before opening', async t => {
  const { repo, handlers, events, run, open } = await previewRepo(t)
  const { 'scm.prepareDiff': prepare, 'scm.preview': preview } = handlers
  const file = 'prepared.js'
  const absolute = path.join(repo, file)
  await writeFile(absolute, 'const value = 1\n')
  await run(['add', '--', file])
  await run(['commit', '-qm', 'initial'])
  await writeFile(absolute, 'const value = 2\n')

  const trace = path.join(repo, '.git', 'preview.trace')
  const previousTrace = process.env.GIT_TRACE
  process.env.GIT_TRACE = trace
  t.after(() => {
    if (previousTrace === undefined) delete process.env.GIT_TRACE
    else process.env.GIT_TRACE = previousTrace
  })

  assert.deepEqual(await prepare({ repo, path: file, untracked: true }), { ok: true })
  assert.equal(events.some(event => event.name === 'scm.changed'), false)
  const pinned = await open(file, { pinned: true })
  const first = await preview(pinned)
  assert.equal(first.untracked, false)
  assert.match(first.text, /\+const value = 2/)
  const commands = [...(await readFile(trace, 'utf8')).matchAll(/built-in: git (?:--[\w-]+ )*(status|check-attr|diff) /g)]
  assert.deepEqual(commands.map(match => match[1]).sort(), ['check-attr', 'check-attr', 'check-attr', 'diff', 'status', 'status', 'status'])
  assert.deepEqual(await preview({ ...pinned, revision: first.revision }), { unchanged: true })

  await prepare({ repo, path: file })
  await writeFile(absolute, 'const value = 3\n')
  const live = await preview(await open(file))
  assert.match(live.text, /\+const value = 3/)
  assert.doesNotMatch(live.text, /\+const value = 2/)
  assert.notEqual(live.revision, first.revision)

  const indexBlob = (await run(['hash-object', '-w', '--stdin'], { input: 'const value = 2\n' })).trim()
  assert.deepEqual(await prepare({ repo, path: file }), { ok: true })
  const working = await open(file)
  await run(['update-index', '--cacheinfo', `100644,${indexBlob},${file}`])
  const afterIndexChange = await preview(working)
  assert.match(afterIndexChange.text, /^-const value = 2$/m)
  assert.match(afterIndexChange.text, /^\+const value = 3$/m)

  await prepare({ repo, path: file })
  await run(['add', '--', file])
  await assert.rejects(open(file), /no longer available/)
  assert.match((await preview(await open(file, { staged: true }))).text, /\+const value = 3/)
  await assert.rejects(prepare({ repo, path: '../another-file' }), /Bad file path/)
})

test('a late double click restores the shared file and pinned previews pick up edits during open', async t => {
  const { repo, handlers, events, run, open } = await previewRepo(t)
  const { 'scm.prepareDiff': prepare, 'scm.preview': preview, 'scm.previewActive': acknowledge } = handlers
  const first = 'first.js'
  const second = 'second.js'
  const target = path.join(repo, second)
  await writeFile(path.join(repo, first), 'original\n')
  await writeFile(target, 'original\n')
  await run(['add', '.'])
  await run(['commit', '-qm', 'initial'])
  await writeFile(path.join(repo, first), 'first edit\n')
  await writeFile(target, 'second edit\n')

  const shared = await open(first)
  assert.equal((await preview(shared)).path, first)
  const pending = prepare({ repo, path: second })
  const probe = events.at(-1)
  assert.equal(probe.name, 'scm.previewProbe')
  assert.equal(probe.payload.id, shared.id)
  await acknowledge(probe.payload)
  assert.deepEqual(await open(second, { click: 3 }), shared)
  assert.deepEqual(await pending, { ok: true, shared: true })
  assert.equal((await preview(shared)).path, second)
  const pin = await open(second, { click: 3, pinned: true })
  assert.notEqual(pin.id, shared.id)
  assert.equal((await preview(shared)).path, first)
  assert.equal((await preview(pin)).path, second)

  const closed = prepare({ repo, path: second })
  await acknowledge(probe.payload)
  assert.deepEqual(await closed, { ok: true })
  await open(second, { pinned: true })
  await writeFile(target, 'changed while opening\n')
  assert.match((await preview(pin)).text, /\+changed while opening/)
})

test('status keeps working changes live and refreshes discovery and metadata on demand', async t => {
  const { repo, handlers, events, run } = await previewRepo(t)
  const status = handlers['scm.status']
  await run(['commit', '--allow-empty', '-qm', 'initial'])
  const initial = (await status()).repos[0]
  await run(['branch', 'external'])
  await writeFile(path.join(repo, 'notes.txt'), 'new file\n')
  const nested = path.join(repo, 'nested')
  await mkdir(nested)
  assert.equal((await git(nested, ['init', '-q'])).code, 0)
  const cached = (await status()).repos
  assert.deepEqual(cached.map(r => r.path), [repo])
  assert.deepEqual(cached[0].branches, initial.branches)
  assert.ok(cached[0].changes.some(change => change.path === 'notes.txt' && change.untracked))
  const forced = (await status({ skip: [repo], force: true })).repos
  assert.deepEqual(forced.map(r => r.path), [repo, nested])
  assert.ok(forced[0].branches.local.some(branch => branch.name === 'external'))
  const tip = (await run(['commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'side branch'])).trim()
  await run(['update-ref', 'refs/heads/external', tip])
  const [moved, skipped] = (await status({ refreshRepos: [repo], skip: [nested] })).repos
  assert.deepEqual(skipped, { path: nested, stale: true })
  assert.equal(moved.oid, initial.oid)
  assert.deepEqual(moved.branches.local, forced[0].branches.local)
  assert.notEqual(moved.branches.revision, forced[0].branches.revision)

  await handlers['scm.run']({ repo, action: 'addRemote', name: 'local', url: nested })
  assert.ok(events.some(event => event.name === 'scm.refresh' && event.payload.repo === repo))
  assert.deepEqual((await status()).repos[0].remotes, ['local'])
  await rm(nested, { recursive: true })
  assert.deepEqual((await status()).repos.map(r => r.path), [repo])
})

test('status counts unpublished commits on a branch with no upstream', async t => {
  const { repo, handlers, run } = await previewRepo(t)
  const status = async options => (await handlers['scm.status'](options)).repos[0]
  const bare = path.join(repo, '.git', 'remote.git')
  await run(['init', '-q', '--bare', '-b', 'published', bare])
  await run(['remote', 'add', 'local', bare])
  assert.equal((await status({ force: true })).unpublishedCommits, 0)

  await run(['commit', '--allow-empty', '-qm', 'initial'])
  assert.equal((await status()).unpublishedCommits, 1)
  await run(['commit', '--allow-empty', '-qm', 'published tip'])
  assert.equal((await status()).unpublishedCommits, 2)
  await run(['push', '-q', 'local', 'HEAD:refs/heads/published'])
  await run(['switch', '--no-track', '-qc', 'draft', 'HEAD~'])
  const known = await status()
  assert.deepEqual([known.upstream, known.ahead, known.unpublishedCommits], [null, 0, 0])

  await run(['commit', '--allow-empty', '-qm', 'local draft'])
  const unpublished = await status()
  assert.deepEqual([unpublished.upstream, unpublished.ahead, unpublished.unpublishedCommits], [null, 0, 1])

  await run(['switch', '--detach', '-q'])
  assert.equal((await status()).unpublishedCommits, 0)
  await run(['switch', '-q', 'draft'])
  await handlers['scm.run']({ repo, action: 'sync', syncTarget: { branch: 'draft', upstream: null } })
  const published = await status()
  assert.deepEqual([published.upstream, published.ahead, published.unpublishedCommits], ['local/draft', 0, 0])
})

test('sync rejects a stale branch or upstream before mutating the repository', async t => {
  const { repo, handlers, run } = await previewRepo(t)
  const action = (name, extra) => handlers['scm.run']({ repo, action: name, ...extra })
  const bare = path.join(repo, '.git', 'remote.git')
  await run(['symbolic-ref', 'HEAD', 'refs/heads/main'])
  await run(['commit', '--allow-empty', '-qm', 'base'])
  const initialHead = await run(['rev-parse', 'HEAD'])
  await run(['init', '-q', '--bare', '-b', 'main', bare])
  await run(['remote', 'add', 'origin', bare])
  await run(['push', '-qu', 'origin', 'main'])
  const syncTarget = { branch: 'main', upstream: 'origin/main' }
  const commit = { message: 'pending commit', all: true, then: 'sync', syncTarget }

  await assert.rejects(action('sync'), { code: 'invalid_params' })
  await run(['switch', '-qc', 'other'])
  await writeFile(path.join(repo, 'pending.txt'), 'pending\n')
  await assert.rejects(action('sync', { syncTarget }), { code: 'conflict' })
  await assert.rejects(action('commit', commit), { code: 'conflict' })
  await run(['switch', '-q', 'main'])
  await run(['branch', '--unset-upstream'])
  await assert.rejects(action('sync', { syncTarget }), { code: 'conflict' })
  await assert.rejects(action('commit', commit), { code: 'conflict' })
  assert.equal(await run(['rev-parse', 'HEAD']), initialHead)
  assert.equal((await run(['status', '--short'])).trim(), '?? pending.txt')
  assert.equal((await run(['--git-dir', bare, 'show-ref', '--heads'])).trim(), `${initialHead.trim()} refs/heads/main`)
  assert.deepEqual((await handlers['scm.output']()).entries, [])
})

test('pull requires a fast-forward and sync merges and pushes only after a successful pull', async t => {
  const { repo, handlers, run } = await previewRepo(t)
  const action = (name, extra) => handlers['scm.run']({ repo, action: name, ...extra })
  const sync = () => action('sync', { syncTarget: { branch: 'main', upstream: 'origin/main' } })
  const bare = path.join(repo, '.git', 'remote.git')
  const peer = path.join(repo, '.git', 'peer')
  const peerRun = async args => {
    const { code, stdout, stderr } = await git(peer, args)
    assert.equal(code, 0, stderr)
    return stdout.trim()
  }
  const status = async () => (await handlers['scm.status']()).repos[0]
  const remoteTip = async () => (await run(['--git-dir', bare, 'rev-parse', 'refs/heads/main'])).trim()

  await run(['symbolic-ref', 'HEAD', 'refs/heads/main'])
  await writeFile(path.join(repo, 'notes.txt'), 'base\n')
  await run(['add', 'notes.txt'])
  await run(['commit', '-qm', 'base'])
  await run(['init', '-q', '--bare', '-b', 'main', bare])
  await run(['remote', 'add', 'origin', bare])
  await run(['push', '-qu', 'origin', 'main'])
  await run(['clone', '-q', bare, peer])
  await peerRun(['config', 'user.name', 'Test'])
  await peerRun(['config', 'user.email', 'test@example.invalid'])

  await peerRun(['commit', '--allow-empty', '-qm', 'first incoming commit'])
  await peerRun(['push', '-q'])
  await action('pull')
  assert.equal((await run(['rev-parse', 'HEAD'])).trim(), await remoteTip())

  await run(['commit', '--allow-empty', '-qm', 'outgoing commit'])
  const localParent = (await run(['rev-parse', 'HEAD'])).trim()
  await peerRun(['commit', '--allow-empty', '-qm', 'divergent incoming commit'])
  await peerRun(['push', '-q'])
  const remoteParent = await remoteTip()
  await run(['config', 'pull.rebase', 'true'])
  await assert.rejects(action('pull'), /fast-forward/i)
  await assert.rejects(action('pullFrom', { ref: 'origin/main' }), /fast-forward/i)
  assert.equal((await run(['rev-parse', 'HEAD'])).trim(), localParent)
  const divergent = await status()
  assert.deepEqual([divergent.behind, divergent.ahead, divergent.state], [1, 1, null])
  await run(['config', '--unset', 'pull.rebase'])
  await run(['config', 'pull.ff', 'only'])
  await assert.rejects(sync(), /fast-forward/i)
  assert.equal(await remoteTip(), remoteParent)
  await run(['config', '--unset', 'pull.ff'])

  await sync()
  assert.equal((await run(['show', '-s', '--format=%P'])).trim(), `${localParent} ${remoteParent}`)
  assert.equal((await run(['rev-parse', 'HEAD'])).trim(), await remoteTip())
  const synced = await status()
  assert.deepEqual([synced.behind, synced.ahead], [0, 0])

  await peerRun(['pull', '--ff-only', '-q'])
  await writeFile(path.join(peer, 'notes.txt'), 'remote edit\n')
  await peerRun(['commit', '-qam', 'conflicting remote edit'])
  await peerRun(['push', '-q'])
  const conflictingTip = await remoteTip()
  await writeFile(path.join(repo, 'notes.txt'), 'local edit\n')
  await run(['commit', '-qam', 'conflicting local edit'])
  const output = async () => (await handlers['scm.output']()).entries
  const beforeConflict = (await output()).length
  await assert.rejects(sync(), { code: 'action_failed' })
  assert.equal((await status()).state, 'merge')
  assert.equal(await remoteTip(), conflictingTip)
  const conflictOutput = (await output()).slice(beforeConflict)
  assert.deepEqual(conflictOutput.map(entry => entry.cmd), ['git pull --no-rebase'])
  assert.match(conflictOutput[0].text, /automatic merge failed/i)
})

test('repository commit history interleaves dated merge parents across pages anchored to the original head', async t => {
  const { repo, handlers, run } = await previewRepo(t)
  const log = (options) => handlers['scm.log']({ repo, limit: 2, ...options })
  const commit = (branch, mark, subject, seconds, parents = []) => [
    `commit refs/heads/${branch}`,
    `mark :${mark}`,
    `committer Test <test@example.invalid> ${1700000000 + seconds} +0000`,
    `data ${Buffer.byteLength(subject)}`,
    subject,
    ...parents.map((parent, index) => `${index ? 'merge' : 'from'} :${parent}`),
    ''
  ].join('\n')
  const mainSubject = 'main tip\u001fwith a separator'
  await run(['symbolic-ref', 'HEAD', 'refs/heads/graph-main'])
  await run(['fast-import', '--quiet'], { input: [
    commit('graph-main', 1, 'initial', 10),
    commit('graph-main', 2, 'main change', 20, [1]),
    commit('side', 3, 'side change', 30, [1]),
    commit('graph-main', 4, mainSubject, 40, [2]),
    commit('side', 5, 'side tip', 50, [3]),
    commit('graph-main', 6, 'merge', 25, [4, 5])
  ].join('\n') })
  const [head, mainTip, sideTip, mainChange, sideChange, root] = (await run([
    'rev-parse', 'HEAD', 'HEAD^1', 'HEAD^2', 'HEAD^1^', 'HEAD^2^', 'HEAD^1^^'
  ])).trim().split('\n')
  await run(['update-ref', 'refs/remotes/origin/side', sideTip])
  await run(['tag', '-am', 'release', 'release', sideChange])

  const first = await log()
  assert.deepEqual(first.nextCursor, { head, offset: 2 })
  assert.equal(first.commits[0].refs, 'HEAD -> refs/heads/graph-main')
  assert.deepEqual(new Set(first.commits[1].refs.split(', ')), new Set(['refs/heads/side', 'refs/remotes/origin/side']))
  assert.deepEqual(Object.keys(first.commits[0]).sort(), ['author', 'hash', 'oid', 'parents', 'refs', 'subject', 'when'])
  await run(['commit', '--allow-empty', '-qm', 'new head'])
  const middle = await log({ cursor: first.nextCursor })
  assert.deepEqual(middle.nextCursor, { head, offset: 4 })
  assert.equal(middle.commits[1].refs, 'tag: refs/tags/release')
  const last = await log({ cursor: middle.nextCursor })
  assert.equal(last.nextCursor, null)
  const rows = [...first.commits, ...middle.commits, ...last.commits]
  assert.deepEqual(rows.map(({ oid, parents, subject }) => ({ oid, parents, subject })), [
    { oid: head, parents: [mainTip, sideTip], subject: 'merge' },
    { oid: sideTip, parents: [sideChange], subject: 'side tip' },
    { oid: mainTip, parents: [mainChange], subject: mainSubject },
    { oid: sideChange, parents: [root], subject: 'side change' },
    { oid: mainChange, parents: [root], subject: 'main change' },
    { oid: root, parents: [], subject: 'initial' }
  ])
  for (const row of rows) {
    assert.match(row.hash, /^[0-9a-f]+$/)
    assert.ok(row.oid.startsWith(row.hash))
    assert.equal(row.author, 'Test')
    assert.ok(row.when)
  }

  const refreshed = await log()
  assert.deepEqual(refreshed.commits.map(row => row.subject), ['new head', 'merge'])
  assert.deepEqual(refreshed.nextCursor, { head: refreshed.commits[0].oid, offset: 2 })
  assert.deepEqual(refreshed.commits[0].parents, [head])
})

test('repository commit history handles an unborn branch and reports invalid or stale cursors', async t => {
  const { repo, handlers, run } = await previewRepo(t)
  const log = (options) => handlers['scm.log']({ repo, ...options })
  assert.deepEqual(await log(), { commits: [], nextCursor: null })
  await run(['commit', '--allow-empty', '-qm', 'initial'])
  const head = (await run(['rev-parse', 'HEAD'])).trim()
  assert.equal((await log()).nextCursor, null)

  for (const cursor of [null, {}, { head: '--all', offset: 1 }, { head: head.slice(0, 7), offset: 1 },
    ...[undefined, 0, -1, 0.5, '1', 0x80000000].map(offset => ({ head, offset }))]) {
    await assert.rejects(log({ cursor }), { code: 'invalid_params', message: /Refresh/ })
  }
  await assert.rejects(log({ cursor: { head: '0'.repeat(head.length), offset: 1 } }),
    { code: 'action_failed', message: /Refresh/ })
  await assert.rejects(log({ cursor: { head, offset: 1 } }), { code: 'action_failed', message: /Refresh/ })
})

test('commit previews use historical paths and the first parent across renames, additions and deletions', async t => {
  const { repo, handlers, run, open } = await previewRepo(t)
  const { 'scm.preview': preview, 'scm.context': context, 'scm.patchPage': page, 'scm.show': show, 'scm.log': log,
    'scm.hunk': hunk, 'scm.navigate': navigate } = handlers
  const old = '[old].txt'
  const file = '[renamed].txt'
  const values = Array.from({ length: 25 }, (_, i) => `line ${i + 1}`)
  await writeFile(path.join(repo, old), values.join('\n') + '\n')
  const extras = Array.from({ length: 8 }, (_, i) => `related-${i}.txt`)
  await Promise.all(extras.map(name => writeFile(path.join(repo, name), name + '\n')))
  await run(['add', '-A'])
  await run(['commit', '-qm', 'original'])
  const first = (await run(['rev-parse', 'HEAD'])).trim()
  await rename(path.join(repo, old), path.join(repo, file))
  await run(['add', '-A'])
  await run(['commit', '-qm', 'rename'])
  const renameCommit = (await run(['rev-parse', 'HEAD'])).trim()
  const main = (await run(['branch', '--show-current'])).trim()
  await run(['switch', '-qc', 'side'])
  const longLine = 'x'.repeat(212_000)
  await writeFile(path.join(repo, file), 'side version\n')
  await run(['commit', '-qam', 'side edit'])
  await run(['switch', '-q', main])
  await writeFile(path.join(repo, file), 'main version\n')
  await writeFile(path.join(repo, 'main.txt'), 'main only\n')
  await run(['add', '-A'])
  await run(['commit', '-qm', 'main edit'])
  assert.equal((await git(repo, ['merge', '-q', '--no-ff', '--no-edit', 'side'])).code, 1)
  await writeFile(path.join(repo, file), longLine + '\n')
  await run(['add', '-A'])
  await run(['commit', '-qm', 'resolved merge'])
  const merge = (await run(['rev-parse', 'HEAD'])).trim()
  await run(['rm', '-q', '--', file])
  await run(['commit', '-qm', 'delete'])
  const deletion = (await run(['rev-parse', 'HEAD'])).trim()
  const attributes = path.join(repo, '.gitattributes')
  await writeFile(attributes, '*.txt -diff\n')

  const history = (await log({ repo, path: file })).commits
  const renamedHistory = history.find(commit => commit.subject === 'rename')
  assert.equal(renamedHistory?.orig, old)
  assert.deepEqual(Object.keys(renamedHistory).sort(), ['author', 'hash', 'orig', 'path', 'refs', 'subject', 'when'])
  assert.equal(history.find(commit => commit.subject === 'original')?.path, old)
  assert.equal(history.find(commit => commit.subject === 'resolved merge')?.path, file)
  assert.deepEqual((await show({ repo, hash: merge })).files, [{ status: 'M', path: file }])

  const tab = await open(old, { hash: first.slice(0, 8) })
  const added = await preview(tab)
  assert.equal(added.commit, first)
  assert.equal(added.status, 'A')
  assert.deepEqual(context({ ...tab, revision: added.revision, start: 20, count: 2 }), { lines: values.slice(19, 21) })
  const renamedTab = await open(file, { hash: renameCommit, orig: old })
  assert.notEqual(renamedTab.id, tab.id)
  const renamed = await preview(renamedTab)
  assert.equal(renamed.orig, old)
  assert.match(renamed.text, /similarity index 100%/)
  assert.match(renamed.text, /rename from \[old\]\.txt/)
  await assert.rejects(open(file, { hash: renameCommit, orig: 'wrong.txt' }), { code: 'unavailable' })
  await assert.rejects(open(file, { hash: renameCommit, orig: '../old.txt' }), { code: 'invalid_params' })

  const pin = await open(file, { hash: merge, pinned: true })
  const deleted = await open(file, { hash: deletion, pinned: true })
  assert.notEqual(pin.id, deleted.id)
  const read = await preview(pin)
  assert.equal(read.commit, merge)
  assert.equal(read.lineCount, 1)
  assert.ok(read.patchLength > read.text.length)
  assert.match(page({ ...pin, revision: read.revision, offset: read.text.length }).text, /x+\n$/)
  const removed = await preview(deleted)
  assert.equal(removed.status, 'D')
  assert.equal(removed.lineCount, 0)
  assert.equal(read.canEditHunks, undefined)
  await assert.rejects(hunk({ ...pin, revision: read.revision, index: 0, action: 'stage' }), { code: 'invalid_params' })
  assert.throws(() => navigate({ ...pin, revision: read.revision, direction: -1 }), { code: 'invalid_params' })
  for (const name of extras) await preview(await open(name, { hash: first, pinned: true }))
  assert.match((await page({ ...pin, revision: read.revision, offset: read.text.length })).text, /x+\n$/)
  assert.deepEqual(await context({ ...deleted, revision: removed.revision, start: 1, count: 1 }), { lines: [] })
  assert.deepEqual(await preview({ ...pin, revision: read.revision }), { unchanged: true })
  await rm(attributes)
  assert.equal(await run(['status', '--porcelain']), '')
})

test('commit review navigates a large file list in one read-only tab and rejects stale selections', async t => {
  const { repo, handlers, run, open } = await previewRepo(t)
  const changes = Array.from({ length: 1000 }, (_, i) =>
    `M 100644 inline folder-${String(i).padStart(4, '0')}/file.txt\ndata ${String(i).length}\n${i}\n`)
  await run(['fast-import', '--quiet'], { input: [
    'commit refs/heads/review', 'committer Test <test@example.invalid> 1700000000 +0000',
    'data 6', 'Review', changes.join(''), ''
  ].join('\n') })
  const hash = (await run(['rev-parse', 'review'])).trim()
  const preview = handlers['scm.preview']
  const start = performance.now()
  const tab = await handlers['scm.openReview']({ repo, hash })
  const first = await preview(tab)
  const loaded = performance.now()
  assert.equal(first.review.subject, 'Review')
  assert.equal(first.review.hash, hash)
  assert.equal(first.review.files.length, 1000)
  assert.equal(first.review.index, 0)
  assert.equal(first.path, 'folder-0000/file.txt')
  assert.match(first.text, /^\+0$/m)
  assert.equal(first.canEditHunks, undefined)
  const select = (index, revision = first.revision) => handlers['scm.reviewFile']({ ...tab, index, revision })
  await assert.rejects(select(1000), { code: 'invalid_params' })
  const last = await select(999)
  t.diagnostic(`1,000 files: first preview ${Math.round(loaded - start)} ms, jump to last file ${Math.round(performance.now() - loaded)} ms`)
  assert.deepEqual(last.review, { index: 999 })
  assert.equal(last.path, 'folder-0999/file.txt')
  assert.match(last.text, /^\+999$/m)
  await assert.rejects(select(1), { code: 'unavailable' })
  const refreshed = await preview(tab)
  assert.equal(refreshed.review.index, 999)
  assert.equal(refreshed.review.files.length, 1000)
  assert.deepEqual(await preview({ ...tab, revision: last.revision }), { unchanged: true })
  assert.deepEqual(handlers['scm.context']({ ...tab, revision: last.revision, start: 1, count: 1 }), { lines: ['999'] })
  const single = await open(first.path, { hash, pinned: true })
  assert.notEqual(single.id, tab.id)
  await assert.rejects(handlers['scm.reviewFile']({ ...single, index: 0, revision: last.revision }), { code: 'unavailable' })
  const empty = (await run(['commit-tree', hash + '^{tree}', '-p', hash, '-m', 'empty'])).trim()
  assert.deepEqual(await handlers['scm.openReview']({ repo, hash: empty }), { empty: true })
})

test('compares a selected commit with local upstream, merge base, and explicit refs', async t => {
  const { repo, handlers, run, open } = await previewRepo(t)
  const compare = (hash, mode, ref) => handlers['scm.compare']({ repo, hash, mode, ref })
  const { 'scm.preview': preview, 'scm.context': context, 'scm.hunk': hunk } = handlers
  const currentCommit = async () => (await run(['rev-parse', 'HEAD'])).trim()
  const original = '[old].txt'
  const file = '[new].txt'
  const lines = Array.from({ length: 25 }, (_, i) => `line ${i + 1}`)
  await writeFile(path.join(repo, original), lines.join('\n') + '\n')
  await run(['add', '.'])
  await run(['commit', '-qm', 'fork point'])
  const fork = await currentCommit()
  const branch = (await run(['branch', '--show-current'])).trim()
  await run(['remote', 'add', 'origin', '.'])
  await run(['switch', '-qc', 'upstream'])
  const remoteLines = lines.with(3, 'upstream line')
  await writeFile(path.join(repo, original), remoteLines.join('\n') + '\n')
  await writeFile(path.join(repo, 'remote.txt'), 'upstream only\n')
  await run(['add', '.'])
  await run(['commit', '-qm', 'upstream changed'])
  const upstream = await currentCommit()
  await run(['update-ref', 'refs/remotes/origin/upstream', upstream])
  await run(['switch', '-q', branch])
  await run(['branch', '--set-upstream-to=origin/upstream'])
  await run(['tag', '-am', 'annotated fork', 'fork-point', fork])
  await rename(path.join(repo, original), path.join(repo, file))
  const selectedLines = lines.with(20, 'selected line')
  await writeFile(path.join(repo, file), selectedLines.join('\n') + '\n')
  await run(['add', '-A'])
  await run(['commit', '-qm', 'selected change'])
  const selected = await currentCommit()
  await writeFile(path.join(repo, file), 'at HEAD\n')
  await run(['commit', '-qam', 'current HEAD'])
  const head = await currentCommit()

  const renamed = { status: 'R', orig: original, path: file }
  const remote = await compare(selected.slice(0, 8), 'remote')
  assert.deepEqual(remote, {
    base: upstream, hash: selected, baseLabel: 'origin/upstream',
    files: [renamed, { status: 'D', path: 'remote.txt' }]
  })
  const mergeBase = await compare(selected, 'mergeBase')
  assert.deepEqual(mergeBase, { base: fork, hash: selected, baseLabel: 'Merge base with origin/upstream', files: [renamed] })
  for (const ref of ['fork-point', 'refs/tags/fork-point', fork.slice(0, 8)]) {
    assert.deepEqual(await compare(selected, 'ref', ref), { ...mergeBase, baseLabel: ref })
  }
  for (const ref of ['upstream', 'origin/upstream', 'refs/remotes/origin/upstream']) {
    assert.deepEqual(await compare(selected, 'ref', ref), { ...remote, baseLabel: ref })
  }
  assert.deepEqual(await compare(selected, 'ref', 'HEAD'), {
    base: head, hash: selected, baseLabel: 'HEAD', files: [{ status: 'M', path: file }]
  })
  assert.deepEqual((await compare(selected, 'ref', selected)).files, [])
  for (const ref of ['--all', 'HEAD~1', 'missing-branch']) {
    await assert.rejects(compare(selected, 'ref', ref), { code: 'invalid_params' })
  }
  await assert.rejects(compare(selected, 'other'), { code: 'invalid_params' })

  const pin = (base) => open(file, { base, hash: selected, orig: original, pinned: true })
  const remoteTab = await pin(remote.base)
  const forkTab = await pin(mergeBase.base)
  assert.notEqual(remoteTab.id, forkTab.id)
  assert.notEqual(forkTab.id, (await pin(undefined)).id)
  assert.deepEqual(await pin(upstream.slice(0, 8)), remoteTab)
  const remoteDiff = await preview(remoteTab)
  assert.equal(remoteDiff.commit, selected)
  assert.equal(remoteDiff.base, upstream)
  assert.equal(remoteDiff.orig, original)
  assert.equal(remoteDiff.canEditHunks, undefined)
  assert.match(remoteDiff.text, /-upstream line\n\+line 4/)
  assert.match(remoteDiff.text, /-line 21\n\+selected line/)
  assert.doesNotMatch((await preview(forkTab)).text, /upstream line/)
  assert.deepEqual(await context({ ...remoteTab, revision: remoteDiff.revision, start: 20, count: 3 }),
    { lines: selectedLines.slice(19, 22) })
  assert.deepEqual(await preview({ ...remoteTab, revision: remoteDiff.revision }), { unchanged: true })
  await assert.rejects(hunk({ ...remoteTab, revision: remoteDiff.revision, index: 0, action: 'stage' }), { code: 'invalid_params' })
  await assert.rejects(open(file, { base: fork }), { code: 'invalid_params' })
  await assert.rejects(pin('HEAD~1'), { code: 'invalid_params' })
  await run(['switch', '--detach', '-q', head])
  await assert.rejects(compare(selected, 'remote'), { code: 'unavailable', message: /upstream/ })
})

test('copies a full commit message and creates tags at the selected commit or HEAD', async t => {
  const { repo, handlers, run } = await previewRepo(t)
  const getMeta = hash => handlers['scm.commitMeta']({ repo, hash })
  const tag = (name, options) => handlers['scm.run']({ repo, action: 'createTag', name, ...options })
  const original = 'Subject\n\n  Indented body\nSecond line\u001fwith a separator\n\n'
  await run(['commit', '--allow-empty', '-q', '--cleanup=verbatim', '-F', '-'], { input: original })
  const selected = (await run(['rev-parse', 'HEAD'])).trim()
  await run(['commit', '--allow-empty', '-qm', 'current HEAD'])
  const head = (await run(['rev-parse', 'HEAD'])).trim()

  assert.deepEqual(await getMeta(selected.slice(0, 8)), { hash: selected, message: original })
  assert.equal((await handlers['scm.show']({ repo, hash: selected })).message, original.trim())
  await tag('historical', { hash: selected.slice(0, 8) })
  assert.equal((await run(['rev-parse', 'refs/tags/historical'])).trim(), selected)
  await tag('annotated', { hash: selected, message: 'annotation' })
  assert.equal((await run(['rev-parse', 'refs/tags/annotated^{commit}'])).trim(), selected)
  assert.equal((await run(['cat-file', '-t', 'refs/tags/annotated'])).trim(), 'tag')
  await tag('current')
  assert.equal((await run(['rev-parse', 'refs/tags/current'])).trim(), head)
  await run(['branch', '00000000'])
  for (const hash of ['--all', 'HEAD', '00000000']) {
    await assert.rejects(tag('invalid', { hash }), { code: 'invalid_params' })
    await assert.rejects(getMeta(hash), { code: 'invalid_params' })
  }
  assert.equal(await run(['tag', '--list', 'invalid']), '')
})

test('hunk actions apply only the selected current hunk of tracked text', async t => {
  const { repo, handlers, events, run, open } = await previewRepo(t)
  const { 'scm.preview': preview, 'scm.hunk': hunk, 'scm.navigate': navigate } = handlers
  const file = '[content].txt'
  const target = path.join(repo, file)
  const other = path.join(repo, 'other.txt')
  const lines = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`)
  await writeFile(target, lines.join('\n') + '\n')
  await writeFile(other, lines.join('\n') + '\n')
  await run(['add', '-A'])
  await run(['commit', '-qm', 'original'])
  lines[2] = 'first edit'
  lines[31] = 'second edit'
  await writeFile(target, lines.join('\n') + '\n')
  await writeFile(other, lines.join('\n') + '\n')
  const tab = await open(file)
  let read = await preview(tab)
  assert.equal(read.canEditHunks, true)
  assert.deepEqual(navigate({ ...tab, revision: read.revision, direction: 1 }), { ok: true })
  assert.deepEqual(events.at(-1), { name: 'scm.navigate', payload: { repo, path: file, staged: false, direction: 1 } })
  await assert.rejects(hunk({ ...tab, revision: read.revision, index: 2, action: 'stage' }), { code: 'invalid_params' })
  assert.deepEqual(await open('other.txt'), tab)
  assert.equal((await preview(tab)).canEditHunks, true)
  await assert.rejects(hunk({ ...tab, revision: read.revision, index: 0, action: 'stage' }), { code: 'unavailable' })
  assert.equal(await run(['diff', '--cached']), '')
  await open(file)
  read = await preview(tab)
  lines[31] = 'changed outside Orca'
  await writeFile(target, lines.join('\n') + '\n')
  await assert.rejects(hunk({ ...tab, revision: read.revision, index: 0, action: 'stage' }), { code: 'conflict' })
  assert.equal(await run(['diff', '--cached']), '')
  read = await preview(tab)
  assert.deepEqual(await hunk({ ...tab, revision: read.revision, index: 0, action: 'stage' }), { ok: true })
  assert.deepEqual(events.at(-2), { name: 'scm.changed', payload: tab })
  assert.deepEqual(events.at(-1), { name: 'scm.refresh', payload: { repo } })
  assert.match(await run(['diff', '--cached']), /\+first edit/)
  assert.doesNotMatch(await run(['diff', '--cached']), /changed outside Orca/)
  read = await preview(tab)
  assert.deepEqual(await hunk({ ...tab, revision: read.revision, index: 0, action: 'discard' }), { ok: true })
  assert.doesNotMatch(await readFile(target, 'utf8'), /changed outside Orca/)
  const staged = await open(file, { staged: true, pinned: true })
  const stagedDiff = await preview(staged)
  assert.equal(stagedDiff.canEditHunks, true)
  await assert.rejects(hunk({ ...staged, revision: stagedDiff.revision, index: 0, action: 'discard' }), { code: 'invalid_params' })
  assert.deepEqual(await hunk({ ...staged, revision: stagedDiff.revision, index: 0, action: 'unstage' }), { ok: true })
  assert.equal(await run(['diff', '--cached']), '')
  assert.match(await run(['--literal-pathspecs', 'diff', '--', file]), /\+first edit/)

  await writeFile(target, Buffer.from([65, 0, 66, 10]))
  assert.equal((await preview(tab)).canEditHunks, undefined)
  await writeFile(target, 'a'.repeat(12 * 1024 * 1024) + '\n')
  assert.equal((await preview(tab)).canEditHunks, undefined)
})

test('discarding a nested text hunk preserves CRLF and unrelated changes with diff.noprefix set', async t => {
  const { repo, handlers, run, open } = await previewRepo(t)
  const file = 'sub/crlf.txt'
  const target = path.join(repo, file)
  const unrelated = path.join(repo, 'crlf.txt')
  const lines = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`)
  const writeLines = () => writeFile(target, lines.join('\r\n') + '\r\n')
  await run(['config', 'diff.noprefix', 'true'])
  await run(['config', 'diff.mnemonicPrefix', 'true'])
  await mkdir(path.dirname(target))
  await writeFile(path.join(repo, '.gitattributes'), '*.txt text eol=crlf\n')
  await writeLines()
  await writeFile(unrelated, await readFile(target))
  await run(['add', '-A'])
  await run(['commit', '-qm', 'original'])
  lines[2] = 'keep this edit'
  lines[31] = 'discard this edit'
  await writeLines()
  const untouched = await readFile(target, 'utf8')
  await writeFile(unrelated, untouched)
  const tab = await open(file)
  const read = await handlers['scm.preview'](tab)
  assert.equal(read.canEditHunks, true)
  await handlers['scm.hunk']({ ...tab, revision: read.revision, index: 1, action: 'discard' })
  lines[31] = 'line 32'
  assert.equal(await readFile(target, 'utf8'), lines.join('\r\n') + '\r\n')
  assert.equal(await readFile(unrelated, 'utf8'), untouched)
  assert.equal(await run(['diff', '--cached']), '')
})

test('preview context uses the current 67,000-line new side across staging and selection changes', async t => {
  const { repo, handlers, run, open } = await previewRepo(t)
  const file = '[café] notes.txt'
  const target = path.join(repo, file)
  const lines = Array.from({ length: 67_000 }, (_, i) => 'line ' + (i + 1))
  const context = handlers['scm.context']
  const preview = handlers['scm.preview']
  await writeFile(target, lines.join('\r\n') + '\r\n')
  await run(['add', '--', file])
  await run(['commit', '-qm', 'initial'])
  lines[9] = 'index edit'
  await writeFile(target, lines.join('\r\n') + '\r\n')
  await run(['add', '--', file])
  lines[32_000] = 'working edit 😀'
  lines[66_999] = ''
  await writeFile(target, lines.join('\r\n') + '\r\n')
  const workingTab = await open(file)
  const stagedTab = await open(file, { staged: true, pinned: true })
  const working = await preview(workingTab)
  const staged = await preview(stagedTab)
  assert.equal(working.lineCount, lines.length)
  assert.equal(staged.lineCount, lines.length)
  assert.deepEqual(context({ ...working, ...workingTab, start: 32_001, count: 128 }), { lines: lines.slice(32_000, 32_128) })
  assert.deepEqual(context({ ...working, ...workingTab, start: 66_999, count: 128 }), { lines: ['line 66999', ''] })
  assert.deepEqual(context({ ...staged, ...stagedTab, start: 32_001, count: 2 }), { lines: ['line 32001', 'line 32002'] })
  assert.deepEqual(context({ ...staged, ...stagedTab, start: 67_001, count: 1 }), { lines: [] })
  assert.throws(() => context({ ...working, ...stagedTab, start: 1, count: 1 }), { code: 'unavailable' })
  assert.throws(() => context({ ...working, ...workingTab, start: 1, count: 129 }), { code: 'invalid_params' })
  assert.deepEqual(await preview({ ...workingTab, revision: working.revision }), { unchanged: true })

  lines[32_000] = 'another edit 😀'
  await writeFile(target, lines.join('\r\n'))
  const next = await preview({ ...workingTab, revision: working.revision })
  assert.equal(next.lineCount, 66_999)
  assert.notEqual(next.revision, working.revision)
  assert.throws(() => context({ ...working, ...workingTab, start: 1, count: 1 }), { code: 'unavailable' })
  assert.deepEqual(context({ ...next, ...workingTab, start: 32_001, count: 1 }), { lines: ['another edit 😀'] })
  assert.deepEqual(await preview({ ...stagedTab, revision: staged.revision }), { unchanged: true })

  const attributes = path.join(repo, '.gitattributes')
  await writeFile(attributes, '*.txt -diff\n')
  const markedBinary = await preview({ ...workingTab, revision: next.revision })
  assert.notEqual(markedBinary.revision, next.revision)
  assert.match(markedBinary.text, /Binary files/)
  assert.equal(markedBinary.lineCount, undefined)
  assert.throws(() => context({ ...next, ...workingTab, start: 1, count: 1 }), { code: 'unavailable' })
  await rm(attributes)

  await rm(target)
  const removed = await preview(workingTab)
  assert.equal(removed.lineCount, 0)
  assert.deepEqual(context({ ...removed, ...workingTab, start: 1, count: 1 }), { lines: [] })
  await run(['add', '--', file])
  const stagedRemoval = await preview(stagedTab)
  assert.equal(stagedRemoval.lineCount, 0)
  const clean = await preview(workingTab)
  assert.equal(clean.text, '')
  assert.equal(clean.lineCount, undefined)
  await writeFile(path.join(repo, 'second.txt'), 'selected without newline')
  const secondTab = await open('second.txt')
  assert.deepEqual(secondTab, workingTab)
  assert.throws(() => context({ ...clean, ...workingTab, start: 1, count: 1 }), { code: 'unavailable' })
  const selected = await preview(secondTab)
  assert.equal(selected.lineCount, 1)
  assert.deepEqual(context({ ...selected, ...secondTab, start: 1, count: 1 }), { lines: ['selected without newline'] })
})

test('large text preview pages reconstruct the patch and preserve truncation above the capture cap', async t => {
  const { repo, handlers, run, open } = await previewRepo(t)
  const target = path.join(repo, 'large.txt')
  const preview = handlers['scm.preview']
  const page = handlers['scm.patchPage']
  await writeFile(target, 'a\n')
  const tab = await open('large.txt')
  const initial = await preview(tab)
  const lineOffset = initial.text.lastIndexOf('\n+a\n') + 2
  await writeFile(target, 'a'.repeat(199_999 - lineOffset) + '😀' + 'b'.repeat(310_000) + '\n')
  const large = await preview(tab)
  assert.equal(large.lineCount, 1)
  assert.equal(large.truncated, true)
  assert.equal(large.text.length, 199_999)
  const previous = { ...tab, revision: large.revision }
  let patch = large.text
  while (patch.length < large.patchLength) {
    const { text } = page({ ...previous, offset: patch.length })
    assert.ok(text.length > 0 && text.length <= 200_000)
    patch += text
  }
  assert.equal(patch.length, large.patchLength)
  assert.match(patch, /a😀b/)
  assert.match(patch, /b{40}\n$/)
  assert.throws(() => page({ ...previous, offset: 200_000 }), { code: 'invalid_params' })
  assert.deepEqual(await preview(previous), { unchanged: true })
  await writeFile(target, 'a'.repeat(199_999 - lineOffset) + '😀' + 'b'.repeat(309_999) + 'c\n')
  const edited = await preview(previous)
  assert.notEqual(edited.revision, large.revision)
  assert.throws(() => page({ ...previous, offset: large.text.length }), { code: 'unavailable' })

  await writeFile(target, 'a'.repeat(12 * 1024 * 1024) + '\n')
  const tooLarge = await preview(tab)
  assert.equal(tooLarge.truncated, true)
  assert.equal(tooLarge.patchLength, undefined)
  assert.equal(tooLarge.lineCount, undefined)
  assert.throws(() => page({ ...tab, revision: tooLarge.revision, offset: tooLarge.text.length }), { code: 'invalid_params' })
  await writeFile(target, Buffer.from([65, 0, 66, 10]))
  const binary = await preview(tab)
  assert.equal(binary.lineCount, undefined)
  assert.match(binary.text, /Binary files/)

  const oid = (await run(['hash-object', '-w', '--stdin'], { input: '../outside.txt' })).trim()
  await run(['update-index', '--add', '--cacheinfo', '120000,' + oid + ',link.txt'])
  const link = await open('link.txt', { staged: true })
  const linkDiff = await preview(link)
  assert.equal(linkDiff.lineCount, undefined)
  assert.throws(() => handlers['scm.context']({ ...link, revision: linkDiff.revision, start: 1, count: 1 }), { code: 'unavailable' })
})

test('working-tree preview rejects paths through a linked directory', async t => {
  const { repo, handlers, run, open } = await previewRepo(t)
  const outside = await realpath(await mkdtemp(path.join(tmpdir(), 'workspace-outside-')))
  t.after(() => rm(outside, { recursive: true, force: true }))
  const folder = path.join(repo, 'dir')
  const file = 'dir/file.txt'
  await mkdir(folder)
  await writeFile(path.join(repo, file), 'tracked\n')
  await run(['add', '--', file])
  await run(['commit', '-qm', 'initial'])
  await writeFile(path.join(repo, file), 'edited\n')
  const tab = await open(file)
  const previous = await handlers['scm.preview'](tab)
  await rm(path.join(repo, file))
  await rm(folder, { recursive: true })
  await writeFile(path.join(outside, 'file.txt'), 'outside\n')
  await symlink(outside, folder, process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(handlers['scm.preview']({ ...tab, revision: previous.revision }), /symbolic link/)
  assert.throws(() => handlers['scm.context']({ ...tab, revision: previous.revision, start: 1, count: 1 }), { code: 'unavailable' })
  await assert.rejects(handlers['scm.diff']({ repo, path: file }), /symbolic link/)
})

test('finds nested repos and runs actions end to end', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'scm-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const init = async (dir) => {
    await mkdir(dir, { recursive: true })
    await git(dir, ['init', '-q', '-b', 'main'])
    await git(dir, ['config', 'user.email', 't@example.com'])
    await git(dir, ['config', 'user.name', 'T'])
  }
  await init(path.join(root, 'api'))
  await init(path.join(root, 'apps', 'web'))
  await init(path.join(root, 'node_modules', 'dep')) // skipped
  await writeFile(path.join(root, 'api', 'x.txt'), 'hi\n')

  assert.deepEqual((await findRepos(root, 3)).sort(), [path.join(root, 'api'), path.join(root, 'apps', 'web')])
  assert.deepEqual(await findRepos(root, 1), [path.join(root, 'api')])

  const handlers = {}
  const worker = activate({
    log() {},
    panels: { handle: (name, fn) => { handlers[name] = fn }, post() {} },
    host: {
      async call(method, params) {
        if (method === 'workspace.readContext') return { workspaceId: 'w', displayName: 'mono', branch: '' }
        if (method === 'workspace.list') return { workspaces: [{ id: 'w', kind: 'folder', name: 'mono', path: root, branch: null, hostId: null }] }
        if (method === 'settings.get') return { settings: { scanDepth: 3 } }
        if (method === 'editor.open') return { opened: params }
      }
    }
  })
  t.after(() => worker.dispose())
  const repoOf = async (name) => (await handlers['scm.status']()).repos.find((r) => r.path.endsWith(name))
  const api = path.join(root, 'api')

  assert.deepEqual((await repoOf('api')).changes, [{ path: 'x.txt', status: 'U', untracked: true }])
  assert.match((await handlers['scm.diff']({ repo: api, path: 'x.txt', untracked: true })).text, /\+hi/)
  await handlers['scm.run']({ repo: api, action: 'stage', paths: ['x.txt'] })
  assert.equal((await repoOf('api')).staged[0].status, 'A')
  await handlers['scm.run']({ repo: api, action: 'commit', message: 'first' })
  const after = await repoOf('api')
  assert.equal(after.staged.length + after.changes.length, 0)
  assert.ok(after.oid)

  await writeFile(path.join(api, 'x.txt'), 'changed\n')
  await handlers['scm.run']({ repo: api, action: 'discard', paths: ['x.txt'] })
  assert.equal((await repoOf('api')).changes.length, 0)

  // Branches: create, commit there, switch back, merge, delete.
  const run = (action, extra) => handlers['scm.run']({ repo: api, action, ...extra })
  await run('createBranch', { branch: 'feat/x' })
  assert.equal((await repoOf('api')).branch, 'feat/x')
  await writeFile(path.join(api, 'y.txt'), 'y\n')
  await run('commit', { message: 'add y', all: true })
  await run('switch', { branch: 'main' })
  await assert.rejects(run('deleteBranch', { branch: 'feat/x' }), /not fully merged/)
  await run('merge', { branch: 'feat/x' })
  await run('deleteBranch', { branch: 'feat/x' })
  let st = await repoOf('api')
  assert.deepEqual(st.branches.local.map((b) => [b.name, b.current]), [['main', true]])
  await assert.rejects(run('createBranch', { branch: 'bad..name' }), /not a valid branch name/)
  await assert.rejects(run('createBranch', { branch: '-f' }), /Invalid branch name/)
  await assert.rejects(run('switch', { branch: 'nope' }), /doesn't exist/)

  await run('commit', { amend: true, message: 'add y (amended)' })
  const log = (await handlers['scm.log']({ repo: api })).commits
  assert.deepEqual(log.map((c) => c.subject), ['add y (amended)', 'first'])

  // Stash and pop.
  await writeFile(path.join(api, 'y.txt'), 'updated y\n')
  await run('stage', { paths: ['y.txt'] })
  await run('stash', { message: 'wip y' })
  st = await repoOf('api')
  assert.equal(st.staged.length, 0)
  assert.equal(st.stashes.length, 1)
  assert.match(st.stashes[0].message, /wip y/)
  await run('stashPop', { index: 0 })
  st = await repoOf('api')
  assert.equal(st.stashes.length, 0)
  assert.ok(st.staged.length + st.changes.length > 0)
  await assert.rejects(run('stashDrop', { index: -1 }), /Invalid stash/)

  await run('commit', { message: 'update y', all: true })

  // Remote: add a bare one, publish, then a second clone pushes and we pull/sync.
  const bare = path.join(root, 'fixture-remote.git')
  await git(root, ['init', '-q', '--bare', '-b', 'main', bare])
  await assert.rejects(run('addRemote', { name: 'bad name', url: bare }), /remote name/)
  await assert.rejects(run('addRemote', { name: 'x', url: 'ext::sh -c touch% /tmp/pwned' }), /not a URL/)
  await run('addRemote', { name: 'origin', url: bare })
  st = await repoOf('api')
  assert.deepEqual(st.remotes, ['origin'])
  assert.equal(st.upstream, null)
  await run('publish', { remote: 'origin' })
  st = await repoOf('api')
  assert.equal(st.upstream, 'origin/main')

  // Clone the remote into the folder; the scan then finds it.
  await assert.rejects(handlers['scm.clone']({ url: '--upload-pack=x', dir: 'c' }), /not a URL/)
  await handlers['scm.clone']({ url: bare, dir: 'other' })
  const other = (await handlers['scm.status']()).repos.find((r) => r.path.endsWith('other'))
  assert.equal(other.branch, 'main')
  await git(other.path, ['config', 'user.email', 't@example.com'])
  await git(other.path, ['config', 'user.name', 'T'])
  await writeFile(path.join(other.path, 'z.txt'), 'z\n')
  const syncTarget = { branch: other.branch, upstream: other.upstream }
  await handlers['scm.run']({ repo: other.path, action: 'commit', message: 'add z', all: true, then: 'sync', syncTarget })

  await run('fetch')
  st = await repoOf('api')
  assert.equal(st.behind, 1)
  await run('pull')
  assert.equal((await repoOf('api')).behind, 0)

  // Tags.
  await run('createTag', { name: 'v1.0.0', message: 'first release' })
  await run('createTag', { name: 'light' })
  assert.deepEqual((await handlers['scm.tags']({ repo: api })).tags.sort(), ['light', 'v1.0.0'])
  await run('pushTags', { remote: 'origin' })
  await run('deleteRemoteTag', { remote: 'origin', name: 'light' })
  await run('deleteTag', { name: 'light' })
  assert.deepEqual((await handlers['scm.tags']({ repo: api })).tags, ['v1.0.0'])
  await run('switch', { branch: 'v1.0.0' })
  assert.equal((await repoOf('api')).detached, true)
  await run('switch', { branch: 'main' })

  // Rebase that stops on a conflict, then abort.
  await run('createBranch', { branch: 'side' })
  await writeFile(path.join(api, 'x.txt'), 'side\n')
  await run('commit', { message: 'side', all: true })
  await run('switch', { branch: 'main' })
  await writeFile(path.join(api, 'x.txt'), 'main\n')
  await run('commit', { message: 'main', all: true })
  await run('switch', { branch: 'side' })
  await assert.rejects(run('rebase', { branch: 'main' }))
  st = await repoOf('api')
  assert.equal(st.state, 'rebase')
  assert.equal(st.conflicts.length, 1)
  await run('rebaseAbort')
  st = await repoOf('api')
  assert.equal(st.state, null)
  await run('renameBranch', { branch: 'side-2' })
  assert.equal((await repoOf('api')).branch, 'side-2')
  await run('switch', { branch: 'main' })

  // Sync pushes the local "main" commit.
  await run('sync', { syncTarget: { branch: 'main', upstream: 'origin/main' } })
  assert.equal((await repoOf('api')).ahead, 0)

  // Stash modes and clear; discard all.
  await writeFile(path.join(api, 'x.txt'), 'dirty\n')
  await writeFile(path.join(api, 'new.txt'), 'new\n')
  await run('stash', { mode: 'tracked' })
  st = await repoOf('api')
  assert.deepEqual(st.changes.map((f) => f.path), ['new.txt']) // untracked stays
  await run('stash', { mode: 'untracked', message: 'all of it' })
  assert.equal((await repoOf('api')).stashes.length, 2)
  await run('stashApply', { index: 1 })
  await run('stashClear')
  assert.equal((await repoOf('api')).stashes.length, 0)
  await writeFile(path.join(api, 'new2.txt'), 'n\n')
  await run('discardAll')
  st = await repoOf('api')
  assert.equal(st.changes.length, 0)

  assert.deepEqual((await handlers['scm.open']({ repo: api, path: 'x.txt' })).opened, { workspaceId: 'w', path: 'api/x.txt' })
  await assert.rejects(handlers['scm.open']({ repo: api, path: '../apps/web/x' }), /Bad file path/)

  const out = (await handlers['scm.output']()).entries
  assert.ok(out.some((e) => e.cmd === 'git stash clear'))

  await assert.rejects(handlers['scm.run']({ repo: api, action: 'constructor' }), /Unknown action/)
  await assert.rejects(handlers['scm.run']({ repo: '/etc', action: 'stage' }), /Unknown repository/)
  await assert.rejects(handlers['scm.run']({ repo: api, action: 'stage', paths: ['../web/x'] }), /Bad file path/)
  await assert.rejects(handlers['scm.run']({ repo: api, action: 'rm' }), /Unknown action/)
})

test('resolves conflicts by side and skips collapsed repos', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'scm-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const repo = path.join(root, 'r')
  await mkdir(repo)
  for (const args of [['init', '-q', '-b', 'main'], ['config', 'user.email', 't@example.com'], ['config', 'user.name', 'T']]) await git(repo, args)
  const handlers = {}
  const worker = activate({
    log() {},
    panels: { handle: (name, fn) => { handlers[name] = fn }, post() {} },
    host: {
      async call(method) {
        if (method === 'workspace.readContext') return { workspaceId: 'w', displayName: 'r', branch: '' }
        if (method === 'workspace.list') return { workspaces: [{ id: 'w', kind: 'folder', name: 'r', path: root, branch: null, hostId: null }] }
        if (method === 'settings.get') return { settings: {} }
      }
    }
  })
  t.after(() => worker.dispose())
  const status = async () => (await handlers['scm.status']()).repos[0]
  const run = (action, extra) => handlers['scm.run']({ repo, action, ...extra })
  const read = (f) => import('node:fs/promises').then((fs) => fs.readFile(path.join(repo, f), 'utf8'))

  await writeFile(path.join(repo, 'a.txt'), 'base\n')
  await writeFile(path.join(repo, 'gone.txt'), 'base\n')
  await status()
  await run('commit', { message: 'base', all: true })
  await run('createBranch', { branch: 'other' })
  await writeFile(path.join(repo, 'a.txt'), 'other\n')
  await git(repo, ['rm', '-q', 'gone.txt'])
  await run('commit', { message: 'other', all: true })
  await run('switch', { branch: 'main' })
  await writeFile(path.join(repo, 'a.txt'), 'main\n')
  await writeFile(path.join(repo, 'gone.txt'), 'main\n')
  await run('commit', { message: 'main', all: true })

  await assert.rejects(run('merge', { branch: 'other' }))
  assert.deepEqual((await status()).conflicts.map((f) => f.path).sort(), ['a.txt', 'gone.txt'])
  await assert.rejects(run('resolve', { paths: ['a.txt'], side: 'mine' }), /ours or theirs/)
  await run('resolve', { paths: ['a.txt', 'gone.txt'], side: 'theirs' })
  let st = await status()
  assert.equal(st.conflicts.length, 0)
  assert.equal(await read('a.txt'), 'other\n')
  assert.deepEqual(st.staged.map((f) => [f.path, f.status]).sort(), [['a.txt', 'M'], ['gone.txt', 'D']]) // theirs deleted it
  await run('mergeAbort')

  await assert.rejects(run('merge', { branch: 'other' }))
  await run('resolve', { paths: ['a.txt', 'gone.txt'], side: 'ours' })
  st = await status()
  assert.equal(st.conflicts.length, 0)
  assert.equal(await read('a.txt'), 'main\n')
  assert.equal(await read('gone.txt'), 'main\n')
  await run('commit', { message: 'merged' })

  // Hunks: two separate edits in one file.
  const lines = Array.from({ length: 30 }, (_, i) => `line ${i}`)
  await writeFile(path.join(repo, 'h.txt'), lines.join('\n') + '\n')
  await run('commit', { message: 'h', all: true })
  lines[1] = 'first edit'
  lines[25] = 'second edit'
  await writeFile(path.join(repo, 'h.txt'), lines.join('\n') + '\n')
  const diff = async (staged) => splitHunks((await handlers['scm.diff']({ repo, path: 'h.txt', staged })).text).hunks
  const [first, second] = await diff(false)
  assert.match(first, /\+first edit/)
  assert.match(second, /\+second edit/)
  await assert.rejects(run('hunk', { path: 'h.txt', hunk: '@@ -1 +1 @@\n-x\n+y\n' }), /moved on/)
  await run('hunk', { path: 'h.txt', hunk: first })
  assert.deepEqual(await diff(true), [first])
  assert.deepEqual(await diff(false), [second])
  await run('hunk', { path: 'h.txt', hunk: second, discard: true })
  assert.deepEqual(await diff(false), [])
  await run('hunk', { path: 'h.txt', hunk: first, staged: true })
  assert.equal((await diff(false)).length, 1)
  assert.equal((await diff(true)).length, 0)
  assert.doesNotMatch(await read('h.txt'), /second edit/)

  const skipped = (await handlers['scm.status']({ skip: [repo] })).repos[0]
  assert.deepEqual(skipped, { path: repo, stale: true })
})

test('commit details, commit actions, file history and .gitignore', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'scm-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const repo = path.join(root, 'r')
  await mkdir(repo)
  for (const args of [['init', '-q', '-b', 'main'], ['config', 'user.email', 't@example.com'], ['config', 'user.name', 'T']]) await git(repo, args)
  const handlers = {}
  const worker = activate({
    log() {},
    panels: { handle: (name, fn) => { handlers[name] = fn }, post() {} },
    host: {
      async call(method) {
        if (method === 'workspace.readContext') return { workspaceId: 'w', displayName: 'r', branch: '' }
        if (method === 'workspace.list') return { workspaces: [{ id: 'w', kind: 'folder', name: 'r', path: root, branch: null, hostId: null }] }
        if (method === 'settings.get') return { settings: {} }
      }
    }
  })
  t.after(() => worker.dispose())
  const status = async () => (await handlers['scm.status']()).repos[0]
  const run = (action, extra) => handlers['scm.run']({ repo, action, ...extra })
  const log = async (extra) => (await handlers['scm.log']({ repo, ...extra })).commits
  const { readFile } = await import('node:fs/promises')

  await status()
  await writeFile(path.join(repo, 'a.txt'), '1\n')
  await run('commit', { message: 'one', all: true })
  await writeFile(path.join(repo, 'a.txt'), '2\n')
  await writeFile(path.join(repo, 'b.txt'), 'b\n')
  await run('commit', { message: 'two', all: true })
  await git(repo, ['mv', 'b.txt', 'c.txt'])
  await run('commit', { message: 'rename' })

  // Details.
  const [rename, two, one] = await log()
  const shown = await handlers['scm.show']({ repo, hash: two.hash })
  assert.equal(shown.message, 'two')
  assert.equal(shown.author, 'T')
  assert.deepEqual(shown.files, [{ status: 'M', path: 'a.txt' }, { status: 'A', path: 'b.txt' }])
  assert.deepEqual((await handlers['scm.show']({ repo, hash: rename.hash })).files, [{ status: 'R', orig: 'b.txt', path: 'c.txt' }])
  assert.match((await handlers['scm.show']({ repo, hash: one.hash, path: 'a.txt' })).text, /\+1/) // root commit
  await assert.rejects(handlers['scm.show']({ repo, hash: '--all' }), /Invalid commit/)
  await assert.rejects(handlers['scm.show']({ repo, hash: 'deadbeef' }), /doesn't exist/)

  // File history follows the rename.
  assert.deepEqual((await log({ path: 'c.txt' })).map((c) => c.subject), ['rename', 'two'])
  assert.deepEqual((await log({ path: 'a.txt' })).map((c) => c.subject), ['two', 'one'])

  // Branch from a commit, cherry-pick it back, revert, reset, detached checkout.
  const firstCommit = (await handlers['scm.commitMeta']({ repo, hash: one.hash })).hash
  await git(repo, ['tag', one.hash])
  await assert.rejects(run('createBranch', { branch: 'ambiguous', hash: one.hash }), /doesn't exist/)
  await run('createBranch', { branch: 'old', hash: firstCommit })
  assert.equal(await readFile(path.join(repo, 'a.txt'), 'utf8'), '1\n')
  await writeFile(path.join(repo, 'd.txt'), 'd\n')
  await run('commit', { message: 'from old', all: true })
  const [fromOld] = await log()
  await run('switch', { branch: 'main' })
  await run('cherryPick', { hash: fromOld.hash })
  assert.equal((await log())[0].subject, 'from old')
  await run('revertCommit', { hash: (await log())[0].hash })
  assert.match((await log())[0].subject, /^Revert "from old"/)
  await assert.rejects(run('resetTo', { hash: rename.hash, mode: 'hard' }), /soft or mixed/)
  await assert.rejects(run('resetTo', { hash: rename.hash, mode: 'soft', branch: 'old' }), /branch changed/)
  await run('resetTo', { hash: rename.hash, mode: 'soft', branch: 'main' })
  let st = await status()
  assert.equal((await log())[0].subject, 'rename')
  assert.equal(st.staged.length + st.changes.length, 0) // pick + revert cancel out
  await run('checkoutCommit', { hash: two.hash })
  assert.equal((await status()).detached, true)
  await run('switch', { branch: 'main' })

  // Cherry-pick that conflicts, then abort.
  await run('switch', { branch: 'old' })
  await writeFile(path.join(repo, 'a.txt'), 'old side\n')
  await run('commit', { message: 'old a', all: true })
  const [oldA] = await log()
  await run('switch', { branch: 'main' })
  await assert.rejects(run('cherryPick', { hash: oldA.hash }))
  assert.equal((await status()).state, 'cherry-pick')
  await run('cherryPickAbort')
  assert.equal((await status()).state, null)

  // Blame: committed lines name their commit, edited lines are not committed yet.
  await writeFile(path.join(repo, 'a.txt'), '2\nnew line\n')
  const blame = (await handlers['scm.blame']({ repo, path: 'a.txt' })).lines
  assert.deepEqual(blame.map((l) => [l.text, l.summary]), [['2', 'two'], ['new line', 'Version of a.txt from a.txt']])
  assert.match(blame[1].hash, /^0+$/)
  assert.equal(blame[0].author, 'T')
  await git(repo, ['checkout', '--', 'a.txt'])

  // .gitignore.
  await writeFile(path.join(repo, 'x.log'), 'x\n')
  await writeFile(path.join(repo, '.gitignore'), 'node_modules') // no trailing newline
  await run('ignore', { pattern: '*.log' })
  await run('ignore', { pattern: '*.log' }) // no duplicate
  assert.equal(await readFile(path.join(repo, '.gitignore'), 'utf8'), 'node_modules\n*.log\n')
  assert.deepEqual((await status()).changes.map((f) => f.path), ['.gitignore'])
  await assert.rejects(run('ignore', { pattern: 'a\nb' }), /Invalid/)
  await assert.rejects(run('ignore', { pattern: '!keep' }), /Invalid/)
})

test('auto fetch is opt-in and picks up remote commits', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'scm-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const bare = path.join(root, 'remote.git')
  const repo = path.join(root, 'ws', 'r')
  const other = path.join(root, 'other')
  await git(root, ['init', '-q', '--bare', '-b', 'main', bare])
  for (const dir of [repo, other]) {
    await git(root, ['clone', '-q', bare, dir])
    await git(dir, ['config', 'user.email', 't@example.com'])
    await git(dir, ['config', 'user.name', 'T'])
  }
  await writeFile(path.join(other, 'a.txt'), 'a\n')
  await git(other, ['add', '.'])
  await git(other, ['commit', '-qm', 'a'])
  await git(other, ['push', '-q', 'origin', 'main'])
  await git(repo, ['pull', '-q', 'origin', 'main'])
  await git(repo, ['branch', '-q', '--set-upstream-to', 'origin/main'])

  let minutes = 0
  const handlers = {}
  const commands = {}
  const bar = []
  const agentCalls = []
  const worker = activate({
    log() {},
    panels: { handle: (name, fn) => { handlers[name] = fn }, post() {} },
    commands: { register: (id, fn) => { commands[id] = fn } },
    host: {
      async call(method, params) {
        if (method === 'statusBar.update') return bar.push(params)
        if (method === 'agent.launch') return agentCalls.push(params)
        if (method === 'workspace.readContext') return { workspaceId: 'w', displayName: 'ws', branch: '' }
        if (method === 'workspace.list') return { workspaces: [{ id: 'w', kind: 'folder', name: 'ws', path: path.join(root, 'ws'), branch: null, hostId: null }] }
        if (method === 'settings.get') return { settings: { autoFetchMinutes: minutes } }
      }
    }
  })
  t.after(() => worker.dispose())
  const status = async () => (await handlers['scm.status']()).repos[0]
  const settle = async () => {
    for (let i = 0; i < 50 && (await handlers['scm.output']()).entries.every((e) => !e.cmd.startsWith('git fetch')); i++) await new Promise((r) => setTimeout(r, 50))
  }

  await writeFile(path.join(other, 'b.txt'), 'b\n')
  await git(other, ['add', '.'])
  await git(other, ['commit', '-qm', 'b'])
  await git(other, ['push', '-q', 'origin', 'main'])

  await status()
  await new Promise((r) => setTimeout(r, 200))
  assert.equal((await status()).behind, 0) // off by default
  minutes = 5
  await status()
  await settle()
  assert.equal((await status()).behind, 1)
  assert.equal((await handlers['scm.output']()).entries.filter((e) => e.cmd.startsWith('git fetch')).length, 1) // once per interval

  // Status bar: one repository shows its branch, changes and sync counts; unchanged text isn't resent.
  assert.equal(bar.at(-1).text, 'main 1↓ 0↑')
  const sent = bar.length
  await status()
  assert.equal(bar.length, sent)
  await writeFile(path.join(repo, 'new.txt'), 'n\n')
  await status()
  assert.equal(bar.at(-1).text, 'main · 1 1↓ 0↑')
  assert.equal(bar.at(-1).visible, true)
  assert.match(await commands['scm.summary'](), /^r {2}main {2}1 changed, 1↓ 0↑$/)

  // Commit message from an agent: launch with the file path in the prompt, then read it back once.
  const launched = await handlers['scm.generateMessage']({ repo })
  assert.equal(launched.agent, 'claude')
  const call = agentCalls.at(-1)
  assert.equal(call.workspaceId, 'w')
  const file = /write only the message to this file and nothing else: (.+)/i.exec(call.prompt)[1]
  assert.ok(file.startsWith(path.join(repo, '.git')))
  assert.equal((await handlers['scm.readMessage']({ repo })).message, null)
  await writeFile(file, 'feat: add b\n\nbody\n')
  const { utimes } = await import('node:fs/promises')
  await utimes(file, new Date(Date.now() - 5000), new Date(Date.now() - 5000))
  assert.equal((await handlers['scm.readMessage']({ repo })).message, 'feat: add b\n\nbody')
  assert.equal((await handlers['scm.readMessage']({ repo })).message, null) // removed after reading
})
