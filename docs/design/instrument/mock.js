/* Gera "fotos" abstratas e caixas de anotação determinísticas para os mockups. */
(function () {
  function rng(seed) { var s = seed * 9301 + 49297; return function () { s = (s * 9301 + 49297) % 233280; return s / 233280; }; }
  var palettes = [
    ["#9fb4c7", "#cfd8df", "#6f7d68", "#55604f"], ["#c9b79c", "#e8dcc6", "#8a7a62", "#5e5444"],
    ["#7f93a8", "#b8c4cf", "#4f5b66", "#363f48"], ["#a9b8a0", "#d9e0cf", "#6b7a5e", "#4a5641"],
    ["#b7a8b8", "#e0d6df", "#7a6c7a", "#4f4552"], ["#8ea7a2", "#c9d8d4", "#566e69", "#3c4f4b"],
    ["#c4c0b6", "#ecebe6", "#9a958a", "#6b675e"], ["#5d6b7a", "#8d9aa8", "#2f3842", "#1f262d"]
  ];
  window.ALscene = function (seed) {
    var r = rng(seed), p = palettes[seed % palettes.length], h = 35 + r() * 25;
    return "radial-gradient(ellipse at " + (20 + r() * 60) + "% " + (h - 10) + "%, rgba(255,255,255,.35), transparent 45%)," +
      "radial-gradient(ellipse at " + (r() * 100) + "% 100%, " + p[3] + " 0 18%, transparent 40%)," +
      "linear-gradient(180deg, " + p[1] + " 0%, " + p[0] + " " + h + "%, " + p[2] + " " + (h + 0.5) + "%, " + p[3] + " 100%)";
  };
  window.ALclasses = [
    ["pessoa", "var(--series-1)"], ["capacete", "var(--series-2)"], ["colete", "var(--series-3)"],
    ["empilhadeira", "var(--series-4)"], ["palete", "var(--series-5)"], ["caixa", "var(--series-6)"],
    ["luva", "var(--series-7)"], ["cone", "var(--series-8)"]
  ];
  window.ALboxes = function (seed, n, labels) {
    var r = rng(seed + 7), out = "";
    for (var i = 0; i < n; i++) {
      var c = ALclasses[Math.floor(r() * (i === 0 ? 2 : 8))], w = 10 + r() * 30, hh = 12 + r() * 40;
      var x = r() * (96 - w), y = 8 + r() * (88 - hh);
      out += '<span class="box" style="--c:' + c[1] + ";left:" + x.toFixed(1) + "%;top:" + y.toFixed(1) + "%;width:" + w.toFixed(1) +
        "%;height:" + hh.toFixed(1) + '%">' + (labels && i < 2 ? "<b>" + c[0] + "</b>" : "") + "</span>";
    }
    return out;
  };
  window.ALthumb = function (seed, n, labels) {
    return '<div class="ph-img" style="background:' + ALscene(seed) + '"></div>' + (n ? ALboxes(seed, n, labels) : "");
  };
})();
