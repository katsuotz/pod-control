import { AsyncLocalStorage } from 'node:async_hooks'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import { openCommitUrl } from './commit-tools.mjs'
import { orcaCli } from './orca-cli.mjs'

const execute = promisify(execFile)
const MAX_SESSIONS = 4
const changed = () => new Error('The workspace changed. Refresh Pod Control and try again.')
const localHost = host => host == null || host === 'local'
const setup = 'On the paired computer, run orca plugin dev load ./worker from the Pod Control folder, review and approve it, then refresh here.'

async function cli(run, args, timeout = 15000) {
  let stdout
  try {
    const result = await run(orcaCli(), [...args, '--json'], { windowsHide: true, timeout, maxBuffer: 8 * 1024 * 1024 })
    stdout = result.stdout
  } catch (error) {
    if (error.code === 'ENAMETOOLONG' || error.code === 'E2BIG') throw new Error('This request is too large for the Orca CLI. Send a smaller selection.')
    if (!error.stdout) throw new Error('Could not connect to Orca. Check the CLI and paired computer, then refresh before retrying.')
    stdout = error.stdout
  }
  const reply = JSON.parse(stdout)
  if (!reply.ok) {
    const { code, message, data } = reply.error
    if (code === 'plugin_not_found' || code === 'invalid_argument' || data?.requestCode === 'unknown_method') throw new Error(setup)
    throw new Error(message || 'Could not connect to the paired computer. Check the connection and refresh.')
  }
  return reply.result
}

async function request(run, environment, data) {
  if (!environment || environment === 'local' || environment.startsWith('-')) throw changed()
  const { result } = await cli(run, ['plugin', 'dev', 'request', 'local.pod-control-host', 'scm.paired',
    '--environment', environment, '--data', JSON.stringify(data), '--timeout-ms', '120000'], 150000)
  return result
}

async function workspaceHost(orca, row) {
  if (row.hostId != null || !row.projectId) return row.hostId
  const { projects } = await orca.host.call('project.list', {})
  const matches = projects.filter(p => p.id === row.projectId)
  if (matches.length !== 1) throw changed()
  return matches[0].hostId
}

// A paired folder can appear only in readContext, with the server's raw worktree ID.
// Match that ID on the paired machines; never substitute a local name or filesystem path.
async function locate(run, id) {
  const { hosts } = await cli(run, ['host', 'list'])
  const candidates = hosts.filter(h => h.kind === 'environment')
  const results = await Promise.allSettled(candidates.map(async host => {
    if (id.startsWith('folder:')) {
      const ids = await request(run, host.id, { name: 'folders' })
      return ids.includes(id) ? { host, id } : null
    }
    const { worktrees } = await cli(run, ['worktree', 'list', '--limit', '500', '--environment', host.id])
    const row = worktrees.find(w => w.id === id && localHost(w.hostId))
    return row && { host, id: row.identity?.key ? `identity:${row.identity.key}` : id }
  }))
  const matches = results.map(r => r.value).filter(Boolean)
  const failed = results.find(r => r.status === 'rejected')
  if (!matches.length && failed) throw failed.reason
  if (matches.length !== 1) throw new Error(matches.length
    ? 'More than one paired computer lists this workspace. Select a workspace with a unique ID.'
    : 'Orca could not locate this workspace. Check the paired computer and refresh.')
  return matches[0]
}

async function resolveWorkspace(orca, run, ctx, previous) {
  const id = ctx.workspaceId
  if (!id) throw new Error('Orca did not provide a workspace ID. Reopen the workspace and refresh.')
  const { workspaces } = await orca.host.call('workspace.list', {})
  const rows = workspaces.filter(w => w.id === id)
  if (rows.length > 1) throw new Error('Orca returned multiple hosts for this workspace. Reopen it and refresh.')
  const row = rows[0]
  const identity = /^identity:wt2:([^:]+):(.+)$/.exec(id)
  const identityHost = identity && decodeURIComponent(identity[1])
  const hostId = (row && await workspaceHost(orca, row)) ?? identityHost
  if ((identityHost && hostId !== identityHost) || hostId === 'runtime:unresolved-owner') throw changed()
  if (row && localHost(hostId)) {
    if (!row.path) throw changed()
    return { id, workspace: { id, name: row.name, kind: row.kind, path: row.path, remote: false } }
  }
  if (hostId && !hostId.startsWith('runtime:')) throw new Error('Open this workspace on its host or connect it as a paired Orca server.')
  if (previous?.id === id && previous.hostId === hostId && previous.environment) return previous
  const target = hostId ? {
    host: { id: decodeURIComponent(hostId.slice(8)), name: 'paired computer' },
    id: identity ? `identity:wt2:local:${identity[2]}` : id
  } : await locate(run, id)
  const environment = target.host.id
  return { id, hostId, environment, hostName: target.host.name, workspaceId: target.id,
    session: randomUUID(), prefix: `orca://${encodeURIComponent(environment)}/` }
}

