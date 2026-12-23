'use strict';
// Runs before the page paints, so a saved light theme never flashes dark first.
// Theme, palette and background are only looks; they live in localStorage on this browser.
(() => {
  const d = document.documentElement;
  try {
    const t = localStorage.getItem('ks-theme'), p = localStorage.getItem('ks-palette'), b = localStorage.getItem('ks-bg'), tone = localStorage.getItem('ks-bg-tone');
    if (t === 'light' || t === 'dark') d.dataset.theme = t;
    if (['mono', 'ocean', 'sage', 'stamp'].includes(p)) d.dataset.palette = p;
    // any well-formed id: a Pro background is not known yet, and backdrop.js falls back if it never arrives
    if (b && /^[a-z][a-z0-9-]{0,79}$/.test(b)) d.dataset.bg = b;
    // an upload's average colour holds its place until the picture is read
    if (b === 'custom' && /^#[0-9a-f]{6}$/.test(tone)) d.style.setProperty('--bg-tone', tone);
  } catch { /* storage blocked: keep the defaults */ }
})();
