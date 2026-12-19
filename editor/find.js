function installDiffFind() {
  const style = element('style');
  style.textContent = [
    '.diff-find { display: flex; flex: 0 0 100%; align-items: center; gap: 5px; flex-wrap: wrap; }',
    '.diff-find input { flex: 1 1 160px; min-width: 0; max-width: 360px; padding: 5px 8px; border: 1px solid var(--border); border-radius: 5px; color: var(--fg); background: var(--bg); font: inherit; }',
    '.diff-find input:focus-visible { outline: 2px solid var(--focus); outline-offset: -2px; }',
    '.diff-find-output { color: var(--muted); font-size: 12px; padding-inline: 4px; font-variant-numeric: tabular-nums; }',
    '.diff-find-tools { display: inline-flex; align-items: center; gap: 2px; }',
    '::highlight(pod-diff-find) { background: #f6d365; color: #241a06; }',
    '::highlight(pod-diff-find-current) { background: #fb923c; color: #201004; }'
  ].join('\n');
  document.head.append(style);

  const open = element('button', 'diff-find-button');
  open.type = 'button';
  open.title = 'Find in diff (Ctrl+F)';
  open.setAttribute('aria-label', 'Find in diff');
  open.setAttribute('aria-keyshortcuts', 'Control+F Meta+F');
  open.innerHTML = '<svg aria-hidden="true" viewBox="0 0 24 24"><circle cx="11" cy="11" r="6"/><path d="m16 16 4 4"/></svg>';
  open.hidden = true;
  fields.controls.append(open);

  const bar = element('form', 'diff-find');
  bar.hidden = true;
  bar.setAttribute('role', 'search');
  bar.setAttribute('aria-label', 'Find in diff');
  const input = element('input');
  input.type = 'search';
  input.placeholder = 'Find in diff';
  input.setAttribute('aria-label', 'Find in diff');
  input.title = 'Search the diff hunks. Unchanged lines outside hunks are skipped.';
  const status = element('output', 'diff-find-output');
  status.setAttribute('aria-live', 'polite');
  const tools = element('div', 'diff-find-tools');
  const control = (label, text, action) => {
    const button = element('button', '', text);
    button.type = 'button';
    button.title = label;
    button.setAttribute('aria-label', label);
    button.addEventListener('click', action);
    tools.append(button);
    return button;
  };
  const previous = control('Previous match (Shift+Enter)', '↑', () => move(-1));
  const next = control('Next match (Enter)', '↓', () => move(1));
  control('Close search (Esc)', '×', () => hide(true));
  bar.append(input, status, tools);
  fields.controls.closest('.toolbar').append(bar);

  const limit = 10000;
  let hits = [];
  let sections = [];
  let selected = 0;
  let truncated = false;
  let searchTimer;
  let generation = 0;
  let frame = 0;
  let scannedPreview;
  let scannedLayout;
  let wantsReveal = false;
  let revealAfterLoad = false;
  let completeJob;
  let lastFocus;
  const visibleRanges = new Map();
  let rangesDirty = true;
  const observer = new MutationObserver(invalidateRanges);

  function clearHighlights() {
    visibleRanges.clear();
    rangesDirty = true;
    window.CSS?.highlights?.delete('pod-diff-find');
    window.CSS?.highlights?.delete('pod-diff-find-current');
  }

  function available() {
    return !!preview && !imageView.active && !Array.isArray(preview.conflicts);
  }

  function updateStatus(message) {
    const text = message ?? (hits.length
      ? (selected + 1).toLocaleString() + ' of ' + hits.length.toLocaleString() + (truncated ? '+' : '')
      : input.value ? 'No matches' : 'Diff hunks only');
    status.textContent = text + (preview?.truncated && !preview.patchLength && input.value && message == null
      ? ' · Preview only' : '');
    previous.disabled = next.disabled = !hits.length;
  }

  function cancelSearch() {
    generation++;
    clearTimeout(searchTimer);
    searchTimer = undefined;
    hits = [];
    sections = [];
    selected = 0;
    truncated = false;
    wantsReveal = false;
    clearHighlights();
  }

  function hide(restoreFocus) {
    cancelSearch();
    observer.disconnect();
    cancelAnimationFrame(frame);
    frame = 0;
    bar.hidden = true;
    scannedPreview = undefined;
    if (restoreFocus) {
      const target = lastFocus?.isConnected && lastFocus !== document.body && !lastFocus.closest('[hidden]')
        ? lastFocus : viewer;
      target.focus({ preventScroll: true });
    }
    lastFocus = undefined;
  }

  function show() {
    if (!available()) return;
    if (bar.hidden) {
      lastFocus = document.activeElement;
      bar.hidden = false;
      observer.observe(patch, { childList: true, subtree: true, characterData: true });
      observer.observe(fields.raw, { childList: true, subtree: true, characterData: true });
      scheduleSearch(true, 0);
    }
    input.focus();
    input.select();
  }

  function scheduleSearch(reveal, delay = 140) {
    cancelSearch();
    scannedPreview = preview;
    scannedLayout = layout;
    updateStatus(input.value ? 'Searching…' : undefined);
    if (!input.value || !available()) return;
    searchTimer = setTimeout(() => {
      searchTimer = undefined;
      void search(generation, reveal);
    }, delay);
  }

  async function search(version, reveal) {
    const current = preview;
    const currentLayout = layout;
    const live = () => generation === version && preview === current && layout === currentLayout;
    const query = input.value;
    if (current.truncated && current.patchLength) {
      updateStatus('Loading full diff…');
      try {
        if (completeJob?.preview !== current) {
          completeJob = { preview: current, promise: completePatch(current, requestState) };
        }
        const completed = await completeJob.promise;
        if (!live() || !completed) return;
        completeJob = undefined;
        revealAfterLoad = reveal;
        renderPreview(completed);
        return;
      } catch (error) {
        if (completeJob?.preview === current) completeJob = undefined;
        if (live()) updateStatus('Could not load full diff. ' + error.message);
        return;
      }
    }

    const escaped = query.replace(/[|\\{}()[\]^$+*?.]/g, '\\$&');
    const pattern = new RegExp(escaped, 'giu');
    const results = [];
    const matchedSections = [];
    function addMatches(text, hunk, row, side) {
      pattern.lastIndex = 0;
      for (let match; (match = pattern.exec(text));) {
        if (results.length >= limit) return false;
        if (matchedSections.at(-1)?.hunk !== hunk) matchedSections.push({ hunk, start: results.length });
        results.push({ hunk, row, side, start: match.index, end: match.index + match[0].length });
      }
      return true;
    }
    let hasMore = false;
    if (!fields.raw.hidden) {
      hasMore = !addMatches(fields.raw.textContent, -1, 0, '');
    } else {
      let endOfSlice = performance.now() + 8;
      let rowsChecked = 0;
      const split = currentLayout === 'split';
      scan: for (const section of patch.children) {
        const rows = section.diffFindRows;
        if (!rows) continue;
        const hunk = Number(section.dataset.hunkIndex);
        for (let i = 0; i < rows.length; i++) {
          if (split) {
            const [left, right] = rows[i];
            if ((left && !addMatches(left.code, hunk, i, '.before')) ||
                (right && right !== left && !addMatches(right.code, hunk, i, '.after'))) {
              hasMore = true;
              break scan;
            }
          } else if (!addMatches(rows[i].code, hunk, i, '')) {
            hasMore = true;
            break scan;
          }
          if (++rowsChecked % 256 === 0 && performance.now() >= endOfSlice) {
            await new Promise(resolve => setTimeout(resolve, 0));
            if (!live()) return;
            endOfSlice = performance.now() + 8;
          }
        }
      }
    }
    if (!live()) return;
    hits = results;
    sections = matchedSections;
    truncated = hasMore;
    updateStatus();
    if (reveal) revealMatch();
    else schedulePaint();
  }

  function move(step) {
    if (searchTimer !== undefined) {
      clearTimeout(searchTimer);
      searchTimer = undefined;
      void search(generation, true);
      return;
    }
    if (!hits.length) return;
    selected = (selected + step + hits.length) % hits.length;
    updateStatus();
    revealMatch();
  }

  function cellAt(hit) {
    if (hit.hunk < 0) return { cell: fields.raw };
    const base = headings[hit.hunk]?.parentElement;
    if (!base) return {};
    const virtual = base.children[1]?.hasAttribute('data-range-offset');
    if (!virtual) return { cell: codeAt(base.children[hit.row + 1], hit.side) };
    let low = 1;
    let high = base.children.length - 1;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (Number(base.children[middle].dataset.rangeOffset) <= hit.row) low = middle;
      else high = middle - 1;
    }
    const block = base.children[low];
    const offset = hit.row - Number(block.dataset.rangeOffset);
    return { cell: codeAt(block.children[offset], hit.side), block, offset };
  }

  function codeAt(row, side) {
    return row?.querySelector(side ? side + ' > .code' : ':scope > .code');
  }

  function rangeReader(cell) {
    const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    let offset = 0;
    function advance() {
      offset += node.length;
      node = walker.nextNode();
    }
    return (start, end) => {
      while (node && start >= offset + node.length) advance();
      if (!node) return null;
      const first = node;
      const begin = start - offset;
      while (node && end > offset + node.length) advance();
      if (!node) return null;
      return new StaticRange({
        startContainer: first,
        startOffset: begin,
        endContainer: node,
        endOffset: end - offset
      });
    };
  }

  function centerY(top, height) {
    viewer.scrollTop += top - viewer.getBoundingClientRect().top + height / 2 - viewer.clientHeight / 2;
  }

  function revealMatch() {
    if (!hits.length) return schedulePaint();
    const { block, offset, cell } = cellAt(hits[selected]);
    wantsReveal = true;
    if (!cell && block) {
      const rect = block.getBoundingClientRect();
      const nextBlock = block.nextElementSibling;
      const start = Number(block.dataset.rangeOffset);
      const end = nextBlock ? Number(nextBlock.dataset.rangeOffset) : block.parentElement.diffFindRows.length;
      const count = end - start;
      centerY(rect.top + rect.height * (offset + 0.5) / count, 0);
    }
    schedulePaint();
  }

  function schedulePaint() {
    if (!frame && !bar.hidden && hits.length) frame = requestAnimationFrame(paint);
  }

  function invalidateRanges() {
    rangesDirty = true;
    schedulePaint();
  }

  function rebuildRanges() {
    visibleRanges.clear();
    function addRanges(start, end, children, offset) {
      let last;
      let read;
      for (let i = start; i < end; i++) {
        const hit = hits[i];
        const childIndex = hit.row - offset;
        if (children && childIndex >= children.length) break;
        if (!last || last.row !== hit.row || last.side !== hit.side) {
          const cell = children ? codeAt(children[childIndex], hit.side) : fields.raw;
          read = cell && rangeReader(cell);
          last = hit;
        }
        const range = read?.(hit.start, hit.end);
        if (range) visibleRanges.set(i, range);
      }
    }
    for (let i = 0; i < sections.length; i++) {
      const { hunk, start } = sections[i];
      const end = sections[i + 1]?.start ?? hits.length;
      if (hunk < 0) {
        addRanges(start, end, null, 0);
        continue;
      }
      const children = headings[hunk]?.parentElement.children;
      if (!children) continue;
      if (!children[1]?.hasAttribute('data-range-offset')) {
        addRanges(start, end, children, -1);
        continue;
      }
      for (let j = 1; j < children.length; j++) {
        const block = children[j];
        if (!block.childElementCount) continue;
        const offset = Number(block.dataset.rangeOffset);
        let low = start;
        let high = end;
        while (low < high) {
          const middle = Math.floor((low + high) / 2);
          if (hits[middle].row < offset) low = middle + 1;
          else high = middle;
        }
        addRanges(low, end, block.children, offset);
      }
    }
  }

  function paint() {
    frame = 0;
    const registry = window.CSS?.highlights;
    if (rangesDirty) {
      rebuildRanges();
      rangesDirty = false;
      if (registry && typeof Highlight === 'function') {
        registry.set('pod-diff-find', new Highlight(...visibleRanges.values()));
      }
    }
    const currentRange = visibleRanges.get(selected);
    if (registry && typeof Highlight === 'function') {
      if (currentRange) {
        const active = new Highlight(currentRange);
        active.priority = 1;
        registry.set('pod-diff-find-current', active);
      } else registry.delete('pod-diff-find-current');
    }
    if (wantsReveal && currentRange) {
      wantsReveal = false;
      const range = document.createRange();
      range.setStart(currentRange.startContainer, currentRange.startOffset);
      range.setEnd(currentRange.endContainer, currentRange.endOffset);
      const rect = range.getBoundingClientRect();
      centerY(rect.top, rect.height);
    }
  }

  open.addEventListener('click', show);
  input.addEventListener('input', () => scheduleSearch(true));
  bar.addEventListener('submit', event => event.preventDefault());
  document.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.isComposing || document.querySelector('dialog[open]')) return;
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'f' && available()) {
      event.preventDefault();
      event.stopPropagation();
      show();
      return;
    }
    if (bar.hidden) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      hide(true);
    } else if (event.key === 'Enter' && event.target === input) {
      event.preventDefault();
      move(event.shiftKey ? -1 : 1);
    }
  }, true);

  return {
    reset() {
      input.value = '';
      lastFocus = undefined;
      completeJob = undefined;
      hide(false);
      open.hidden = true;
    },
    rendered() {
      open.hidden = !available();
      if (!available()) {
        if (!bar.hidden) hide(false);
      } else if (!bar.hidden) {
        if (scannedPreview !== preview || scannedLayout !== layout) {
          const reveal = revealAfterLoad;
          revealAfterLoad = false;
          scheduleSearch(reveal, 0);
        } else invalidateRanges();
      }
    }
  };
}
