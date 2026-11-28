// Setup > Settings, below the theme (docs/SDD-settings-tab.md §4.5, card 6).
// Pure renderers (HTML strings, every value escaped) that bun test imports
// through the module.exports guard at the bottom, a small change flow
// (propose, then Confirm or Cancel) with no DOM in it, and the glue
// board.html calls when the page opens.
//
// One panel per group: each setting's label, help, control (a switch, a
// number or text), its default and a source chip ("default", "changed by
// <who> on <date>" or "set by WISSEL_X at start", which is read-only).
// Changing a control asks the server first; the server's confirm message
// shows inline with Confirm and Cancel, and only Confirm sends
// confirm: true. A last panel lists the start-up-only variables (§2.2).

var SETTING_GROUPS = [
  { id: "running", label: "Running work" },
  { id: "jobs", label: "Background jobs" },
  { id: "coordinator", label: "Coordinator" },
  { id: "audio", label: "Audio and voice" },
];

var ST_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function stEsc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
    return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
  });
}

// "28 Nov" from an ISO time, in UTC; the raw text if it doesn't parse.
function shortDate(iso) {
  var d = new Date(iso);
  if (isNaN(d.getTime())) return String(iso || "");
  return d.getUTCDate() + " " + ST_MONTHS[d.getUTCMonth()];
}

// A value in plain words, as the confirm message words it.
function valueText(v) {
  if (v === null || v === undefined || v === "") return "empty";
  if (typeof v === "boolean") return v ? "on" : "off";
  return String(v);
}

// The source chip's words.
function sourceText(s, handleOf) {
  if (s.source === "env") return "set by " + s.env + " at start";
  if (s.source === "settings") {
    var who = handleOf ? handleOf(s.updatedBy) : s.updatedBy;
    return "changed by " + (who || "someone") + " on " + shortDate(s.updatedAt);
  }
  return "default";
}

function sourceChipHtml(s, handleOf) {
  return '<span class="st-chip st-src-' + stEsc(s.source) + '" data-source="' + stEsc(s.source) + '"' +
    (s.readOnly ? ' title="Remove ' + stEsc(s.env) + ' from the start-up environment to change it here"' : "") + ">" +
    stEsc(sourceText(s, handleOf)) + (s.readOnly ? " · read-only" : "") + "</span>";
}

// The control for one setting, disabled when its env var holds it.
function controlHtml(s) {
  var id = "st-" + s.key;
  var dis = s.readOnly ? " disabled" : "";
  var common = ' id="' + stEsc(id) + '" data-setting="' + stEsc(s.key) + '" aria-describedby="' + stEsc(id) + '-help"' + dis;
  if (s.control === "switch") {
    return '<input type="checkbox" role="switch" class="st-switch"' + common + (s.value === true ? " checked" : "") + ">";
  }
  var v = s.value === null || s.value === undefined ? "" : s.value;
  if (s.control === "number") {
    return '<input type="number" class="st-input"' + common + ' value="' + stEsc(v) + '" placeholder="empty">';
  }
  return '<input type="text" class="st-input"' + common + ' value="' + stEsc(v) + '" placeholder="empty">';
}

function settingRowHtml(s, handleOf) {
  var id = "st-" + s.key;
  var reset = s.source === "settings"
    ? ' <button type="button" class="link-btn" data-reset="' + stEsc(s.key) + '" aria-label="Use the default for ' + stEsc(s.label) + '">Use default</button>'
    : "";
  return '<div class="st-row' + (s.readOnly ? " st-locked" : "") + '" data-setting-row="' + stEsc(s.key) + '">' +
    '<div class="st-text"><label for="' + stEsc(id) + '">' + stEsc(s.label) + "</label>" +
    '<p class="st-help muted" id="' + stEsc(id) + '-help">' + stEsc(s.help) + "</p>" +
    '<p class="st-meta">Default: <span class="mono">' + stEsc(valueText(s.default)) + "</span> " + sourceChipHtml(s, handleOf) + reset + "</p></div>" +
    '<div class="st-control">' + controlHtml(s) + "</div>" +
    '<div class="st-confirm" data-confirm-for="' + stEsc(s.key) + '" hidden></div>' +
    '<p class="st-error" data-error-for="' + stEsc(s.key) + '" role="alert"></p></div>';
}

