#!/bin/sh
# Installs Wissel (docs/SDD-first-users.md §3.3). POSIX sh, for Ubuntu,
# Debian, Fedora and macOS.
#
# From a checkout:
#   sh scripts/install.sh [--dir D] [--service] [--no-service]
# Or, with nothing checked out yet (clones to ~/wissel, or --dir, first):
#   curl -fsSL https://raw.githubusercontent.com/miltoncyrus-playground/WISSEL/main/scripts/install.sh | sh
#   curl -fsSL .../install.sh | sh -s -- --service
#
# Steps:
#   1. If bun is missing, print the bun.sh install line and stop.
#   2. bun run setup (installs the packages, builds both front ends).
#   3. bun run doctor: show the list, and go on even when lines are Missing.
#   4. --service: install and start a user service (a systemd user unit
#      on Linux, a launchd agent on macOS). Otherwise print how to start
#      the board by hand and how to install the service later.
#   5. Print the board URL.
#
# It never uses sudo: what needs root comes out as the doctor's fix lines,
# for you to run.
#
# Everything sits in functions and runs from the last line, so a download
# cut short by the network runs nothing.

REPO_URL="https://github.com/miltoncyrus-playground/WISSEL.git"
LAUNCHD_LABEL="dev.wissel.board"

say() {
  printf '%s\n' "$*"
}

step() {
  printf '\n==> %s\n' "$*"
}

die() {
  printf 'install.sh: %s\n' "$*" >&2
  exit 1
}

usage() {
  cat <<'EOF'
Usage: sh scripts/install.sh [--dir D] [--service] [--no-service]

  --dir D        the Wissel folder: used if it is a checkout, cloned into
                 if it doesn't exist (default: this checkout, or ~/wissel
                 when run through curl | sh)
  --service      install and start a user service that restarts Wissel
                 (systemd on Linux, launchd on macOS)
  --no-service   don't install a service (the default); print how to
                 start the board by hand instead
EOF
}

# True when $1 is a Wissel checkout.
is_checkout() {
  [ -f "$1/package.json" ] && [ -f "$1/scripts/install.sh" ] &&
    grep -q '"name": "wissel"' "$1/package.json"
}

# Escapes $1 for the right-hand side of a sed s|...|...| command.
sed_escape() {
  printf '%s' "$1" | sed -e 's/[\\|&]/\\&/g'
}

# Escapes $1 for XML text (the launchd plist).
xml_escape() {
  printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'
}

# Escapes $1 for a systemd unit value: % starts a specifier there.
systemd_escape() {
  printf '%s' "$1" | sed -e 's/%/%%/g'
}

# render TEMPLATE OUT DIR BUN PATH HOME: fills in the __WISSEL_DIR__,
# __BUN__, __PATH__ and __HOME__ placeholders (values already escaped for
# the target format).
render() {
  sed -e "s|__WISSEL_DIR__|$(sed_escape "$3")|g" \
    -e "s|__BUN__|$(sed_escape "$4")|g" \
    -e "s|__PATH__|$(sed_escape "$5")|g" \
    -e "s|__HOME__|$(sed_escape "$6")|g" \
    "$1" >"$2"
}

board_url() {
  printf 'http://127.0.0.1:%s/' "${WISSEL_PORT:-8787}"
}

print_by_hand() {
  dir=$1
  say "To start the board by hand:"
  say "  cd \"$dir\" && bun run serve:supervised"
  say "(serve:supervised starts it again when it asks to restart; plain"
  say 'bun run serve works too.)'
  say ""
  say "To install it as a user service later, which starts it at login and"
  say "restarts it:"
  say "  sh \"$dir/scripts/install.sh\" --service"
}

install_systemd() {
  dir=$1
  bun_bin=$2
  unit_dir="$HOME/.config/systemd/user"
  unit="$unit_dir/wissel.service"
  mkdir -p "$unit_dir" || die "could not create $unit_dir"
  render "$dir/ops/systemd/wissel.service" "$unit" \
    "$(systemd_escape "$dir")" "$(systemd_escape "$bun_bin")" \
    "$(systemd_escape "$PATH")" "$(systemd_escape "$HOME")" ||
    die "could not write $unit"
  say "Wrote $unit"
  if ! command -v systemctl >/dev/null 2>&1; then
    say "systemctl isn't on PATH, so the service wasn't started. Start the"
    say "board by hand instead:"
    say "  cd \"$dir\" && bun run serve:supervised"
    return 1
  fi
  if systemctl --user daemon-reload && systemctl --user enable wissel.service &&
    systemctl --user restart wissel.service; then
    say "Started the wissel user service."
    say "  Status: systemctl --user status wissel"
    say "  Logs:   journalctl --user -u wissel -f"
    say "  Stop:   systemctl --user disable --now wissel"
    say "To keep it running while you're logged out:"
    # shellcheck disable=SC2016 # printed for the user to run, not expanded
    say '  loginctl enable-linger "$USER"'
    return 0
  fi
  say "systemctl --user couldn't start the service (is there a user"
  say "session bus?). The unit is in place; once you're logged in to a"
  say "normal session, run:"
  say "  systemctl --user daemon-reload && systemctl --user enable --now wissel"
  return 1
}

