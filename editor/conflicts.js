function renderConflicts(selection, state) {
  const { conflicts, revision } = selection;
  if (!conflicts.length) {
    emptyState('No conflict markers remaining', 'Review the file, then stage it in Merge Changes to mark it resolved.');
    return;
  }

  fields.empty.hidden = true;
  patch.hidden = fields.navigation.hidden = false;
  const fragment = document.createDocumentFragment();
  let saving = false;
  function lock(locked) {
    for (const button of patch.querySelectorAll('.conflict header button')) button.disabled = locked;
  }

  conflicts.forEach(({ startLine, current, incoming, base }, index) => {
    const block = element('section', 'conflict');
    const header = element('header');
    headings.push(header);
    header.append(element('strong', '', 'Conflict ' + (index + 1) + ' · Line ' + startLine));
    const sides = element('div', 'sides');
    for (const [label, text] of [['Current', current], ['Incoming', incoming]]) {
      const side = element('div');
      side.append(element('strong', '', label), element('pre', '', text || '(empty)'));
      sides.append(side);
    }
    block.append(header, sides);
    if (base !== undefined) {
      const ancestor = element('details');
      ancestor.append(element('summary', '', 'Common ancestor'), element('pre', '', base || '(empty)'));
      block.append(ancestor);
    }

    function action(parent, label, run) {
      const button = element('button', '', label);
      button.onclick = run;
      parent.append(button);
    }
    async function resolve(choice, draft) {
      if (saving || preview !== selection || state !== requestState) return;
      saving = true;
      lock(true);
      if (draft) draft.disabled = true;
      for (const button of block.querySelectorAll('footer button')) button.disabled = true;
      try {
        await host.plugin.request('scm.resolveConflict', {
          id: state.id, revision, index, choice, ...(draft && { text: draft.value })
        });
        if (state !== requestState || preview !== selection) return;
        if (draft) {
          draft.remove();
          block.querySelector('footer').remove();
        }
        await refresh(state, true);
      } catch (error) {
        if (state === requestState && preview === selection) {
          fields.error.dataset.operation = 'conflict';
          setNotice(fields.error, 'Could not resolve conflict. ' + error.message);
        }
      } finally {
        saving = false;
        if (block.isConnected) {
          if (draft?.isConnected) draft.disabled = false;
          else lock(false);
          for (const button of block.querySelectorAll('footer button')) button.disabled = false;
        }
      }
    }
    action(header, 'Accept Current', () => resolve('current'));
    action(header, 'Accept Incoming', () => resolve('incoming'));
    action(header, 'Accept Both', () => resolve('both'));
    action(header, 'Edit Result', () => {
      lock(true);
      const draft = element('textarea');
      draft.setAttribute('aria-label', 'Result for conflict ' + (index + 1));
      draft.spellcheck = false;
      draft.value = current + incoming;
      draft.rows = Math.max(4, Math.min(16, draft.value.split('\n').length));
      const footer = element('footer');
      action(footer, 'Cancel', () => {
        draft.remove();
        footer.remove();
        lock(false);
        header.lastElementChild.focus();
        void refresh(state, true);
      });
      action(footer, 'Apply Result', () => resolve('manual', draft));
      block.append(draft, footer);
      draft.focus();
    });
    fragment.append(block);
  });
  patch.replaceChildren(fragment);
  updateNavigation(0);
}
