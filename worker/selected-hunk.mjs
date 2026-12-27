const NO_NEWLINE = '\\ No newline at end of file'

function formatRange(start, length) {
  return length === 1 ? String(start) : start + ',' + length
}

export function selectHunkLines(hunk, lines, action) {
  if (action !== 'stage' && action !== 'unstage' && action !== 'revert') return null
  if (typeof hunk !== 'string' || !hunk.endsWith('\n') || !Array.isArray(lines) || !lines.length) return null

  const [header, ...body] = hunk.slice(0, -1).split('\n')
  const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@([^\n]*)$/.exec(header)
  if (!match || lines.length > body.length) return null
  const [, oldLine, oldSize = '1', newLine, newSize = '1', heading] = match
  const [oldStart, oldLength, newStart, newLength] = [oldLine, oldSize, newLine, newSize].map(Number)
  if (![oldStart, oldLength, newStart, newLength].every(Number.isSafeInteger) ||
    (oldLength && !oldStart) || (newLength && !newStart)) return null
  const selected = new Set(lines)
  if (selected.size !== lines.length || !lines.every(index => Number.isSafeInteger(index) && index >= 0 && index < body.length)) return null

  const sourceSign = action === 'stage' ? '-' : '+'
  const output = []
  let oldRemaining = oldLength
  let newRemaining = newLength
  let outputOldLength = 0
  let outputNewLength = 0
  let oldEnded = false
  let newEnded = false
  let blockSelected
  let range
  for (let index = 0; index < body.length; index++) {
    const line = body[index]
    const sign = line[0] ?? ' '
    if (sign !== ' ' && sign !== '+' && sign !== '-') return null
    const chosen = selected.delete(index)
    if (chosen && sign === ' ') return null
    if (action === 'revert') {
      if (sign === ' ') {
        if (blockSelected && selected.size) return null
        blockSelected = undefined
      } else {
        blockSelected ??= chosen
        if (blockSelected !== chosen) return null
        if (chosen) {
          if (!range) {
            const old = oldStart + Number(!oldLength) + oldLength - oldRemaining
            const next = newStart + Number(!newLength) + newLength - newRemaining
            range = { oldStart: old, oldEnd: old, newStart: next, newEnd: next }
          }
          if (sign === '-') range.oldEnd++
          else range.newEnd++
        }
      }
    }
    if (sign !== '+') oldRemaining--
    if (sign !== '-') newRemaining--
    if (oldRemaining < 0 || newRemaining < 0) return null
    const noNewline = body[index + 1] === NO_NEWLINE
    if (noNewline) {
      if ((sign !== '+' && oldRemaining) || (sign !== '-' && newRemaining)) return null
      index++
    }
    if (action === 'revert' || (!chosen && sign !== sourceSign && sign !== ' ')) continue
    const outputSign = chosen ? sign : ' '
    if (outputSign !== '+') {
      if (oldEnded) return null
      oldEnded = noNewline
      outputOldLength++
    }
    if (outputSign !== '-') {
      if (newEnded) return null
      newEnded = noNewline
      outputNewLength++
    }
    output.push(outputSign + line.slice(1))
    if (noNewline) output.push(NO_NEWLINE)
  }
  if (selected.size || oldRemaining || newRemaining) return null
  if (action === 'revert') return range

  // Empty ranges name the line before the hunk. Nonempty ranges name the first line.
  const preceding = action === 'stage' ? oldStart - Number(oldLength > 0) : newStart - Number(newLength > 0)
  const oldRange = formatRange(preceding + Number(outputOldLength > 0), outputOldLength)
  const newRange = formatRange(preceding + Number(outputNewLength > 0), outputNewLength)
  return ['@@ -' + oldRange + ' +' + newRange + ' @@' + heading, ...output, ''].join('\n')
}
