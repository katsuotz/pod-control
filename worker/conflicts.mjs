export function parseConflictBlocks(text, markerSize = 7, ignoreMalformed = false) {
  if (text.includes('\0')) return null
  const blocks = []
  let block
  let sideStart
  let start = text.startsWith('\uFEFF') ? 1 : 0
  for (let line = 1; start < text.length; line++) {
    const newline = text.indexOf('\n', start)
    const end = newline < 0 ? text.length : newline + 1
    const content = text.slice(start, newline < 0 ? end : newline).replace(/\r$/, '')
    const marker = /^(<+|>+|\|+|=+)(?=[ \t]|$)/.exec(content)?.[1]
    const kind = marker?.length === markerSize && (marker[0] !== '=' || content === marker) ? marker[0] : ''
    if (kind === '<') {
      if (block && !ignoreMalformed) return null
      block = { start, startLine: line, eol: text.slice(end - 2, end) === '\r\n' ? '\r\n' : '\n' }
      sideStart = end
    } else if (kind === '|' && block && block.current === undefined) {
      block.current = text.slice(sideStart, start)
      sideStart = end
    } else if (kind === '=' && block && !block.afterSeparator) {
      if (block.current === undefined) block.current = text.slice(sideStart, start)
      else block.base = text.slice(sideStart, start)
      block.afterSeparator = true
      sideStart = end
    } else if (kind === '>' && block?.afterSeparator) {
      const { afterSeparator, ...fields } = block
      blocks.push({ ...fields, incoming: text.slice(sideStart, start), end })
      block = null
    } else if (kind && (block || kind !== '=')) {
      if (!ignoreMalformed) return null
      block = null
    }
    start = end
  }
  return block && !ignoreMalformed ? null : blocks
}

export function excludeLiteralConflictBlocks(text, blocks, stages, markerSize) {
  const key = (content, block) => content.slice(block.start, block.end).replace(/\r\n/g, '\n').replace(/\n$/, '')
  const literals = new Set()
  for (const stage of stages) {
    for (const block of parseConflictBlocks(stage, markerSize, true) ?? []) literals.add(key(stage, block))
  }
  return blocks.filter(block => !literals.has(key(text, block)))
}

export function replaceConflictBlock(text, { start, end, current, incoming, eol }, choice, manual) {
  const after = text.slice(end)
  let replacement = current
  if (choice === 'incoming') replacement = incoming
  if (choice === 'both') replacement = current + incoming
  if (choice === 'manual') replacement = manual.replace(/\r?\n/g, eol)
  if (after && replacement && !replacement.endsWith('\n')) replacement += eol
  return text.slice(0, start) + replacement + after
}
