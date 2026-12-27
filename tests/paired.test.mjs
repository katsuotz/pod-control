import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, realpath, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import './git-env.mjs'
import activate, { git } from '../worker/main.mjs'
import activateHost from '../worker/host.mjs'

function desktop(t, workspaces, run, start = activate) {
  const handlers = {}, events = [], opened = []
  const state = { id: workspaces[0]?.id, workspaces, handlers, events, opened }
  const worker = start({
    log() {},
    panels: { handle(name, fn) { handlers[name] = fn }, post(name, data) { events.push({ name, data }) } },
    host: { async call(name, params) {
      if (name === 'workspace.readContext') return state.id ? { workspaceId: state.id, displayName: 'shieldbase', branch: '' } : null
      if (name === 'workspace.list') return { workspaces: state.workspaces }
      if (name === 'settings.get') return { settings: { scanDepth: 1 } }
      if (name === 'editor.open') { opened.push(params); return { opened: true } }
    } }
  }, undefined, run)
  t.after(() => worker.dispose())
  return state
}

async function fixture(t) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'pod-pair-')))
  const repo = path.join(root, 'api')
  await mkdir(repo)
  assert.equal((await git(repo, ['init', '-q'])).code, 0)
  const file = 'remote file.txt'
  await writeFile(path.join(repo, file), 'on the paired PC\n')
  const folder = { name: 'shieldbase', kind: 'folder', branch: null, hostId: 'local', path: root }
  const remote = { ...folder, id: 'remote::' + root }
  const local = { ...folder, id: 'local::' + root }
  const server = desktop(t, [local, remote], undefined, activateHost)
  const calls = []
  const run = async (_, args) => {
    calls.push(args)
    const ok = result => ({ stdout: JSON.stringify({ ok: true, result }) })
    if (args[0] === 'host') return ok({ hosts: [{ kind: 'environment', id: 'pc', name: 'Paired PC' }] })
    assert.equal(args[args.indexOf('--environment') + 1], 'pc')
    if (args[0] === 'worktree') return ok({ worktrees: [remote] })
    assert.deepEqual(args.slice(0, 4), ['plugin', 'dev', 'request', 'local.pod-control-host'])
    if (server.offline) throw new Error('disconnected')
    if (server.unapproved) return { stdout: JSON.stringify({ ok: false, error: { code: 'plugin_not_found' } }) }
    const result = await server.handlers[args[4]](JSON.parse(args[args.indexOf('--data') + 1]), { panel: { id: 'orca-cli' } })
    return ok({ result })
  }
  const client = desktop(t, [local], run)
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  client.id = remote.id
  return { client, server, remote, local, calls, repo, file, root }
}

test('a paired folder absent from workspace.list uses its exact ID, not a local namesake or the server focus', async t => {
  const { client, server, repo, remote, file, root, calls } = await fixture(t)
  const h = client.handlers
  const status = await h['scm.status']()
  assert.equal(status.workspace.id, remote.id)
  assert.equal(status.workspace.remote, true)
  const [entry] = status.repos
  assert.equal(entry.changes[0].path, file)
  assert.notEqual(entry.path, repo)
  const selection = { repo: entry.path, path: file, untracked: true }
  await h['scm.openDiff'](selection)
  const [opened] = client.opened
  assert.equal(opened.workspaceId, remote.id)
  assert.equal(server.opened.length, 0)
  const tab = JSON.parse(await readFile(path.join(root, opened.path), 'utf8'))
  const preview = await h['scm.preview'](tab)
  assert.equal(preview.repo, entry.path)
  assert.match(preview.text, /\+on the paired PC/)
  await h['scm.run']({ repo: entry.path, action: 'stage', paths: [file] })
  assert.equal((await git(repo, ['diff', '--cached', '--name-only'])).stdout.trim(), file)
  assert.ok(client.events.some(e => e.name === 'scm.refresh' && e.data.repo === entry.path))
  assert.equal((await h['scm.status']()).repos[0].staged[0].path, file)
  assert.equal(calls.filter(args => args[0] === 'host').length, 1)
  await assert.rejects(h['scm.run']({ repo: entry.path, action: 'stage', paths: ['../escape'] }), /Bad file path/)
  await assert.rejects(h['scm.run']({ repo: entry.path + '-other', action: 'stage', paths: [file] }), /Unknown repository/)
})