// One panel per group, in the groups' order; a group with no settings is left out.
function settingsPanelsHtml(settings, handleOf) {
  return SETTING_GROUPS.map(function (g) {
    var rows = (settings || []).filter(function (s) { return s.group === g.id; });
    if (rows.length === 0) return "";
    return '<section class="panel-flush section-gap st-group" data-group="' + stEsc(g.id) + '"><div class="panel-head"><h2>' + stEsc(g.label) + "</h2></div>" +
      '<div class="st-rows">' + rows.map(function (s) { return settingRowHtml(s, handleOf); }).join("") + "</div></section>";
  }).join("");
}

// The server's confirm message with Confirm and Cancel.
function confirmBoxHtml(key, message) {
  return '<p class="st-confirm-msg">' + stEsc(message) + "</p>" +
    '<button type="button" data-confirm="' + stEsc(key) + '">Confirm</button> ' +
    '<button type="button" data-cancel="' + stEsc(key) + '">Cancel</button>';
}

function startupValueText(v) {
  if (v.secret) return v.set ? "set (not shown)" : "not set";
  return v.set ? (v.value === "" ? "set, empty" : v.value) : "not set";
}

// The last panel: §2.2, read-only, each with its value at start and why.
function startupPanelHtml(list) {
  var rows = (list || []).map(function (v) {
    return '<tr data-startup="' + stEsc(v.env) + '"><td>' + stEsc(v.label) + '<br><span class="mono muted">' + stEsc(v.env) + "</span></td>" +
      '<td class="mono">' + stEsc(startupValueText(v)) + "</td><td>" + stEsc(v.why) + "</td></tr>";
  }).join("");
  return '<section class="panel-flush section-gap st-group" data-group="startup"><div class="panel-head"><h2>Set at start-up</h2></div>' +
    '<p class="muted st-startup-lede">Read once when the board starts. Change them in its environment and restart.</p>' +
    '<table class="st-table"><thead><tr><th>Variable</th><th>Value at start</th><th>Why it can\'t move</th></tr></thead><tbody>' + rows + "</tbody></table></section>";
}

// A control's value as the API takes it: a boolean, a number or null
// (empty), or text.
function controlValue(control, el) {
  if (control === "switch") return !!el.checked;
  var raw = String(el.value == null ? "" : el.value).trim();
  if (control === "number") return raw === "" ? null : Number(raw);
  return raw;
}

// The change flow, with no DOM: `api(method, path, body)` resolves to
// { status, data }. propose() asks without confirm and resolves to
// { state: "confirm", message } (or "done" / "error"); confirm() sends
// the same call with confirm: true; cancel() sends nothing.
function createSettingsFlow(api) {
  var pending = null;
  function call(p, confirm) {
    var body = p.method === "POST" ? { value: p.value } : {};
    if (confirm) body.confirm = true;
    return api(p.method, "/settings/" + encodeURIComponent(p.key), body);
  }
  function outcome(r) {
    if (r.status === 409 && r.data && r.data.confirmRequired) return { state: "confirm", message: r.data.message };
    if (r.status >= 200 && r.status < 300) return { state: "done", setting: r.data.setting };
    return { state: "error", error: (r.data && r.data.error) || "HTTP " + r.status };
  }
  return {
    pending: function () { return pending; },
    propose: function (key, value) {
      pending = { key: key, method: "POST", value: value };
      var p = pending;
      return call(p, false).then(function (r) { var o = outcome(r); if (o.state !== "confirm") pending = null; return o; });
    },
    proposeReset: function (key) {
      pending = { key: key, method: "DELETE" };
      var p = pending;
      return call(p, false).then(function (r) { var o = outcome(r); if (o.state !== "confirm") pending = null; return o; });
    },
    confirm: function () {
      var p = pending;
      if (!p) return Promise.resolve({ state: "error", error: "nothing to confirm" });
      return call(p, true).then(function (r) { pending = null; return outcome(r); });
    },
    cancel: function () { pending = null; },
  };
}

// ---- glue ----

function settingsApi(method, path, body) {
  return fetch(path, { method: method, headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined }).then(function (r) {
    return r.json().catch(function () { return {}; }).then(function (data) { return { status: r.status, data: data }; });
  });
}

var settingsFlow = null;
var settingsHandles = {};
var settingsByKey = {};

function settingsHandleOf(id) {
  return settingsHandles[id] || id;
}

