/** Shared gesture and page controller for the hub, cloud portal and FCPLCn Home. */
import { pageWindow } from './layout.mjs';

const paths = {
  left: 'm15 6-6 6 6 6',
  right: 'm9 6 6 6-6 6',
  move: 'M12 2v20M2 12h20M8 6l4-4 4 4M8 18l4 4 4-4M6 8l-4 4 4 4M18 8l4 4-4 4',
};
const icon = (name, size) =>
  `<svg class="icon" width="${size}" height="${size}" aria-hidden="true" viewBox="0 0 24 24"><path d="${paths[name]}"/></svg>`;

const tileSelector = '.pult-tile';
const modalOpen = () => document.querySelector('dialog[open]');
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');

// Pointer capture normally retargets the release to the frame. Escape, a window
// resize or a rerender can release it early, producing a click on a real switch.
function suppressDragClick() {
  const blocker = new AbortController();
  const options = { capture: true, signal: blocker.signal };
  window.addEventListener('pointerdown', () => blocker.abort(), options);
  window.addEventListener(
    'click',
    (event) => {
      if (!event.detail) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      blocker.abort();
    },
    options,
  );
}

function pagingButtons(page, pages) {
  const button = (direction, label, disabled) =>
    `<button type="button" class="page-arrow" data-step-page="${direction}" title="${label}" aria-label="${label}" ${disabled ? 'disabled' : ''}>${icon(direction < 0 ? 'left' : 'right', 17)}</button>`;
  const dots = Array.from(
    { length: pages <= 5 ? pages : 0 },
    (_, i) =>
      `<button class="page-dot" data-page-index="${i}" aria-label="Страница ${i + 1} из ${pages}" aria-current="${i === page ? 'page' : 'false'}" title="Страница ${i + 1}"></button>`,
  );
  return (
    button(-1, 'Предыдущая страница', page === 0) +
    (pages <= 5 ? dots.join('') : `<span class="page-count">${page + 1} / ${pages}</span>`) +
    button(1, 'Следующая страница', page === pages - 1)
  );
}

function innerScroll(node, until) {
  for (let el = node; el && el !== until; el = el.parentElement)
    if (
      el.scrollHeight > el.clientHeight + 1 &&
      ['auto', 'scroll'].includes(getComputedStyle(el).overflowY)
    )
      return true;
  return false;
}

// Only the current page is interactive. The exiting grid is an inert snapshot for 250 ms.
function slide(grid, direction) {
  if (!direction || reduceMotion.matches) return;
  const copy = grid.cloneNode(true);
  copy.inert = true;
  copy.setAttribute('aria-hidden', 'true');
  copy.classList.add('departing');
  copy.querySelectorAll('dialog').forEach((el) => el.remove());
  grid.after(copy);
  const displaced = (dir) => ({ transform: `translateX(calc(${dir * 100}% + ${dir * 14}px))` });
  const center = { transform: 'translateX(0)' };
  const options = { duration: 250, easing: 'cubic-bezier(.22,.72,.24,1)' };
  const exit = copy.animate([center, displaced(-direction)], options);
  exit.onfinish = exit.oncancel = () => copy.remove();
  grid.animate([displaced(direction), center], options);
}

export class TilePages {
  events = new AbortController();
  wheelDistance = 0;
  lastWheel = 0;
  gesture = null;

  constructor(grid, devices, position, actions) {
    this.grid = grid;
    this.frame = grid.parentElement;
    this.controls = this.frame.parentElement.querySelector('.tile-pager');
    this.devices = devices;
    this.position = position;
    this.actions = actions;
    const listen = (node, name, handler, options = {}) =>
      node.addEventListener(name, handler.bind(this), { ...options, signal: this.events.signal });
    listen(this.controls, 'click', this.pick);
    listen(document, 'keydown', this.key);
    this.wheelRoot = this.frame.closest('.inside') || this.frame;
    listen(this.wheelRoot, 'wheel', this.wheel, { passive: false });
    listen(grid, 'pointerdown', this.down, { capture: true });
    listen(window, 'pointermove', this.move, { capture: true });
    listen(window, 'pointerup', this.up, { capture: true });
    listen(window, 'pointercancel', this.cancel);
    listen(window, 'blur', this.cancel);
    listen(document, 'close', this.resize, { capture: true });
    this.observer = new ResizeObserver(() => this.resize());
    this.observer.observe(this.frame);
    this.resize();
  }

