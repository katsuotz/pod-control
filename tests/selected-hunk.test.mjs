import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import './git-env.mjs'
import { git, splitHunks } from '../worker/main.mjs'
import { selectHunkLines } from '../worker/selected-hunk.mjs'

const hunk = (...lines) => [...lines, ''].join('\n')

test('a selected line keeps the hunk anchored on the side Git applies against', () => {
  const original = hunk('@@ -9,4 +14,4 @@ method', ' context', '-first old', '-second old', '+first new', '+second new', ' tail')
  assert.equal(selectHunkLines(original, [4], 'stage'),
    hunk('@@ -9,4 +9,5 @@ method', ' context', ' first old', ' second old', '+second new', ' tail'))
  assert.equal(selectHunkLines(original, [2], 'unstage'),
    hunk('@@ -14,5 +14,4 @@ method', ' context', '-second old', ' first new', ' second new', ' tail'))
  assert.equal(selectHunkLines(original, [4, 1], 'stage'),
    hunk('@@ -9,4 +9,4 @@ method', ' context', '-first old', ' second old', '+second new', ' tail'))
})

test('empty hunk ranges refer to the preceding line', () => {
  const insertion = hunk('@@ -0,0 +1,2 @@', '+first', '+second')
  assert.equal(selectHunkLines(insertion, [1], 'stage'), hunk('@@ -0,0 +1 @@', '+second'))
  assert.equal(selectHunkLines(insertion, [0], 'unstage'), hunk('@@ -1 +1,2 @@', '+first', ' second'))
  const deletion = hunk('@@ -9,2 +13,0 @@', '-first', '-second')
  assert.equal(selectHunkLines(deletion, [0, 1], 'stage'), hunk('@@ -9,2 +8,0 @@', '-first', '-second'))
  assert.equal(selectHunkLines(deletion, [1], 'unstage'), hunk('@@ -14 +13,0 @@', '-second'))
})

test('end-of-file markers stay attached to their physical diff rows', () => {
  const marker = '\\ No newline at end of file'
  const original = hunk('@@ -1,2 +1,2 @@', ' first', '-old', marker, '+new', marker)
  assert.equal(selectHunkLines(original, [1], 'stage'), hunk('@@ -1,2 +1 @@', ' first', '-old', marker))
  assert.equal(selectHunkLines(original, [3], 'unstage'), hunk('@@ -1 +1,2 @@', ' first', '+new', marker))
  assert.equal(selectHunkLines(original, [1, 3], 'stage'), original)
  assert.equal(selectHunkLines(original, [3], 'stage'), null)
  assert.equal(selectHunkLines(original, [1], 'unstage'), null)
  assert.equal(selectHunkLines(original, [2], 'stage'), null)
  const context = hunk('@@ -1,2 +1,2 @@', '-old', '+new', ' last', marker)
  assert.equal(selectHunkLines(context, [0], 'stage'), hunk('@@ -1,2 +1 @@', '-old', ' last', marker))
})

test('stale offsets, context rows and malformed hunks are refused', () => {
  const original = hunk('@@ -1,2 +1,2 @@', ' context', '-old', '+new')
  for (const lines of [null, [], [0], [1, 1], [-1], [3], [1.5], ['1'], Array(1)]) {
    assert.equal(selectHunkLines(original, lines, 'stage'), null)
  }
  assert.equal(selectHunkLines(original, [1], 'discard'), null)
  assert.equal(selectHunkLines(original.slice(0, -1), [1], 'stage'), null)
  assert.equal(selectHunkLines(original.replace('-1,2', '-1,3'), [1], 'stage'), null)
  assert.equal(selectHunkLines(original.replace('-old', '?old'), [1], 'stage'), null)
})

test('revert identifies exactly one complete block on both sides, skipping EOF markers', () => {
  const marker = '\\ No newline at end of file'
  const patch = hunk('@@ -9,4 +12,5 @@', '-old', '+new', '+extra', ' context', '-deleted', ' tail', '+last', marker)
  assert.deepEqual(selectHunkLines(patch, [0, 1, 2], 'revert'), { oldStart: 9, oldEnd: 10, newStart: 12, newEnd: 14 })
  assert.deepEqual(selectHunkLines(patch, [4], 'revert'), { oldStart: 11, oldEnd: 12, newStart: 15, newEnd: 15 })
  assert.deepEqual(selectHunkLines(patch, [6], 'revert'), { oldStart: 13, oldEnd: 13, newStart: 16, newEnd: 17 })
  for (const lines of [[0], [1, 2], [0, 1], [0, 1, 2, 4], [4, 6], [6, 7]]) {
    assert.equal(selectHunkLines(patch, lines, 'revert'), null)
  }
  assert.deepEqual(selectHunkLines(hunk('@@ -0,0 +1 @@', '+only'), [0], 'revert'),
    { oldStart: 1, oldEnd: 1, newStart: 1, newEnd: 2 })
  assert.deepEqual(selectHunkLines(hunk('@@ -1 +0,0 @@', '-only'), [0], 'revert'),
    { oldStart: 1, oldEnd: 2, newStart: 1, newEnd: 1 })
})

test('Git applies forward and reverse CRLF selections to the index', async t => {
  const repo = await mkdtemp(path.join(tmpdir(), 'workspace-selected-hunk-'))
  t.after(() => rm(repo, { recursive: true, force: true }))
  const run = async (args, options) => {
    const { code, stdout, stderr } = await git(repo, args, options)
    assert.equal(code, 0, stderr)
    return stdout
  }
  const file = 'text.txt'
  const old = 'start\r\nbefore\r\nfinish\r\n'
  const next = 'start\r\nafter\r\nfinish\r\n'
  const partial = 'start\r\nbefore\r\nafter\r\nfinish\r\n'
  await run(['init', '-q'])
  await run(['config', 'core.autocrlf', 'false'])
  await writeFile(path.join(repo, file), old)
  await run(['add', '--', file])
  await writeFile(path.join(repo, file), next)
  const { header, hunks } = splitHunks(await run(['diff', '--', file]))
  const staged = selectHunkLines(hunks[0], [2], 'stage')
  assert.ok(staged)
  await run(['apply', '--cached', '-'], { input: header + staged })
  assert.equal(await run(['show', ':' + file]), partial)

  await run(['add', '--', file])
  const unstaged = selectHunkLines(hunks[0], [1], 'unstage')
  assert.ok(unstaged)
  await run(['apply', '--cached', '-R', '-'], { input: header + unstaged })
  assert.equal(await run(['show', ':' + file]), partial)
  assert.equal(await readFile(path.join(repo, file), 'utf8'), next)
})