install_launchd() {
  dir=$1
  bun_bin=$2
  agents="$HOME/Library/LaunchAgents"
  plist="$agents/$LAUNCHD_LABEL.plist"
  mkdir -p "$agents" "$HOME/Library/Logs" || die "could not create $agents"
  render "$dir/ops/launchd/$LAUNCHD_LABEL.plist" "$plist" \
    "$(xml_escape "$dir")" "$(xml_escape "$bun_bin")" \
    "$(xml_escape "$PATH")" "$(xml_escape "$HOME")" ||
    die "could not write $plist"
  say "Wrote $plist"
  domain="gui/$(id -u)"
  # A previous install: unload it first so the new file takes effect.
  launchctl bootout "$domain/$LAUNCHD_LABEL" >/dev/null 2>&1 || true
  if launchctl bootstrap "$domain" "$plist"; then
    say "Started the $LAUNCHD_LABEL launchd agent."
    say "  Logs: $HOME/Library/Logs/wissel-board.log"
    say "  Stop: launchctl bootout $domain/$LAUNCHD_LABEL"
    return 0
  fi
  say "launchctl couldn't load the agent. The file is in place; try:"
  say "  launchctl bootstrap $domain \"$plist\""
  return 1
}

main() {
  dir=""
  service=0
  while [ $# -gt 0 ]; do
    case $1 in
      --dir)
        [ $# -ge 2 ] || die "--dir needs a folder"
        dir=$2
        shift 2
        ;;
      --dir=*)
        dir=${1#--dir=}
        shift
        ;;
      --service)
        service=1
        shift
        ;;
      --no-service)
        service=0
        shift
        ;;
      -h | --help)
        usage
        exit 0
        ;;
      *)
        usage >&2
        die "unknown option: $1"
        ;;
    esac
  done

  # The bun installer puts bun in ~/.bun/bin; a shell opened before it ran
  # doesn't have that on PATH yet.
  if ! command -v bun >/dev/null 2>&1 && [ -x "$HOME/.bun/bin/bun" ]; then
    PATH="$HOME/.bun/bin:$PATH"
    export PATH
  fi

  # 1. Bun.
  if ! command -v bun >/dev/null 2>&1; then
    say "Wissel needs Bun 1.3 or newer, and bun isn't on PATH. Install it with:"
    say ""
    say "  curl -fsSL https://bun.sh/install | bash"
    say ""
    say "then open a new terminal and run this installer again."
    exit 1
  fi
  bun_bin=$(command -v bun)

  # Where Wissel lives: --dir, else this checkout, else ~/wissel.
  if [ -z "$dir" ]; then
    # Run from a file ($0 is its path), not piped ($0 is the shell).
    here=""
    if [ -f "$0" ]; then
      here=$(cd "$(dirname "$0")/.." 2>/dev/null && pwd) || here=""
    fi
    if [ -n "$here" ] && is_checkout "$here"; then
      dir=$here
    else
      dir="$HOME/wissel"
    fi
  fi
  if [ -e "$dir" ] && ! is_checkout "$dir"; then
    if [ -d "$dir" ] && [ -z "$(ls -A "$dir")" ]; then
      rmdir "$dir" || die "could not use the empty folder $dir"
    else
      die "$dir exists and isn't a Wissel checkout; pick another folder with --dir"
    fi
  fi
  if [ ! -e "$dir" ]; then
    command -v git >/dev/null 2>&1 ||
      die "git isn't on PATH; install it (Ubuntu/Debian: apt install git, Fedora: dnf install git, macOS: xcode-select --install) and run this again"
    step "Cloning Wissel into $dir"
    git clone "$REPO_URL" "$dir" || die "git clone failed"
    is_checkout "$dir" || die "the clone in $dir doesn't look like Wissel"
  fi
  dir=$(cd "$dir" && pwd) || die "could not enter $dir"
  cd "$dir" || die "could not enter $dir"
  say "Wissel folder: $dir"

  # 2. Packages and front-end builds.
  step "bun run setup (packages and front-end builds)"
  bun run setup || die "bun run setup failed; fix what it says above and run this again"

  # 3. The doctor. A Missing line doesn't stop the install: the list says
  #    what to fix, and the board's Setup > Checks shows it again.
  step "bun run doctor"
  if ! bun run doctor; then
    say ""
    say "Some lines above are Missing. Run the commands they list (some need"
    say "sudo, which this installer never uses), then 'bun run doctor' again."
  fi

  # 4. The service.
  if [ "$service" -eq 1 ]; then
    os=$(uname -s)
    step "Installing a user service ($os)"
    case $os in
      Linux) install_systemd "$dir" "$bun_bin" || print_by_hand "$dir" ;;
      Darwin) install_launchd "$dir" "$bun_bin" || print_by_hand "$dir" ;;
      *)
        say "No user service for $os; start the board by hand."
        print_by_hand "$dir"
        ;;
    esac
  else
    step "Next"
    print_by_hand "$dir"
  fi

  # 5. The URL.
  step "Done"
  say "The board: $(board_url)"
}

main "$@"
