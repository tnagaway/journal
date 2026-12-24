'use strict';
/* Small helpers shared by the other scripts: DOM, dialogs, dates, rich text, search and pictures. */

const byId = id => document.getElementById(id);

/** Build an element: el('p', {class: 'x', onclick: fn}, 'text', child). Text is always added as text, never HTML. */
function el(name, props = {}, ...children) {
  const node = document.createElement(name);
  for (const [k, v] of Object.entries(props)) {
    if (v === null || v === undefined || v === false) continue;
    if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (k in node && k !== 'list') node[k] = v;
    else node.setAttribute(k === 'class' ? 'class' : k, v === true ? '' : v);
  }
  node.append(...children.flat().filter(c => c !== null && c !== undefined && c !== false));
  return node;
}

function icon(name) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.append(document.createElementNS(ns, 'use'));
  svg.firstChild.setAttribute('href', '#i-' + name);
  return svg;
}

// ---------- messages ----------

let toastTimer;
/** Short message at the bottom. action: {label, run} */
function toast(message, action, ms = action ? 8000 : 3500) {
  const t = byId('toast');
  t.replaceChildren(message);
  if (action) t.append(el('button', { type: 'button', class: 'link', onclick: () => { hideToast(); action.run(); } }, action.label));
  // Re-showing puts it above any dialog that is open.
  if (t.matches(':popover-open')) t.hidePopover();
  t.showPopover();
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, ms);
}
function hideToast() {
  clearTimeout(toastTimer);
  if (byId('toast').matches(':popover-open')) byId('toast').hidePopover();
}

/** Ask a yes/no question. type: a word the person must type first. Resolves to true or false. */
function ask({ title, body, yes, no = 'Cancel', danger = false, type = '' }) {
  const d = byId('ask');
  if (d.open) d.close();
  byId('ask-title').textContent = title;
  byId('ask-body').textContent = body;
  byId('ask-yes').textContent = yes;
  byId('ask-no').textContent = no;
  byId('ask-yes').classList.toggle('danger', danger);
  byId('ask-type-label').hidden = !type;
  byId('ask-type-label').firstElementChild.textContent = type && `Type ${type} to confirm`;
  const input = byId('ask-type');
  input.value = '';
  const check = () => { byId('ask-yes').disabled = !!type && input.value.trim().toUpperCase() !== type; };
  input.oninput = check;
  check();
  return new Promise(done => {
    const finish = answer => { d.onclose = null; if (d.open) d.close(); done(answer); };
    byId('ask-form').onsubmit = e => { e.preventDefault(); if (!byId('ask-yes').disabled) finish(true); };
    byId('ask-no').onclick = () => finish(false);
    d.onclose = () => { if (!d.open) finish(false); };     // Escape, or closed because the journal locked
    d.showModal();
    if (type) input.focus(); else byId('ask-yes').focus();
  });
}

// ---------- dates ----------

/*
 * An entry stores the moment it happened (at) and the clock offset where it was written (off, minutes).
 * Showing it in that offset means an evening in Dubai still reads as evening once you are home in Amman.
 */
const LOCALE = navigator.language?.startsWith('en') ? navigator.language : 'en-GB';
const offsetAt = ms => -new Date(ms).getTimezoneOffset();
const wall = e => new Date(e.at + e.off * 60000);              // read this with UTC getters only
const wallISO = e => wall(e).toISOString();                    // yyyy-mm-ddThh:mm… on that wall clock
const dayKey = e => wallISO(e).slice(0, 10);
const now = () => { const at = Date.now(); return { at, off: offsetAt(at) }; };

const formats = {};
function show(e, options) {
  const key = JSON.stringify(options);
  formats[key] ??= new Intl.DateTimeFormat(LOCALE, { ...options, timeZone: 'UTC' });
  return formats[key].format(wall(e));
}
const LONG_DAY = { weekday: 'long', day: 'numeric', month: 'long' };
const FULL_DAY = { ...LONG_DAY, year: 'numeric' };
const SHORT_DAY = { day: 'numeric', month: 'short', year: 'numeric' };
const CLOCK = { hour: 'numeric', minute: '2-digit' };

// ---------- rich text ----------

const TAGS = {
  P: 'p', DIV: 'p', H1: 'h3', H2: 'h3', H3: 'h3', H4: 'h3', UL: 'ul', OL: 'ol', LI: 'li',
  B: 'strong', STRONG: 'strong', I: 'em', EM: 'em', BR: 'br', BLOCKQUOTE: 'blockquote',
};
const BLOCKS = 'p,h3,ul,ol,blockquote';

