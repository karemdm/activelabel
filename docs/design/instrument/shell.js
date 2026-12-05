/* Mockup shell: tema, ícones, sidebar e top bar. Sem dependências. */
(function () {
  var root = document.documentElement;
  var q = new URLSearchParams(location.search).get("theme");
  var saved = null; try { saved = localStorage.getItem("al-theme"); } catch (e) {}
  var theme = q || saved || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
  root.setAttribute("data-theme", theme);

  var P = {
    logo: '<path d="M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3"/><path d="m8.5 12 2.5 2.5 4.5-5"/>',
    grid: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
    folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
    queue: '<path d="M4 6h16M4 12h10M4 18h7"/><path d="m17 15 3 3-3 3"/>',
    cube: '<path d="m12 3 8 4.5v9L12 21l-8-4.5v-9z"/><path d="m4 7.5 8 4.5 8-4.5M12 12v9"/>',
    plug: '<path d="M9 2v6M15 2v6M6 8h12v3a6 6 0 0 1-12 0zM12 17v5"/>',
    gear: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
    book: '<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20V3H6.5A2.5 2.5 0 0 0 4 5.5z"/><path d="M4 19.5A2.5 2.5 0 0 0 6.5 22H20v-5"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
    sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
    moon: '<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/>',
    menu: '<path d="M4 6h16M4 12h16M4 18h16"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
    chev: '<path d="m9 6 6 6-6 6"/>',
    panel: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/>',
    down: '<path d="m6 9 6 6 6-6"/>',
    sort: '<path d="m8 9 4-4 4 4M16 15l-4 4-4-4"/>',
    arrowUp: '<path d="M12 19V5M6 11l6-6 6 6"/>',
    arrowR: '<path d="M5 12h14M13 6l6 6-6 6"/>',
    image: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="2"/><path d="m21 16-5-5-9 9"/>',
    tag: '<path d="M20.6 13.4 13.4 20.6a2 2 0 0 1-2.8 0L3 13V3h10l7.6 7.6a2 2 0 0 1 0 2.8z"/><circle cx="7.5" cy="7.5" r="1.5"/>',
    sparkle: '<path d="M12 3v4M12 17v4M3 12h4M17 12h4M6.3 6.3l2.5 2.5M15.2 15.2l2.5 2.5M6.3 17.7l2.5-2.5M15.2 8.8l2.5-2.5"/>',
    split: '<path d="M6 3v6a6 6 0 0 0 6 6h0a6 6 0 0 1 6 6M18 3v6a6 6 0 0 1-6 6"/>',
    chart: '<path d="M3 3v18h18"/><path d="m7 15 4-5 3 3 5-7"/>',
    play: '<path d="M7 4v16l13-8z"/>',
    filter: '<path d="M3 5h18l-7 9v5l-4 2v-7z"/>',
    more: '<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>',
    eye: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
    layers: '<path d="m12 2 10 5-10 5L2 7z"/><path d="m2 17 10 5 10-5M2 12l10 5 10-5"/>',
    copy: '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/>',
    alert: '<path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4M12 17h.01"/>',
    blur: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5" stroke-dasharray="2 2"/>',
    contrast: '<circle cx="12" cy="12" r="9"/><path d="M12 3v18a9 9 0 0 0 0-18z" fill="currentColor"/>',
    map: '<circle cx="6" cy="7" r="1.5"/><circle cx="10" cy="15" r="1.5"/><circle cx="17" cy="9" r="1.5"/><circle cx="16" cy="17" r="1.5"/><circle cx="13" cy="5" r="1.5"/>',
    upload: '<path d="M12 16V4M6 10l6-6 6 6M4 20h16"/>',
    download: '<path d="M12 4v12M6 10l6 6 6-6M4 20h16"/>',
    compare: '<path d="M8 3v18M16 3v18M3 8h5M16 16h5"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    x: '<path d="M6 6l12 12M18 6 6 18"/>',
    sliders: '<path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0"/><circle cx="16" cy="6" r="2"/><circle cx="10" cy="12" r="2"/><circle cx="18" cy="18" r="2"/>',
    zoom: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5M8 11h6M11 8v6"/>'
  };
  function icon(n, cls) { return '<svg class="i ' + (cls || "") + '" viewBox="0 0 24 24" aria-hidden="true">' + (P[n] || "") + "</svg>"; }
  window.ALicon = icon;

  function render() {
    document.querySelectorAll("i[data-i]").forEach(function (el) {
      var t = document.createElement("span"); t.innerHTML = icon(el.dataset.i, el.className);
      el.replaceWith(t.firstChild);
    });

    var b = document.body, active = b.dataset.nav || "", step = b.dataset.step;
    var steps = [
      ["Imagens", "gallery.html", "done", "1.284"], ["Anotações", "project.html", "done", "92%"],
      ["Curadoria", "curation.html", "done", "37"], ["Divisão dos dados", "project.html", "done", "v3"],
      ["Treinamento", "training.html", "run", "1"], ["Modelos", "project.html", "", "4"]
    ];
    var proj = "";
    if (b.dataset.project) {
      proj = '<div class="nav-label">Projeto</div><div class="proj"><i></i>' + b.dataset.project + '</div>' +
        '<a href="project.html"' + (step === "0" ? ' aria-current="page"' : "") + ">" + icon("grid") + "Visão geral</a>" +
        '<div class="nav-label" style="padding-top:10px">Dados</div>';
      steps.forEach(function (s, i) {
        if (i === 3) proj += '<div class="nav-label" style="padding-top:10px">Modelo</div>';
        var dot = s[2] === "done" ? '<span class="step-dot done">' + icon("check") + "</span>"
          : '<span class="step-dot ' + s[2] + '">' + (i + 1) + "</span>";
        proj += '<a class="step" href="' + s[1] + '"' + (String(i + 1) === step ? ' aria-current="page"' : "") + ">" + dot + s[0] +
          (s[2] === "run" ? '<span class="pulse" title="Em execução"></span>' : '<span class="count">' + s[3] + "</span>") + "</a>";
      });
    }
    var nav = function (id, href, ic, label, extra) {
      return '<a href="' + href + '"' + (active === id ? ' aria-current="page"' : "") + ">" + icon(ic) + label + (extra || "") + "</a>";
    };
    var side = document.createElement("aside");
    side.className = "sidebar"; side.setAttribute("aria-label", "Navegação principal");
    side.innerHTML =
      '<a class="brand" href="index.html"><span class="brand-mark"><svg viewBox="0 0 24 24">' + P.logo + "</svg></span>ActiveLabel</a>" +
      '<div class="ws"><span class="av">LV</span><div>Laboratório de Visão<small>Workspace local</small></div>' + icon("sort") + "</div>" +
      '<nav class="nav">' +
      nav("projects", "projects.html", "folder", "Projetos", '<span class="count">7</span>') +
      nav("queue", "#", "queue", "Fila de jobs", '<span class="pulse" title="1 job em execução"></span>') +
      nav("models", "#", "cube", "Modelos públicos") +
      proj + "</nav>" +
      '<nav class="nav side-foot">' + nav("comp", "#", "plug", "Componentes") + nav("settings", "#", "gear", "Configurações") +
      nav("docs", "#", "book", "Documentação") +
      '<button class="collapse-btn" data-collapse aria-label="Recolher menu" aria-expanded="true">' + icon("panel") + "<span>Recolher menu</span></button></nav>";
    side.querySelectorAll(".nav a").forEach(function (a) { a.title = a.textContent.trim(); });
    var collapsed = /collapsed=1/.test(location.search);
    try { if (localStorage.getItem("al-side") === "collapsed") collapsed = true; } catch (e) {}
    function setCollapsed(on) {
      b.classList.toggle("side-collapsed", on);
      var cb = side.querySelector("[data-collapse]");
      cb.setAttribute("aria-expanded", String(!on)); cb.setAttribute("aria-label", on ? "Expandir menu" : "Recolher menu");
      cb.querySelector("span").textContent = on ? "Expandir menu" : "Recolher menu";
      try { localStorage.setItem("al-side", on ? "collapsed" : "open"); } catch (e) {}
    }
    setCollapsed(collapsed);
    side.querySelector("[data-collapse]").addEventListener("click", function () { setCollapsed(!b.classList.contains("side-collapsed")); });

    var crumbs = (b.dataset.crumbs || "").split("|").filter(Boolean);
    var links = { "Projetos": "projects.html", "Inspeção de fábrica — linha 3": "project.html" };
    var cr = crumbs.map(function (c, i) {
      return i === crumbs.length - 1 ? '<span aria-current="page">' + c + "</span>" : '<a href="' + (links[c] || "#") + '">' + c + '</a><span class="sep">/</span>';
    }).join("");
    var top = document.createElement("header");
    top.className = "topbar";
    top.innerHTML =
      '<button class="btn ghost icon menu-btn" aria-label="Abrir menu" data-menu>' + icon("menu") + "</button>" +
      '<nav class="crumbs" aria-label="Breadcrumb">' + cr + "</nav>" +
      '<div class="top-actions"><label class="search">' + icon("search") + '<input placeholder="Buscar projetos, imagens, runs" aria-label="Buscar"><kbd>Ctrl K</kbd></label>' +
      '<div class="seg hide-s" role="group" aria-label="Idioma"><button aria-pressed="true">PT</button><button aria-pressed="false">EN</button></div>' +
      '<button class="btn icon" data-theme-toggle aria-label="Alternar tema claro/escuro"></button></div>';

    var main = document.querySelector("main");
    var app = document.createElement("div"); app.className = "app";
    var col = document.createElement("div"); col.className = "main";
    main.parentNode.insertBefore(app, main);
    col.appendChild(top); col.appendChild(main); app.appendChild(side); app.appendChild(col);

    if (/layout=top/.test(location.search)) {
      b.classList.add("layout-top");
      var gnav = document.createElement("nav"); gnav.className = "gnav"; gnav.setAttribute("aria-label", "Navegação principal");
      gnav.innerHTML = '<a class="brand" href="index.html"><span class="brand-mark"><svg viewBox="0 0 24 24">' + P.logo + "</svg></span>ActiveLabel</a>" +
        nav("projects", "projects.html", "folder", "Projetos") + nav("queue", "#", "queue", "Fila de jobs", '<span class="pulse"></span>') +
        nav("models", "#", "cube", "Modelos públicos") + nav("comp", "#", "plug", "Componentes") + nav("settings", "#", "gear", "Configurações");
      top.insertBefore(gnav, top.firstChild);
      top.querySelector(".crumbs").remove();
      side.remove(); app.style.gridTemplateColumns = "minmax(0,1fr)";
      if (b.dataset.project) {
        var bar = document.createElement("nav"); bar.className = "stepbar"; bar.setAttribute("aria-label", "Passos do projeto");
        var h = '<div class="sb-proj"><i></i>' + b.dataset.project + "</div>" +
          '<a href="project.html"' + (step === "0" ? ' aria-current="page"' : "") + ">" + icon("grid") + "Visão geral</a>";
        steps.forEach(function (s, i) {
          var dot = s[2] === "done" ? '<span class="step-dot done">' + icon("check") + "</span>" : '<span class="step-dot ' + s[2] + '">' + (i + 1) + "</span>";
          h += '<span class="sb-sep"></span><a href="' + s[1] + '"' + (String(i + 1) === step ? ' aria-current="page"' : "") + ">" + dot + s[0] +
            (s[2] === "run" ? '<span class="pulse"></span>' : '<span class="count">' + s[3] + "</span>") + "</a>";
        });
        bar.innerHTML = h; col.insertBefore(bar, main);
      }
      document.querySelectorAll('a[href$=".html"]').forEach(function (a) { a.href = a.getAttribute("href") + "?layout=top"; });
    }

    var tbtn = top.querySelector("[data-theme-toggle]");
    function sync() { tbtn.innerHTML = icon(root.dataset.theme === "dark" ? "sun" : "moon"); }
    sync();
    tbtn.addEventListener("click", function () {
      root.dataset.theme = root.dataset.theme === "dark" ? "light" : "dark";
      try { localStorage.setItem("al-theme", root.dataset.theme); } catch (e) {}
      sync();
    });
    top.querySelector("[data-menu]").addEventListener("click", function () { b.classList.toggle("nav-open"); });
    document.addEventListener("click", function (e) {
      if (b.classList.contains("nav-open") && !side.contains(e.target) && !e.target.closest("[data-menu]")) b.classList.remove("nav-open");
      var t = e.target.closest("[aria-pressed]");
      if (t && t.parentElement.matches(".seg, .chips-single")) {
        t.parentElement.querySelectorAll("[aria-pressed]").forEach(function (x) { x.setAttribute("aria-pressed", x === t); });
      }
      var tab = e.target.closest(".tabs [role=tab]");
      if (tab) tab.parentElement.querySelectorAll("[role=tab]").forEach(function (x) { x.setAttribute("aria-selected", x === tab); });
    });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", render); else render();
})();
