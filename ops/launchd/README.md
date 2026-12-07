# launchd user agent (macOS)

`dev.wissel.board.plist` runs the board as a launchd user agent
(docs/SDD-first-users.md §3.3 step 4, §3.4).
`sh scripts/install.sh --service` fills it in, writes it to
`~/Library/LaunchAgents` and loads it. By hand, from the checkout:

```sh
sed -e "s|__WISSEL_DIR__|$PWD|g" \
    -e "s|__BUN__|$(command -v bun)|g" \
    -e "s|__HOME__|$HOME|g" \
    -e "s|__PATH__|$PATH|g" \
    ops/launchd/dev.wissel.board.plist > ~/Library/LaunchAgents/dev.wissel.board.plist
launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/dev.wissel.board.plist
```

Stop and remove it with
`launchctl bootout "gui/$(id -u)/dev.wissel.board"`. The log is
`~/Library/Logs/wissel-board.log`.

What the keys do:

- `KeepAlive.SuccessfulExit=false`: any non-zero exit starts Wissel
  again, so exit 75 from restart-when-idle is a restart, and exit 0 (a
  clean stop) is not.
- `AbandonProcessGroup=true`: launchd doesn't kill the board's process
  group when it exits, so the coordinator's tmux server (`tmux -L wissel`)
  and its sessions survive a restart.
- `WISSEL_SUPERVISOR=launchd`: tells Wissel that something will start it
  again, which `POST /admin/restart-when-idle` needs.