test('paired block reverts and undo stay on the original workspace and leave hunk staging intact', async t => {
  const { client, root, repo, file, local, remote } = await fixture(t)
  const h = client.handlers
  const absolute = path.join(repo, file)
  const before = 'old\nbetween\nremoved\ncontext\ntail\n'
  const after = 'new\nbetween\ncontext\nadded\ntail\n'
  await writeFile(absolute, before)
  assert.equal((await git(repo, ['add', '--', file])).code, 0)
  assert.equal((await git(repo, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'base'])).code, 0)
  await writeFile(absolute, after)
  const [entry] = (await h['scm.status']()).repos
  await h['scm.openDiff']({ repo: entry.path, path: file })
  const tab = JSON.parse(await readFile(path.join(root, client.opened[0].path), 'utf8'))
  const revert = ({ revision }, lines) => h['scm.revertBlock']({ ...tab, revision, index: 0, lines })
  const undo = ({ undoToken }) => h['scm.undoBlock']({ ...tab, token: undoToken })
  const first = await h['scm.preview'](tab)
  assert.equal(first.canRevertBlocks, true)
  client.id = local.id
  await assert.rejects(revert(first, [0, 1]), /workspace changed/i)
  assert.equal(await readFile(absolute, 'utf8'), after)
  client.id = remote.id
  await assert.rejects(revert(first, [0, 1, 3]), /complete changed block/)
  await revert(first, [3])
  assert.equal(await readFile(absolute, 'utf8'), 'new\nbetween\nremoved\ncontext\nadded\ntail\n')
  assert.ok(client.events.some(e => e.name === 'scm.changed' && e.data.id === tab.id))
  assert.ok(client.events.some(e => e.name === 'scm.refresh' && e.data.repo === entry.path))
  const next = await h['scm.preview'](tab)
  await assert.rejects(revert(first, [0, 1]), /changed|expired|refresh/i)
  await revert(next, [0, 1])
  const replaced = await h['scm.preview'](tab)
  assert.equal(await readFile(absolute, 'utf8'), 'old\nbetween\nremoved\ncontext\nadded\ntail\n')
  await revert(replaced, [3])
  assert.equal(await readFile(absolute, 'utf8'), before)
  const clean = await h['scm.preview'](tab)
  assert.equal(clean.text, '')
  assert.ok(clean.undoToken)
  await assert.rejects(undo(next), /no longer available/)
  client.id = local.id
  await assert.rejects(undo(clean), /workspace changed/i)
  assert.equal(await readFile(absolute, 'utf8'), before)
  client.id = remote.id
  await undo(clean)
  assert.equal(await readFile(absolute, 'utf8'), 'old\nbetween\nremoved\ncontext\nadded\ntail\n')
  await assert.rejects(undo(clean), /no longer available/)
  await undo(replaced)
  assert.equal(await readFile(absolute, 'utf8'), 'new\nbetween\nremoved\ncontext\nadded\ntail\n')
  await undo(next)
  assert.equal(await readFile(absolute, 'utf8'), after)
  assert.equal((await git(repo, ['show', ':' + file])).stdout, before)
  const restored = await h['scm.preview'](tab)
  assert.equal(restored.undoToken, undefined)
  await h['scm.hunk']({ ...tab, revision: restored.revision, index: 0, action: 'stage' })
  assert.equal((await git(repo, ['show', ':' + file])).stdout, after)
  assert.equal((await git(repo, ['diff', '--', file])).stdout, '')
})

test('returning to a paired workspace keeps its open diff and refreshes changes without rediscovering the host', async t => {
  const { client, root, repo, local, remote, file, calls } = await fixture(t)
  const h = client.handlers
  const [entry] = (await h['scm.status']()).repos
  await h['scm.openDiff']({ repo: entry.path, path: file, untracked: true })
  const tab = JSON.parse(await readFile(path.join(root, client.opened[0].path), 'utf8'))
  client.id = local.id
  await h['scm.status']()
  await assert.rejects(h['scm.preview'](tab), /Select a file/)
  await writeFile(path.join(repo, file), 'changed while away\n')
  client.id = remote.id
  await h['scm.status']({ force: true })
  assert.match((await h['scm.preview'](tab)).text, /\+changed while away/)
  assert.equal(calls.filter(([name]) => name === 'host').length, 1)
})

test('returning to a local namesake refreshes Git state and rejects a removed repository', async t => {
  const { client, local, remote, repo, file } = await fixture(t)
  const h = client.handlers
  client.id = local.id
  assert.equal((await h['scm.status']()).repos[0].changes[0].path, file)
  client.id = remote.id
  await h['scm.status']()
  assert.equal((await git(repo, ['add', '--', file])).code, 0)
  client.id = local.id
  const [fresh] = (await h['scm.status']()).repos
  assert.equal(fresh.staged[0].path, file)
  assert.deepEqual(fresh.changes, [])
  client.id = remote.id
  await h['scm.status']()
  await rm(path.join(repo, '.git'), { recursive: true, maxRetries: 3 })
  client.id = local.id
  assert.deepEqual((await h['scm.status']()).repos, [])
  await assert.rejects(h['scm.run']({ repo, action: 'stage', paths: [file] }), /Unknown repository/)
})

