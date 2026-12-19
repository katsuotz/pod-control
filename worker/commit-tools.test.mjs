import assert from 'node:assert/strict'
import test from 'node:test'
import { registerCommitTools } from './commit-tools.mjs'

process.env.LOCALAPPDATA ??= 'C:/Users/Test/AppData/Local'
process.env.SystemRoot ??= 'C:/Windows'

const workspaceId = 'folder:test'
const hash = 'a'.repeat(40)
const selection = { repo: 'C:/example repo', hash: hash.slice(0, 8) }

function fixture(remotes = '') {
  const actions = {}, calls = [], launches = []
  const state = { workspaceId, agents: [
    { kind: 'chat', worktreeId: workspaceId, orcaSessionId: 'current', agent: 'codex' },
    { kind: 'chat', worktreeId: 'folder:other', orcaSessionId: 'other', agent: 'codex' },
    { kind: 'terminal', worktreeId: workspaceId, orcaSessionId: 'terminal', agent: 'codex' }
  ] }
  registerCommitTools({
    orca: {
      panels: { handle(name, fn) { actions[name] = fn } },
      host: { async call(name, args) {
        if (name === 'workspace.readContext') return { workspaceId: state.workspaceId }
        assert.equal(name, 'agent.launch')
        launches.push(args)
      } }
    },
    git: async () => ({ code: 0, stdout: remotes }),
    fail: (_, message) => new Error(message),
    checkRepo: repo => assert.equal(repo, selection.repo),
    checkCommit: async (repo, short) => {
      assert.equal(repo, selection.repo)
      assert.ok(hash.startsWith(short))
      return hash
    },
    readSettings: async () => ({ commitAgent: 'codex' }),
    getWorkspaceId: () => workspaceId
  }, async (file, args) => {
    calls.push({ file, args })
    return { stdout: JSON.stringify({ ok: true, result: { agents: state.agents } }) }
  })
  return { actions, calls, launches, state }
}

test('Open on GitHub uses the origin fetch URL without credentials and the full commit hash', async () => {
  const { actions, calls } = fixture('upstream\tgit@github.com:team/project.git (fetch)\norigin\thttps://user:secret@github.com:443/team/fork.git (push)\norigin\thttps://user:secret@github.com/team/fork.git (fetch)')
  const url = 'https://github.com/team/fork/commit/' + hash
  assert.deepEqual(await actions['scm.openGitHub'](selection), { url })
  assert.deepEqual(calls[0].args, ['url.dll,FileProtocolHandler', url])
  const ssh = fixture('origin\tgit@github.com:team/project.git (fetch)')
  assert.equal((await ssh.actions['scm.openGitHub'](selection)).url, 'https://github.com/team/project/commit/' + hash)
  const invalid = fixture('origin\thttps://github.com.example.org/team/project.git (fetch)\norigin\tgit@github.com:team/.. (fetch)')
  await assert.rejects(invalid.actions['scm.openGitHub'](selection), /no github.com remote/)
  assert.equal(invalid.calls.length, 0)
})

test('Add to Chat lists only workspace chats and rechecks the recipient before sending', async () => {
  const { actions, calls, state } = fixture()
  const result = await actions['scm.commitChats'](selection)
  assert.deepEqual(result.chats.map(c => c.id), ['current'])
  assert.deepEqual(calls[0].args, ['agent', 'list', '--worktree', workspaceId, '--json'])
  const send = () => actions['scm.addToChat']({ ...selection, chatId: 'current', question: 'What changed?' })
  await send()
  assert.deepEqual(calls.at(-1).args, ['agent', 'send', 'orca_session_id:current',
    'Git commit ' + hash + ' in repository C:/example repo\n\nWhat changed?', '--json'])
  state.agents.shift()
  await assert.rejects(send(), /no longer open/)
  state.workspaceId = 'folder:other'
  await assert.rejects(send(), /workspace changed/)
  assert.equal(calls.filter(c => c.args[1] === 'send').length, 1)
})

test('New chat and Explain Changes use the configured agent in the selected workspace', async () => {
  const { actions, calls, launches } = fixture()
  await assert.rejects(actions['scm.addToChat']({ ...selection, agent: 'claude' }), /agent changed/)
  await actions['scm.addToChat']({ ...selection, agent: 'codex' })
  const reference = 'Git commit ' + hash + ' in repository C:/example repo'
  assert.deepEqual(calls[0].args, ['agent', 'launch', '--worktree', workspaceId, '--agent', 'codex',
    '--surface', 'chat', '--focus', '--prompt', reference, '--json'])
  await actions['scm.explainCommit'](selection)
  assert.equal(launches[0].workspaceId, workspaceId)
  assert.equal(launches[0].agent, 'codex')
  assert.ok(launches[0].prompt.startsWith(reference))
  assert.match(launches[0].prompt, /read-only/)
})
