// xterm.js and its fit addon, from the app's own dependencies
// (app/package.json), never a CDN (docs/SDD-coordinator-tmux.md §4.7). The
// Terminal tab imports this module lazily, so it loads only when a
// terminal opens and the window's other tabs (and the app tests, which
// render without a DOM) never pull it in.
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";

export { FitAddon, Terminal };
