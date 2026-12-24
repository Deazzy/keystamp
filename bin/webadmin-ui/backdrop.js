'use strict';
// The picture behind the panel: a built-in one, your own upload, or one the Pro add-on registers.
// Uploads are kept in this browser's IndexedDB. Nothing in this file talks to the server.
(() => {
  const root = document.documentElement, host = document.getElementById('backdrop');
  const BUILT_IN = new Set(['engraving', 'stitched']);
  const LIMIT = { image: 15 * 1_048_576, video: 150 * 1_048_576 }, MAX_SIDE = 2560;
  const calm = matchMedia('(prefers-reduced-motion: reduce)');
  const extra = new Map(); // backgrounds the Pro add-on registered
  let choice = root.dataset.bg, own = null, ownRead = false, allowVideo = false, proOff = false, pageReady = false, paused = false;
  try { paused = localStorage.getItem('ks-bg-paused') === '1'; } catch { /* storage blocked */ }
  let drawn = 'engraving', layer = null, stop = null, unwatch = null, onchange = () => {};

  // code is the name of the message app.js shows: bg.errType, bg.errFull and so on
  const problem = (code) => Object.assign(new Error('background: ' + code), { code });
  const remember = (k, v) => { try { localStorage.setItem(k, v); } catch { /* storage blocked: lasts until reload */ } };

  // ---- storage: one record, { still, video? } ----
  function files(mode, run) {
    return new Promise((resolve, reject) => {
      const refuse = (e) => reject(problem(e && e.name === 'QuotaExceededError' ? 'errFull' : 'errBlocked'));
      let rq; try { rq = indexedDB.open('keystamp-backdrop', 1); } catch (e) { return refuse(e); }
      rq.onupgradeneeded = () => rq.result.createObjectStore('files');
      rq.onerror = () => refuse(rq.error);
      rq.onsuccess = () => {
        const db = rq.result;
        try {
          const tx = db.transaction('files', mode), r = run(tx.objectStore('files'));
          tx.oncomplete = () => { db.close(); resolve(r.result); };
          tx.onabort = () => { db.close(); refuse(tx.error); };
        } catch (e) { db.close(); refuse(e); }
      };
    });
  }
  function hold(rec) {
    const old = own;
    own = rec && { stillUrl: URL.createObjectURL(rec.still), videoUrl: rec.video ? URL.createObjectURL(rec.video) : null };
    ownRead = true;
    changed();
    if (old) { URL.revokeObjectURL(old.stillUrl); if (old.videoUrl) URL.revokeObjectURL(old.videoUrl); }
  }

  // ---- uploads ----
  // The file's own first bytes, never its name. SVG and everything else unknown is refused.
  async function kindOf(file) {
    const s = String.fromCharCode(...new Uint8Array(await file.slice(0, 64).arrayBuffer()));
    if (/^(\u00ff\u00d8\u00ff|\u0089PNG\r\n|GIF8|RIFF[^]{4}WEBP)/.test(s)) return 'image';
    if (s.startsWith('\u001a\u0045\u00df\u00a3')) return 'video/webm';
    if (s.slice(4, 8) !== 'ftyp') return null;
    if (/avi[fs]/.test(s)) return 'image';
    return /^(he|mif|msf|qt|M4A)/.test(s.slice(8)) ? null : 'video/mp4';
  }
  // Redrawn at a sensible size, which also drops what a photo file carries along (place, camera).
  async function redraw(src, w, h) {
    const k = Math.min(1, MAX_SIDE / Math.max(w, h)), c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w * k)); c.height = Math.max(1, Math.round(h * k));
    c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
    const as = (type) => new Promise((r) => { c.toBlob(r, type, 0.86); });
    let still = await as('image/webp');
    if (still && still.type !== 'image/webp') still = await as('image/jpeg'); // Safari cannot write WebP
    if (!still) throw problem('errUnreadable');
    const one = document.createElement('canvas'); one.width = one.height = 1;
    const g = one.getContext('2d'); g.drawImage(c, 0, 0, 1, 1);
    const tone = '#' + [...g.getImageData(0, 0, 1, 1).data].slice(0, 3).map((n) => n.toString(16).padStart(2, '0')).join('');
    return { still, tone };
  }
  async function stillOfImage(file) {
    const bmp = await createImageBitmap(file);
    try { return await redraw(bmp, bmp.width, bmp.height); } finally { bmp.close(); }
  }
  async function stillOfVideo(file) {
    const v = document.createElement('video'), url = URL.createObjectURL(file);
    v.muted = v.playsInline = true; v.preload = 'auto';
    try {
      await new Promise((resolve, reject) => { v.onloadeddata = resolve; v.onerror = reject; setTimeout(reject, 20_000); v.src = url; });
      // films often open on black, so the still comes from a moment later
      await new Promise((resolve) => { v.onseeked = resolve; setTimeout(resolve, 3000); v.currentTime = Math.min(1, (v.duration || 0) / 2); });
      return await redraw(v, v.videoWidth, v.videoHeight);
    } finally { v.removeAttribute('src'); v.load(); URL.revokeObjectURL(url); }
  }
  let saves = 0;
  async function save(file) {
    const before = choice;
    const kind = await kindOf(file).catch(() => { throw problem('errUnreadable'); });
    if (!kind) throw problem('errType');
    const video = kind !== 'image';
    if (video && !(allowVideo && !proOff)) throw problem('errVideo');
    if (file.size > (video ? LIMIT.video : LIMIT.image)) throw problem(video ? 'errVideoSize' : 'errSize');
    const mine = ++saves;
    const { still, tone } = await (video ? stillOfVideo(file) : stillOfImage(file)).catch(() => { throw problem('errUnreadable'); });
    if (mine !== saves) return false; // a newer upload took over while this one was being read
    const rec = video ? { still, video: file.slice(0, file.size, kind) } : { still };
    await files('readwrite', (s) => s.put(rec, 'own'));
    remember('ks-bg-tone', tone); root.style.setProperty('--bg-tone', tone);
    if (choice === before) { choice = 'custom'; remember('ks-bg', choice); } // another tile picked meanwhile stays
    hold(rec);
    return true;
  }
  async function remove() {
    await files('readwrite', (s) => s.delete('own'));
    if (choice === 'custom') { choice = 'engraving'; remember('ks-bg', choice); }
    hold(null);
  }

  // ---- glass: only as solid as this picture needs ----
  // Looks at a tiny copy of what is showing. The brightest spot decides for the dark theme, the darkest for the
  // light one; a moving picture is looked at again and again and only ever makes the glass more solid.
  // ROOM is how much of the picture may show through and still leave text at 4.5:1 (out of 255).
  const ROOM = { dark: 34, light: 27 };
  function watchGlass(el) {
    const c = document.createElement('canvas'); c.width = 48; c.height = 27;
    const g = c.getContext('2d', { willReadFrequently: true });
    if (g) g.imageSmoothingQuality = 'high'; // a true average, also of a picture made of thin lines
    let low = 255, high = 0, timer = 0, misses = 0;
    const look = () => {
      const src = el.querySelector('video') || el.querySelector('canvas, img');
      let seen = false;
      if (g && src && !document.hidden && (src.videoWidth || src.naturalWidth || src.width)) {
        try {
          g.clearRect(0, 0, 48, 27); g.drawImage(src, 0, 0, 48, 27);
          const d = g.getImageData(0, 0, 48, 27).data;
          for (let i = 0; i < d.length; i += 4) {
            if (d[i + 3] < 255) continue;
            const v = 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
            low = Math.min(low, v); high = Math.max(high, v, 0.3 * Math.max(d[i], d[i + 1], d[i + 2])); seen = true; // a pure red is darker than it looks behind light text
          }
        } catch { /* not readable yet: stay solid */ }
      }
      if (seen) for (const [theme, range] of [['dark', high], ['light', 255 - low]]) root.style.setProperty('--solid-' + theme, (Math.max(0.4, 1 - ROOM[theme] / Math.max(1, range)) * 100).toFixed(1) + '%');
      if (document.hidden || !src || src.tagName !== 'IMG' || !src.complete) timer = setTimeout(look, seen || document.hidden || ++misses > 20 ? 2000 : 150); // quick only while the first picture loads
    };
    look();
    return () => { clearTimeout(timer); root.style.removeProperty('--solid-dark'); root.style.removeProperty('--solid-light'); };
  }

  // ---- drawing ----
  function showing() {
    if (BUILT_IN.has(choice)) return choice;
    if (choice === 'custom') return own || !ownRead ? choice : 'engraving';
    // a Pro background: wait for its script, then fall back if it is missing or locked
    return !proOff && (extra.has(choice) || !pageReady) ? choice : 'engraving';
  }
  function changed() { draw(); onchange(); }
  function draw() {
    const id = showing(), def = extra.get(id), reduced = calm.matches || paused;
    const moving = id === 'custom' && own && own.videoUrl && allowVideo && !proOff && !reduced;
    const now = def ? id + reduced : id === 'custom' && own ? own.stillUrl + moving : id;
    if (now === drawn) return;
    drawn = now;
    if (stop) { try { stop(); } catch (e) { console.error(e); } stop = null; }
    if (unwatch) { unwatch(); unwatch = null; }
    if (layer) { layer.remove(); layer = null; }
    root.dataset.bg = id;
    if (!def && !(id === 'custom' && own)) return;
    layer = document.createElement('div'); layer.className = 'bg-layer';
    host.append(layer);
    if (def) {
      try { stop = def.mount(layer, { reduced }); } catch (e) { console.error(e); extra.delete(id); return draw(); }
      unwatch = watchGlass(layer);
      return;
    }
    const img = document.createElement('img'); img.alt = ''; img.src = own.stillUrl;
    layer.append(img);
    unwatch = watchGlass(layer);
    if (!moving) return;
    const v = document.createElement('video');
    v.muted = v.loop = v.playsInline = true; v.src = own.videoUrl;
    const run = () => { if (document.hidden) v.pause(); else v.play().catch(() => { /* autoplay refused: the still shows */ }); };
    layer.append(v); run();
    document.addEventListener('visibilitychange', run);
    stop = () => { document.removeEventListener('visibilitychange', run); v.pause(); v.removeAttribute('src'); v.load(); };
  }

  window.KSBackdrop = {
    save, remove,
    set(id) { if (!BUILT_IN.has(id) && id !== 'custom' && !extra.has(id)) return; choice = id; remember('ks-bg', id); changed(); },
    add(def) {
      if (!def || !/^[a-z][a-z0-9-]{0,79}$/.test(def.id) || BUILT_IN.has(def.id) || def.id === 'custom' || typeof def.mount !== 'function') throw new TypeError('addBackground needs { id, name, thumb, mount }');
      extra.set(def.id, def); changed();
    },
    setPro(ok) { if (proOff !== !ok) { proOff = !ok; changed(); } },
    get allowVideo() { return allowVideo && !proOff; },
    set allowVideo(on) { allowVideo = on === true; changed(); },
    get paused() { return paused; },
    set paused(on) { paused = on === true; remember('ks-bg-paused', paused ? '1' : '0'); changed(); },
    get current() { return showing(); },
    get own() { return own; },
    get extra() { return proOff ? [] : [...extra.values()]; },
    set onchange(fn) { onchange = fn; },
  };
  calm.addEventListener('change', draw);
  document.addEventListener('DOMContentLoaded', () => { pageReady = true; draw(); });
  files('readonly', (s) => s.get('own')).then((rec) => { if (!ownRead) hold(rec || null); }, () => { if (!ownRead) hold(null); });
  draw();
})();
