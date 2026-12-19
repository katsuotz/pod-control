import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { openBrowser, registerCommitTools } from '../worker/commit-tools.mjs'

const cli = path.join(tmpdir(), 'mock Orca CLI')
process.env.ORCA_CLI_COMMAND = cli

const workspaceId = 'folder:test'
const hash = 'a'.repeat(40)
const selection = { repo: path.join(tmpdir(), 'example repo'), hash: hash.slice(0, 8) }
const reference = 'Git commit ' + hash + ' in repository ' + selection.repo

function fixture(remotes = '', platform = 'linux', settings = {}) {
  const actions = {}, calls = [], launches = [], browser = []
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
    readSettings: async () => ({ commitAgent: 'codex', ...settings }),
    getWorkspaceId: () => workspaceId
  }, async (file, args) => {
    calls.push({ file, args })
    return { stdout: JSON.stringify({ ok: true, result: { agents: state.agents } }) }
  }, {
    platform,
    windowsRoot: 'C:\\Windows',
    async launch(file, args) {
      if (state.browserError) throw state.browserError
      browser.push({ file, args })
    }
  })
  return { actions, calls, launches, browser, state }
}

test('a browser launcher that starts but exits unsuccessfully reports an error', async () => {
  await assert.rejects(openBrowser(process.execPath, ['-e', 'process.exit(3)']), /launcher failed/)
})

test('Open remote commit uses the GitHub origin fetch URL without credentials', async () => {
  const remotes = 'upstream\tgit@github.com:team/project.git (fetch)\norigin\thttps://user:secret@github.com:443/team/fork.git (push)\norigin\thttps://user:secret@github.com/team/fork.git (fetch)'
  const url = 'https://github.com/team/fork/commit/' + hash
  for (const [platform, file, args] of [
    ['win32', 'C:\\Windows\\System32\\rundll32.exe', ['url.dll,FileProtocolHandler', url]],
    ['darwin', '/usr/bin/open', [url]],
    ['linux', 'xdg-open', [url]]
  ]) {
    const { actions, browser } = fixture(remotes, platform)
    assert.deepEqual(await actions['scm.openRemoteCommit'](selection), { url })
    assert.deepEqual(browser, [{ file, args }])
  }
})

test('Open remote commit builds provider-specific URLs with the full commit hash', async t => {
  const azure = 'https://dev.azure.com/team/Project%20Name/_git/Repo%20Name/commit/'
  for (const [provider, remote, urlPrefix] of [
    ['GitHub SSH', 'git@github.com:team/project.git', 'https://github.com/team/project/commit/'],
    ['GitLab nested groups', 'git@gitlab.com:group/subgroup/project.git', 'https://gitlab.com/group/subgroup/project/-/commit/'],
    ['Bitbucket Cloud', 'https://bitbucket.org/team/project.git', 'https://bitbucket.org/team/project/commits/'],
    ['Azure DevOps HTTPS', 'https://user@dev.azure.com/team/Project%20Name/_git/Repo%20Name', azure],
    ['Azure DevOps SSH', 'git@ssh.dev.azure.com:v3/team/Project Name/Repo Name', azure],
    ['Codeberg', 'git@codeberg.org:team/project.git', 'https://codeberg.org/team/project/commit/'],
    ['Gitea.com', 'https://gitea.com/team/project.git', 'https://gitea.com/team/project/commit/']
  ]) {
    await t.test(provider, async () => {
      const { actions, browser } = fixture('origin\t' + remote + ' (fetch)')
      const url = urlPrefix + hash
      assert.deepEqual(await actions['scm.openRemoteCommit'](selection), { url })
      assert.deepEqual(browser, [{ file: 'xdg-open', args: [url] }])
    })
  }
})

