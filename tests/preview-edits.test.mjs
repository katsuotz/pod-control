import assert from 'node:assert/strict'
import { link, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import './git-env.mjs'
import activate, { git, splitHunks } from '../worker/main.mjs'
import { parseConflictBlocks } from '../worker/conflicts.mjs'

async function previewRepo(t) {
  const repo = await realpath(await mkdtemp(path.join(tmpdir(), 'pod-preview-edits-')))
  t.after(() => rm(repo, { recursive: true, force: true }))
  const run = async (args, expected = 0) => {
    const { code, stdout, stderr } = await git(repo, args)
    assert.equal(code, expected, stderr)
    return stdout
  }
  await run(['init', '-qb', 'main'])
  await run(['config', 'user.name', 'Test'])
  await run(['config', 'user.email', 'test@example.invalid'])
  await run(['config', 'core.autocrlf', 'false'])
  await run(['config', 'commit.gpgsign', 'false'])
  await run(['config', 'core.hooksPath', process.platform === 'win32' ? 'NUL' : '/dev/null'])
  const handlers = {}
  const events = []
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
  return {
    repo, run, events, handlers,
    open: (file, options) => handlers['scm.openDiff']({ repo, path: file, ...options }),
    preview: tab => handlers['scm.preview'](tab)
  }
}

test('resolves one CRLF diff3 conflict at a time and leaves the index unmerged', async t => {
  const { repo, run, open, preview, handlers, events } = await previewRepo(t)
  const file = '[conflict].txt'
  const absolute = path.join(repo, file)
  const attributes = path.join(repo, '.gitattributes')
  const mergeAttributes = '*.txt -text conflict-marker-size=9\n'
  const positions = [2, 13, 24, 35, 49]
  const original = Array.from({ length: 50 }, (_, i) => `line ${i + 1}`)
    .with(5, '<<<<<<<<< docs').with(6, 'literal 😀').with(7, '=========')
    .with(8, 'literal incoming').with(9, '>>>>>>>>> docs')
  const side = name => original.map((line, index) => positions.includes(index) ? `${name} ${index + 1}` : line)
  const render = lines => lines.join('\r\n')
  await run(['config', 'merge.conflictStyle', 'diff3'])
  await writeFile(attributes, mergeAttributes)
  await writeFile(absolute, render(original))
  await run(['add', '.'])
  await run(['commit', '-qm', 'base'])
  await run(['switch', '-qc', 'incoming'])
  await writeFile(absolute, render(side('incoming')))
  await run(['commit', '-qam', 'incoming'])
  await run(['switch', '-q', 'main'])
  await writeFile(absolute, render(side('current')))
  await run(['commit', '-qam', 'current'])
  await run(['merge', '--no-edit', 'incoming'], 1)
  const index = await run(['ls-files', '-u'])
  assert.match(index, /\b3\t\[conflict\]\.txt/)
  const tab = await open(file)
  let read = await preview(tab)
  const resolve = (choice, text, index = 0) =>
    handlers['scm.resolveConflict']({ ...tab, revision: read.revision, index, choice, text })
  assert.equal(read.conflicts.length, positions.length)
  assert.deepEqual(read.conflicts[0], { startLine: 3, current: 'current 3\r\n', incoming: 'incoming 3\r\n', base: 'line 3\r\n' })
  await writeFile(path.join(repo, 'notes.txt'), 'local notes\n')
  const other = await open('notes.txt')
  assert.notEqual(other.id, tab.id)
  assert.deepEqual(await preview({ ...tab, revision: read.revision }), { unchanged: true })
  const hardlink = path.join(repo, 'hardlink.txt')
  await link(absolute, hardlink)
  assert.equal((await preview(tab)).conflicts, undefined)
  await rm(hardlink)
  read = await preview(tab)
  await assert.rejects(resolve('manual'), { code: 'invalid_params' })
  await assert.rejects(resolve('current', undefined, positions.length), { code: 'invalid_params' })

  const untouched = await readFile(absolute, 'utf8')
  await writeFile(attributes, '*.txt -text conflict-marker-size=8\n')
  await assert.rejects(resolve('current'), { code: 'conflict' })
  assert.equal(await readFile(absolute, 'utf8'), untouched)
  await writeFile(attributes, mergeAttributes)

  const editedOutside = untouched.replace('line 1\r\n', 'external edit\r\n')
  await writeFile(absolute, editedOutside)
  await assert.rejects(resolve('current'), { code: 'conflict' })
  assert.equal(await readFile(absolute, 'utf8'), editedOutside)

  read = await preview(tab)
  const choices = [['current'], ['incoming'], ['both'], ['manual', 'manual first\nmanual second'], ['manual', 'manual EOF']]
  for (const [step, [choice, text]] of choices.entries()) {
    assert.equal(read.conflicts.length, choices.length - step)
    const before = await readFile(absolute, 'utf8')
    const block = parseConflictBlocks(before, 9).find(entry => entry.startLine === read.conflicts[0].startLine)
    assert.equal(read.conflicts[0].startLine, block.startLine)
    assert.deepEqual(await resolve(choice, text), { ok: true })
    const after = await readFile(absolute, 'utf8')
    assert.ok(after.startsWith(before.slice(0, block.start)))
    assert.ok(after.endsWith(before.slice(block.end)))
    assert.equal(await run(['ls-files', '-u']), index)
    assert.deepEqual(events.at(-2), { name: 'scm.changed', payload: tab })
    assert.deepEqual(events.at(-1), { name: 'scm.refresh', payload: { repo } })
    read = await preview(tab)
  }
  const expected = original.with(0, 'external edit').with(2, 'current 3').with(13, 'incoming 14')
    .with(24, 'current 25\r\nincoming 25').with(35, 'manual first\r\nmanual second').with(49, 'manual EOF')
  assert.equal(await readFile(absolute, 'utf8'), render(expected))
  assert.deepEqual(read.conflicts, [])
  assert.equal(read.canEditHunks, undefined)
  assert.equal((await readdir(repo)).some(name => name.startsWith('.orca-edit-')), false)
  const malformed = '<<<<<<<<< HEAD\r\nmissing separator and footer'
  await writeFile(absolute, malformed)
  read = await preview(tab)
  assert.equal(read.conflicts, undefined)
  await assert.rejects(resolve('current'), { code: 'invalid_params' })
  assert.equal(await readFile(absolute, 'utf8'), malformed)
})

test('conflict parsing handles empty sides and rejects malformed blocks', () => {
  const text = '\uFEFF<<<<<<< HEAD\n=======\nincoming\n>>>>>>> other'
  const [block] = parseConflictBlocks(text)
  assert.equal(block.start, 1)
  assert.equal(block.startLine, 1)
  assert.equal(block.current, '')
  assert.equal(block.incoming, 'incoming\n')
  assert.equal(block.base, undefined)
  assert.equal(parseConflictBlocks('<<<<<<< HEAD\nmissing footer'), null)
  assert.equal(parseConflictBlocks('<<<<<<< HEAD\n<<<<<<< nested\n=======\n>>>>>>> other\n'), null)
  assert.equal(parseConflictBlocks('binary\0text'), null)
})

test('block undo protects staged content, CRLF, missing final newline and the current preview identity', async t => {
  const { repo, run, open, preview, handlers } = await previewRepo(t)
  const file = '[blocks].txt'
  const absolute = path.join(repo, file)
  const staged = 'staged\r\nunchanged\r\nold'
  const changed = 'staged\r\nunchanged\r\nnew café'
  await writeFile(absolute, 'base\r\nunchanged\r\nold')
  await writeFile(path.join(repo, 'other.txt'), 'one\n')
  await run(['add', '.'])
  await run(['commit', '-qm', 'base'])
  await writeFile(absolute, staged)
  await run(['add', '--', file])
  await writeFile(absolute, changed)
  const tab = await open(file)
  const revert = ({ revision }) => handlers['scm.revertBlock']({ ...tab, revision, index: 0, lines: [2, 4] })
  const undo = token => handlers['scm.undoBlock']({ ...tab, token })
  const first = await preview(tab)
  await writeFile(absolute, changed + ' external')
  await assert.rejects(revert(first), { code: 'conflict' })
  assert.equal(await readFile(absolute, 'utf8'), changed + ' external')
  await writeFile(absolute, changed)
  await revert(await preview(tab))
  assert.equal(await readFile(absolute, 'utf8'), staged)
  const { undoToken } = await preview(tab)
  assert.ok(undoToken)
  await writeFile(absolute, staged + ' external')
  await assert.rejects(undo(undoToken), { code: 'conflict' })
  assert.equal(await readFile(absolute, 'utf8'), staged + ' external')
  await writeFile(absolute, staged)
  await undo(undoToken)
  assert.equal(await readFile(absolute, 'utf8'), changed)
  assert.equal(await run(['show', ':' + file]), staged)
  await revert(await preview(tab))
  const clean = await preview(tab)
  await run(['restore', '--staged', '--', file])
  await assert.rejects(undo(clean.undoToken), /index or file attributes changed/)
  assert.equal(await readFile(absolute, 'utf8'), staged)
  await writeFile(path.join(repo, 'other.txt'), 'two\n')
  assert.equal((await open('other.txt')).id, tab.id)
  assert.equal((await preview(tab)).undoToken, undefined)
  await assert.rejects(undo(clean.undoToken), { code: 'unavailable' })
  assert.equal(await readFile(path.join(repo, 'other.txt'), 'utf8'), 'two\n')
  const hardlink = path.join(repo, 'linked.txt')
  await link(absolute, hardlink)
  const linked = await open(file)
  assert.equal((await preview(linked)).canRevertBlocks, undefined)
  await assert.rejects(revert(await preview(linked)), { code: 'invalid_params' })
})

test('stages and unstages selected physical hunk lines without changing the worktree', async t => {
  const { repo, run, open, preview, handlers } = await previewRepo(t)
  const file = '[staging].txt'
  const absolute = path.join(repo, file)
  const original = 'begin\r\nold\r\nbetween\r\ntail'
  const changed = 'begin\r\nnew\r\nbetween\r\nadded\r\ntail'
  await run(['config', 'diff.context', '0'])
  await writeFile(absolute, original)
  await run(['add', '.'])
  await run(['commit', '-qm', 'base'])
  await writeFile(absolute, changed)
  const index = () => run(['show', `:${file}`])
  const hunk = handlers['scm.hunk']
  const working = await open(file)
  let read = await preview(working)
  const attributes = path.join(repo, '.gitattributes')
  await writeFile(attributes, '*.txt -diff\n')
  const binary = await preview(working)
  assert.notEqual(binary.revision, read.revision)
  assert.equal(binary.canEditHunks, undefined)
  await rm(attributes)
  read = await preview(working)
  const line = (diff, row) => splitHunks(diff.text).hunks[0].split('\n').slice(1).findIndex(value => value === row)
  const apply = (tab, preview, action, lines) => hunk({ ...tab, revision: preview.revision, action, index: 0, lines })
  const addition = line(read, '+new\r')
  const marker = line(read, '\\ No newline at end of file')
  assert.ok(addition >= 0 && marker > addition)
  await assert.rejects(apply(working, read, 'stage', [marker]), { code: 'invalid_params' })
  await assert.rejects(apply(working, read, 'discard', [addition]), { code: 'invalid_params' })
  await writeFile(absolute, changed + ' outside')
  await assert.rejects(apply(working, read, 'stage', [addition]), { code: 'conflict' })
  assert.equal(await index(), original)
  await writeFile(absolute, changed)

  read = await preview(working)
  await apply(working, read, 'stage', [line(read, '+new\r')])
  assert.equal(await index(), 'begin\r\nold\r\nnew\r\nbetween\r\ntail')
  read = await preview(working)
  await apply(working, read, 'stage', [line(read, '-old\r'), line(read, '+added\r')])
  assert.equal(await index(), changed)
  const staged = await open(file, { staged: true, pinned: true })
  read = await preview(staged)
  await apply(staged, read, 'unstage', [line(read, '+new\r')])
  assert.equal(await index(), 'begin\r\nbetween\r\nadded\r\ntail')
  assert.equal(await readFile(absolute, 'utf8'), changed)
})
