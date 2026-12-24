'use strict';
/*
 * Storage: IndexedDB on this device, always encrypted with a random data key (AES-GCM).
 *
 * Without a PIN the data key sits next to the data, so nothing is really protected.
 * With a PIN the data key is itself encrypted by a key derived from the PIN, so entries
 * and photos can't be read without it. Turning the PIN on or off only rewrites the key,
 * never the entries.
 */
const Store = (() => {
  const DB_NAME = 'journal';
  const STORES = ['meta', 'entries', 'media', 'drafts'];
  const PIN_ROUNDS = 600000;

  const utf8 = new TextEncoder();
  const text = new TextDecoder();
  let db = null;
  let dataKey = null;     // CryptoKey, only in memory while unlocked
  let keyRecord = null;   // what is saved on disk about that key

  const result = r => new Promise((ok, fail) => {
    r.onsuccess = () => ok(r.result);
    r.onerror = () => fail(r.error);
  });
  const finished = tx => new Promise((ok, fail) => {
    tx.oncomplete = () => ok();
    tx.onerror = () => fail(tx.error);
    tx.onabort = () => fail(tx.error || new DOMException('Not saved', 'AbortError'));
  });
  const random = n => crypto.getRandomValues(new Uint8Array(n));
  const newId = () => Date.now().toString(36) + '-' + [...random(8)].map(b => b.toString(16).padStart(2, '0')).join('');

  // ---------- opening ----------

  async function open() {
    const r = indexedDB.open(DB_NAME, 1);
    r.onupgradeneeded = () => STORES.forEach(s => r.result.createObjectStore(s, { keyPath: 'id' }));
    db = await result(r);
    db.onversionchange = () => db.close();
    keyRecord = await get('meta', 'key');
    if (!keyRecord) await createKey();
    else if (keyRecord.raw) dataKey = await importKey(keyRecord.raw);
  }

  const get = (store, id) => result(db.transaction(store).objectStore(store).get(id));
  const getAll = store => result(db.transaction(store).objectStore(store).getAll());
  const getKeys = store => result(db.transaction(store).objectStore(store).getAllKeys());

  /** Run several writes as one all-or-nothing transaction. */
  async function write(changes) {
    if (!changes.length) return;
    const tx = db.transaction([...new Set(changes.map(c => c.store))], 'readwrite', { durability: 'strict' });
    const end = finished(tx);
    for (const c of changes) {
      if (c.put) tx.objectStore(c.store).put(c.put);
      else tx.objectStore(c.store).delete(c.del);
    }
    await end;
  }

  // ---------- keys and PIN ----------

  const importKey = raw => crypto.subtle.importKey('raw', raw, 'AES-GCM', true, ['encrypt', 'decrypt']);

  async function createKey() {
    const raw = random(32).buffer;
    dataKey = await importKey(raw);
    keyRecord = { id: 'key', raw };
    await write([{ store: 'meta', put: keyRecord }]);
  }

  async function keyFromPin(pin, salt, rounds) {
    const base = await crypto.subtle.importKey('raw', utf8.encode(pin), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: rounds }, base,
      { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  }

  /** Returns the data key if the PIN is right, or null. */
  async function tryPin(pin) {
    const k = keyRecord;
    const pinKey = await keyFromPin(pin, k.salt, k.rounds);
    try {
      return await importKey(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: k.iv }, pinKey, k.wrapped));
    } catch {
      return null;
    }
  }

  async function setPin(pin) {
    const salt = random(16), iv = random(12);
    const pinKey = await keyFromPin(pin, salt, PIN_ROUNDS);
    const raw = await crypto.subtle.exportKey('raw', dataKey);
    const wrapped = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, pinKey, raw);
    const record = { id: 'key', salt, iv, wrapped, rounds: PIN_ROUNDS };
    await write([{ store: 'meta', put: record }]);
    keyRecord = record;
  }

  async function removePin() {
    const record = { id: 'key', raw: await crypto.subtle.exportKey('raw', dataKey) };
    await write([{ store: 'meta', put: record }]);
    keyRecord = record;
  }

  async function unlock(pin) {
    // Re-read first: another tab may have changed the PIN.
    keyRecord = await get('meta', 'key');
    if (keyRecord.raw) { dataKey = await importKey(keyRecord.raw); return true; }
    const key = await tryPin(pin);
    if (key) dataKey = key;
    return !!key;
  }

  // ---------- encryption of records ----------

  // Each record is tied to its store and id, so records can't be swapped around on disk.
  const tag = (store, id) => utf8.encode(store + '/' + id);

  async function seal(store, id, bytes, extra) {
    const iv = random(12);
    const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: tag(store, id) }, dataKey, bytes);
    return { id, iv, data, ...extra };
  }
  const unseal = (store, rec) =>
    crypto.subtle.decrypt({ name: 'AES-GCM', iv: rec.iv, additionalData: tag(store, rec.id) }, dataKey, rec.data);

  const sealJSON = (store, id, value) => seal(store, id, utf8.encode(JSON.stringify(value)));
  const unsealJSON = async (store, rec) => JSON.parse(text.decode(await unseal(store, rec)));

  // ---------- entries, drafts, media ----------

  async function entries() {
    let unreadable = 0;
    const list = await Promise.all((await getAll('entries')).map(rec =>
      unsealJSON('entries', rec).catch(() => { unreadable++; return null; })));
    return { list: list.filter(Boolean), unreadable };
  }

  /** Save an entry, drop its draft and delete media it no longer uses, all in one go. */
  async function saveEntry(entry, { draft, dropMedia = [] } = {}) {
    const changes = [{ store: 'entries', put: await sealJSON('entries', entry.id, entry) }];
    if (draft) changes.push({ store: 'drafts', del: draft });
    for (const id of dropMedia) changes.push(...mediaDeletes(id));
    await write(changes);
  }

  const mediaDeletes = id => ['', '-t', '-ink'].map(s => ({ store: 'media', del: id + s }));
  const deleteMedia = ids => write(ids.flatMap(mediaDeletes));
  const deleteEntry = entry => write([{ store: 'entries', del: entry.id }, ...entry.media.flatMap(m => mediaDeletes(m.id))]);

  /** items: [{id, blob}] */
  async function putMedia(items) {
    const recs = await Promise.all(items.map(async ({ id, blob }) =>
      seal('media', id, await blob.arrayBuffer(), { type: blob.type })));
    await write(recs.map(put => ({ store: 'media', put })));
  }
  async function getMedia(id) {
    const rec = await get('media', id);
    return rec ? new Blob([await unseal('media', rec)], { type: rec.type }) : null;
  }

  async function getDraft(key) {
    const rec = await get('drafts', key);
    return rec ? unsealJSON('drafts', rec).catch(() => null) : null;
  }
  const putDraft = async (key, value) => write([{ store: 'drafts', put: await sealJSON('drafts', key, value) }]);
  const dropDraft = key => write([{ store: 'drafts', del: key }]);

  /** Delete media nothing refers to. Skips anything under a day old, which may belong to an unsaved draft. */
  async function sweepMedia(usedIds) {
    const used = new Set(usedIds), cutoff = Date.now() - 864e5;
    const stray = (await getKeys('media')).filter(key => {
      const id = key.replace(/-(t|ink)$/, '');
      return !used.has(id) && parseInt(id, 36) < cutoff;
    });
    await write(stray.map(del => ({ store: 'media', del })));
  }

  // ---------- settings ----------

  const getMeta = async (id, fallback) => (await get('meta', id))?.value ?? fallback;
  const setMeta = (id, value) => write([{ store: 'meta', put: { id, value } }]);

  async function eraseAll() {
    const tx = db.transaction(STORES, 'readwrite');
    const end = finished(tx);
    STORES.forEach(s => tx.objectStore(s).clear());
    await end;
    await createKey();
  }

  return {
    open, newId, entries, saveEntry, deleteEntry, putMedia, getMedia, deleteMedia, sweepMedia,
    getDraft, putDraft, dropDraft, getMeta, setMeta, setPin, removePin, unlock, eraseAll,
    checkPin: async pin => !!(await tryPin(pin)),
    lock() { dataKey = null; },
    get hasPin() { return !!keyRecord && !keyRecord.raw; },
    get isOpen() { return !!dataKey; },
  };
})();
