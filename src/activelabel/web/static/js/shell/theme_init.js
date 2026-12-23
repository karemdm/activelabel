// @ts-check
/* Applies the saved theme and the collapsed sidebar before the first paint, so a dark choice does not flash white.
 * A classic script on purpose (base.html and annotate.html load it in <head>, before the page is drawn); the theme
 * button is shell/theme.js. A file and not an inline script: the Content-Security-Policy runs scripts of the server
 * only (#2102). */
(function () {
  try {
    /* the keys of an earlier version (vl-) are read once: the value moves to the al- key */
    ['theme', 'sidebar', 'projects-sort', 'projects-view'].forEach(function (name) {
      var old = localStorage.getItem('vl-' + name);
      if (old === null) return;
      if (localStorage.getItem('al-' + name) === null) { localStorage.setItem('al-' + name, old); }
      localStorage.removeItem('vl-' + name);
    });
    var q = new URLSearchParams(location.search).get('theme');
    if (q === 'light' || q === 'dark') { localStorage.setItem('al-theme', q); }
    var saved = localStorage.getItem('al-theme');
    if (saved === 'light' || saved === 'dark') { document.documentElement.dataset.theme = saved; }
    if (localStorage.getItem('al-sidebar') === 'collapsed') { document.documentElement.classList.add('side-collapsed'); }
  } catch (e) { /* storage blocked: follow the system theme */ }
})();
