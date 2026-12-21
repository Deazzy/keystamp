'use strict';
// Runs before the page paints, so a saved light theme never flashes dark first.
// Theme and palette are only looks; they live in localStorage on this browser.
(() => {
  const d = document.documentElement;
  try {
    const t = localStorage.getItem('ks-theme'), p = localStorage.getItem('ks-palette');
    if (t === 'light' || t === 'dark') d.dataset.theme = t;
    if (['mono', 'ocean', 'sage', 'stamp'].includes(p)) d.dataset.palette = p;
  } catch { /* storage blocked: keep the defaults */ }
})();
