const providers = new Map([
  ['github.com', 'github'], ['gitlab.com', 'gitlab'], ['bitbucket.org', 'cloud'],
  ['codeberg.org', 'forgejo'], ['gitea.com', 'gitea'], ['dev.azure.com', 'azure'],
  ['ssh.dev.azure.com', 'azure-ssh']
])

const sshHosts = new Map([
  ['ssh.github.com', 'github.com'], ['altssh.gitlab.com', 'gitlab.com'],
  ['altssh.bitbucket.org', 'bitbucket.org']
])

function parseRemote(value) {
  if (/[\\?#\x00-\x1f]/.test(value)) return
  const uri = /^(https?|ssh|git):\/\/([^/\s]+)\/(.+)$/i.exec(value)
  const scp = !uri && /^(?:[^@/:\s]+@)?([\w.-]+):(.+)$/.exec(value)
  if (!uri && !scp) return
  try {
    const address = new URL('https://' + (uri ? uri[2] : scp[1]))
    const web = uri && /^https?$/i.test(uri[1])
    const hostname = web ? address.hostname : sshHosts.get(address.hostname) ?? address.hostname
    const parts = (uri ? uri[3] : scp[2]).replace(/\/$/, '').split('/').map(decodeURIComponent)
    parts[parts.length - 1] = parts.at(-1).replace(/\.git$/i, '')
    if (parts.some(p => !/^[\p{L}\p{N}_.~ -]+$/u.test(p) || !p.trim() || p === '.' || p === '..')) return
    const port = web && address.port ? ':' + address.port : ''
    return { hostname, base: 'https://' + hostname + port, parts: parts.map(encodeURIComponent) }
  } catch {
    return
  }
}

function commitPath(provider, parts) {
  const path = parts.join('/')
  switch (provider) {
    case 'github':
    case 'gitea':
    case 'forgejo':
      if (parts.length === 2) return path + '/commit/'
      break
    case 'gitlab':
      if (parts.length >= 2) return path + '/-/commit/'
      break
    case 'cloud':
      if (parts.length === 2) return path + '/commits/'
      break
    case 'bitbucket': {
      const pair = parts.length === 3 && parts[0] === 'scm' ? parts.slice(1) : parts
      if (pair.length === 2) return 'projects/' + pair[0] + '/repos/' + pair[1] + '/commits/'
      break
    }
    case 'azure':
      if ([3, 4].includes(parts.length) && parts.at(-2) === '_git') return path + '/commit/'
      break
    case 'azure-ssh':
      if (parts.length === 4 && parts[0] === 'v3') return parts[1] + '/' + parts[2] + '/_git/' + parts[3] + '/commit/'
  }
}

export function remoteCommitUrl(remotes, hash, commitHosts = '') {
  const hosts = new Map(providers)
  for (const entry of commitHosts.toLowerCase().split(',')) {
    const match = /^\s*([\w.-]+)\s*=\s*(github|gitlab|gitea|forgejo|bitbucket)\s*$/.exec(entry)
    if (match && !providers.has(match[1])) hosts.set(match[1], match[2])
  }
  let first
  for (const line of remotes.split(/\r?\n/)) {
    const match = /^(\S+)\s+(.+?)\s+\(fetch\)$/.exec(line)
    if (!match) continue
    const remote = parseRemote(match[2])
    if (!remote) continue
    const provider = hosts.get(remote.hostname)
    const path = commitPath(provider, remote.parts)
    if (!path) continue
    const base = provider === 'azure-ssh' ? 'https://dev.azure.com' : remote.base
    const url = base + '/' + path + hash
    if (match[1] === 'origin') return url
    first ??= url
  }
  return first
}