// The host accepts only the CLI bridge, and resolves the root from its own workspace
// catalog on every request. Its foreground workspace and preview state are unrelated.
export function serve(orca, create) {
  const sessions = new Map()
  const posts = new AsyncLocalStorage()
  orca.panels.handle('scm.paired', async ({ name, session, workspaceId, input, settings }, caller) => {
    if (caller?.panel?.id !== 'orca-cli') throw new Error('Use the paired Orca CLI.')
    const { workspaces } = await orca.host.call('workspace.list', {})
    if (name === 'folders') return workspaces.filter(w => w.id.startsWith('folder:') && localHost(w.hostId)).map(w => w.id)
    const matches = workspaces.filter(w => w.id === workspaceId)
    const row = matches[0]
    if (matches.length !== 1 || !row.path || !localHost(await workspaceHost(orca, row))) return { error: { message: changed().message } }
    if (typeof session !== 'string' || !/^[a-f0-9-]{36}$/.test(session)) throw changed()
    let state = sessions.get(session)
    if (!state && (name === 'scm.status' || name === 'scm.summary')) {
      const handlers = new Map()
      const scm = create({
        log: orca.log,
        host: { async call(method, params) {
          if (method === 'workspace.readContext') return { workspaceId }
          if (method === 'settings.get') return { settings: state.settings }
          return orca.host.call(method, params)
        } },
        panels: { handle: (key, fn) => handlers.set(key, fn), post: (event, payload) => posts.getStore()?.push({ event, payload }) }
      }, session)
      state = { workspaceId, path: row.path, scm, handlers }
      if (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value)
    }
    if (!state || state.workspaceId !== workspaceId || state.path !== row.path) return { error: { message: changed().message } }
    sessions.delete(session)
    sessions.set(session, state)
    const events = []
    return posts.run(events, async () => {
      try {
        if (name === 'scm.summary') return { result: await state.scm.pollStatusBar(row, settings) }
        if (name === 'scm.status') {
          state.settings = settings
          const result = await state.scm.status(row, input, settings)
          if (input.branchRevisions?.length) {
            const known = new Set(input.branchRevisions)
            for (const repo of result.repos) {
              if (repo.branches?.revision && known.has(repo.branches.revision)) repo.branches = repo.branches.revision
            }
          }
          return { result }
        }
        const handle = state.handlers.get(name)
        if (!handle) throw new Error('Unknown Pod Control action.')
        return { result: await handle(input), events }
      } catch (error) {
        return { error: { message: error.message, code: error.code }, events }
      }
    })
  })
  return () => { sessions.clear(); posts.disable() }
}

function unprefix(route, repo) {
  if (typeof repo !== 'string' || !repo.startsWith(route.prefix)) throw new Error('Unknown repository. Press Refresh.')
  return repo.slice(route.prefix.length)
}

async function remoteStatus(run, route, params, settings, background) {
  const { prefix, session, workspaceId, environment, hostName, branches } = route
  const paths = list => list?.filter(p => p.startsWith(prefix)).map(p => p.slice(prefix.length))
  const name = background ? 'scm.summary' : 'scm.status'
  const input = background ? undefined : {
    force: params.force, skip: paths(params.skip), refreshRepos: paths(params.refreshRepos),
    branchRevisions: branches && [...branches.keys()]
  }
  const { result, error } = await request(run, environment, { session, workspaceId, name, input, settings })
  if (error) throw new Error(error.message)
  if (result.workspace.id !== workspaceId || !result.root) throw changed()
  result.workspace = { ...result.workspace, id: route.id, hostName, remote: true }
  // Panel caches, drafts and pending actions are keyed by path, even on two identical drives.
  result.root = prefix + result.root
  const next = background ? null : new Map()
  for (const repo of result.repos) {
    repo.path = prefix + repo.path
    if (typeof repo.branches === 'string') {
      repo.branches = branches?.get(repo.branches)
      if (!repo.branches) throw changed()
    }
    if (repo.branches?.revision) next.set(repo.branches.revision, repo.branches)
  }
  if (next) route.branches = next
  return result
}

