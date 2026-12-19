import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import './git-env.mjs'
import { createRepositoryLog } from '../worker/history.mjs'
import { git } from '../worker/main.mjs'

const localTime = date => new Date(date).getTime() / 1000

function importCommit(branch, mark, message, date, parent, author = 'Test') {
  return [
    `commit refs/heads/${branch}`,
    `mark :${mark}`,
    `author ${author} <test@example.invalid> ${date} +0000`,
    `committer Test <test@example.invalid> ${date} +0000`,
    `data ${Buffer.byteLength(message)}`,
    message,
    ...(parent ? [`from :${parent}`] : []),
    ''
  ].join('\n')
}

async function historyRepo(t, readGit = git) {
  const repo = await mkdtemp(path.join(tmpdir(), 'pod-control-history-'))
  t.after(() => rm(repo, { force: true, recursive: true }))
  const run = async (args, options) => {
    const { code, stderr, stdout } = await git(repo, args, options)
    assert.equal(code, 0, stderr)
    return stdout.trim()
  }
  await run(['init', '-q', '-b', 'main'])
  const stamps = [
    '2025-01-01T23:59:59', '2025-01-02T00:00:00', '2025-01-02T23:59:59',
    '2025-01-02T12:00:00', '2025-01-03T00:00:00', '2025-01-02T08:00:00', '2025-01-03T01:00:00'
  ].map(localTime)
  await run(['fast-import', '--quiet'], { input: [
    importCommit('main', 1, 'base', stamps[0]),
    importCommit('main', 2, 'main earlier\n\nLiteral .[Needle] in the body.', stamps[1], 1, 'Case.[Author]'),
    importCommit('main', 3, 'main tip\n\nLITERAL .[NEEDLE] in another body.', stamps[2], 2),
    importCommit('upstream-source', 4, 'upstream earlier', stamps[3], 1),
    importCommit('upstream-source', 5, 'upstream tip', stamps[4], 4),
    importCommit('side', 6, 'side tip', stamps[5], 1),
    importCommit('tag-source', 7, 'tag only', stamps[6], 1)
  ].join('\n') })
  const [head, mainEarlier, base, upstream, upstreamEarlier, side, tag] = (await run([
    'rev-parse', 'HEAD', 'HEAD^', 'HEAD^^', 'upstream-source', 'upstream-source^', 'side', 'tag-source'
  ])).split('\n')
  await run(['remote', 'add', 'origin', '.'])
  await run(['update-ref', 'refs/remotes/origin/main', upstream])
  await run(['branch', '--set-upstream-to=origin/main'])
  await run(['branch', '-D', 'upstream-source', 'tag-source'])
  await run(['tag', 'only', tag])
  const calls = []
  const log = createRepositoryLog({
    git: (cwd, args, options) => {
      calls.push(args)
      return readGit(cwd, args, options)
    },
    fail: (code, message) => Object.assign(new Error(message), { code }),
    maxOutput: 12 * 1024 * 1024
  })
  return { run, log: options => log({ repo, limit: 50, ...options }), calls, head, base, mainEarlier, upstream, upstreamEarlier, side, tag }
}

test('current, all branches, and upstream ranges use stable snapshots for later pages', async t => {
  const { run, log, calls, head, base, mainEarlier, upstream, upstreamEarlier, side } = await historyRepo(t)
  const current = await log({ limit: 1 })
  assert.deepEqual(current.nextCursor, { head, offset: 1 })
  assert.equal(calls.length, 1)
  assert.equal(current.commits[0].refs, 'HEAD -> refs/heads/main')
  const all = await log({ scope: 'all', limit: 2 })
  assert.deepEqual(all.commits.map(row => row.oid), [upstream, head])
  assert.equal(all.commits[0].refs, 'refs/remotes/origin/main')
  const outgoing = await log({ scope: 'outgoing', limit: 1 })
  const incoming = await log({ scope: 'incoming', limit: 1 })
  assert.deepEqual(outgoing.commits.map(row => row.oid), [head])
  assert.deepEqual(incoming.commits.map(row => row.oid), [upstream])

  await run(['update-ref', 'refs/heads/main', side])
  await run(['update-ref', 'refs/remotes/origin/main', side])
  await run(['branch', '-D', 'side'])
  const allTail = await log({ scope: 'all', cursor: all.nextCursor })
  assert.deepEqual(allTail.commits.map(row => row.oid), [upstreamEarlier, side, mainEarlier, base])
  assert.equal(allTail.nextCursor, null)
  assert.deepEqual((await log({ cursor: current.nextCursor })).commits.map(row => row.oid), [mainEarlier, base])
  assert.deepEqual((await log({ scope: 'outgoing', cursor: outgoing.nextCursor })).commits.map(row => row.oid), [mainEarlier])
  assert.deepEqual((await log({ scope: 'incoming', cursor: incoming.nextCursor })).commits.map(row => row.oid), [upstreamEarlier])
  assert.deepEqual(await log({ scope: 'outgoing' }), { commits: [], nextCursor: null })
  await run(['update-ref', '-d', 'refs/remotes/origin/main'])
  assert.deepEqual(await log({ scope: 'incoming' }), { commits: [], nextCursor: null })
  await run(['branch', '--unset-upstream'])
  assert.deepEqual(await log({ scope: 'outgoing' }), { commits: [], nextCursor: null })
  await run(['switch', '-q', '--detach', head])
  assert.deepEqual((await log({ scope: 'all' })).commits.map(row => row.oid), [head, side, mainEarlier, base])
  assert.deepEqual(await log({ scope: 'incoming' }), { commits: [], nextCursor: null })
  assert.ok(calls.every(args => args[0] === '--no-lazy-fetch'))
})