/** Rebuild HTML keeping only the few plain tags above and no attributes. Used on everything typed or imported. */
function cleanHTML(html) {
  const source = new DOMParser().parseFromString(html, 'text/html').body;
  const out = document.createElement('div');
  (function copy(from, to) {
    for (const n of from.childNodes) {
      if (n.nodeType === Node.TEXT_NODE) to.append(n.data.replace(/\u00a0/g, ' '));
      else if (n.nodeType === Node.ELEMENT_NODE && !/^(SCRIPT|STYLE|TEMPLATE|TITLE)$/.test(n.tagName)) {
        const name = TAGS[n.tagName];
        const wrapper = n.tagName === 'DIV' && n.querySelector('div,p,h1,h2,h3,h4,ul,ol,blockquote');
        if (name && !wrapper) { const c = document.createElement(name); to.append(c); copy(n, c); }
        else copy(n, to);
      }
    }
  })(source, out);
  // Loose text at the top level becomes a paragraph.
  let loose = null;
  for (const n of [...out.childNodes]) {
    if (n.nodeType === Node.ELEMENT_NODE && n.matches(BLOCKS)) { loose = null; continue; }
    if (!loose) { if (n.nodeType === Node.TEXT_NODE && !n.data.trim()) { n.remove(); continue; } loose = document.createElement('p'); n.before(loose); }
    loose.append(n);
  }
  // Drop empty paragraphs at either end.
  const blank = n => n && n.matches('p,h3') && !n.textContent.trim();
  while (blank(out.firstElementChild)) out.firstElementChild.remove();
  while (blank(out.lastElementChild)) out.lastElementChild.remove();
  return out.innerHTML;
}

/** The words of an entry, one line per paragraph or list item. */
function plainText(html) {
  const body = new DOMParser().parseFromString(html, 'text/html').body;
  body.querySelectorAll('br').forEach(b => b.replaceWith('\n'));
  body.querySelectorAll('p,h3,li').forEach(b => b.append('\n'));
  return body.textContent.replace(/\n{3,}/g, '\n\n').trim();
}

// ---------- search ----------

/** Lower-case without accents or Arabic vowel marks, so "cafe" finds "Café" and احمد finds أحمد. */
function foldWithMap(s) {
  let out = '';
  const map = [];
  for (let i = 0; i < s.length; i++) {
    const f = s[i].normalize('NFKD').replace(/[\p{M}\u0640]/gu, '').toLowerCase();
    for (let j = 0; j < f.length; j++) { out += f[j]; map.push(i); }
  }
  return { out, map };
}
const fold = s => foldWithMap(s).out;

/** Wrap every match of the search words in <mark>. */
function highlight(root, words) {
  if (!words.length) return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  for (const node of nodes) {
    const { out, map } = foldWithMap(node.data);
    const hit = new Uint8Array(node.data.length);
    for (const w of words) {
      for (let at = out.indexOf(w); at >= 0; at = out.indexOf(w, at + w.length)) hit.fill(1, map[at], map[at + w.length - 1] + 1);
    }
    if (!hit.includes(1)) continue;
    const parts = [];
    for (let i = 0; i < hit.length;) {
      let j = i;
      while (j < hit.length && hit[j] === hit[i]) j++;
      const piece = node.data.slice(i, j);
      parts.push(hit[i] ? el('mark', {}, piece) : piece);
      i = j;
    }
    node.replaceWith(...parts);
  }
}

// ---------- pictures ----------

async function decodeImage(file) {
  try {
    return await createImageBitmap(file);
  } catch {
    // Some formats only decode through an <img> (HEIC in Safari, for example).
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      return img;
    } finally {
      URL.revokeObjectURL(url);
    }
  }
}

function resize(source, longest, quality) {
  const sw = source.naturalWidth || source.width, sh = source.naturalHeight || source.height;
  const k = Math.min(1, longest / Math.max(sw, sh));
  const c = Object.assign(document.createElement('canvas'), { width: Math.max(1, Math.round(sw * k)), height: Math.max(1, Math.round(sh * k)) });
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, 0, 0, c.width, c.height);
  return new Promise((ok, fail) => c.toBlob(b => b ? ok({ blob: b, w: c.width, h: c.height }) : fail(new Error('Could not convert the photo')), 'image/jpeg', quality));
}

/** Full picture (up to 2400 px) and a small one for the timeline. */
async function preparePhoto(file) {
  const source = await decodeImage(file);
  const full = await resize(source, 2400, 0.88);
  const small = await resize(source, 900, 0.82);
  source.close?.();
  return { full, small };
}

function download(blob, name) {
  const a = el('a', { href: URL.createObjectURL(blob), download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