  resize() {
    if (!this.grid.isConnected || !this.grid.clientWidth || this.grid.querySelector('dialog[open]'))
      return;
    const css = getComputedStyle(this.grid);
    const cols = css.gridTemplateColumns.split(' ').length;
    const gap = parseFloat(css.rowGap);
    const rows = Math.max(
      1,
      Math.floor((this.frame.clientHeight + gap) / (parseFloat(css.gridAutoRows) + gap)),
    );
    if (cols === this.cols && rows === this.rows) return;
    this.cancel();
    this.cols = cols;
    this.rows = rows;
    this.capacity = rows * cols;
    this.paint();
  }

  update(devices, position = this.position) {
    const changed =
      this.devices.length !== devices.length || this.devices.some((d, i) => d.id !== devices[i].id);
    if (this.gesture && changed) {
      this.cancel();
      position = this.position;
    }
    if (this.gesture?.mode) {
      // Keep hit targets fixed but use the latest telemetry after the gesture.
      this.devices = devices;
      this.gesture.refresh = true;
      return;
    }
    this.position = position;
    this.devices = devices;
    if (this.capacity) this.paint(0, !changed);
  }

  paint(direction = 0, refresh = false) {
    const { grid, controls, devices } = this;
    const range = pageWindow(devices.length, this.capacity, this.position);
    Object.assign(this, range);
    if (!refresh) {
      this.frame.querySelector('.departing')?.remove();
      grid.getAnimations().forEach((a) => a.cancel());
    }
    slide(grid, direction);
    this.actions.draw(devices.slice(this.start, this.end));
    this.tiles = [...grid.querySelectorAll(':scope > .pult-tile')];
    this.tiles.forEach((card, i) => {
      // Keep the grab target separate from the device's action button.
      if (!card.querySelector(':scope > .tile-grip')) {
        const grip = document.createElement('span');
        grip.className = 'tile-grip';
        grip.title = 'Перетащить плитку';
        grip.setAttribute('aria-hidden', 'true');
        card.append(grip);
      }
      card.dataset.slot = String(this.start + i);
      card.tabIndex = 0;
      card.setAttribute(
        'aria-label',
        devices[this.start + i].name + '. Для перемещения используйте Alt и стрелки.',
      );
      card.classList.toggle(
        'picked-up',
        this.gesture?.mode === 'drag' && this.gesture.from === this.start + i,
      );
    });
    controls.hidden = this.pages < 2;
    const markup = pagingButtons(this.page, this.pages);
    if (this.lastMarkup !== markup) {
      this.lastMarkup = markup;
      controls.innerHTML = markup;
    }
    this.frame.dataset.page = String(this.page + 1);
    this.frame.setAttribute('aria-label', `Устройства, страница ${this.page + 1} из ${this.pages}`);
  }

  dispose() {
    this.events.abort();
    this.observer.disconnect();
    this.cleanup();
  }

  turn(page, animate = true) {
    if (!Number.isInteger(page) || page < 0 || page >= this.pages || page === this.page) return;
    const dir = Math.sign(page - this.page);
    this.position = page * this.capacity;
    this.paint(animate ? dir : 0);
    if (!this.gesture) this.actions.remember(this.position);
  }

  pageFor(button) {
    return button.dataset.pageIndex !== undefined
      ? Number(button.dataset.pageIndex)
      : this.page + Number(button.dataset.stepPage);
  }
  pick(event) {
    const button = event.target.closest('button');
    if (!button || button.disabled || this.gesture || this.actions.blocked()) return;
    const focus = button.matches(':focus-visible');
    this.turn(this.pageFor(button));
    if (focus)
      this.controls
        .querySelector('[aria-current=page],button:enabled')
        ?.focus({ preventScroll: true });
  }

