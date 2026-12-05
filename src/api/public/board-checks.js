// Setup > Checks (docs/SDD-first-users.md §3.2): the setup checks from
// GET /setup/checks, the same list `bun run doctor` prints, grouped by
// state (Missing, Warning, OK), each with what was found and the
// commands that fix it, and a Run again button that asks for a fresh
// pass. Pure renderers (HTML strings, every value escaped) that bun test
// imports through the module.exports guard at the bottom, and the glue
// board.html calls when the page opens.

var CHECK_GROUPS = [
  { state: "missing", label: "Missing" },
  { state: "warning", label: "Warning" },
  { state: "ok", label: "OK" },
];

function ckEsc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
    return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
  });
}

// One check: its label, state, what was found, what it's for and its fix.
function checkRowHtml(c) {
  var fix = c.state !== "ok" && c.fix && c.fix.length
    ? '<ol class="ck-fix">' + c.fix.map(function (f) { return '<li><code>' + ckEsc(f) + "</code></li>"; }).join("") + "</ol>"
    : "";
  var needs = c.state !== "ok" && c.needs ? '<p class="ck-needs muted">Needed for: ' + ckEsc(c.needs) + "</p>" : "";
  return (
    '<div class="ck-row ck-' + ckEsc(c.state) + '" data-check-id="' + ckEsc(c.id) + '" data-state="' + ckEsc(c.state) + '">' +
    '<div class="ck-head"><span class="ck-state">' + ckEsc(stateLabel(c.state)) + '</span> <strong class="ck-label">' + ckEsc(c.label) + '</strong> <span class="mono muted">' + ckEsc(c.id) + "</span></div>" +
    '<p class="ck-detail">' + ckEsc(c.detail) + "</p>" +
    needs +
    fix +
    "</div>"
  );
}

function stateLabel(state) {
  for (var i = 0; i < CHECK_GROUPS.length; i++) if (CHECK_GROUPS[i].state === state) return CHECK_GROUPS[i].label;
  return String(state);
}

// Every group that has a check, Missing first.
function checksHtml(checks) {
  var list = Array.isArray(checks) ? checks : [];
  return CHECK_GROUPS.map(function (g) {
    var rows = list.filter(function (c) { return c && c.state === g.state; });
    if (!rows.length) return "";
    return (
      '<section class="panel-flush section-gap" data-check-group="' + g.state + '">' +
      '<div class="panel-head"><h2>' + g.label + " (" + rows.length + ")</h2></div>" +
      '<div class="ck-rows">' + rows.map(checkRowHtml).join("") + "</div>" +
      "</section>"
    );
  }).join("");
}

// The line above the list.
function checksSummary(checks) {
  var list = Array.isArray(checks) ? checks : [];
  var count = function (s) { return list.filter(function (c) { return c && c.state === s; }).length; };
  var missing = count("missing");
  var warning = count("warning");
  if (!missing && !warning) return "Every check is OK.";
  var parts = [];
  if (missing) parts.push(missing + " missing");
  if (warning) parts.push(warning + (warning === 1 ? " warning" : " warnings"));
  return parts.join(", ") + (missing ? ": Wissel can't do its job until the missing ones are fixed." : ".");
}

var checksLoading = null;

function loadChecksPage(doc) {
  var out = doc.getElementById("checksList");
  var err = doc.getElementById("checksError");
  var at = doc.getElementById("checksAt");
  var btn = doc.getElementById("checksRunAgain");
  if (!out) return Promise.resolve();
  if (checksLoading) return checksLoading;
  err.textContent = "";
  if (btn) btn.disabled = true;
  at.textContent = "Checking…";
  checksLoading = fetch("/setup/checks").then(function (r) {
    return r.json().catch(function () { return {}; }).then(function (data) {
      if (r.status !== 200) throw new Error((data && data.error) || "HTTP " + r.status);
      return data;
    });
  }).then(function (checks) {
    out.innerHTML = checksHtml(checks);
    doc.getElementById("checksSummary").textContent = checksSummary(checks);
    at.textContent = "Checked at " + new Date().toLocaleTimeString();
    at.dataset.checkedAt = String(Date.now());
  }).catch(function (e) {
    out.innerHTML = "";
    at.textContent = "";
    err.textContent = "Checks unavailable: " + e.message;
  }).then(function () {
    checksLoading = null;
    if (btn) btn.disabled = false;
  });
  return checksLoading;
}

function initChecksPage(doc) {
  var btn = doc.getElementById("checksRunAgain");
  if (!btn || btn.dataset.ready) return;
  btn.dataset.ready = "1";
  btn.addEventListener("click", function () { loadChecksPage(doc); });
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { CHECK_GROUPS: CHECK_GROUPS, ckEsc: ckEsc, checkRowHtml: checkRowHtml, checksHtml: checksHtml, checksSummary: checksSummary, initChecksPage: initChecksPage, loadChecksPage: loadChecksPage };
}
