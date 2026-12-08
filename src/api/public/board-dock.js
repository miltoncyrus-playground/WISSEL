// The coordinator window docked beside the board (docs/SDD-coordinator.md
// §4.14). The window itself is the app's (/app#/coordinator), shown in a
// side panel in embed mode (no rail, tab bar or live panel), so there is
// one window, not two. board.html calls initCoordinatorDock() once; the
// pure helpers below are what bun test imports (the module.exports guard
// at the bottom).

var DOCK_STORAGE_KEY = "wissel-coordinator-dock";

// The app URL the dock shows: the workstream list, or one window.
function dockSrc(workstreamId) {
  return "/app?embed=1#/coordinator" + (workstreamId ? "/" + encodeURIComponent(workstreamId) : "");
}

// One project's coordinator pane (docs/SDD-project-coordinator.md §4.1).
function projectDockSrc(projectId) {
  return "/app?embed=1#/project/" + encodeURIComponent(projectId) + "/coordinator";
}

// The remembered state: { open, workstreamId, projectId }. Storage can be
// missing or throw (a private window); then the dock starts closed.
function readDockState(storage) {
  try {
    var raw = storage && storage.getItem(DOCK_STORAGE_KEY);
    var v = raw ? JSON.parse(raw) : null;
    if (!v || typeof v !== "object") return { open: false };
    return {
      open: v.open === true,
      workstreamId: typeof v.workstreamId === "string" && v.workstreamId ? v.workstreamId : undefined,
      projectId: typeof v.projectId === "string" && v.projectId ? v.projectId : undefined,
    };
  } catch (e) {
    return { open: false };
  }
}

function writeDockState(storage, state) {
  try {
    if (storage) storage.setItem(DOCK_STORAGE_KEY, JSON.stringify({ open: !!state.open, workstreamId: state.workstreamId || undefined, projectId: state.projectId || undefined }));
  } catch (e) {}
}

// The project a hash inside the app names (#/project/<id>/coordinator).
function projectOfHash(hash) {
  var m = /^#\/project\/([^/?#]+)\/coordinator$/.exec(String(hash || ""));
  if (!m) return undefined;
  try {
    return decodeURIComponent(m[1]);
  } catch (e) {
    return undefined;
  }
}

// A project row's Coordinator dot (§4.1), from GET /projects/:id/coordinator
// ({ workstreamId?, row? }): ● live, ○ off, ◐ starting or paused at the cap.
// `today` is the UTC day (YYYY-MM-DD); a session the cap stopped today is
// paused. The same states as the app's pane (app/src/coordinator.ts).
function coordinatorDot(info, today) {
  var row = info && info.row;
  var state = row && row.state;
  if (state === "stopped" && row.capDay === today) return { dot: "paused", glyph: "◐", word: "paused at the spend cap" };
  if (state === "live" || state === "idle") return { dot: "live", glyph: "●", word: "live" };
  if (state === "starting") return { dot: "starting", glyph: "◐", word: "starting" };
  return { dot: "stopped", glyph: "○", word: "off" };
}

// The workstream a hash inside the app names (#/coordinator/<id>), so the
// dock reopens on the window last looked at.
function workstreamOfHash(hash) {
  var m = /^#\/coordinator\/([^/?#]+)$/.exec(String(hash || ""));
  if (!m) return undefined;
  try {
    return decodeURIComponent(m[1]);
  } catch (e) {
    return undefined;
  }
}

function initCoordinatorDock(doc, win) {
  var btn = doc.getElementById("dockBtn");
  var dock = doc.getElementById("coordinatorDock");
  var frame = doc.getElementById("dockFrame");
  var close = doc.getElementById("dockClose");
  if (!btn || !dock || !frame || !close) return;
  var storage;
  try {
    storage = win.localStorage;
  } catch (e) {
    storage = undefined;
  }
  var state = readDockState(storage);

  function remember() {
    // Follow the window the person opened inside the dock: a workstream's
    // window, or a project's coordinator pane.
    try {
      var hash = frame.contentWindow && frame.contentWindow.location.hash;
      var ws = workstreamOfHash(hash);
      var project = projectOfHash(hash);
      if (ws) {
        state.workstreamId = ws;
        state.projectId = undefined;
      } else if (project) {
        state.projectId = project;
      }
    } catch (e) {}
    writeDockState(storage, state);
  }

  function setOpen(open) {
    state.open = open;
    dock.hidden = !open;
    btn.setAttribute("aria-expanded", open ? "true" : "false");
    doc.body.classList.toggle("dock-open", open);
    // Loaded on first open only, so a closed dock costs nothing.
    if (open && !frame.getAttribute("src")) frame.setAttribute("src", state.projectId ? projectDockSrc(state.projectId) : dockSrc(state.workstreamId));
    remember();
  }

  // A project row's Coordinator button: the dock, open on that project's
  // pane (which opens the coordinator).
  win.openProjectCoordinator = function (projectId) {
    state.projectId = projectId;
    frame.setAttribute("src", projectDockSrc(projectId));
    state.open = true;
    dock.hidden = false;
    btn.setAttribute("aria-expanded", "true");
    doc.body.classList.add("dock-open");
    // Not remember(): the frame still has the page it is leaving.
    writeDockState(storage, state);
  };

  btn.addEventListener("click", function () {
    setOpen(dock.hidden);
  });
  close.addEventListener("click", function () {
    setOpen(false);
    btn.focus();
  });
  doc.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && !dock.hidden && dock.contains(doc.activeElement)) {
      setOpen(false);
      btn.focus();
    }
  });
  frame.addEventListener("load", function () {
    try {
      frame.contentWindow.addEventListener("hashchange", remember);
    } catch (e) {}
    remember();
  });
  if (state.open) setOpen(true);
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { DOCK_STORAGE_KEY: DOCK_STORAGE_KEY, dockSrc: dockSrc, readDockState: readDockState, writeDockState: writeDockState, workstreamOfHash: workstreamOfHash, projectDockSrc: projectDockSrc, projectOfHash: projectOfHash, coordinatorDot: coordinatorDot, initCoordinatorDock: initCoordinatorDock };
}
