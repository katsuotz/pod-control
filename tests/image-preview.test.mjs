import assert from 'node:assert/strict'
import { mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import './git-env.mjs'
import activate, { git } from '../worker/main.mjs'
import { IMAGE_CHUNK, IMAGE_LIMIT } from '../worker/image-preview.mjs'

async function previewRepo(t) {
  const repo = await realpath(await mkdtemp(path.join(tmpdir(), 'pod-images-')))
  t.after(() => rm(repo, { recursive: true, force: true }))
  const run = async (args, input) => {
    const { code, stdout, stderr } = await git(repo, args, { input })
    assert.equal(code, 0, stderr)
    return stdout.trim()
  }
  await run(['init', '-qb', 'main'])
  await run(['config', 'user.name', 'Test'])
  await run(['config', 'user.email', 'test@example.invalid'])
  await run(['config', 'core.autocrlf', 'false'])
  await run(['config', 'commit.gpgsign', 'false'])
  await run(['config', 'core.hooksPath', process.platform === 'win32' ? 'NUL' : '/dev/null'])
  const handlers = {}
  const worker = activate({
    log() {},
    panels: { handle: (name, fn) => { handlers[name] = fn }, post() {} },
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
  const open = async (file, options) => {
    const tab = await handlers['scm.openDiff']({ repo, path: file, ...options })
    return { ...await handlers['scm.preview'](tab), ...tab }
  }
  const chunk = async ({ id, revision }, side, offset = 0) => handlers['scm.imageChunk']({ id, revision, side, offset })
  const bytes = async (view, side) => {
    const { size } = view.image[side]
    const chunks = await Promise.all(Array.from({ length: Math.ceil(size / IMAGE_CHUNK) }, async (_, index) =>
      (await chunk(view, side, index * IMAGE_CHUNK)).data))
    const buffer = Buffer.from(chunks.join(''), 'base64')
    assert.equal(buffer.length, size)
    return buffer
  }
  return { repo, run, open, chunk, bytes, handlers }
}

const png = (size, value) => Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(size - 8, value)])

test('image chunks read binary working and indexed sides at exact byte offsets', async t => {
  const { repo, run, open, chunk, bytes, handlers } = await previewRepo(t)
  const file = '[image].PNG'
  const target = path.join(repo, file)
  const base = png(IMAGE_CHUNK * 2 + 11, 255)
  const working = png(IMAGE_CHUNK + 5, 128)
  await writeFile(target, base)
  const untracked = await open(file)
  assert.deepEqual(untracked.image, { before: null, after: { mime: 'image/png', size: base.length } })
  assert.equal(untracked.text, '')
  assert.deepEqual(await bytes(untracked, 'after'), base)
  assert.deepEqual(Buffer.from((await chunk(untracked, 'after', 7)).data, 'base64'), base.subarray(7, IMAGE_CHUNK + 7))
  assert.equal(Buffer.from((await chunk(untracked, 'after', IMAGE_CHUNK)).data, 'base64').length, IMAGE_CHUNK)
  assert.deepEqual(await handlers['scm.preview'](untracked), { unchanged: true })
  await assert.rejects(chunk(untracked, 'before'), { code: 'unavailable' })
  await assert.rejects(chunk(untracked, 'after', base.length), { code: 'invalid_params' })
  await assert.rejects(chunk(untracked, 'invalid'), { code: 'invalid_params' })

  await run(['add', '--', file])
  const added = await open(file, { staged: true })
  assert.equal(added.image.before, null)
  assert.deepEqual(await bytes(added, 'after'), base)
  await run(['commit', '-qm', 'added image'])
  const root = await run(['rev-parse', 'HEAD'])
  await writeFile(target, working)
  const unstaged = await open(file)
  assert.deepEqual(await bytes(unstaged, 'before'), base)
  assert.deepEqual(await bytes(unstaged, 'after'), working)
  await writeFile(target, base)
  await assert.rejects(chunk(unstaged, 'after'), { code: 'unavailable' })

  await writeFile(target, working)
  await run(['add', '--', file])
  await writeFile(target, png(23, 0))
  const staged = await open(file, { staged: true })
  assert.deepEqual(await bytes(staged, 'before'), base)
  assert.deepEqual(await bytes(staged, 'after'), working)
  const historical = await open(file, { hash: root })
  assert.equal(historical.image.before, null)
  assert.deepEqual(await bytes(historical, 'after'), base)
  assert.notEqual(historical.id, staged.id)
  assert.deepEqual(await bytes(staged, 'after'), working)
})

test('image previews follow renames, comparison trees, and deleted sides', async t => {
  const { repo, run, open, bytes } = await previewRepo(t)
  const original = '[original].png'
  const file = '[destination].png'
  const base = png(205, 130)
  const changed = png(204, 181)
  await writeFile(path.join(repo, original), base)
  await run(['add', '.'])
  await run(['commit', '-qm', 'original'])
  const originalCommit = await run(['rev-parse', 'HEAD'])
  await run(['--literal-pathspecs', 'mv', original, file])
  const stagedRename = await open(file, { orig: original, staged: true })
  assert.deepEqual(await bytes(stagedRename, 'before'), base)
  assert.deepEqual(await bytes(stagedRename, 'after'), base)
  await run(['commit', '-qm', 'rename'])
  const rename = await run(['rev-parse', 'HEAD'])
  const renamed = await open(file, { orig: original, hash: rename })
  assert.deepEqual(await bytes(renamed, 'before'), base)
  assert.deepEqual(await bytes(renamed, 'after'), base)
  await writeFile(path.join(repo, file), changed)
  await run(['commit', '-qam', 'changed'])
  const update = await run(['rev-parse', 'HEAD'])
  const compared = await open(file, { base: rename, hash: update })
  assert.equal(compared.base, rename)
  assert.deepEqual(await bytes(compared, 'before'), base)
  assert.deepEqual(await bytes(compared, 'after'), changed)
  const comparedRename = await open(file, { base: originalCommit, hash: rename, orig: original })
  assert.deepEqual(await bytes(comparedRename, 'before'), base)
  assert.deepEqual(await bytes(comparedRename, 'after'), base)
  await rm(path.join(repo, file))
  const unstagedDelete = await open(file)
  assert.equal(unstagedDelete.image.after, null)
  assert.deepEqual(await bytes(unstagedDelete, 'before'), changed)
  await run(['--literal-pathspecs', 'add', '-u', '--', file])
  const stagedDelete = await open(file, { staged: true })
  assert.equal(stagedDelete.image.after, null)
  assert.deepEqual(await bytes(stagedDelete, 'before'), changed)
  await run(['commit', '-qm', 'delete'])
  const deleted = await open(file, { hash: await run(['rev-parse', 'HEAD']) })
  assert.equal(deleted.image.after, null)
  assert.deepEqual(await bytes(deleted, 'before'), changed)
})

test('SVG keeps source diffs while unavailable and oversized images report errors', async t => {
  const { repo, run, open, chunk, bytes } = await previewRepo(t)
  const before = '<svg xmlns="http://www.w3.org/2000/svg"><title>Before</title></svg>\n'
  const after = before.replace('Before', 'After')
  await writeFile(path.join(repo, 'image.svg'), before)
  await run(['add', '.'])
  await run(['commit', '-qm', 'before'])
  await writeFile(path.join(repo, 'image.svg'), after)
  const svg = await open('image.svg')
  assert.equal(svg.image.after.mime, 'image/svg+xml')
  assert.match(svg.text, /^-.*Before.*\n\+.*After/m)
  assert.deepEqual(await bytes(svg, 'before'), Buffer.from(before))
  assert.deepEqual(await bytes(svg, 'after'), Buffer.from(after))
  await writeFile(path.join(repo, 'large.gif'), Buffer.alloc(IMAGE_LIMIT + 1))
  const large = await open('large.gif')
  assert.deepEqual(large.image.after, { mime: 'image/gif', size: IMAGE_LIMIT + 1, error: 'This image exceeds the 12 MiB preview limit.' })
  await assert.rejects(chunk(large, 'after'), { code: 'unavailable' })

  const oid = await run(['hash-object', '-w', '--stdin'], 'image.svg')
  await run(['update-index', '--add', '--cacheinfo', `120000,${oid},linked.png`])
  const linked = await open('linked.png', { staged: true })
  assert.match(linked.image.after.error, /regular image file/)
  await assert.rejects(chunk(linked, 'after'), { code: 'unavailable' })
  const link = path.join(repo, 'on-disk.png')
  try {
    await symlink(path.join(repo, 'image.svg'), link, 'file')
  } catch (error) {
    if (process.platform === 'win32' && ['EACCES', 'EPERM'].includes(error.code)) return
    throw error
  }
  const onDisk = await open('on-disk.png')
  assert.match(onDisk.image.after.error, /symbolic link/)
  await assert.rejects(chunk(onDisk, 'after'), { code: 'unavailable' })
})

test('a locally restored Git blob refreshes image metadata and revision', async t => {
  const { repo, run, open, bytes, handlers } = await previewRepo(t)
  const image = png(30, 145)
  await writeFile(path.join(repo, 'availability.png'), image)
  await run(['add', '.'])
  await run(['commit', '-qm', 'image'])
  const hash = await run(['rev-parse', 'HEAD'])
  const oid = await run(['rev-parse', 'HEAD:availability.png'])
  const object = path.join(repo, '.git', 'objects', oid.slice(0, 2), oid.slice(2))
  const stored = await readFile(object)
  await rm(object)
  const missing = await open('availability.png', { hash })
  assert.match(missing.image.after.error, /unavailable in Git/)
  await writeFile(object, stored)
  const restored = await handlers['scm.preview'](missing)
  assert.notEqual(restored.revision, missing.revision)
  assert.deepEqual(restored.image.after, { size: image.length, mime: 'image/png' })
  assert.deepEqual(await bytes({ id: missing.id, ...restored }, 'after'), image)
})
