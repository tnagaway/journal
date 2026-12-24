'use strict';
/* The app itself: writing, the timeline, settings and the PIN lock. */
{
  const PROMPTS = [
    'What made today memorable?', 'What do you want to remember about right now?', 'Who did you enjoy talking to?',
    'What made you laugh?', 'What surprised you today?', 'What can you hear where you are?', 'What did you learn today?',
    'What are you looking forward to?', 'What went better than you expected?', 'What small thing would you forget by next week?',
    'Where did you go today?', 'What did someone say that stuck with you?', 'What did you finish today?',
    'What was the best ten minutes of the day?', 'What did you eat that was worth it?', 'What are you grateful for today?',
    'What would you tell a friend about today?', 'What did you notice on the way home?',
  ];
  const STARTER_TAGS = ['Travel', 'Family', 'Projects'];
  const PAGE = 25;                 // entries added to the timeline at a time
  const KEEP_DELETED = 30 * 864e5; // recently deleted entries stay this long

  const editor = byId('editor');
  const wide = matchMedia('(min-width: 1000px)');
  const settings = { prompts: true, autoPlace: false, lang: '', autolock: 5, lastBackup: 0, dictationOk: false };

  let entries = [];                // newest first, including recently deleted ones
  let find = { q: '', tag: '', from: '', to: '' };
  let shown = PAGE;
  const words = new Map();         // entry id -> text prepared for searching
  const pictures = new Map();      // media id -> promise of an object URL

  /** Work that must finish before the journal may lock. */
  const busy = new Set();
  /** Pictures still being added. The page can't be saved or put away until they are on it. */
  const adders = new Set();
  function track(promise, set = busy) {
    set.add(promise);
    promise.finally(() => set.delete(promise)).catch(() => {});
    return promise;
  }
  const settled = async set => { while (set.size) await Promise.allSettled([...set]); };

  function problem(e) {
    console.error(e);
    toast(e?.name === 'QuotaExceededError'
      ? 'This device is out of storage, so that wasn’t saved. Free some space and try again.'
      : `That didn’t work: ${e?.message || e}`, null, 8000);
  }

  // =====================================================================
  // Writing
  // =====================================================================

  const blankPage = () => ({ editing: null, html: '', media: [], tags: [], place: null, when: null, added: [], removed: [] });
  let page = blankPage();          // what is on the page now (its text lives in the editor)
  let prompt = PROMPTS[Math.floor(Date.now() / 864e5) % PROMPTS.length];
  let adding = 0;                  // how many "Adding…" tiles to show

  const draftKey = () => page.editing ? 'edit' : 'new';
  const currentHTML = () => cleanHTML(editor.innerHTML);
  const isBlank = () => !editor.textContent.trim() && !editor.querySelector('li');

  /** Put a page (new, a draft, or an entry being edited) on screen. */
  function showPage(p) {
    page = { ...blankPage(), ...p };
    editor.innerHTML = cleanHTML(page.html) || '<p><br></p>';
    byId('editing').hidden = !page.editing;
    byId('save').textContent = page.editing ? 'Save changes' : 'Save';
    byId('when-row').hidden = true;
    byId('time').setAttribute('aria-expanded', 'false');
    byId('place-row').hidden = !page.place;
    byId('place').value = page.place?.name ?? '';
    byId('tag').value = '';
    showPlaceNote();
    showWhen();
    showTray();
    showTags();
    typed();
  }

  // Drafts are saved as you type. Writes are queued so an old one can never land after a newer one.
  let draftTimer = 0, draftQueue = Promise.resolve();
  function touch() {
    clearTimeout(draftTimer);
    draftTimer = setTimeout(saveDraft, 350);
  }
  function saveDraft() {
    clearTimeout(draftTimer);
    draftTimer = 0;
    if (!Store.isOpen) return draftQueue;
    const key = draftKey(), html = currentHTML();
    const empty = !page.editing && !html && !page.media.length && !page.tags.length && !page.place?.name && !page.when;
    const draft = empty ? null : structuredClone({ ...page, html });
    draftQueue = draftQueue.then(() => draft ? Store.putDraft(key, draft) : Store.dropDraft(key)).catch(problem);
    return draftQueue;
  }

  // ---------- text ----------

  function typed() {
    const blank = isBlank();
    editor.classList.toggle('blank', blank && settings.prompts);
    editor.dataset.prompt = prompt;
    byId('another').hidden = !blank || !settings.prompts;
    byId('glance').classList.toggle('quiet', !blank);
  }

  document.execCommand('defaultParagraphSeparator', false, 'p');
  document.execCommand('styleWithCSS', false, false);

  editor.addEventListener('input', () => {
    if (!editor.firstElementChild) {          // everything was deleted: keep a paragraph to type into
      editor.innerHTML = '<p><br></p>';
      getSelection().collapse(editor.firstChild, 0);
    }
    typed();
    touch();
    if (settings.autoPlace && !page.editing && !page.place && !autoPlaceTried && !isBlank()) {
      autoPlaceTried = true;
      locate(true);
    }
  });

  editor.addEventListener('paste', e => {
    e.preventDefault();
    const images = [...e.clipboardData.files].filter(f => f.type.startsWith('image/'));
    if (images.length) return addPhotos(images);
    const text = e.clipboardData.getData('text/plain').replace(/\r/g, '');
    if (text) document.execCommand('insertText', false, text);
  });

  const inHeading = () => /^h3$/i.test(document.queryCommandValue('formatBlock'));
  function format(cmd) {
    editor.focus();
    if (cmd === 'heading') document.execCommand('formatBlock', false, inHeading() ? 'p' : 'h3');
    else document.execCommand(cmd);
    showFormat();
    touch();
  }
  function showFormat() {
    const here = editor.contains(getSelection().anchorNode);
    for (const b of document.querySelectorAll('[data-cmd]')) {
      const on = here && (b.dataset.cmd === 'heading' ? inHeading() : document.queryCommandState(b.dataset.cmd));
      b.setAttribute('aria-pressed', !!on);
    }
  }
  document.addEventListener('selectionchange', () => { rememberCaret(); showFormat(); });
  for (const b of document.querySelectorAll('[data-cmd]')) {
    b.addEventListener('pointerdown', e => e.preventDefault());   // keep the selection in the text
    b.addEventListener('click', () => format(b.dataset.cmd));
  }

  // Where the cursor was, so dictated words go there even after tapping a button.
  let caret = null;
  function rememberCaret() {
    const s = getSelection();
    if (s.rangeCount && editor.contains(s.anchorNode)) caret = s.getRangeAt(0).cloneRange();
  }
  function toCaret() {
    const s = getSelection();
    if (document.activeElement === editor && editor.contains(s.anchorNode)) return;
    editor.focus();
    if (caret && editor.contains(caret.startContainer)) { s.removeAllRanges(); s.addRange(caret); }
    else { s.selectAllChildren(editor); s.collapseToEnd(); }
  }

  byId('another').addEventListener('click', () => {
    prompt = PROMPTS[(PROMPTS.indexOf(prompt) + 1) % PROMPTS.length];
    typed();
    editor.focus();
  });

  // ---------- date and time ----------

  function showWhen() {
    const w = page.when ?? now();
    const sameYear = wallISO(w).slice(0, 4) === wallISO(now()).slice(0, 4);
    byId('day').textContent = show(w, sameYear ? LONG_DAY : FULL_DAY);
    byId('time').textContent = show(w, CLOCK);
    byId('time').title = 'Change the date and time';
    byId('time').setAttribute('aria-label', `Time: ${show(w, CLOCK)}. Change the date and time`);
    if (document.activeElement !== byId('when')) byId('when').value = wallISO(w).slice(0, 16);
  }
  setInterval(() => { if (!page.when) showWhen(); }, 10000);

  byId('time').addEventListener('click', () => {
    const open = byId('when-row').toggleAttribute('hidden') === false;
    byId('time').setAttribute('aria-expanded', open);
    if (open) byId('when').focus();
  });
  byId('when').addEventListener('change', e => {
    const at = new Date(e.target.value).getTime();
    if (Number.isNaN(at)) return;
    page.when = { at, off: offsetAt(at) };
    showWhen();
    touch();
  });
  byId('when-now').addEventListener('click', () => {
    page.when = page.editing ? now() : null;    // null: stamped at the moment of saving
    showWhen();
    touch();
  });

  // ---------- photos and drawings ----------

  function showTray() {
    const tiles = page.media.map(m => {
      const open = m.kind === 'drawing' ? () => draw(m) : () => view(page.media, m);
      return el('figure', {},
        el('button', { type: 'button', class: 'tile ' + m.kind, onclick: open, 'aria-label': m.kind === 'drawing' ? 'Change this drawing' : 'View this photo' },
          picture(m), m.kind === 'drawing' && el('span', { class: 'hint' }, 'Edit')),
        el('button', { type: 'button', class: 'icon small remove', 'aria-label': `Remove this ${m.kind}`, title: 'Remove', onclick: () => removeMedia(m) }, icon('close')));
    });
    for (let i = 0; i < adding; i++) tiles.push(el('figure', { class: 'wait' }, 'Adding…'));
    byId('tray').replaceChildren(...tiles);
    byId('tray').hidden = !tiles.length;
  }

  function addPhotos(files) {
    const target = page;
    return track((async () => {
      const list = [...files];
      const failed = [];
      adding += list.length;
      showTray();
      for (const file of list) {
        try {
          const { full, small } = await preparePhoto(file);
          const id = Store.newId();
          await Store.putMedia([{ id, blob: full.blob }, { id: id + '-t', blob: small.blob }]);
          target.media.push({ id, kind: 'photo', w: full.w, h: full.h });
          target.added.push(id);
        } catch (e) {
          if (e?.name === 'QuotaExceededError') problem(e); else failed.push(file.name || 'a picture');
        }
        adding--;
        showTray();
        touch();
      }
      if (failed.length) toast(`Couldn’t open ${failed.join(', ')}. Try a JPEG or PNG version.`, null, 8000);
    })(), adders);
  }

  const photoFiles = byId('photo-files');
  byId('add-photo').addEventListener('click', () => {
    holdLock();                    // the camera or gallery covers the app; that isn't "leaving"
    photoFiles.click();
  });
  photoFiles.addEventListener('change', () => {
    releaseLock();
    if (photoFiles.files.length) addPhotos(photoFiles.files);
    photoFiles.value = '';
  });
  photoFiles.addEventListener('cancel', () => releaseLock());

  const pageBox = byId('page');
  const hasFiles = e => e.dataTransfer?.types.includes('Files');
  window.addEventListener('dragover', e => { if (hasFiles(e)) { e.preventDefault(); pageBox.classList.toggle('drop', pageBox.contains(e.target)); } });
  window.addEventListener('dragleave', e => { if (!e.relatedTarget) pageBox.classList.remove('drop'); });
  window.addEventListener('drop', e => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    pageBox.classList.remove('drop');
    const images = [...e.dataTransfer.files].filter(f => f.type.startsWith('image/') || /\.(heic|heif)$/i.test(f.name));
    if (images.length && pageBox.contains(e.target)) addPhotos(images);
  });

  function draw(existing) {
    stopDictation();
    return track((async () => {
      const target = page;
      let previous = null;
      if (existing) {
        const saved = await Store.getMedia(existing.id + '-ink');
        if (!saved) return toast('This drawing can’t be changed any more, only viewed.');
        previous = JSON.parse(await saved.text());
      }
      const made = await Draw.open(previous);
      if (!made) return;
      const id = Store.newId(), { ink } = made;
      adding++;
      showTray();
      try {
        await Store.putMedia([{ id, blob: await made.picture }, { id: id + '-ink', blob: new Blob([JSON.stringify(ink)], { type: 'application/json' }) }]);
      } finally {
        adding--;
        showTray();
      }
      const m = { id, kind: 'drawing', w: ink.w, h: ink.h };
      target.added.push(id);
      if (existing) {
        target.media.splice(target.media.indexOf(existing), 1, m);
        target.removed.push(existing.id);
      } else target.media.push(m);
      showTray();
      await saveDraft();
    })().catch(problem), adders);
  }
  byId('add-drawing').addEventListener('click', () => draw());

  /** Takes a picture off the page. Its file is only deleted when the entry is saved, so this can be undone. */
  function removeMedia(m) {
    const p = page, at = p.media.indexOf(m);
    p.media.splice(at, 1);
    p.removed.push(m.id);
    showTray();
    touch();
    toast(`${m.kind === 'photo' ? 'Photo' : 'Drawing'} removed.`, {
      label: 'Undo', run() { if (page === p) { p.media.splice(at, 0, m); showTray(); touch(); } },
    });
  }

  // ---------- dictation ----------

  const Speech = window.SpeechRecognition || window.webkitSpeechRecognition;
  const android = /Android/i.test(navigator.userAgent);
  let listener = null;

  async function startDictation() {
    if (!Speech) return toast('This browser can’t turn speech into text. Try the microphone key on your keyboard.', null, 6000);
    if (!settings.dictationOk) {
      if (!await ask({
        title: 'Use dictation?',
        body: 'Your browser turns speech into text, and may send the audio to its maker to do it (Chrome uses Google). Journal itself keeps only the words.',
        yes: 'Use dictation', no: 'Not now',
      })) return;
      setSetting('dictationOk', true);
    }
    toCaret();
    const r = new Speech();
    listener = r;
    r.lang = settings.lang;
    r.interimResults = true;
    r.continuous = !android;                    // Android repeats itself in continuous mode, so restart instead
    r.onresult = e => {
      let guess = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const said = e.results[i][0].transcript;
        if (e.results[i].isFinal) insertSpoken(said); else guess += said;
      }
      byId('heard').textContent = guess || 'Listening…';
      lastSeen = Date.now();
    };
    r.onerror = e => {
      if (e.error === 'no-speech' || e.error === 'aborted') return;
      stopDictation();
      toast({
        'not-allowed': 'The microphone is blocked. Allow it for this site in your browser’s settings.',
        'service-not-allowed': 'This browser doesn’t allow dictation here.',
        'audio-capture': 'No microphone was found.',
        'network': 'Dictation needs an internet connection in this browser.',
        'language-not-supported': 'Dictation doesn’t support this language here. Choose another one in Settings.',
      }[e.error] ?? `Dictation stopped (${e.error}).`, null, 7000);
    };
    r.onend = () => { if (listener === r) { try { r.start(); } catch { stopDictation(); } } };
    try { r.start(); } catch (e) { stopDictation(); return problem(e); }
    byId('listening').hidden = false;
    byId('heard').textContent = 'Listening…';
    byId('dictate').setAttribute('aria-pressed', 'true');
  }
  function stopDictation() {
    const r = listener;
    listener = null;
    r?.stop();
    byId('listening').hidden = true;
    byId('dictate').setAttribute('aria-pressed', 'false');
  }
  function insertSpoken(said) {
    said = said.trim();
    if (!said) return;
    toCaret();
    // A space first, unless the cursor is at the start of its line or already after one.
    const { startContainer: at, startOffset } = getSelection().getRangeAt(0);
    const before = document.createRange();
    before.selectNodeContents((at.nodeType === Node.TEXT_NODE ? at.parentElement : at).closest('p,h3,li,#editor'));
    before.setEnd(at, startOffset);
    document.execCommand('insertText', false, (/\S$/.test(before.toString()) ? ' ' : '') + said);
    rememberCaret();
  }
  byId('dictate').addEventListener('click', () => listener ? stopDictation() : startDictation());
  byId('dictate-stop').addEventListener('click', stopDictation);

  // ---------- place ----------

  let autoPlaceTried = false;
  function showPlaceNote(message) {
    const p = page.place;
    byId('place-note').textContent = message ?? (p && 'lat' in p ? `Location saved (${p.lat.toFixed(4)}, ${p.lon.toFixed(4)})` : '');
    byId('add-place').setAttribute('aria-pressed', !!p);
  }
  byId('add-place').addEventListener('click', () => {
    const row = byId('place-row');
    row.hidden = !row.hidden && !page.place;
    if (!row.hidden) byId('place').focus();
  });
  byId('place').addEventListener('input', e => {
    const name = e.target.value.trim();
    const { name: _, ...spot } = page.place ?? {};
    page.place = name || 'lat' in spot ? { name, ...spot } : null;
    showPlaceNote();
    touch();
  });
  byId('place-clear').addEventListener('click', () => {
    page.place = null;
    byId('place').value = '';
    byId('place-row').hidden = true;
    showPlaceNote();
    touch();
  });
  byId('place-here').addEventListener('click', () => locate(false));

  const metres = (a, b) => {
    const rad = Math.PI / 180, x = (b.lon - a.lon) * rad * Math.cos((a.lat + b.lat) / 2 * rad), y = (b.lat - a.lat) * rad;
    return Math.hypot(x, y) * 6371000;
  };
  /** Coordinates stay on this device. A place you named before nearby is named again for you. */
  function locate(quiet) {
    const target = page;
    if (!navigator.geolocation) return quiet || toast('This device can’t share its location.');
    if (!quiet) showPlaceNote('Finding where you are…');
    navigator.geolocation.getCurrentPosition(({ coords }) => {
      if (page !== target) return;
      const spot = { lat: +coords.latitude.toFixed(5), lon: +coords.longitude.toFixed(5) };
      const known = living().find(e => e.place?.name && 'lat' in e.place && metres(e.place, spot) < 200);
      page.place = { name: page.place?.name || known?.place.name || '', ...spot };
      byId('place-row').hidden = false;
      byId('place').value = page.place.name;
      showPlaceNote();
      touch();
    }, err => {
      if (page !== target) return;
      showPlaceNote();
      if (!quiet) toast(err.code === 1 ? 'Location is blocked. Allow it for this site, or just type a place name.' : 'Couldn’t find your location. You can type a place name instead.', null, 6000);
    }, { enableHighAccuracy: true, timeout: 12000, maximumAge: 120000 });
  }

  // ---------- tags ----------

  const living = () => entries.filter(e => !e.deleted);
  function tagCounts() {
    const counts = new Map();
    for (const e of living()) for (const t of e.tags) counts.set(t, (counts.get(t) ?? 0) + 1);
    return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  }
  function showTags() {
    const known = tagCounts().map(([t]) => t);
    const offered = [...new Set([...known.slice(0, 6), ...STARTER_TAGS])].slice(0, 6).filter(t => !page.tags.includes(t));
    const chip = (t, on) => el('button', { type: 'button', class: 'chip', 'aria-pressed': String(on), dir: 'auto', onclick: () => toggleTag(t) }, t);
    byId('tag-chips').replaceChildren(...page.tags.map(t => chip(t, true)), ...offered.map(t => chip(t, false)));
    byId('all-tags').replaceChildren(...known.filter(t => !page.tags.includes(t)).map(t => el('option', { value: t })));
  }
  function toggleTag(t) {
    page.tags = page.tags.includes(t) ? page.tags.filter(x => x !== t) : [...page.tags, t];
    showTags();
    touch();
  }
  function takeTypedTag() {
    const box = byId('tag');
    for (let t of box.value.split(/[,،]/)) {
      t = t.trim().replace(/^#+/, '').slice(0, 40);
      if (!t) continue;
      // Reuse the spelling you already have, so "travel" and "Travel" stay one tag.
      t = [...tagCounts().map(([k]) => k), ...STARTER_TAGS].find(k => fold(k) === fold(t)) ?? t;
      if (!page.tags.includes(t)) page.tags.push(t);
    }
    box.value = '';
    showTags();
    touch();
  }
  byId('tag').addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); takeTypedTag(); }
    else if (e.key === 'Backspace' && !e.target.value && page.tags.length) toggleTag(page.tags.at(-1));
  });
  byId('tag').addEventListener('input', e => {
    // A comma ends a tag, and so does picking one from the suggestions.
    if (/[,،]/.test(e.target.value) || e.inputType === 'insertReplacementText') takeTypedTag();
  });
  byId('tag').addEventListener('change', takeTypedTag);

  // ---------- saving ----------

  let saving = false;
  async function save() {
    if (saving) return;
    saving = true;
    try {
      stopDictation();
      if (adders.size) { toast('Finishing your pictures…', null, 60000); await settled(adders); hideToast(); }
      if (byId('tag').value.trim()) takeTypedTag();
      const html = currentHTML();
      if (!plainText(html) && !page.media.length) {
        toast('Write something, or add a photo or drawing, first.');
        return editor.focus();
      }
      const old = page.editing && entries.find(e => e.id === page.editing);
      const when = page.when ?? now();
      const entry = {
        id: page.editing ?? Store.newId(), at: when.at, off: when.off, html,
        tags: [...page.tags], place: page.place && { ...page.place }, media: page.media.map(m => ({ ...m })), updated: Date.now(),
      };
      const kept = new Set(entry.media.map(m => m.id));
      const key = draftKey();
      clearTimeout(draftTimer);
      await draftQueue;
      await Store.saveEntry(entry, { draft: key, dropMedia: page.removed.filter(id => !kept.has(id)) });
      entries = sorted([...entries.filter(e => e.id !== entry.id), entry]);
      words.delete(entry.id);
      announce();
      autoPlaceTried = false;
      await nextPage();
      refreshFeed();
      toast(old ? 'Changes saved.' : 'Saved.', wide.matches || old ? null : { label: 'View', run: () => reveal(entry) });
      if (wide.matches || old) reveal(entry);
      navigator.storage?.persist?.().catch(() => {});
    } catch (e) {
      problem(e);
    } finally {
      saving = false;
    }
  }
  byId('save').addEventListener('click', () => track(save()));
  document.addEventListener('keydown', e => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && byId('write').contains(document.activeElement)) { e.preventDefault(); track(save()); }
  });

  /** After saving or cancelling an edit, go back to the new entry that was in progress, if any. */
  async function nextPage() {
    showPage(await Store.getDraft('new') ?? {});
  }

  async function edit(entry) {
    if (page.editing === entry.id) return setView('write');
    if (page.editing && !await leaveEdit()) return;
    await settled(adders);
    await saveDraft();
    showPage({ ...structuredClone(entry), editing: entry.id, when: { at: entry.at, off: entry.off }, added: [], removed: [] });
    setView('write');
    byId('write').scrollTop = 0;
    getSelection().selectAllChildren(editor);
    getSelection().collapseToEnd();
    editor.focus();
  }

  function editChanged() {
    const old = entries.find(e => e.id === page.editing);
    const facts = e => JSON.stringify([e.html, e.at, e.tags, e.place?.name ?? '', e.place?.lat ?? 0, e.media.map(m => m.id)]);
    return !old || facts(old) !== facts({ ...page, html: currentHTML(), at: page.when.at });
  }
  async function leaveEdit() {
    await settled(adders);
    if (editChanged() && !await ask({
      title: 'Discard your changes?', body: 'The memory goes back to how it was before you started editing.',
      yes: 'Discard changes', no: 'Keep editing', danger: true,
    })) return false;
    clearTimeout(draftTimer);
    await draftQueue;
    await Store.deleteMedia(page.added);
    await Store.dropDraft('edit');
    await nextPage();
    return true;
  }
  byId('edit-cancel').addEventListener('click', () => leaveEdit().catch(problem));

  // =====================================================================
  // Memories
  // =====================================================================

  const sorted = list => list.sort((a, b) => b.at - a.at || b.updated - a.updated);
  const read = byId('read');

  function setView(v) {
    byId('panes').dataset.view = v;
    for (const b of document.querySelectorAll('[data-view]')) if (b.matches('button')) b.setAttribute('aria-pressed', b.dataset.view === v);
    if (v === 'read') stopDictation();
  }
  for (const b of document.querySelectorAll('#tabs button')) b.addEventListener('click', () => {
    setView(b.dataset.view);
    if (b.dataset.view === 'write') editor.focus();
  });

  // ---------- pictures ----------

  function pictureURL(id) {
    if (!pictures.has(id)) {
      pictures.set(id, Store.getMedia(id).then(b => {
        if (!b) throw new Error('missing');
        return URL.createObjectURL(b);
      }).catch(e => { pictures.delete(id); throw e; }));
    }
    return pictures.get(id);
  }
  /** An image that is only decrypted once it is near the screen. */
  function picture(m) {
    const img = el('img', { alt: m.kind === 'photo' ? 'Photo' : 'Drawing', width: m.w, height: m.h });
    img.dataset.id = m.kind === 'photo' ? m.id + '-t' : m.id;
    lazy.observe(img);
    return img;
  }
  const lazy = new IntersectionObserver(seen => {
    for (const { isIntersecting, target } of seen) {
      if (!isIntersecting) continue;
      lazy.unobserve(target);
      pictureURL(target.dataset.id).then(u => { target.src = u; }, () => target.replaceWith(el('span', { class: 'missing' }, 'Picture missing')));
    }
  });

  // ---------- entries ----------

  function entryNode(e, terms = []) {
    const body = el('div', { class: 'words' });
    body.innerHTML = cleanHTML(e.html);
    highlight(body, terms);
    const long = plainText(e.html).length > 900;
    if (long && !terms.length) body.classList.add('clamp');
    const place = e.place && placeNode(e.place);
    if (place) highlight(place, terms);
    return el('article', { id: 'm-' + e.id, class: 'entry' },
      body,
      long && !terms.length && el('button', { type: 'button', class: 'link more', onclick: ev => { body.classList.remove('clamp'); ev.currentTarget.remove(); } }, 'Read all of it'),
      e.media.length > 0 && el('div', { class: `pics n${Math.min(e.media.length, 3)}` }, e.media.map(m =>
        el('button', { type: 'button', class: 'tile ' + m.kind, 'aria-label': `View this ${m.kind}`, onclick: () => view(e.media, m, e) }, picture(m)))),
      el('footer', {},
        el('time', { datetime: wallISO(e).slice(0, 16) }, show(e, CLOCK)),
        place,
        e.tags.map(t => el('button', { type: 'button', class: 'tag', dir: 'auto', title: `Show everything tagged ${t}`, onclick: () => setTag(t) }, t)),
        el('span', { class: 'actions' },
          el('button', { type: 'button', class: 'icon', 'aria-label': 'Edit this memory', title: 'Edit', onclick: () => edit(e).catch(problem) }, icon('edit')),
          el('button', { type: 'button', class: 'icon', 'aria-label': 'Delete this memory', title: 'Delete', onclick: () => remove(e).catch(problem) }, icon('trash')))));
  }
  function placeNode(p) {
    const name = p.name || `${p.lat.toFixed(3)}, ${p.lon.toFixed(3)}`;
    if (!('lat' in p)) return el('span', { class: 'place', dir: 'auto' }, name);
    return el('a', {
      class: 'place', dir: 'auto', target: '_blank', rel: 'noopener noreferrer', title: 'Open in OpenStreetMap',
      href: `https://www.openstreetmap.org/?mlat=${p.lat}&mlon=${p.lon}#map=16/${p.lat}/${p.lon}`,
    }, name);
  }

  async function remove(e) {
    if (page.editing === e.id && !await leaveEdit()) return;
    await setDeleted(e, Date.now());
    toast('Memory deleted.', { label: 'Undo', run: () => setDeleted(e, 0).catch(problem) });
  }
  async function setDeleted(e, when) {
    const current = entries.find(x => x.id === e.id);
    const { deleted: _, ...rest } = current;
    const next = when ? { ...rest, deleted: when, updated: when } : { ...rest, updated: Date.now() };
    await Store.saveEntry(next);
    entries = entries.map(x => x.id === e.id ? next : x);
    announce();
    refreshFeed();
  }

  // ---------- search and filters ----------

  const searchText = e => {
    if (!words.has(e.id)) words.set(e.id, fold([plainText(e.html), e.place?.name ?? '', ...e.tags].join('\n')));
    return words.get(e.id);
  };
  const terms = () => fold(find.q).split(/\s+/).filter(Boolean);
  const filtering = () => !!(find.q.trim() || find.tag || find.from || find.to);

  function matching() {
    const t = terms();
    return living().filter(e => {
      const day = dayKey(e);
      return (!find.tag || e.tags.includes(find.tag)) && (!find.from || day >= find.from) && (!find.to || day <= find.to)
        && t.every(w => searchText(e).includes(w));
    });
  }

  let results = [];
  /** Redraw the timeline from scratch. */
  function refreshFeed(keepShown = true) {
    if (!keepShown) shown = PAGE;
    results = matching();
    const count = byId('matches');
    count.hidden = !filtering();
    count.replaceChildren(results.length === 1 ? '1 memory found. ' : `${results.length} memories found. `,
      el('button', { type: 'button', class: 'link', onclick: clearFilters }, 'Show all'));

    const tags = tagCounts();
    byId('tag-filter').replaceChildren(...tags.map(([t, n]) =>
      el('button', { type: 'button', class: 'chip', 'aria-pressed': String(find.tag === t), dir: 'auto', onclick: () => setTag(find.tag === t ? '' : t) }, t, el('small', {}, String(n)))));
    byId('tag-filter').hidden = !tags.length;
    byId('finder').hidden = !living().length;

    byId('feed').replaceChildren();
    lastMonth = lastDay = '';
    drawn = 0;
    drawMore(shown);
    showOnThisDay();
    showBackupLine();
    showTags();
    byId('places').replaceChildren(...[...new Set(living().map(e => e.place?.name).filter(Boolean))].map(value => el('option', { value })));
  }

  let lastMonth = '', lastDay = '', drawn = 0;
  function drawMore(upTo) {
    const feed = byId('feed'), t = terms();
    feed.querySelector('.end')?.remove();
    for (const e of results.slice(drawn, upTo)) {
      const month = show(e, { month: 'long', year: 'numeric' }), day = dayKey(e);
      if (month !== lastMonth) feed.append(el('h2', {}, month));
      const first = day !== lastDay;
      feed.append(el('div', { class: first ? 'day first' : 'day' },
        first ? el('div', { class: 'date', 'aria-label': show(e, FULL_DAY) }, el('b', {}, show(e, { day: 'numeric' })), show(e, { weekday: 'short' })) : el('div'),
        entryNode(e, t)));
      lastMonth = month;
      lastDay = day;
    }
    drawn = Math.min(upTo, results.length);
    shown = Math.max(shown, drawn);
    if (drawn < results.length) {
      const end = el('div', { class: 'end' }, el('button', { type: 'button', class: 'plain', onclick: () => drawMore(drawn + PAGE) }, 'Show older memories'));
      feed.append(end);
      moreSoon.disconnect();
      moreSoon.observe(end);
    } else if (!living().length) {
      feed.append(el('div', { class: 'empty' }, el('h2', {}, 'Your memories will be here'),
        el('p', {}, 'Write a line, add a photo or draw something, then save it. The newest is always at the top.')));
    } else if (!results.length) {
      feed.append(el('div', { class: 'empty' }, el('h2', {}, 'Nothing matches'), el('p', {}, 'Try fewer words, another tag or a wider range of dates.')));
    }
  }
  const moreSoon = new IntersectionObserver(seen => { if (seen.some(s => s.isIntersecting)) drawMore(drawn + PAGE); });

  function setTag(t) { find.tag = t; setView('read'); refreshFeed(false); read.scrollTop = 0; }
  function clearFilters() {
    find = { q: '', tag: '', from: '', to: '' };
    for (const id of ['q', 'from', 'to']) byId(id).value = '';
    refreshFeed(false);
  }
  let searchTimer;
  byId('q').addEventListener('input', e => {
    find.q = e.target.value;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => refreshFeed(false), 120);
  });
  for (const id of ['from', 'to']) byId(id).addEventListener('change', e => { find[id] = e.target.value; refreshFeed(false); });
  byId('toggle-dates').addEventListener('click', e => {
    const open = byId('dates').toggleAttribute('hidden') === false;
    e.currentTarget.setAttribute('aria-expanded', open);
    if (!open && (find.from || find.to)) { find.from = find.to = byId('from').value = byId('to').value = ''; refreshFeed(false); }
  });

  /** Bring an entry into view, clearing filters that would hide it. */
  function reveal(entry) {
    setView('read');
    if (!results.some(e => e.id === entry.id)) clearFilters();
    const at = results.findIndex(e => e.id === entry.id);
    if (at >= drawn) drawMore(at + 1);
    const node = byId('m-' + entry.id);
    node?.scrollIntoView({ block: 'center' });
    node?.classList.add('new');
    if (wide.matches) editor.focus({ preventScroll: true });
  }

  // ---------- on this day ----------

  /** Memories from this date in earlier years; failing that, from exactly a month ago. */
  function onThisDay() {
    const today = dayKey(now()), year = +today.slice(0, 4), md = today.slice(5);
    const leap = new Date(Date.UTC(year, 1, 29)).getUTCMonth() === 1;
    const days = md === '02-28' && !leap ? [md, '02-29'] : [md];
    const past = living().filter(e => days.includes(dayKey(e).slice(5)) && dayKey(e) < today);
    if (past.length) return past.map(e => {
      const n = year - +dayKey(e).slice(0, 4);
      return { e, label: n === 1 ? 'A year ago today' : `${n} years ago today` };
    });
    const [y, m, d] = today.split('-').map(Number);
    const back = new Date(Date.UTC(y, m - 2, d));
    if (back.getUTCDate() !== d) return [];
    const key = back.toISOString().slice(0, 10);
    return living().filter(e => dayKey(e) === key).map(e => ({ e, label: 'A month ago today' }));
  }
  const firstLine = e => plainText(e.html).split('\n')[0] || (e.media[0]?.kind === 'drawing' ? 'A drawing' : 'A photo');

  function showOnThisDay() {
    const found = onThisDay();
    const box = byId('on-this-day'), glance = byId('glance');
    box.hidden = filtering() || !found.length;
    box.replaceChildren(el('h2', {}, 'On this day'), ...found.slice(0, 5).map(({ e, label }) =>
      el('button', { type: 'button', onclick: () => reveal(e) },
        e.media[0] && picture(e.media[0]),
        el('span', {}, el('b', {}, label), el('span', { class: 'line', dir: 'auto' }, firstLine(e))))));
    glance.hidden = !found.length;
    if (found.length) {
      glance.replaceChildren(el('b', {}, found[0].label), el('span', { class: 'line', dir: 'auto' }, firstLine(found[0].e)));
      glance.onclick = () => reveal(found[0].e);
    }
  }

  // ---------- picture viewer ----------

  const viewer = byId('viewer');
  let viewing = { list: [], at: 0, entry: null };
  function view(list, m, entry = null) {
    viewing = { list, at: list.indexOf(m), entry };
    viewer.showModal();
    showPicture();
  }
  async function showPicture() {
    const { list, at, entry } = viewing, m = list[at], img = byId('viewer-img');
    img.removeAttribute('src');
    img.alt = m.kind === 'photo' ? 'Photo' : 'Drawing';
    byId('viewer-note').textContent = [entry && show(entry, FULL_DAY), list.length > 1 && `${at + 1} of ${list.length}`].filter(Boolean).join(' · ');
    byId('viewer-prev').hidden = at === 0;
    byId('viewer-next').hidden = at === list.length - 1;
    try {
      const url = await pictureURL(m.id);
      if (viewing.list[viewing.at] === m) img.src = url;
    } catch { byId('viewer-note').textContent = 'This picture is missing.'; }
  }
  function step(n) {
    const at = viewing.at + n;
    if (at >= 0 && at < viewing.list.length) { viewing.at = at; showPicture(); }
  }
  byId('viewer-prev').onclick = () => step(-1);
  byId('viewer-next').onclick = () => step(1);
  byId('viewer-close').onclick = () => viewer.close();
  viewer.addEventListener('keydown', e => { if (e.key === 'ArrowLeft') step(-1); if (e.key === 'ArrowRight') step(1); });
  viewer.addEventListener('click', e => { if (e.target === viewer) viewer.close(); });
  let swipe = null;
  viewer.addEventListener('pointerdown', e => { swipe = { x: e.clientX, y: e.clientY }; });
  viewer.addEventListener('pointerup', e => {
    const dx = e.clientX - (swipe?.x ?? e.clientX), dy = e.clientY - (swipe?.y ?? e.clientY);
    swipe = null;
    if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) step(dx < 0 ? 1 : -1);
  });

  // =====================================================================
  // Settings, backup and PIN
  // =====================================================================

  function setSetting(key, value) {
    settings[key] = value;
    Store.setMeta('settings', { ...settings }).catch(problem);
  }

  const size = b => b < 1e6 ? `${Math.max(1, Math.round(b / 1e3))} KB` : b < 1e9 ? `${(b / 1e6).toFixed(1)} MB` : `${(b / 1e9).toFixed(2)} GB`;
  const plural = (n, one, many = one + 's') => `${n.toLocaleString(LOCALE)} ${n === 1 ? one : many}`;
  function backupAge() {
    if (!settings.lastBackup) return 'You haven’t made a backup yet.';
    const days = Math.floor((Date.now() - settings.lastBackup) / 864e5);
    return days === 0 ? 'Last backup: today.' : `Last backup: ${plural(days, 'day')} ago.`;
  }
  function showBackupLine() {
    const due = living().length >= 3 && Date.now() - settings.lastBackup > 30 * 864e5;
    byId('backup-line').replaceChildren(...due ? [backupAge() + ' ', el('button', { type: 'button', class: 'link', onclick: () => run(doBackup) }, 'Back up now')] : []);
  }

  async function showSettings() {
    byId('backup-status').textContent = `${plural(living().length, 'memory', 'memories')}. ${backupAge()}`;
    const pin = Store.hasPin;
    byId('pin-status').textContent = pin
      ? 'On. Entries, photos and drawings are encrypted, and only your PIN opens them. If you forget it, nobody can recover them.'
      : 'Off. Anyone who can use this browser can read your journal.';
    byId('pin-set').textContent = pin ? 'Change the PIN' : 'Set a PIN';
    byId('pin-off').hidden = byId('autolock-field').hidden = !pin;
    byId('lock-now').hidden = !pin;
    byId('autolock').value = settings.autolock;
    byId('set-prompts').checked = settings.prompts;
    byId('set-place').checked = settings.autoPlace;
    byId('set-lang').value = settings.lang;

    const gone = entries.filter(e => e.deleted).sort((a, b) => b.deleted - a.deleted);
    byId('deleted').replaceChildren(...gone.length ? [
      el('p', { class: 'note' }, 'Kept for 30 days, then removed for good.'),
      ...gone.map(e => el('div', { class: 'gone' },
        el('span', {}, el('b', {}, show(e, SHORT_DAY)), el('span', { class: 'line', dir: 'auto' }, firstLine(e))),
        el('button', { type: 'button', class: 'link', onclick: () => run(async () => { await setDeleted(e, 0); showSettings(); }) }, 'Put back'),
        el('button', { type: 'button', class: 'link danger', onclick: () => run(() => destroy(e)) }, 'Delete now'))),
    ] : [el('p', { class: 'note' }, 'Nothing here.')]);

    const { usage = 0 } = await navigator.storage?.estimate?.() ?? {};
    const safe = await navigator.storage?.persisted?.();
    byId('storage').textContent = `Using ${size(usage)} on this device. ` + (safe
      ? 'The browser has agreed not to clear it when space runs low.'
      : 'The browser may clear it if the device runs very low on space. Installing the app makes that less likely.');
  }
  async function destroy(e) {
    if (!await ask({ title: 'Delete this for good?', body: `The memory from ${show(e, SHORT_DAY)} and its pictures can’t be brought back.`, yes: 'Delete for good', danger: true })) return;
    await Store.deleteEntry(e);
    entries = entries.filter(x => x.id !== e.id);
    announce();
    showSettings();
  }
  const run = fn => Promise.resolve().then(fn).catch(problem);

  byId('open-settings').addEventListener('click', () => { byId('settings').showModal(); byId('settings').scrollTop = 0; run(showSettings); });
  byId('settings-close').addEventListener('click', () => byId('settings').close());
  byId('settings').addEventListener('click', e => { if (e.target === byId('settings')) byId('settings').close(); });
  byId('set-prompts').addEventListener('change', e => { setSetting('prompts', e.target.checked); typed(); });
  byId('set-place').addEventListener('change', e => setSetting('autoPlace', e.target.checked));
  byId('set-lang').addEventListener('change', e => setSetting('lang', e.target.value));
  byId('autolock').addEventListener('change', e => setSetting('autolock', +e.target.value));

  async function doBackup() {
    if (!living().length) return toast('There’s nothing to back up yet.');
    toast('Preparing your backup…', null, 60000);
    await Export.backup(living());
    setSetting('lastBackup', Date.now());
    toast('Backup downloaded. Keep it somewhere other than this device.', null, 6000);
    showBackupLine();
    if (byId('settings').open) showSettings();
  }
  byId('export-json').addEventListener('click', () => run(doBackup));
  byId('export-md').addEventListener('click', () => run(async () => {
    if (!living().length) return toast('There’s nothing to export yet.');
    toast('Preparing your Markdown files…', null, 60000);
    await Export.markdownZip(living());
    toast('Markdown downloaded as a zip.');
  }));
  byId('export-pdf').addEventListener('click', () => run(async () => {
    if (!living().length) return toast('There’s nothing to print yet.');
    byId('settings').close();
    toast('Laying out your journal…', null, 60000);
    holdLock();
    await Export.print(living());
    hideToast();
    releaseLock();
  }));
  byId('import').addEventListener('click', () => { holdLock(); byId('import-file').click(); });
  byId('import-file').addEventListener('cancel', () => releaseLock());
  byId('import-file').addEventListener('change', e => run(async () => {
    releaseLock();
    const file = e.target.files[0];
    if (!file) return;
    toast('Restoring…', null, 60000);
    try {
      const n = await track(Export.restore(file, entries));
      await loadEntries();
      announce();
      refreshFeed(false);
      showSettings();
      toast([
        `${plural(n.added, 'memory', 'memories')} added`, n.updated && `${n.updated} updated`, n.same && `${n.same} already here`,
        n.skipped && `${n.skipped} unreadable`, n.missingMedia && `${plural(n.missingMedia, 'picture')} missing from the file`,
      ].filter(Boolean).join(', ') + '.', null, 8000);
    } finally {
      e.target.value = '';
    }
  }));

  byId('erase').addEventListener('click', () => run(eraseEverything));
  async function eraseEverything() {
    if (!await ask({ title: 'Erase the whole journal?', body: 'Every memory, photo and drawing on this device will be deleted. Only a backup file can bring them back.', yes: 'Erase everything', type: 'ERASE', danger: true })) return;
    clearTimeout(draftTimer);
    await draftQueue;
    await Store.eraseAll();
    announce('erased');
    location.reload();
  }

  // ---------- PIN dialog ----------

  /** mode: 'set', 'change' or 'off' */
  function pinDialog(mode) {
    const d = byId('pin-dialog'), error = byId('pin-error');
    const old = byId('pin-old'), fresh = byId('pin-new'), again = byId('pin-again');
    for (const i of [old, fresh, again]) i.value = '';
    error.textContent = '';
    byId('pin-title').textContent = { set: 'Set a PIN', change: 'Change the PIN', off: 'Turn off the PIN' }[mode];
    byId('pin-ok').textContent = { set: 'Set the PIN', change: 'Change the PIN', off: 'Turn off the PIN' }[mode];
    byId('pin-help').textContent = mode === 'off'
      ? 'Anyone who can use this browser will be able to read your journal.'
      : 'Use 4 to 12 digits; 6 or more is much harder to guess. A forgotten PIN can’t be recovered, so make a backup first.';
    byId('pin-old-label').hidden = mode === 'set';
    byId('pin-new-label').hidden = byId('pin-again-label').hidden = mode === 'off';
    byId('pin-cancel').onclick = () => d.close();
    byId('pin-form').onsubmit = async e => {
      e.preventDefault();
      const ok = byId('pin-ok');
      if (ok.disabled) return;
      error.textContent = '';
      ok.disabled = true;
      try {
        if (mode !== 'set' && !await Store.checkPin(old.value)) { error.textContent = 'That isn’t your current PIN.'; return old.select(); }
        if (mode !== 'off') {
          if (!/^\d{4,12}$/.test(fresh.value)) { error.textContent = 'Use 4 to 12 digits.'; return fresh.select(); }
          if (fresh.value !== again.value) { error.textContent = 'The two PINs aren’t the same.'; return again.select(); }
          await Store.setPin(fresh.value);
        } else await Store.removePin();
        announce('pin');
        d.close();
        toast({ set: 'PIN set.', change: 'PIN changed.', off: 'PIN turned off.' }[mode]);
        showSettings();
      } catch (err) { problem(err); } finally { ok.disabled = false; }
    };
    d.showModal();
    (mode === 'set' ? fresh : old).focus();
  }
  byId('pin-set').addEventListener('click', () => pinDialog(Store.hasPin ? 'change' : 'set'));
  byId('pin-off').addEventListener('click', () => pinDialog('off'));

  // ---------- locking ----------

  let locked = false, locking = Promise.resolve();
  let lastSeen = Date.now(), held = 0;
  const holdLock = () => { held = Date.now() + 5 * 60000; };
  const releaseLock = () => { held = 0; lastSeen = Date.now(); };
  for (const type of ['pointerdown', 'pointermove', 'keydown', 'input', 'wheel']) {
    window.addEventListener(type, () => { if (!overdue()) lastSeen = Date.now(); }, { capture: true, passive: true });
  }
  const overdue = () => Store.hasPin && !locked && Date.now() > held && Date.now() - lastSeen > (settings.autolock || 5) * 60000;

  setInterval(() => { if (overdue()) lock(); }, 5000);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      if (Store.isOpen) saveDraft();
      if (Store.hasPin && settings.autolock === 0 && Date.now() > held) lock();
    } else if (overdue()) lock();
    else if (!locked && Store.isOpen) { showWhen(); if (newDay()) refreshFeed(); }
  });
  window.addEventListener('pagehide', () => { if (Store.isOpen && draftTimer) saveDraft(); });

  let shownDay = dayKey(now());
  const newDay = () => { const d = dayKey(now()), changed = d !== shownDay; shownDay = d; return changed; };

  function lock() {
    if (locked || !Store.hasPin) return locking;
    locked = true;
    byId('app').hidden = true;
    stopDictation();
    hideToast();
    Draw.finish();                              // keeps an unfinished drawing in the draft
    for (const d of document.querySelectorAll('dialog[open]')) d.close();
    askPin();
    locking = (async () => {
      await settled(adders);
      await settled(busy);
      await saveDraft();
      Store.lock();
      entries = results = [];
      words.clear();
      for (const p of pictures.values()) p.then(URL.revokeObjectURL, () => {});
      pictures.clear();
      find = { q: '', tag: '', from: '', to: '' };
      for (const id of ['q', 'from', 'to']) byId(id).value = '';
      for (const id of ['feed', 'on-this-day', 'glance', 'tag-filter', 'deleted', 'places', 'all-tags', 'print']) byId(id).replaceChildren();
      byId('viewer-img').removeAttribute('src');
      showPage({});
    })().catch(problem);
    return locking;
  }
  byId('lock-now').addEventListener('click', () => { lock(); announce('lock'); });

  function askPin() {
    byId('lock').hidden = false;
    byId('lock-error').textContent = '';
    byId('lock-pin').value = '';
    byId('lock-pin').focus();
  }
  byId('lock-form').addEventListener('submit', async e => {
    e.preventDefault();
    const go = byId('lock-go'), box = byId('lock-pin'), error = byId('lock-error');
    if (go.disabled) return;
    go.disabled = true;
    try {
      await locking;
      // After 5 wrong tries, wait 30 seconds, then a minute, two, four… up to an hour.
      const tries = await Store.getMeta('tries', { n: 0, until: 0 });
      const wait = Math.ceil((tries.until - Date.now()) / 1000);
      if (wait > 0) { error.textContent = `Too many tries. Wait ${wait < 90 ? plural(wait, 'second') : plural(Math.ceil(wait / 60), 'minute')}.`; return; }
      error.textContent = '';
      if (!await Store.unlock(box.value)) {
        const n = tries.n + 1;
        await Store.setMeta('tries', { n, until: n < 5 ? 0 : Date.now() + Math.min(3600, 30 * 2 ** (n - 5)) * 1000 });
        error.textContent = 'That PIN isn’t right.';
        box.select();
        return;
      }
      if (tries.n) await Store.setMeta('tries', { n: 0, until: 0 });
      box.value = '';
      await enter();
    } catch (err) { error.textContent = `Couldn’t unlock: ${err.message}`; console.error(err); } finally { go.disabled = false; }
  });
  byId('lock-forgot').addEventListener('click', async () => {
    if (await ask({
      title: 'Forgot your PIN?',
      body: 'The PIN can’t be reset, because your memories are encrypted with it. You can erase the journal on this device, start again and restore a backup file if you have one.',
      yes: 'Erase and start again', no: 'Try again', danger: true,
    })) eraseEverything().catch(problem);
  });

  // =====================================================================
  // Starting up
  // =====================================================================

  // Other tabs of the journal: refresh when they save, lock when they lock, start again when the PIN changes.
  const channel = 'BroadcastChannel' in window ? new BroadcastChannel('journal') : null;
  const announce = (what = 'changed') => channel?.postMessage(what);
  channel?.addEventListener('message', async ({ data }) => {
    if (data === 'erased') return location.reload();
    if (data === 'lock') return lock();
    if (data === 'pin') {
      Draw.finish();
      await settled(adders);
      await settled(busy);
      if (Store.isOpen) await saveDraft();
      return location.reload();
    }
    if (locked || !Store.isOpen) return;
    await loadEntries().catch(problem);
    refreshFeed();
  });

  /** Returns how many entries couldn't be decrypted. */
  async function loadEntries() {
    const { list, unreadable } = await Store.entries();
    entries = sorted(list);
    words.clear();
    if (unreadable) toast(`${plural(unreadable, 'memory', 'memories')} couldn’t be read. Restoring a backup may bring them back.`, null, 10000);
    return unreadable;
  }

  /** Show the journal: the page to write on first, then the memories. */
  async function enter() {
    Object.assign(settings, await Store.getMeta('settings', {}));
    settings.lang ||= [...byId('set-lang').options].find(o => o.value === navigator.language)?.value ?? 'en-US';
    showPage(await Store.getDraft('edit') ?? await Store.getDraft('new') ?? {});
    locked = false;
    lastSeen = Date.now();
    byId('lock').hidden = true;
    byId('app').hidden = false;
    byId('lock-now').hidden = !Store.hasPin;
    setView('write');
    editor.focus();
    getSelection().selectAllChildren(editor);
    getSelection().collapseToEnd();

    const unreadable = await loadEntries();
    for (const e of entries.filter(e => e.deleted && Date.now() - e.deleted > KEEP_DELETED)) {
      await Store.deleteEntry(e);
      entries = entries.filter(x => x !== e);
    }
    refreshFeed(false);

    if (unreadable) return;     // we can't tell which pictures those entries use, so leave everything alone
    const drafts = await Promise.all([Store.getDraft('new'), Store.getDraft('edit')]);
    await Store.sweepMedia([...entries, page, ...drafts.filter(Boolean)].flatMap(x => x.media.map(m => m.id)));
  }

  function stopWith(title, message) {
    document.body.replaceChildren(el('main', { id: 'halt' }, el('h1', {}, title), el('p', {}, message)));
  }

  let installer = null;
  window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); installer = e; byId('install-section').hidden = false; });
  window.addEventListener('appinstalled', () => { byId('install-section').hidden = true; });
  byId('install').addEventListener('click', () => installer?.prompt());

  (async () => {
    if (location.protocol === 'file:') {
      return stopWith('Open Journal with its launcher', 'Double-click “Start Journal” in this folder instead of this file. Opened directly, a browser can’t install the app or keep its memories in one dependable place.');
    }
    if (!window.isSecureContext || !crypto.subtle || !window.indexedDB) {
      return stopWith('Journal can’t run here', 'It encrypts what you write, and browsers only allow that on an https:// address or on localhost. Open it from one of those in an up-to-date browser.');
    }
    try {
      await Store.open();
      if (Store.isOpen) await enter();
      else { locked = true; askPin(); }
    } catch (e) {
      console.error(e);
      return stopWith('Journal couldn’t open', `The browser refused access to its storage (${e.message}). Private windows and very full devices can cause this.`);
    }
    navigator.serviceWorker?.register('sw.js').catch(e => console.warn('Offline use is off:', e));
  })();
}
