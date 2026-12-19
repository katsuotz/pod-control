const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const SCOPES = ['current', 'all', 'incoming', 'outgoing']
const LOG_FLAGS = ['--no-follow', '--no-show-signature', '--no-notes', '--decorate=full', '-z',
  '--format=%H%x00%P%x00%h%x00%s%x00%an%x00%cr%x00%D']

function parseRepositoryLog(out) {
  const fields = out.split('\0')
  const commits = []
  for (let i = 0; i + 6 < fields.length; i += 7) {
    const [oid, parentOids, hash, subject, author, when, refs] = fields.slice(i, i + 7)
    commits.push({ oid, parents: parentOids ? parentOids.split(' ') : [], hash, subject, author, when, refs })
  }
  return commits
}

function isOid(value) {
  return typeof value === 'string' && OID.test(value)
}

export function createRepositoryLog({ git, fail, maxOutput }) {
  const readGit = (repo, args, options = {}) =>
    git(repo, ['--no-lazy-fetch', ...args], { maxOutput: maxOutput + 1, ...options })

  function gitError(stderr) {
    return fail('action_failed', ['Could not load commit history. Refresh commit history and try again.',
      stderr.trim()].filter(Boolean).join('\n'))
  }

  function checkSize(stdout) {
    if (stdout.length > maxOutput) {
      throw fail('action_failed', 'This page of commit history is too large. Try a smaller page size.')
    }
  }

  function normalizeSearch(search) {
    if (search === undefined) return null
    if (!search || !['message', 'author', 'hash', 'date'].includes(search.field) ||
      typeof search.value !== 'string' || search.value.length > 1000 || /[\0\r\n]/.test(search.value)) {
      throw fail('invalid_params', 'Invalid commit history search.')
    }
    const value = search.value.trim()
    if (!value) return null
    if (search.field === 'hash' && !/^[0-9a-f]{1,64}$/i.test(value)) {
      throw fail('invalid_params', 'Enter a hexadecimal commit ID or prefix.')
    }
    if (search.field === 'date') {
      const date = new Date(`${value}T00:00:00Z`)
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(date.getTime()) ||
        date.toISOString().slice(0, 10) !== value) {
        throw fail('invalid_params', 'Enter a valid date in YYYY-MM-DD format.')
      }
    }
    return { field: search.field, value: search.field === 'hash' ? value.toLowerCase() : value }
  }

  function validateCursor(cursor, scope, search) {
    if (cursor === undefined) return
    const scoped = scope !== 'current' || search !== null
    if (!cursor || !isOid(cursor.head) || !Number.isInteger(cursor.offset) ||
      cursor.offset < 1 || cursor.offset > 0x7fffffff ||
      (scoped ? cursor.scope !== scope || (search
        ? cursor.search?.field !== search.field || cursor.search?.value !== search.value
        : cursor.search !== null) : cursor.scope !== undefined) ||
      ((scope === 'incoming' || scope === 'outgoing') && !isOid(cursor.upstream)) ||
      (scope === 'all' && (!Array.isArray(cursor.tips) || !cursor.tips.length ||
        !cursor.tips.every(isOid)))) {
      throw fail('invalid_params', 'Invalid commit history cursor. Refresh commit history.')
    }
  }

  async function snapshot(repo, scope) {
    if (scope === 'all') {
      const { code, stdout, stderr } = await readGit(repo, ['show-ref', '--head'])
      if (code !== 0 && (code !== 1 || stderr)) throw gitError(stderr)
      checkSize(stdout)
      let head
      const tips = new Set()
      for (const line of stdout.split('\n')) {
        const [oid, ref] = line.split(' ')
        if (ref === 'HEAD') head = oid
        if (ref === 'HEAD' || ref?.startsWith('refs/heads/') || ref?.startsWith('refs/remotes/')) {
          tips.add(oid)
        }
      }
      return tips.size ? { head: head ?? tips.values().next().value, tips: [...tips] } : null
    }
    const head = await readGit(repo, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])
    if (head.code !== 0) {
      if (head.code !== 1 || head.stderr) throw gitError(head.stderr)
      return null
    }
    const anchor = { head: head.stdout.trim() }
    if (scope === 'incoming' || scope === 'outgoing') {
      const upstream = await readGit(repo, ['rev-parse', '--verify', '--quiet', '@{upstream}^{commit}'])
      if (upstream.code !== 0) {
        if (upstream.code === 1 || /no upstream configured|HEAD does not point to a branch|not stored as a remote-tracking branch/
          .test(upstream.stderr)) return null
        throw gitError(upstream.stderr)
      }
      anchor.upstream = upstream.stdout.trim()
    }
    return anchor
  }

  function revisions(scope, anchor) {
    if (scope === 'all') return anchor.tips
    if (scope === 'outgoing') return [anchor.head, `^${anchor.upstream}`]
    if (scope === 'incoming') return [anchor.upstream, `^${anchor.head}`]
    return [`${anchor.head}^{commit}`]
  }

  function searchFlags(search) {
    if (!search) return []
    if (search.field === 'message') return ['--fixed-strings', '--regexp-ignore-case', `--grep=${search.value}`]
    if (search.field === 'author') return ['--fixed-strings', '--regexp-ignore-case', `--author=${search.value}`]
    return [`--since-as-filter=${search.value}T00:00:00`, `--until=${search.value}T23:59:59`]
  }

  async function logRows(repo, args, input) {
    const { code, stdout, stderr } = await readGit(repo, ['log', ...LOG_FLAGS, ...args,
      ...(input === undefined ? [] : ['--stdin']), '--'], { input })
    if (code !== 0) {
      if (input === undefined && /^fatal: your current branch '.*' does not have any commits yet\s*$/.test(stderr)) return []
      throw gitError(stderr)
    }
    checkSize(stdout)
    return parseRepositoryLog(stdout)
  }

  async function hashRows(repo, prefix, input, offset, size) {
    let unique = false
    if (prefix.length >= 4) {
      const candidates = await readGit(repo, ['rev-parse', `--disambiguate=${prefix}`], { maxOutput: 66 })
      if (candidates.code !== 0) throw gitError(candidates.stderr)
      if (!candidates.stdout) return []
      unique = /^(?:[0-9a-f]{40}|[0-9a-f]{64})\n$/.test(candidates.stdout)
    }
    const matches = []
    let remaining = offset
    let trailing = ''
    const { code, stderr } = await readGit(repo, ['rev-list', '--date-order', '--stdin', '--'], {
      input,
      maxOutput: 0,
      onStdout(chunk) {
        const ids = (trailing + chunk).split('\n')
        trailing = ids.pop()
        for (const oid of ids) {
          if (!oid.startsWith(prefix)) continue
          if (remaining > 0) remaining--
          else matches.push(oid)
          if (unique || matches.length > size) return false
        }
      }
    })
    if (code !== 0) throw gitError(stderr)
    return matches.length ? logRows(repo, ['--no-walk=unsorted'], `${matches.join('\n')}\n`) : []
  }

  return async function repositoryLog({ repo, limit, cursor, scope = 'current', search }) {
    if (!SCOPES.includes(scope)) throw fail('invalid_params', 'Invalid commit history scope.')
    const filter = normalizeSearch(search)
    validateCursor(cursor, scope, filter)
    const size = Math.trunc(limit)
    const offset = cursor?.offset ?? 0
    const scoped = scope !== 'current' || filter !== null
    const anchor = cursor ?? (scoped ? await snapshot(repo, scope) : null)
    if (scoped && !anchor) return { commits: [], nextCursor: null }
    const input = anchor ? `${revisions(scope, anchor).join('\n')}\n` : undefined
    const rows = filter?.field === 'hash'
      ? await hashRows(repo, filter.value, input, offset, size)
      : await logRows(repo, ['--date-order', `--skip=${offset}`, `-n${size + 1}`, ...searchFlags(filter)], input)
    if (cursor && !rows.length) {
      throw fail('action_failed', 'This commit history page is no longer available. Refresh commit history.')
    }
    const commits = rows.slice(0, size)
    const nextCursor = rows.length > size
      ? { head: anchor?.head ?? rows[0].oid, offset: offset + commits.length,
        ...(scoped ? { scope, search: filter } : {}),
        ...(scope === 'all' ? { tips: anchor.tips } : {}),
        ...(scope === 'incoming' || scope === 'outgoing' ? { upstream: anchor.upstream } : {}) }
      : null
    return { commits, nextCursor }
  }
}
