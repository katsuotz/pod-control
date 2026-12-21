(() => {
  const maxEditDistance = 128;
  const maxComparisons = 250_000;
  const maxSegmentedLength = 4096;
  const segmenter = new Intl.Segmenter();

  function sequence(line) {
    if (!/[^\x00-\x7f]|\r\n/.test(line)) return { units: line };
    if (line.length > maxSegmentedLength) return null;

    const units = [];
    const offsets = [];
    for (const { segment, index } of segmenter.segment(line)) {
      units.push(segment);
      offsets.push(index);
    }
    offsets.push(line.length);
    return { units, offsets };
  }

  function appendRange(ranges, sequence, start, end) {
    if (start < end) ranges.push([
      sequence.offsets?.[start] ?? start,
      sequence.offsets?.[end] ?? end
    ]);
  }

  function previousStep(previous, step) {
    if (step === 0 || (step < previous.length && previous[step] > previous[step - 1])) return step;
    return step - 1;
  }

  function backtrack(trace, before, after, start, beforeEnd, afterEnd) {
    const result = { before: [], after: [] };
    let x = beforeEnd - start;
    let y = afterEnd - start;
    let changeEndX = x;
    let changeEndY = y;

    for (let distance = trace.length - 1; distance > 0; distance--) {
      const step = (x - y + distance) / 2;
      const stepBeforeEdit = previousStep(trace[distance - 1], step);
      const xBeforeEdit = trace[distance - 1][stepBeforeEdit];
      const yBeforeEdit = xBeforeEdit - (2 * stepBeforeEdit - distance + 1);
      const insertion = stepBeforeEdit === step;
      const xAfterEdit = xBeforeEdit + (insertion ? 0 : 1);
      const yAfterEdit = yBeforeEdit + (insertion ? 1 : 0);

      if (xAfterEdit < x) {
        appendRange(result.before, before, start + x, start + changeEndX);
        appendRange(result.after, after, start + y, start + changeEndY);
        changeEndX = xAfterEdit;
        changeEndY = yAfterEdit;
      }
      x = xBeforeEdit;
      y = yBeforeEdit;
    }

    appendRange(result.before, before, start + x, start + changeEndX);
    appendRange(result.after, after, start + y, start + changeEndY);
    result.before.reverse();
    result.after.reverse();
    return result;
  }

  function findChanges(before, after, start, beforeEnd, afterEnd) {
    const beforeLength = beforeEnd - start;
    const afterLength = afterEnd - start;
    if (Math.abs(beforeLength - afterLength) > maxEditDistance) return;

    // Myers search. Each trace row stores the furthest position on each edit diagonal.
    const trace = [new Int32Array(1)];
    let comparisons = maxComparisons;
    for (let distance = 1; distance <= maxEditDistance; distance++) {
      const previous = trace[distance - 1];
      const positions = new Int32Array(distance + 1);
      trace.push(positions);
      for (let step = 0; step <= distance; step++) {
        const stepBeforeEdit = previousStep(previous, step);
        let x = previous[stepBeforeEdit] + (stepBeforeEdit === step ? 0 : 1);
        let y = x - (2 * step - distance);
        while (x < beforeLength && y < afterLength) {
          if (comparisons-- === 0) return;
          if (before.units[start + x] !== after.units[start + y]) break;
          x++;
          y++;
        }
        positions[step] = x;
        if (x === beforeLength && y === afterLength) return backtrack(trace, before, after, start, beforeEnd, afterEnd);
      }
    }
  }

  function ranges(beforeLine, afterLine) {
    const result = { before: [], after: [] };
    if (beforeLine === afterLine) return result;

    const before = sequence(beforeLine);
    if (!before) return result;
    const after = sequence(afterLine);
    if (!after) return result;
    let beforeEnd = before.units.length;
    let afterEnd = after.units.length;
    let start = 0;
    while (start < beforeEnd && start < afterEnd && before.units[start] === after.units[start]) start++;
    while (beforeEnd > start && afterEnd > start && before.units[beforeEnd - 1] === after.units[afterEnd - 1]) {
      beforeEnd--;
      afterEnd--;
    }

    if (start < beforeEnd && start < afterEnd) {
      const changes = findChanges(before, after, start, beforeEnd, afterEnd);
      if (changes) return changes;
    }
    appendRange(result.before, before, start, beforeEnd);
    appendRange(result.after, after, start, afterEnd);
    return result;
  }

  window.wordDiff = { ranges };
})();