  key(e) {
    if (e.key === 'Escape' && this.gesture) {
      e.preventDefault();
      this.cancel();
      return;
    }
    if (
      modalOpen() ||
      this.gesture ||
      this.actions.blocked() ||
      e.defaultPrevented ||
      e.metaKey ||
      e.ctrlKey ||
      e.shiftKey ||
      e.target.closest('select,textarea,input,[contenteditable]')
    )
      return;
    const deltas = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -this.cols, ArrowDown: this.cols };
    if (e.altKey) {
      const tile = e.target.closest(tileSelector);
      if (!tile || !this.grid.contains(tile) || !Object.hasOwn(deltas, e.key)) return;
      e.preventDefault();
      const from = Number(tile.dataset.slot);
      const to = from + deltas[e.key];
      if (to >= 0 && to < this.devices.length && !e.repeat)
        this.actions.reorder(from, to, this.capacity, true);
      return;
    }
    const step = { ArrowLeft: -1, ArrowRight: 1, PageUp: -1, PageDown: 1 };
    if (!Object.hasOwn(step, e.key) || this.pages < 2) return;
    e.preventDefault();
    if (!e.repeat) this.turn(this.page + step[e.key]);
  }

  wheel(e) {
    if (
      this.pages < 2 ||
      this.actions.blocked() ||
      this.gesture ||
      modalOpen() ||
      e.ctrlKey ||
      e.metaKey ||
      e.target.closest('select,input,textarea')
    )
      return;
    const horizontal = Math.abs(e.deltaX) > Math.abs(e.deltaY);
    if (!horizontal && innerScroll(e.target, this.wheelRoot)) return;
    e.preventDefault();
    const delta =
      (horizontal ? e.deltaX : e.deltaY) * (e.deltaMode === 1 ? 18 : e.deltaMode === 2 ? 100 : 1);
    if (!delta) return;
    const time = performance.now();
    // Trackpad momentum arrives as a train of wheel events after the fingers lift.
    if (time - this.lastWheel > 150 || Math.sign(delta) !== Math.sign(this.wheelDistance))
      this.wheelDistance = 0;
    this.lastWheel = time;
    if (Math.abs(this.wheelDistance) >= 40) return;
    this.wheelDistance += delta;
    if (Math.abs(this.wheelDistance) >= 40) this.turn(this.page + Math.sign(delta));
  }

  down(e) {
    if (e.isPrimary && this.gesture) this.cancel();
    const tile = e.target.closest(tileSelector);
    if (
      !tile ||
      !e.isPrimary ||
      e.button !== 0 ||
      this.gesture ||
      this.actions.blocked() ||
      modalOpen() ||
      e.target.closest('select, input, textarea, dialog')
    )
      return;
    // A swipe stays a swipe, even after a long press or crossing the grip.
    const grip = e.target.closest('.tile-grip');
    if (!grip && e.pointerType !== 'touch') return;
    this.gesture = {
      pointer: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      from: Number(tile.dataset.slot),
      grip: Boolean(grip),
      original: this.position,
      tile,
    };
  }

  begin(e, g) {
    suppressDragClick();
    g.mode = g.grip ? 'drag' : 'swipe';
    this.frame.setPointerCapture(e.pointerId);
    this.actions.hold?.();
    if (g.mode === 'swipe') return;
    g.tile.classList.add('picked-up');
    this.frame.classList.add('reordering');
    document.body.classList.add('moving-tile');
    const ghost = (g.ghost = document.createElement('div'));
    ghost.className = 'drag-label';
    ghost.innerHTML = icon('move', 18);
    ghost.append(this.devices[g.from].name);
    document.body.append(ghost);
    this.hints();
  }

  hints() {
    this.frame.classList.toggle('has-previous', this.page > 0);
    this.frame.classList.toggle('has-next', this.page < this.pages - 1);
  }

  move(e) {
    const g = this.gesture;
    if (!g || g.pointer !== e.pointerId || !(e.buttons & 1)) return;
    if (!g.mode) {
      if (Math.hypot(e.clientX - g.x, e.clientY - g.y) < 8) return;
      this.begin(e, g);
    }
    e.preventDefault();
    if (g.mode !== 'drag') return;
    g.ghost.style.left =
      Math.max(8, Math.min(e.clientX + 14, innerWidth - g.ghost.offsetWidth - 8)) + 'px';
    g.ghost.style.top =
      Math.max(8, Math.min(e.clientY + 14, innerHeight - g.ghost.offsetHeight - 8)) + 'px';
    this.target(e.clientX, e.clientY);
  }

  target(x, y) {
    const g = this.gesture;
    const r = this.frame.getBoundingClientRect();
    const button = document.elementFromPoint(x, y)?.closest('.tile-pager button');
    const inside = x >= r.left && x < r.right && y >= r.top && y < r.bottom;
    const edge =
      y >= r.top && y < r.bottom && x >= 0 && x < innerWidth
        ? x <= r.left + 32
          ? -1
          : x >= r.right - 32
            ? 1
            : 0
        : 0;
    const hover = button ? this.pageFor(button) : edge ? this.page + edge : -1;
    const next = hover >= 0 && hover < this.pages && hover !== this.page ? hover : null;
    if (g.hover !== next) {
      clearTimeout(g.timer);
      g.hover = next;
      if (next !== null && !g.locked) {
        g.timer = setTimeout(() => {
          if (g !== this.gesture) return;
          g.locked = true;
          this.turn(next, false);
          this.hints();
          this.target(x, y);
        }, 450);
      }
    }
    if (!edge && !button) g.locked = false;
    this.frame.querySelector('.drop-target')?.classList.remove('drop-target');
    this.controls.querySelector('.drop-target')?.classList.remove('drop-target');
    button?.classList.add('drop-target');
    g.to = null;
    if (button || (edge && (next !== null || g.locked))) {
      const page = g.locked ? this.page : next;
      if (page !== null) g.to = page * this.capacity;
    } else if (inside) {
      const cell = this.tiles[0].getBoundingClientRect();
      const gap = parseFloat(getComputedStyle(this.grid).rowGap);
      const column = Math.min(
        this.cols - 1,
        Math.floor((x - r.left + gap / 2) / (cell.width + gap)),
      );
      const row = Math.min(this.rows - 1, Math.floor((y - r.top + gap / 2) / (cell.height + gap)));
      g.to = Math.min(this.start + row * this.cols + column, this.end - 1);
    }
    if (g.to !== null && g.to !== g.from)
      this.tiles[g.to - this.start]?.classList.add('drop-target');
  }

  cleanup() {
    const g = this.gesture;
    if (!g) return;
    this.gesture = null;
    clearTimeout(g.timer);
    if (this.frame.hasPointerCapture(g.pointer)) this.frame.releasePointerCapture(g.pointer);
    g.ghost?.remove();
    this.frame.classList.remove('reordering', 'has-next', 'has-previous');
    document.body.classList.remove('moving-tile');
    this.frame.querySelector('.picked-up')?.classList.remove('picked-up');
    this.frame.querySelector('.drop-target')?.classList.remove('drop-target');
    this.controls.querySelector('.drop-target')?.classList.remove('drop-target');
    if (g.refresh && this.grid.isConnected && !this.events.signal.aborted) this.paint(0, true);
    if (g.mode) this.actions.release?.();
  }

  cancel() {
    const g = this.gesture;
    this.cleanup();
    if (g?.mode && g.original !== this.position) {
      this.position = g.original;
      this.paint();
    }
  }

  up(e) {
    const g = this.gesture;
    if (!g || g.pointer !== e.pointerId) return;
    if (!g.mode) return this.cleanup();
    e.preventDefault();
    if (g.mode === 'drag') this.target(e.clientX, e.clientY);
    this.cleanup();
    if (g.mode === 'swipe') {
      const dx = e.clientX - g.x;
      if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(e.clientY - g.y))
        this.turn(this.page - Math.sign(dx));
    } else if (g.to !== null && g.to !== g.from) {
      this.actions.reorder(g.from, g.to, this.capacity, false);
    } else if (this.position !== g.original) {
      this.position = g.original;
      this.paint();
    }
  }
}