test('remote polling reuses only unchanged branch lists and still reports live working changes', async t => {
  const { client, repo, file, server, remote } = await fixture(t)
  const h = client.handlers
  const [first] = (await h['scm.status']()).repos
  const next = 'another.txt'
  await writeFile(path.join(repo, next), 'changed\n')
  const [second] = (await h['scm.status']()).repos
  assert.deepEqual(second.changes.map(c => c.path).sort(), [next, file])
  assert.deepEqual(second.branches, first.branches)
  assert.equal((await git(repo, ['add', '--', file])).code, 0)
  assert.equal((await git(repo, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'First commit'])).code, 0)
  const [third] = (await h['scm.status']()).repos
  assert.equal(third.branches.local[0].name, third.branch)
  assert.notEqual(third.branches.revision, first.branches.revision)
  assert.deepEqual((await h['scm.status']()).repos[0].branches, third.branches)
  const { result } = await server.handlers['scm.paired']({
    name: 'scm.summary', workspaceId: remote.id, session: '28e231c1-d563-467a-8db2-36cb39bf7daa', settings: { scanDepth: 1 }
  }, { panel: { id: 'orca-cli' } })
  assert.equal(result.repos[0].summary.changes, 1)
  assert.equal(result.repos[0].summary.branch, third.branch)
  assert.ok(!('branches' in result.repos[0]) && !('changes' in result.repos[0]))
})

test('an explicit runtime host never uses a matching local path, including during a focus switch', async t => {
  const { client, local, remote, repo, file, calls } = await fixture(t)
  client.workspaces.push({ ...remote, hostId: 'runtime:pc' })
  const h = client.handlers
  const [entry] = (await h['scm.status']()).repos
  assert.ok(calls.every(args => args[0] === 'plugin'))
  const stage = repo => h['scm.run']({ repo, action: 'stage', paths: [file] })
  await assert.rejects(stage(repo), /Unknown repository/)
  client.id = local.id
  await assert.rejects(stage(entry.path), /workspace changed/i)
  assert.equal((await h['scm.status']()).repos[0].path, repo)
  await assert.rejects(stage(entry.path), /Unknown repository/)
  assert.equal((await git(repo, ['diff', '--cached', '--name-only'])).stdout, '')
})

test('missing approval, disconnection and an unregistered host workspace never become an empty local scan', async t => {
  const { server, client, local } = await fixture(t)
  server.unapproved = true
  const h = client.handlers
  assert.match((await h['scm.status']()).problem, /plugin dev load/)
  server.unapproved = false
  const [entry] = (await h['scm.status']()).repos
  server.offline = true
  const disconnected = await h['scm.status']()
  assert.match(disconnected.problem, /connect/i)
  assert.deepEqual(disconnected.repos, [])
  await assert.rejects(h['scm.run']({ repo: entry.path, action: 'stage' }), /workspace|repository/i)
  server.offline = false
  server.workspaces = [local]
  assert.match((await h['scm.status']()).problem, /workspace/i)
})

test('a local action in flight cannot target the local twin after selecting a paired workspace', async t => {
  const { client, local, remote, repo } = await fixture(t)
  client.id = local.id
  const h = client.handlers
  const { root } = await h['scm.status']()
  client.id = remote.id
  await assert.rejects(h['scm.run']({ repo, action: 'stage' }), /workspace changed/i)
  await h['scm.status']()
  await assert.rejects(h['scm.clone']({ root, url: repo, dir: 'copy' }), /workspace changed/i)
  assert.equal((await git(repo, ['diff', '--cached', '--name-only'])).stdout, '')
})

test('paired folder keys and host-qualified worktree identities resolve on their owning host only', async t => {
  const { client, server, remote } = await fixture(t)
  const h = client.handlers
  client.id = 'folder:shared'
  server.workspaces = [{ ...remote, id: client.id }]
  assert.equal((await h['scm.status']()).repos[0].changes[0].path, 'remote file.txt')
  client.id = 'identity:wt2:runtime%3Apc:checkout'
  server.workspaces = [{ ...remote, id: 'identity:wt2:local:checkout' }]
  assert.equal((await h['scm.status']()).workspace.id, client.id)
  assert.equal((await h['scm.status']()).repos[0].changes[0].path, 'remote file.txt')
  client.id = remote.id
  client.workspaces = [{ ...remote, hostId: 'ssh:other' }]
  assert.match((await h['scm.status']()).problem, /paired Orca server/)
  await assert.rejects(server.handlers['scm.paired']({ name: 'folders' }, { panel: { id: 'other' } }), /CLI/)
})