test('Open remote commit uses the provider configured for each self-hosted domain', async () => {
  const settings = { commitHosts: 'git.example.org=gitlab,code.example.org=github,forge.example.org=forgejo,bb.example.org=bitbucket' }
  const bitbucket = 'https://bb.example.org/projects/TEAM/repos/project/commits/'
  for (const [remote, urlPrefix] of [
    ['git@git.example.org:group/subgroup/project.git', 'https://git.example.org/group/subgroup/project/-/commit/'],
    ['https://token@code.example.org/team/project.git', 'https://code.example.org/team/project/commit/'],
    ['git@forge.example.org:team/project.git', 'https://forge.example.org/team/project/commit/'],
    ['ssh://git@bb.example.org:7999/TEAM/project.git', bitbucket],
    ['https://bb.example.org/scm/TEAM/project.git', bitbucket]
  ]) {
    const { actions, browser } = fixture('origin\t' + remote + ' (fetch)', 'linux', settings)
    const url = urlPrefix + hash
    assert.deepEqual(await actions['scm.openRemoteCommit'](selection), { url })
    assert.deepEqual(browser, [{ file: 'xdg-open', args: [url] }])
  }
  const unconfigured = fixture('origin\tgit@git.example.org:group/subgroup/project.git (fetch)')
  await assert.rejects(unconfigured.actions['scm.openRemoteCommit'](selection), /supported/i)
  assert.equal(unconfigured.browser.length, 0)
})

test('Open remote commit refuses lookalike hosts, unsafe paths and push-only remotes', async () => {
  const invalid = fixture([
    'origin\thttps://github.com.example.org/team/project.git (fetch)',
    'origin\thttps://gitlab.com@other.example.org/team/project.git (fetch)',
    'origin\tgit@github.com:team/.. (fetch)',
    'origin\thttps://github.com/team/project?x=%26 (fetch)',
    'origin\thttps://gitlab.com/group%2Fsubgroup/project.git (fetch)',
    'origin\thttps://github.com/team/project.git (push)'
  ].join('\n'))
  await assert.rejects(invalid.actions['scm.openRemoteCommit'](selection), /supported/i)
  assert.equal(invalid.browser.length, 0)
})

test('Open remote commit reports an unavailable launcher', async () => {
  const remote = 'origin\tgit@github.com:team/project.git (fetch)'
  const unsupported = fixture(remote, 'freebsd')
  await assert.rejects(unsupported.actions['scm.openRemoteCommit'](selection), /unavailable on this system/)
  assert.equal(unsupported.browser.length, 0)
  const linux = fixture(remote)
  linux.state.browserError = new Error('ENOENT')
  await assert.rejects(linux.actions['scm.openRemoteCommit'](selection), error => {
    assert.match(error.message, /Could not open/)
    assert.doesNotMatch(error.message, /GitHub|ENOENT/i)
    return true
  })
})

test('Add to Chat lists only workspace chats and rechecks the recipient before sending', async () => {
  const { actions, calls, state } = fixture()
  const result = await actions['scm.commitChats'](selection)
  assert.deepEqual(result.chats.map(c => c.id), ['current'])
  assert.deepEqual(calls[0], { file: cli, args: ['agent', 'list', '--worktree', workspaceId, '--json'] })
  const send = () => actions['scm.addToChat']({ ...selection, chatId: 'current', question: 'What changed?' })
  await send()
  assert.deepEqual(calls.at(-1).args, ['agent', 'send', 'orca_session_id:current',
    reference + '\n\nWhat changed?', '--json'])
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
  assert.deepEqual(calls[0].args, ['agent', 'launch', '--worktree', workspaceId, '--agent', 'codex',
    '--surface', 'chat', '--focus', '--prompt', reference, '--json'])
  await actions['scm.explainCommit'](selection)
  assert.equal(launches[0].workspaceId, workspaceId)
  assert.equal(launches[0].agent, 'codex')
  assert.ok(launches[0].prompt.startsWith(reference))
  assert.match(launches[0].prompt, /read-only/)
})
