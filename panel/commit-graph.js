class CommitGraph {
  lanes = []
  nextColor = 0

  allocate(lanes) {
    const palette = ['#60a5fa', '#c084fc', '#f4bf58', '#39c6b8', '#f472b6', '#a3ce61', '#ff9170']
    for (let i = 0; i < palette.length; i++) {
      const color = palette[this.nextColor++ % palette.length]
      if (!lanes.some(lane => lane.color === color)) return color
    }
    return palette[this.nextColor++ % palette.length]
  }

  // Each lane ends at a parent we have yet to visit, including across page boundaries.
  advance({ oid, parents }) {
    const before = this.lanes
    const index = before.findIndex(lane => lane.oid === oid)
    const column = index < 0 ? before.length : index
    const color = index < 0 ? this.allocate(before) : before[index].color
    const after = before.slice()
    if (index >= 0) after.splice(index, 1)
    let insert = column
    for (const [i, parent] of parents.entries()) {
      if (after.some(lane => lane.oid === parent)) continue
      after.splice(insert++, 0, { oid: parent, color: i === 0 ? color : this.allocate(after) })
    }
    this.lanes = after
    return { before, after, column, color, parents }
  }

  static x(column, count) {
    return 9 + column * Math.min(12, 84 / Math.max(1, count - 1))
  }

  static draw({ before, after, column, color, parents }, continuation = false) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    svg.setAttribute('aria-hidden', 'true')
    svg.setAttribute('class', 'commit-graph')
    const columns = continuation ? after.length : Math.max(column + 1, before.length, after.length)
    svg.setAttribute('width', this.x(Math.max(0, columns - 1), columns) + 10)
    const add = (tag, attributes) => {
      const node = document.createElementNS(svg.namespaceURI, tag)
      for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value)
      svg.append(node)
    }
    if (continuation) {
      after.forEach((lane, i) => {
        const x = this.x(i, after.length)
        add('line', { x1: x, x2: x, y2: '100%', stroke: lane.color })
      })
      return svg
    }

    const cx = this.x(column, Math.max(before.length, column + 1))
    const connect = (x, to, y, stroke) => {
      const d = x === to ? `M${x} ${y}V24` : `M${x} ${y}C${x} 19 ${to} 17 ${to} 24`
      add('path', { d, stroke })
    }
    before.forEach((lane, i) => {
      const x = this.x(i, before.length)
      if (i === column) add('path', { d: `M${x} 0V12`, stroke: color })
      else connect(x, this.x(after.indexOf(lane), after.length), 0, lane.color)
    })
    for (const parent of parents) {
      const i = after.findIndex(lane => lane.oid === parent)
      connect(cx, this.x(i, after.length), 12, after[i].color)
    }
    const merge = parents.length > 1
    add('circle', { cx, cy: 12, r: merge ? 4 : 3.6, fill: merge ? 'var(--bg)' : color, stroke: color })
    return svg
  }
}
