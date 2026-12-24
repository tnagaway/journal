'use strict';
/*
 * The drawing pad. Drawings are kept as strokes as well as a picture, so they can be reopened and changed.
 *
 *   const drawing = await Draw.open(previous?)   // null if cancelled
 *   drawing = { ink: { strokes, w, h, paper }, picture: promise of a PNG }   // pass ink back in to change it
 *
 * Coordinates are in page units: every page is 1000 units wide, whatever the screen size.
 * A stroke is { t: tool, c: colour, s: size, p: [x, y, pressure, x, y, pressure, ...] }.
 */
const Draw = (() => {
  const W = 1000;
  const INKS = ['#151d52', '#2036c4', '#e8374a', '#f08a00', '#f5c400', '#1f9d57', '#8a4bd0', '#7a4a2b'];
  const SIZES = { pen: [3, 7, 14], marker: [20, 34, 54], eraser: [24, 52, 96] };

  const $ = id => document.getElementById(id);
  const dlg = $('draw'), stage = $('draw-stage'), sheet = $('draw-sheet');
  const base = $('draw-ink'), live = $('draw-live');
  const ink = base.getContext('2d'), top = live.getContext('2d');

  let page = null;      // { strokes, redo, h, paper, saved }
  let settle = null;    // resolves the promise from open()
  let stroke = null, pointer = null, penSeen = false, scale = 1;
  let thicker = 1;      // on a small screen the page is shrunk, so lines are made wider to look right
  const tool = { name: 'pen', colour: INKS[0], size: { pen: 1, marker: 1, eraser: 1 } };

  // ---------- painting ----------

  /** Pen and eraser are painted piece by piece (so width can follow pressure); from = first new point. */
  function paint(ctx, st, from = 0, finish = true) {
    const p = st.p, n = p.length / 3;
    ctx.save();
    ctx.lineCap = ctx.lineJoin = 'round';
    ctx.strokeStyle = ctx.fillStyle = st.c;
    if (st.t === 'eraser') ctx.globalCompositeOperation = 'destination-out';
    const x = i => p[i * 3], y = i => p[i * 3 + 1];
    const width = i => st.t === 'pen' ? st.s * (0.5 + p[i * 3 + 2]) : st.s;
    const mid = i => i < 1 ? [x(0), y(0)] : [(x(i - 1) + x(i)) / 2, (y(i - 1) + y(i)) / 2];

    if (st.t === 'marker') {
      ctx.globalAlpha = 0.38;
      ctx.lineWidth = st.s;
      ctx.beginPath();
      ctx.moveTo(x(0), y(0));
      for (let i = 1; i < n; i++) ctx.quadraticCurveTo(x(i - 1), y(i - 1), ...mid(i));
      ctx.lineTo(x(n - 1) + (n === 1 ? 0.01 : 0), y(n - 1));
      ctx.stroke();
    } else {
      if (from === 0) {
        ctx.beginPath();
        ctx.arc(x(0), y(0), width(0) / 2, 0, 7);
        ctx.fill();
      }
      for (let i = Math.max(1, from); i < n; i++) {
        ctx.lineWidth = width(i);
        ctx.beginPath();
        ctx.moveTo(...mid(i - 1));
        ctx.quadraticCurveTo(x(i - 1), y(i - 1), ...mid(i));
        ctx.stroke();
      }
      if (finish && n > 1) {
        ctx.lineWidth = width(n - 1);
        ctx.beginPath();
        ctx.moveTo(...mid(n - 1));
        ctx.lineTo(x(n - 1), y(n - 1));
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  /** "Clear" is a step in the list so it can be undone; only what comes after the last one shows. */
  const visible = strokes => strokes.slice(strokes.findLastIndex(s => s.t === 'clear') + 1);

  function paintAll(ctx, strokes, k) {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
    ctx.setTransform(k, 0, 0, k, 0, 0);
    for (const s of visible(strokes)) paint(ctx, s);
  }

  function paintPaper(ctx, paper, h) {
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, W, h);
    if (paper === 'lines') {
      ctx.fillStyle = '#c3cdf3';
      for (let y = 60; y < h; y += 50) ctx.fillRect(0, y, W, 1.6);
    } else if (paper === 'dots') {
      ctx.fillStyle = '#a9b5e6';
      for (let y = 40; y < h; y += 40) for (let x = 40; x < W; x += 40) {
        ctx.beginPath(); ctx.arc(x, y, 2.4, 0, 7); ctx.fill();
      }
    }
  }

  function redraw() {
    paintAll(ink, page.strokes, scale);
    const paper = $('draw-paper').getContext('2d');
    paper.setTransform(scale, 0, 0, scale, 0, 0);
    paintPaper(paper, page.paper, page.h);
    refresh();
  }

  /** Fit the page to the space available, keeping its shape. */
  function fit() {
    if (!page || !stage.clientWidth) return;
    const cssW = Math.floor(Math.min(stage.clientWidth, stage.clientHeight * W / page.h));
    const cssH = Math.floor(cssW * page.h / W);
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    sheet.style.width = cssW + 'px';
    sheet.style.height = cssH + 'px';
    for (const c of [$('draw-paper'), base, live]) { c.width = cssW * dpr; c.height = cssH * dpr; }
    scale = cssW * dpr / W;
    thicker = Math.min(2.2, Math.max(1, 0.7 * W / cssW));
    top.setTransform(scale, 0, 0, scale, 0, 0);
    redraw();
  }

  async function toPicture(p) {
    const k = 1.6;
    const layer = Object.assign(document.createElement('canvas'), { width: W * k, height: Math.round(p.h * k) });
    paintAll(layer.getContext('2d'), p.strokes, k);
    const out = Object.assign(document.createElement('canvas'), { width: layer.width, height: layer.height });
    const ctx = out.getContext('2d');
    ctx.setTransform(k, 0, 0, k, 0, 0);
    paintPaper(ctx, p.paper, p.h);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(layer, 0, 0);
    return new Promise(ok => out.toBlob(ok, 'image/png'));
  }

  // ---------- pointer input ----------

  function addPoint(e) {
    const r = live.getBoundingClientRect();
    const x = (e.clientX - r.left) / r.width * W, y = (e.clientY - r.top) / r.height * page.h;
    const p = stroke.p, n = p.length;
    if (n && Math.hypot(x - p[n - 3], y - p[n - 2]) < 1.2) return;
    // Only a stylus reports real pressure. Smooth it a little so lines don't look lumpy.
    let force = e.pointerType === 'pen' && e.pressure ? e.pressure : 0.5;
    if (n) force = p[n - 1] * 0.6 + force * 0.4;
    p.push(Math.round(x * 10) / 10, Math.round(y * 10) / 10, Math.round(force * 100) / 100);
  }

  live.addEventListener('pointerdown', e => {
    if (e.pointerType === 'pen') penSeen = true;
    // One pointer at a time; once a stylus has been used, touches are taken to be a resting palm.
    if (pointer !== null || e.button > 0 && e.button !== 5 || penSeen && e.pointerType === 'touch') return;
    e.preventDefault();
    pointer = e.pointerId;
    live.setPointerCapture(pointer);
    const t = e.buttons & 32 ? 'eraser' : tool.name;
    stroke = { t, c: t === 'eraser' ? '#000' : tool.colour, s: Math.round(SIZES[t][tool.size[t]] * thicker), p: [] };
    addPoint(e);
    if (stroke.t === 'marker') paint(top, stroke); else paint(ink, stroke, 0, false);
  });

  live.addEventListener('pointermove', e => {
    if (e.pointerId !== pointer) return;
    const before = stroke.p.length / 3;
    const all = e.getCoalescedEvents?.() ?? [];
    for (const c of all.length ? all : [e]) addPoint(c);
    if (stroke.p.length / 3 === before) return;
    if (stroke.t === 'marker') {
      top.clearRect(0, 0, W, page.h);
      paint(top, stroke);
    } else paint(ink, stroke, before, false);
  });

  function endStroke(e) {
    if (e && e.pointerId !== pointer || !stroke) return;
    top.clearRect(0, 0, W, page.h);
    page.strokes.push(stroke);
    page.redo = [];
    stroke = pointer = null;
    redraw();
  }
  live.addEventListener('pointerup', endStroke);
  live.addEventListener('pointercancel', endStroke);

  // ---------- toolbar ----------

  function undo() { if (page.strokes.length) { page.redo.push(page.strokes.pop()); redraw(); } }
  function redo() { if (page.redo.length) { page.strokes.push(page.redo.pop()); redraw(); } }
  const dirty = () => page.strokes.length !== page.saved || page.redo.length > 0 || page.paper !== page.savedPaper;

  function refresh() {
    $('draw-undo').disabled = !page.strokes.length;
    $('draw-redo').disabled = !page.redo.length;
    $('draw-clear').disabled = $('draw-done').disabled = !visible(page.strokes).length;
    for (const b of dlg.querySelectorAll('[data-tool]')) b.setAttribute('aria-pressed', b.dataset.tool === tool.name);
    for (const b of dlg.querySelectorAll('[data-size]')) {
      b.setAttribute('aria-pressed', +b.dataset.size === tool.size[tool.name]);
    }
    let known = false;
    for (const b of dlg.querySelectorAll('[data-ink]')) {
      const on = b.dataset.ink === tool.colour;
      known ||= on;
      b.setAttribute('aria-pressed', on);
    }
    $('draw-custom').parentElement.classList.toggle('on', !known);
    $('draw-paper-kind').value = page.paper;
  }

  const inkNames = ['Dark blue', 'Blue', 'Red', 'Orange', 'Yellow', 'Green', 'Purple', 'Brown'];
  INKS.forEach((c, i) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'swatch';
    b.dataset.ink = c;
    b.style.setProperty('--c', c);
    b.setAttribute('aria-label', inkNames[i]);
    b.title = inkNames[i];
    $('draw-custom').parentElement.before(b);
  });
  $('draw-custom').addEventListener('input', e => setColour(e.target.value));

  function setColour(c) {
    tool.colour = c;
    if (tool.name === 'eraser') tool.name = 'pen';
    refresh();
  }

  dlg.addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.tool) { tool.name = b.dataset.tool; refresh(); }
    else if (b.dataset.size) { tool.size[tool.name] = +b.dataset.size; refresh(); }
    else if (b.dataset.ink) setColour(b.dataset.ink);
  });
  $('draw-undo').onclick = undo;
  $('draw-redo').onclick = redo;
  $('draw-clear').onclick = () => { page.strokes.push({ t: 'clear' }); page.redo = []; redraw(); };
  $('draw-paper-kind').onchange = e => { page.paper = e.target.value; redraw(); };
  $('draw-done').onclick = () => finish(true);
  $('draw-cancel').onclick = cancel;
  dlg.addEventListener('cancel', e => { e.preventDefault(); cancel(); });
  dlg.addEventListener('close', () => { if (page && !dlg.open) finish(true); });   // closed by the browser: keep the work
  dlg.addEventListener('keydown', e => {
    if (!(e.ctrlKey || e.metaKey) || !page) return;
    const k = e.key.toLowerCase();
    if (k === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); }
    if (k === 'y') { e.preventDefault(); redo(); }
  });

  async function cancel() {
    if (dirty() && !await ask({
      title: 'Discard this drawing?', body: 'What you drew just now will be lost.',
      yes: 'Discard', no: 'Keep drawing', danger: true,
    })) return;
    finish(false);
  }

  function finish(keep) {
    if (!page) return;
    if (stroke) endStroke();
    const p = page, done = settle;
    page = settle = null;
    if (dlg.open) dlg.close();
    const strokes = visible(p.strokes);
    if (!keep || !strokes.length) return done(null);
    done({ ink: { strokes, w: W, h: p.h, paper: p.paper }, picture: toPicture(p) });
  }

  function open(prev) {
    dlg.showModal();
    stage.focus();
    const shape = stage.clientHeight / stage.clientWidth;
    page = {
      strokes: prev ? prev.strokes.slice() : [],
      redo: [],
      h: prev ? prev.h : Math.round(W * Math.min(1.5, Math.max(0.62, shape))),
      paper: prev?.paper ?? 'plain',
    };
    page.saved = page.strokes.length;
    page.savedPaper = page.paper;
    pointer = stroke = null;
    fit();
    return new Promise(ok => { settle = ok; });
  }

  new ResizeObserver(() => { if (page && !stroke) fit(); }).observe(stage);

  return { open, finish: () => finish(true), get isOpen() { return !!page; } };
})();