function loadSettingsPage(doc) {
  var out = doc.getElementById("settingsGroups");
  var err = doc.getElementById("settingsError");
  if (!out) return Promise.resolve();
  err.textContent = "";
  // Handles for "changed by"; a board without members (or a caller who
  // can't read them) shows the principal id instead.
  var handles = settingsApi("GET", "/members").then(function (r) {
    if (r.status === 200 && Array.isArray(r.data)) r.data.forEach(function (m) { settingsHandles[m.id] = m.handle; });
  }, function () {});
  return handles.then(function () { return settingsApi("GET", "/settings"); }).then(function (r) {
    if (r.status !== 200) throw new Error((r.data && r.data.error) || "HTTP " + r.status);
    settingsByKey = {};
    (r.data.settings || []).forEach(function (s) { settingsByKey[s.key] = s; });
    out.innerHTML = settingsPanelsHtml(r.data.settings, settingsHandleOf) + startupPanelHtml(r.data.startupOnly);
  }).catch(function (e) {
    out.innerHTML = "";
    err.textContent = "Settings unavailable: " + e.message;
  });
}

// Puts one setting's row back as the server has it.
function redrawSettingRow(doc, s) {
  settingsByKey[s.key] = s;
  var row = doc.querySelector('[data-setting-row="' + s.key + '"]');
  if (!row) return;
  var tmp = doc.createElement("div");
  tmp.innerHTML = settingRowHtml(s, settingsHandleOf);
  row.replaceWith(tmp.firstChild);
}

function initSettingsPage(doc) {
  var out = doc.getElementById("settingsGroups");
  if (!out || out.dataset.ready) return;
  out.dataset.ready = "1";
  settingsFlow = createSettingsFlow(settingsApi);
  var box = function (key) { return out.querySelector('[data-confirm-for="' + key + '"]'); };
  var errFor = function (key) { return out.querySelector('[data-error-for="' + key + '"]'); };
  var lockOthers = function (key, on) {
    out.querySelectorAll("[data-setting]").forEach(function (el) {
      var s = settingsByKey[el.dataset.setting];
      if (el.dataset.setting !== key) el.disabled = on || (s && s.readOnly);
    });
  };
  var shown = function (key, o) {
    if (o.state === "confirm") {
      var b = box(key);
      b.innerHTML = confirmBoxHtml(key, o.message);
      b.hidden = false;
      lockOthers(key, true);
      b.querySelector("[data-confirm]").focus();
    } else if (o.state === "done") {
      lockOthers(key, false);
      redrawSettingRow(doc, o.setting);
    } else {
      lockOthers(key, false);
      if (settingsByKey[key]) redrawSettingRow(doc, settingsByKey[key]);
      errFor(key).textContent = o.error;
    }
  };
  out.addEventListener("change", function (ev) {
    var el = ev.target;
    if (!el.dataset || !el.dataset.setting) return;
    var s = settingsByKey[el.dataset.setting];
    if (!s || s.readOnly) return;
    errFor(s.key).textContent = "";
    settingsFlow.propose(s.key, controlValue(s.control, el)).then(function (o) { shown(s.key, o); });
  });
  out.addEventListener("click", function (ev) {
    var t = ev.target;
    if (!(t instanceof HTMLElement)) return;
    if (t.dataset.confirm) {
      var key = t.dataset.confirm;
      t.disabled = true;
      settingsFlow.confirm().then(function (o) { shown(key, o); });
    } else if (t.dataset.cancel) {
      settingsFlow.cancel();
      lockOthers(t.dataset.cancel, false);
      if (settingsByKey[t.dataset.cancel]) redrawSettingRow(doc, settingsByKey[t.dataset.cancel]);
    } else if (t.dataset.reset) {
      var rk = t.dataset.reset;
      errFor(rk).textContent = "";
      settingsFlow.proposeReset(rk).then(function (o) { shown(rk, o); });
    }
  });
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { SETTING_GROUPS: SETTING_GROUPS, stEsc: stEsc, shortDate: shortDate, valueText: valueText, sourceText: sourceText, sourceChipHtml: sourceChipHtml, controlHtml: controlHtml, settingRowHtml: settingRowHtml, settingsPanelsHtml: settingsPanelsHtml, confirmBoxHtml: confirmBoxHtml, startupPanelHtml: startupPanelHtml, controlValue: controlValue, createSettingsFlow: createSettingsFlow, initSettingsPage: initSettingsPage, loadSettingsPage: loadSettingsPage };
}
