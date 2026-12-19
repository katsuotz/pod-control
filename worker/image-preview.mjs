import path from 'node:path'

export const IMAGE_LIMIT = 12 * 1024 * 1024
export const IMAGE_CHUNK = 96 * 1024

const MIME = new Map([
  ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'], ['.gif', 'image/gif'], ['.ico', 'image/vnd.microsoft.icon'],
  ['.bmp', 'image/bmp'], ['.avif', 'image/avif'], ['.svg', 'image/svg+xml']
])
const BLOB_MODE = /^100(?:644|755)$/
const OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const LOCAL_GIT = ['--no-lazy-fetch', '--no-replace-objects']

export function imagePlan(change) {
  if (change.status === '!') return null
  const beforePath = change.orig ?? change.path
  const before = MIME.get(path.extname(beforePath).toLowerCase())
  const after = MIME.get(path.extname(change.path).toLowerCase())
  if (!before && !after) return null
  return { beforePath, before: before ?? after, after: after ?? before,
    sourceDiff: before === 'image/svg+xml' || after === 'image/svg+xml' }
}

function sideInfo(mime, size, error) {
  if (!error && size > IMAGE_LIMIT) error = 'This image exceeds the 12 MiB preview limit.'
  if (!error && size === 0) error = 'This image is empty.'
  return { mime, size, ...(error ? { error } : {}) }
}

function gitSide(entry, mime) {
  if (!entry || entry.mode === '000000') return null
  if (!BLOB_MODE.test(entry.mode) || !OID.test(entry.oid)) {
    return { info: sideInfo(mime, 0, 'This side is not a regular image file.') }
  }
  return { oid: entry.oid, mime }
}

async function treeSide(git, repo, commit, file, mime) {
  const result = await git(repo, [...LOCAL_GIT, '--literal-pathspecs', 'ls-tree', '-z',
    '--format=%(objectmode) %(objectname)', commit, '--', file])
  if (result.code !== 0) return { info: sideInfo(mime, 0, 'This image is unavailable in Git.'), retry: true }
  if (!result.stdout) return null
  const [mode, oid] = result.stdout.slice(0, -1).split(' ')
  return gitSide({ mode, oid }, mime)
}

export async function imageSides(git, { change, head, index, disk }, plan) {
  const { repo, commit, base, status, staged, untracked } = change
  let before
  let after
  if (commit) {
    [before, after] = await Promise.all([
      status === 'A' ? null : treeSide(git, repo, base ?? `${commit}^1`, plan.beforePath, plan.before),
      status === 'D' ? null : treeSide(git, repo, commit, change.path, plan.after)
    ])
  } else if (staged) {
    before = gitSide(head, plan.before)
    after = gitSide(index, plan.after)
  } else {
    before = untracked ? null : gitSide(index, plan.before)
    after = status === 'D' ? null : {
      disk,
      info: disk ? sideInfo(plan.after, Number(disk.info.size))
        : sideInfo(plan.after, 0, 'The working-tree image is unavailable or uses a symbolic link.')
    }
  }
  const gitSides = [before, after].filter(side => side?.oid)
  if (gitSides.length) {
    const oids = [...new Set(gitSides.map(side => side.oid))]
    const sizes = new Map()
    const result = await git(repo, [...LOCAL_GIT, 'cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'],
      { input: oids.join('\n') + '\n' })
    if (result.code === 0) {
      for (const line of result.stdout.split('\n')) {
        const [oid, type, size] = line.split(' ')
        if (type === 'blob' && /^\d+$/.test(size) && Number.isSafeInteger(Number(size))) sizes.set(oid, Number(size))
      }
    }
    for (const side of gitSides) {
      const size = sizes.get(side.oid)
      side.retry = size === undefined
      side.info = size === undefined ? sideInfo(side.mime, 0, 'This image blob is unavailable in Git.')
        : sideInfo(side.mime, size)
    }
  }
  return { before, after }
}

export async function readImageBlob(git, repo, side) {
  const { code, stdout } = await git(repo, [...LOCAL_GIT, 'cat-file', 'blob', side.oid],
    { binary: true, maxOutput: side.info.size + 1 })
  return code === 0 && stdout.length === side.info.size ? stdout : null
}
