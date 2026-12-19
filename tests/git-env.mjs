const nullDevice = process.platform === 'win32' ? 'NUL' : '/dev/null'
for (const name of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG_PARAMETERS', 'GIT_TEMPLATE_DIR']) {
  delete process.env[name]
}
process.env.GIT_CONFIG_NOSYSTEM = '1'
process.env.GIT_CONFIG_GLOBAL = nullDevice
process.env.GIT_ALLOW_PROTOCOL = 'file'

const config = [
  ['core.autocrlf', 'false'],
  ['core.hooksPath', nullDevice],
  ['commit.gpgSign', 'false'],
  ['tag.gpgSign', 'false']
]
process.env.GIT_CONFIG_COUNT = String(config.length)
for (const [index, [key, value]] of config.entries()) {
  process.env[`GIT_CONFIG_KEY_${index}`] = key
  process.env[`GIT_CONFIG_VALUE_${index}`] = value
}