test('search filters literal full messages and authors, local commit days, and scoped hash prefixes', async t => {
  const { log, run, calls, head, mainEarlier, upstreamEarlier, side, tag } = await historyRepo(t)
  const search = (field, value, options) => log({ search: { field, value }, ...options })
  const message = await search('message', '.[needle]', { limit: 1 })
  assert.equal(message.nextCursor.head, head)
  assert.deepEqual(message.commits.map(row => row.oid), [head])
  await run(['update-ref', 'refs/heads/main', side])
  const second = await search('message', '.[needle]', { cursor: message.nextCursor, limit: 1 })
  assert.deepEqual(second.commits.map(row => row.oid), [mainEarlier])
  assert.equal(second.nextCursor, null)
  await assert.rejects(search('message', 'literal', { cursor: message.nextCursor }), { code: 'invalid_params' })
  await assert.rejects(search('message', '.[needle]', { cursor: message.nextCursor, scope: 'all' }), { code: 'invalid_params' })
  await run(['update-ref', 'refs/heads/main', head])
  assert.deepEqual((await search('author', 'case.[author]')).commits.map(row => row.oid), [mainEarlier])
  assert.deepEqual((await search('date', '2025-01-02', { scope: 'all' })).commits.map(row => row.oid),
    [head, upstreamEarlier, side, mainEarlier])
  assert.deepEqual((await search('hash', mainEarlier.slice(0, 12).toUpperCase())).commits.map(row => row.oid), [mainEarlier])
  assert.deepEqual((await search('hash', upstreamEarlier, { scope: 'incoming' })).commits.map(row => row.oid), [upstreamEarlier])
  assert.deepEqual(await search('hash', upstreamEarlier), { commits: [], nextCursor: null })
  assert.deepEqual(await search('hash', tag, { scope: 'all' }), { commits: [], nextCursor: null })
  const walkCalls = calls.filter(args => args.includes('rev-list')).length
  assert.deepEqual(await search('hash', '0'.repeat(64)), { commits: [], nextCursor: null })
  assert.equal(calls.filter(args => args.includes('rev-list')).length, walkCalls)
  const all = (await log({ scope: 'all' })).commits
  const prefix = head[0]
  assert.deepEqual((await search('hash', prefix, { scope: 'all' })).commits.map(row => row.oid),
    all.filter(row => row.oid.startsWith(prefix)).map(row => row.oid))

  for (const date of ['2025-02-29', '2025-02-30', '2025-1-2']) {
    await assert.rejects(search('date', date), { code: 'invalid_params' })
  }
  await assert.rejects(search('hash', '--all'), { code: 'invalid_params' })
  await assert.rejects(search('message', 'a\0b'), { code: 'invalid_params' })
  await assert.rejects(log({ scope: 'unknown' }), { code: 'invalid_params' })
})

test('hash search pages count matching commits across stream chunks', async t => {
  let stopped = 0
  const { run, log } = await historyRepo(t, (cwd, args, options) => {
    if (!options.onStdout) return git(cwd, args, options)
    return git(cwd, args, {
      ...options,
      onStdout(chunk) {
        for (let i = 0; i < chunk.length; i += 7) {
          if (options.onStdout(chunk.slice(i, i + 7)) === false) {
            stopped++
            return false
          }
        }
      }
    })
  })
  const chain = Array.from({ length: 17 }, (_, index) =>
    importCommit('prefixes', 10 + index, `prefix commit ${index}`, 1700000000 + index, index ? 9 + index : null))
  await run(['fast-import', '--quiet'], { input: chain.join('\n') })
  const all = (await log({ scope: 'all' })).commits
  const groups = Map.groupBy(all, row => row.oid[0])
  const expected = [...groups.values()].find(group => group.length > 1).map(row => row.oid)
  const search = { field: 'hash', value: expected[0][0] }
  const actual = []
  let cursor
  do {
    const page = await log({ limit: 1, scope: 'all', search, cursor })
    actual.push(...page.commits.map(row => row.oid))
    cursor = page.nextCursor
  } while (cursor)
  assert.deepEqual(actual, expected)
  assert.ok(stopped > 0)
})
