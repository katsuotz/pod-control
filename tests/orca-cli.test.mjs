import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { orcaCli, showDiffTab } from '../worker/orca-cli.mjs'

test('Orca launcher follows the desktop installation on each platform', () => {
  const entry = 'app.asar.unpacked/out/main/plugin-host-entry.js'
  assert.equal(orcaCli('linux', {}, '/opt/Orca/resources/' + entry), '/opt/Orca/resources/bin/orca-ide')
  assert.equal(orcaCli('darwin', {}, '/Applications/Orca.app/Contents/Resources/' + entry),
    '/Applications/Orca.app/Contents/Resources/bin/orca')
  const win = path.win32.join('D:/My Apps/Orca/resources', entry)
  assert.equal(orcaCli('win32', {}, win), path.win32.normalize('D:/My Apps/Orca/resources/bin/orca.exe'))
  assert.equal(orcaCli('linux', {}, '/usr/bin/node'), 'orca-ide')
  assert.equal(orcaCli('linux', { ORCA_CLI_COMMAND: '/custom/orca-cli' }), '/custom/orca-cli')
})

test('open a diff with the identity of the active local or GitHub installation', async () => {
  for (const key of ['local.workspace-changes', 'katsuotz.workspace-changes']) {
    const url = pathToFileURL(path.resolve('Orca Data', 'plugins', key, 'a'.repeat(64), 'worker', 'orca-cli.mjs'))
    const file = path.resolve('my changes', 'a & b.orcadiff')
    const result = await showDiffTab(file, url, async (_, args) => {
      assert.deepEqual(args, ['plugin', 'open', key, '--editor', file, '--json'])
      return { stdout: '{"ok":true}' }
    })
    assert.deepEqual(result, { opened: true })
  }
})
