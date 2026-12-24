'use strict';
/* Getting memories out (JSON backup, Markdown zip, PDF through printing) and back in. */
const Export = (() => {
  const stamp = () => dayKey(now());
  const oldestFirst = list => [...list].sort((a, b) => a.at - b.at);
  const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };

  const toBase64 = blob => new Promise((ok, fail) => {
    const r = new FileReader();
    r.onload = () => ok(r.result.slice(r.result.indexOf(',') + 1));
    r.onerror = () => fail(r.error);
    r.readAsDataURL(blob);
  });
  function fromBase64(data, type) {
    const raw = atob(data), bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    return new Blob([bytes], { type });
  }

  // ---------- JSON backup ----------

  /** Everything needed to rebuild the journal, including drawings that can still be edited. */
  async function backup(entries) {
    // Built from pieces so a journal full of photos never has to fit in one string.
    const parts = [
      `{"app":"journal","version":1,"exported":${JSON.stringify(new Date().toISOString())},\n"entries":`,
      JSON.stringify(oldestFirst(entries), null, 1), ',\n"media":{',
    ];
    let first = true;
    for (const m of entries.flatMap(e => e.media)) {
      for (const id of [m.id, m.id + '-t', m.id + '-ink']) {
        const blob = await Store.getMedia(id);
        if (!blob) continue;
        parts.push(new Blob([`${first ? '' : ','}\n"${id}":{"type":${JSON.stringify(blob.type)},"data":"${await toBase64(blob)}"}`]));
        first = false;
      }
    }
    parts.push('\n}}\n');
    download(new Blob(parts, { type: 'application/json' }), `journal-backup-${stamp()}.json`);
  }

  const ID = /^[\w-]{1,64}$/;
  const isTime = n => Number.isFinite(n) && Math.abs(n) < 8e15;

  /** Take only what we understand from a file, so a damaged or hostile one can't do harm. */
  function readEntry(e) {
    if (!e || !ID.test(e.id) || !isTime(e.at)) return null;
    const text = (v, max) => typeof v === 'string' ? v.trim().slice(0, max) : '';
    const place = e.place && typeof e.place === 'object' ? { name: text(e.place.name, 120) } : null;
    if (place && Math.abs(e.place.lat) <= 90 && Math.abs(e.place.lon) <= 180) {
      place.lat = +e.place.lat;
      place.lon = +e.place.lon;
    }
    return {
      id: e.id,
      at: e.at,
      off: Number.isFinite(e.off) && Math.abs(e.off) <= 900 ? e.off : offsetAt(e.at),
      html: cleanHTML(String(e.html ?? '')),
      tags: [...new Set((Array.isArray(e.tags) ? e.tags : []).map(t => text(t, 40)).filter(Boolean))],
      place: place && (place.name || 'lat' in place) ? place : null,
      media: (Array.isArray(e.media) ? e.media : [])
        .filter(m => m && ID.test(m.id) && (m.kind === 'photo' || m.kind === 'drawing') && m.w > 0 && m.h > 0)
        .map(m => ({ id: m.id, kind: m.kind, w: +m.w, h: +m.h })),
      updated: isTime(e.updated) ? e.updated : e.at,
      ...(isTime(e.deleted) ? { deleted: e.deleted } : {}),
    };
  }

  /** Adds what is missing and replaces only older versions. Never deletes anything. */
  async function restore(file, existing) {
    let data;
    try { data = JSON.parse(await file.text()); } catch { throw new Error('This file isn’t a Journal backup, or it is damaged.'); }
    if (data?.app !== 'journal' || !Array.isArray(data.entries)) throw new Error('This file isn’t a Journal backup.');
    if (data.version > 1) throw new Error('This backup was made by a newer version of Journal.');
    const current = new Map(existing.map(e => [e.id, e]));
    const count = { added: 0, updated: 0, same: 0, skipped: 0, missingMedia: 0 };

    for (const raw of data.entries) {
      const entry = readEntry(raw);
      if (!entry) { count.skipped++; continue; }
      const old = current.get(entry.id);
      // Restoring brings back a memory that was deleted since the backup was made.
      if (old && !(old.deleted && !entry.deleted) && old.updated >= entry.updated) { count.same++; continue; }

      const items = [], kept = [];
      for (const m of entry.media) {
        const found = [];
        for (const id of [m.id, m.id + '-t', m.id + '-ink']) {
          const rec = Object.hasOwn(data.media ?? {}, id) ? data.media[id] : null;
          const okType = id.endsWith('-ink') ? 'application/json' : EXT[rec?.type] && rec.type;
          if (typeof rec?.data !== 'string' || !okType) continue;
          try { found.push({ id, blob: fromBase64(rec.data, okType) }); } catch { /* damaged picture */ }
        }
        if (found.some(f => f.id === m.id)) { items.push(...found); kept.push(m); } else count.missingMedia++;
      }
      entry.media = kept;
      if (items.length) await Store.putMedia(items);
      await Store.saveEntry(entry);
      old ? count.updated++ : count.added++;
    }
    return count;
  }

  // ---------- Markdown ----------

  function markdown(html) {
    const esc = s => s.replace(/([\\`*_[\]<>])/g, '\\$1').replace(/^(\s*)([#+-])(?=\s)/gm, '$1\\$2').replace(/^(\s*\d+)\.(?=\s)/gm, '$1\\.');
    const inline = n => [...n.childNodes].map(c => {
      if (c.nodeType === Node.TEXT_NODE) return esc(c.data);
      if (c.tagName === 'BR') return '  \n';
      if (c.matches('ul,ol')) return '';
      const inside = inline(c), mark = { STRONG: '**', EM: '*' }[c.tagName];
      return mark && inside.trim() ? inside.replace(/^(\s*)([\s\S]*?)(\s*)$/, `$1${mark}$2${mark}$3`) : inside;
    }).join('');
    const block = (n, pad = '') => {
      if (n.tagName === 'UL' || n.tagName === 'OL') {
        return [...n.children].map((li, i) => pad + (n.tagName === 'OL' ? `${i + 1}. ` : '- ') + inline(li).trim()
          + [...li.children].filter(c => c.matches('ul,ol')).map(c => '\n' + block(c, pad + '    ')).join('')).join('\n');
      }
      if (n.tagName === 'H3') return '### ' + inline(n).trim();
      if (n.tagName === 'BLOCKQUOTE') return inline(n).trim().replace(/^/gm, '> ');
      return inline(n).trim();
    };
    const body = new DOMParser().parseFromString(html, 'text/html').body;
    return [...body.children].map(n => block(n)).filter(Boolean).join('\n\n');
  }

  async function markdownZip(entries) {
    const files = [], lines = ['# Journal', ''];
    const names = new Set();
    for (const e of oldestFirst(entries)) {
      lines.push(`## ${show(e, FULL_DAY)}, ${show(e, CLOCK)}`, '');
      const facts = [];
      if (e.place) facts.push('Place: ' + (e.place.name || `${e.place.lat.toFixed(5)}, ${e.place.lon.toFixed(5)}`));
      if (e.tags.length) facts.push('Tags: ' + e.tags.join(', '));
      if (facts.length) lines.push(facts.join('  \n'), '');
      const text = markdown(e.html);
      if (text) lines.push(text, '');
      for (const m of e.media) {
        const blob = await Store.getMedia(m.id);
        if (!blob) continue;
        const stem = `${dayKey(e)}-${m.kind}`;
        let n = 1;
        while (names.has(`${stem}-${n}`)) n++;
        names.add(`${stem}-${n}`);
        const name = `media/${stem}-${n}.${EXT[blob.type] ?? 'jpg'}`;
        files.push({ name, blob });
        lines.push(`![${m.kind === 'photo' ? 'Photo' : 'Drawing'}](${name})`, '');
      }
    }
    files.unshift({ name: 'journal.md', blob: new Blob([lines.join('\n')]) });
    download(await zip(files), `journal-markdown-${stamp()}.zip`);
  }

  // A plain, uncompressed zip: pictures are already compressed and text is tiny.
  const CRC = Uint32Array.from({ length: 256 }, (_, n) => {
    for (let k = 0; k < 8; k++) n = n & 1 ? 0xEDB88320 ^ (n >>> 1) : n >>> 1;
    return n;
  });
  function crc32(bytes) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) c = CRC[(c ^ bytes[i]) & 255] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }
  async function zip(files) {
    const parts = [], index = [], d = new Date();
    const time = d.getHours() << 11 | d.getMinutes() << 5 | d.getSeconds() >> 1;
    const date = (d.getFullYear() - 1980) << 9 | (d.getMonth() + 1) << 5 | d.getDate();
    let offset = 0;
    for (const f of files) {
      const name = new TextEncoder().encode(f.name);
      const crc = crc32(new Uint8Array(await f.blob.arrayBuffer()));
      const common = [[2, 20], [2, 0x0800], [2, 0], [2, time], [2, date], [4, crc], [4, f.blob.size], [4, f.blob.size], [2, name.length], [2, 0]];
      parts.push(bytes([[4, 0x04034b50], ...common]), name, f.blob);
      index.push(bytes([[4, 0x02014b50], [2, 20], ...common, [2, 0], [2, 0], [2, 0], [4, 0], [4, offset]]), name);
      offset += 30 + name.length + f.blob.size;
    }
    const size = index.reduce((n, p) => n + p.length, 0);
    const end = bytes([[4, 0x06054b50], [2, 0], [2, 0], [2, files.length], [2, files.length], [4, size], [4, offset], [2, 0]]);
    return new Blob([...parts, ...index, end], { type: 'application/zip' });
  }
  function bytes(fields) {
    const out = new DataView(new ArrayBuffer(fields.reduce((n, [size]) => n + size, 0)));
    let at = 0;
    for (const [size, value] of fields) {
      size === 2 ? out.setUint16(at, value, true) : out.setUint32(at, value, true);
      at += size;
    }
    return new Uint8Array(out.buffer);
  }

  // ---------- PDF ----------

  /** Lay the whole journal out for paper and open the print window, where "Save as PDF" is a choice. */
  async function print(entries) {
    const root = byId('print'), urls = [];
    root.replaceChildren(el('h1', {}, 'Journal'));
    for (const e of oldestFirst(entries)) {
      const words = el('div', { class: 'words' });
      words.innerHTML = cleanHTML(e.html);
      const pics = el('div', { class: 'pics' });
      for (const m of e.media) {
        const blob = await Store.getMedia(m.id);
        if (!blob) continue;
        const img = el('img', { src: URL.createObjectURL(blob), alt: '' });
        urls.push(img.src);
        await img.decode().catch(() => {});
        pics.append(img);
      }
      const facts = [e.place?.name, ...e.tags].filter(Boolean).join(' · ');
      root.append(el('article', {}, el('h2', {}, `${show(e, FULL_DAY)}, ${show(e, CLOCK)}`), words, pics, facts && el('p', { class: 'facts' }, facts)));
    }
    const tidy = () => { root.replaceChildren(); urls.forEach(URL.revokeObjectURL); };
    window.addEventListener('afterprint', tidy, { once: true });
    window.print();
  }

  return { backup, restore, markdownZip, print, markdown, zip };
})();
