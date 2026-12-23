// Classic blocking script, loaded in <head>: applies the saved theme before first paint
// so the page doesn't flash the default look. Mirrors applyPreferences() and PREFS_KEY in
// src/lib/preferences.ts (web/test checks the key stays in sync).
(function () {
  var p = {};
  try {
    p = JSON.parse(localStorage.getItem("babysmash-preferences") || "{}") || {};
  } catch (e) {}
  var dark =
    p.mode === "dark" ||
    (p.mode !== "light" && matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.dataset.theme = p.theme || "default";
  document.documentElement.dataset.mode = dark ? "dark" : "light";
})();
