function installImageView() {
  const root = fields.images;
  const source = fields['image-source'];
  const comparison = fields['image-layout'];
  const size = fields['image-size'];
  const split = fields['image-split'];
  const swipe = fields['image-swipe'];
  const visual = fields['image-preview'];
  const code = fields['image-code'];
  const chunkSize = 96 * 1024;
  let current;
  let loaded = false;
  let slider;
  let divider;

  function reset() {
    current = null;
    loaded = false;
    slider = divider = null;
    root.hidden = comparison.hidden = source.hidden = size.hidden = true;
    root.className = 'images';
    root.style.removeProperty('--cut');
    root.replaceChildren();
  }

  function formatSize(bytes) {
    if (bytes < 1024) return bytes + ' B';
    return bytes < 1048576 ? (bytes / 1024).toFixed(1) + ' KiB' : (bytes / 1048576).toFixed(2) + ' MiB';
  }

  async function readSide(view, side, pane, info) {
    const file = view.image[side];
    const notice = element('p', '', 'Loading image…');
    pane.append(notice);
    const count = Math.ceil(file.size / chunkSize);
    let next = 0;
    try {
      if (file.error) throw new Error(file.error);
      if (!file.size) throw new Error('This image file is empty.');
      const parts = [];
      // Only encode the open revision. Full chunks align to base64 triples.
      async function read() {
        while (next < count && current === view) {
          const index = next++;
          const offset = index * chunkSize;
          const { data } = await host.plugin.request('scm.imageChunk', {
            id: view.id, revision: view.revision, side, offset
          });
          if (data.length !== 4 * Math.ceil(Math.min(chunkSize, file.size - offset) / 3)) {
            throw new Error('Incomplete image data.');
          }
          parts[index] = data;
        }
      }
      await Promise.all(Array.from({ length: Math.min(2, count) }, read));
      if (current !== view) return;
      if (file.size <= 1024) {
        const pointer = atob(parts[0]);
        if (/^version https:\/\/git-lfs\.github\.com\/spec\/v1\r?\n/.test(pointer)) {
          notice.textContent = 'Git LFS pointer · Image bytes unavailable\n\n' + pointer;
          notice.style.whiteSpace = 'pre-wrap';
          return;
        }
      }
      const img = new Image();
      img.alt = (side === 'before' ? 'Before' : 'After') + ' · ' + view.path;
      img.decoding = 'async';
      img.draggable = false;
      await new Promise((resolve, reject) => {
        img.onload = resolve;
        img.onerror = () => reject(new Error('This image could not be decoded.'));
        img.src = 'data:' + file.mime + ';base64,' + parts.join('');
      });
      if (current !== view) return;
      info.textContent = img.naturalWidth + ' × ' + img.naturalHeight + ' px · ' + formatSize(file.size);
      if (img.naturalWidth * img.naturalHeight > 40000000) {
        throw new Error('This image exceeds the 40 megapixel preview limit.');
      }
      await img.decode();
      if (current !== view) return;
      pane.replaceChildren(img);
      if (++view.ready === 2) swipe.disabled = false;
    } catch (error) {
      if (current !== view) return;
      next = count;
      notice.textContent = error.name === 'EncodingError' ? 'This image could not be decoded.' : error.message;
    }
  }

  function setActual(actual) {
    root.classList.toggle('actual', actual);
    size.textContent = actual ? 'Fit' : '100%';
    size.title = actual ? 'Fit image to pane' : 'Show at actual size';
  }

  function setSwipe(enabled) {
    root.classList.toggle('swipe', enabled);
    split.setAttribute('aria-pressed', String(!enabled));
    swipe.setAttribute('aria-pressed', String(enabled));
    if (slider) slider.hidden = divider.hidden = !enabled;
    if (enabled) setActual(false);
    size.hidden = enabled;
  }

  function build(view) {
    const labels = element('div', 'image-labels');
    const stage = element('div', 'image-stage');
    root.append(labels, stage);
    const paired = !!(view.image.before && view.image.after);
    for (const side of ['before', 'after']) {
      const file = view.image[side];
      if (!file) continue;
      const title = side === 'before' ? 'Before' : 'After';
      const label = element('div');
      const info = element('span', '', file.size ? formatSize(file.size) : '');
      label.append(element('strong', '', title), info);
      labels.append(label);
      const pane = element('div', 'image-pane');
      pane.setAttribute('aria-label', title);
      stage.append(pane);
      void readSide(view, side, pane, info);
    }
    if (paired) {
      slider = element('input', 'image-slider');
      slider.type = 'range';
      slider.setAttribute('aria-label', 'Image comparison position');
      slider.oninput = () => root.style.setProperty('--cut', slider.value + '%');
      divider = element('span', 'image-divider');
      stage.append(slider, divider);
    }
    swipe.disabled = true;
    setActual(false);
    setSwipe(false);
    loaded = true;
  }

  function show(showPreview) {
    if (showPreview && !loaded) build(current);
    root.hidden = !showPreview;
    comparison.hidden = !showPreview || !slider;
    size.hidden = !showPreview || root.classList.contains('swipe');
    visual.setAttribute('aria-pressed', String(showPreview));
    code.setAttribute('aria-pressed', String(!showPreview));
  }

  split.onclick = () => setSwipe(false);
  swipe.onclick = () => setSwipe(true);
  size.onclick = () => setActual(!root.classList.contains('actual'));
  visual.onclick = () => { show(true); renderView(); };
  code.onclick = () => { show(false); renderView(); };

  return {
    get active() { return !root.hidden; },
    reset,
    load(selection, state, keepCode) {
      reset();
      if (!selection.image) return;
      const { image, path, revision } = selection;
      current = { image, path, revision, id: state.id, ready: 0 };
      source.hidden = !selection.text || ![image.before, image.after].some(file => file?.mime === 'image/svg+xml');
      show(source.hidden || !keepCode);
    }
  };
}