export function connectWorkspaces(orca, create, run = execute) {
  let current, generation = 0, lastPanelPoll = 0
  const recent = new Map()
  const readContext = () => orca.host.call('workspace.readContext', {})
  const focusedId = async () => (await readContext())?.workspaceId ?? null
  orca.panels.handle('scm.workspaceId', focusedId)

  async function forward(route, name, params) {
    const { environment, workspaceId, prefix, session } = route
    if (params?.repo != null) params = { ...params, repo: unprefix(route, params.repo) }
    if (await focusedId() !== route.id || route !== current) throw changed()
    const { result, error, events } = await request(run, environment, { workspaceId, session, name, input: params })
    if (current !== route) throw changed()
    for (const { event, payload } of events ?? []) {
      if (!['scm.refresh', 'scm.changed', 'scm.navigate'].includes(event)) continue
      if (payload.repo) payload.repo = prefix + payload.repo
      orca.panels.post(event, payload)
    }
    if (error) throw Object.assign(new Error(error.message), { code: error.code })
    if (result?.repo) result.repo = prefix + result.repo
    if (name === 'scm.output') for (const entry of result.entries) entry.repo = prefix + entry.repo
    if (name === 'scm.openRemoteCommit') await openCommitUrl(result.url)
    if (['scm.openDiff', 'scm.openReview', 'scm.open'].includes(name) && result?.openPath) {
      const path = result.openPath
      if (typeof path !== 'string' || /^[A-Za-z]:|[\\\0]/.test(path) || path.split('/').some(p => !p || p === '.' || p === '..')) {
        throw new Error('Invalid workspace file path.')
      }
      return orca.host.call('editor.open', { workspaceId: route.id, path })
    }
    return result
  }

  const writes = new Set(['scm.run', 'scm.clone', 'scm.hunk', 'scm.revertBlock', 'scm.undoBlock', 'scm.resolveConflict',
    'scm.generateMessage', 'scm.readMessage'])
  async function localWrite(id, handle, params) {
    if (!id || await focusedId() !== id || current?.id !== id || current.environment) throw changed()
    return handle(params)
  }

  const local = create({ ...orca, panels: {
    post: (event, payload) => orca.panels.post(event, payload),
    handle: (name, handle) => orca.panels.handle(name, params => {
      if (name === 'scm.clone' && params?.root != null && params.root !== current?.root) return Promise.reject(changed())
      if (current?.environment) return forward(current, name, params)
      if (writes.has(name)) return localWrite(current?.id, handle, params)
      return handle(params)
    })
  } })

  async function refresh(params = {}, background = false) {
    const ticket = ++generation
    let ctx, route, data
    try {
      ctx = await readContext()
      if (ctx) {
        const previous = current?.id === ctx.workspaceId ? current : recent.get(ctx.workspaceId)
        route = await resolveWorkspace(orca, run, ctx, previous)
      }
      if (ticket !== generation) throw changed()
      if (!background && (current?.id !== route?.id || current?.environment !== route?.environment)) {
        local.clear()
        current = undefined
      }
      if (!route) data = { workspace: null, repos: [] }
      else if (route.environment) {
        if (route !== current) {
          // Keep only the session identity across workspace switches, never a previous action target or branch cache.
          recent.delete(route.id)
          if (recent.size >= MAX_SESSIONS) recent.delete(recent.keys().next().value)
          recent.set(route.id, route)
          route = { ...route }
        }
        const { scanDepth, autoFetchMinutes, commitAgent, commitHosts } = await local.readSettings()
        const settings = background ? { scanDepth } : { scanDepth, autoFetchMinutes, commitAgent, commitHosts }
        data = await remoteStatus(run, route, params, settings, background)
      } else data = await (background ? local.pollStatusBar(route.workspace) : local.status(route.workspace, params))
    } catch (error) {
      if (ticket !== generation) throw changed()
      if (ctx) recent.delete(ctx.workspaceId)
      data = { workspace: { id: ctx?.workspaceId, name: ctx?.displayName || 'Pod Control' }, problem: error.message, repos: [] }
      route = undefined
    }
    if (ticket !== generation) throw changed()
    if (!background) {
      if (!route) local.clear()
      else route.root = data.root
      current = route
    }
    local.updateStatusBar(data)
    return data
  }
  orca.panels.handle('scm.status', params => {
    lastPanelPoll = Date.now()
    return refresh(params ?? {})
  })
  function poll() {
    if (Date.now() - lastPanelPoll >= 50_000) refresh({}, true).catch(e => orca.log(e.message))
  }
  const interval = setInterval(poll, 60_000).unref()
  const initial = setTimeout(poll, 2_000).unref()
  return { dispose() { clearTimeout(initial); clearInterval(interval) } }
}
