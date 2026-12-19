import { execFile } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execute = promisify(execFile)

export function orcaCli(platform = process.platform, env = process.env, entry = process.argv[1]) {
  if (env.ORCA_CLI_COMMAND) return env.ORCA_CLI_COMMAND
  const name = { linux: 'orca-ide', darwin: 'orca', win32: 'orca.exe' }[platform]
  if (!name) throw new Error('Pod Control requires Orca Desktop on macOS, Linux, or Windows.')
  const paths = platform === 'win32' ? path.win32 : path.posix
  // On Windows the worker's current directory contains the GUI executable, also named Orca.exe.
  const packaged = entry?.match(/^(.+)[\\/]app\.asar(?:\.unpacked)?[\\/]out[\\/]main[\\/]plugin-host-entry\.js$/)
  const resources = env.ORCA_APP_RESOURCES_PATH || packaged?.[1]
  return resources ? paths.join(resources, 'bin', name) : name
}

// Orca loads the worker from plugins/<publisher>.<id>/<content hash>/worker/.
export function installedPluginKey(moduleUrl) {
  const directory = fileURLToPath(new URL('../../', moduleUrl))
  const key = path.basename(directory)
  if (!/^[a-z0-9-]+\.[a-z0-9-]+$/i.test(key)) {
    throw new Error('Open Pod Control from an installed plugin folder.')
  }
  return key
}

export async function showDiffTab(target, moduleUrl = import.meta.url, run = execute) {
  const key = installedPluginKey(moduleUrl)
  const { stdout } = await run(orcaCli(), ['plugin', 'open', key, '--editor', target, '--json'],
    { windowsHide: true, timeout: 15000 })
  const result = JSON.parse(stdout)
  if (!result.ok) throw new Error(result.error.message)
  return { opened: true }
}
