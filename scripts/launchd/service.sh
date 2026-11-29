#!/usr/bin/env bash
# Manage the edmund-harness LaunchAgents.
#
# Usage:
#   scripts/launchd/service.sh install     # render the plist and load it (starts the daemon)
#   scripts/launchd/service.sh uninstall   # unload it and remove the plist
#   scripts/launchd/service.sh start       # load and start it; nothing to do when it is running
#   scripts/launchd/service.sh stop        # unload it: stopped until `start` or the next login
#   scripts/launchd/service.sh restart     # stop then start, without launchd's 30 s hold
#   scripts/launchd/service.sh status      # is it loaded + running?
#   scripts/launchd/service.sh logs        # tail the daemon log
#   scripts/launchd/service.sh errors      # tail the launchd stderr log
#   scripts/launchd/service.sh debug on    # enable EDMUND_LOG_LEVEL=debug + restart
#   scripts/launchd/service.sh debug off   # disable debug logging + restart
#   scripts/launchd/service.sh debug       # show current state
#   scripts/launchd/service.sh dashboard {install|uninstall|start|stop|restart|status|logs}
#   scripts/launchd/service.sh fishing {install|uninstall|start|stop|restart|status|logs}
#   scripts/launchd/service.sh kitchen-host {install|uninstall|start|stop|restart|status|logs}
#   scripts/launchd/service.sh sms-tunnel {install|uninstall|start|stop|restart|status|logs}
#   scripts/launchd/service.sh grok-tunnel {install|uninstall|start|stop|restart|status|logs}
#
# Notes:
#   - Uses user-level bootstrap (gui/$UID). Starts at login, not at boot.
#   - Once installed, macOS will auto-restart the daemon if it crashes.
#   - Any manually-started `bun run src/main.ts` will collide — install kills
#     them first.
#
# What launchd does, measured on this machine with a throwaway job
# (2026-11-29), because each of these was a hang or a lie in this script:
#
#   - It will not start a job twice within the job's ThrottleInterval (30 s
#     here). `kickstart -k` on a job younger than that stops it at once and
#     then blocks until the interval is up, with the job down: 29.2 s for a job
#     2 s old. A plain `kickstart` of a job waiting out its interval blocks the
#     same way (27.6 s). On a job older than the interval `kickstart -k` takes
#     0.12 s.
#   - `bootstrap` starts a RunAtLoad job at once, whatever was running under
#     that label a moment earlier (41 ms after a 3 s old job was booted out).
#     So "unload, then load" is the restart that never waits.
#   - `bootstrap` then `kickstart -k`, which every install here used to do,
#     kills the start that bootstrap had just made and waits out the interval:
#     30 s to start a job that was already starting.
#   - `kill SIGTERM` stops nothing for long: KeepAlive starts the job again in
#     25 ms when it had been up longer than the interval.
#   - `bootout` returns in 15 ms, before the job is gone. The job gets SIGTERM,
#     and SIGKILL 5 s later if it is still there.

set -euo pipefail

REPO_ROOT="${EDMUND_SERVICE_REPO:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
AGENTS_DIR="$HOME/Library/LaunchAgents"
DOMAIN="gui/$(id -u)"
LABEL="com.edmund-harness"
SRC_PLIST="$REPO_ROOT/scripts/launchd/$LABEL.plist"
DAEMON_LOG="$REPO_ROOT/logs/daemon.log"
ERR_LOG="$REPO_ROOT/logs/services/launchd.err.log"

# How long an unload may take: launchd kills a job 5 s after asking it to
# stop, and the daemon closing under memory pressure has used all of that.
UNLOAD_WAIT_S=30

# Stopping the daemon ends a FaceTime call in progress: the person is cut off
# mid-sentence. The daemon holds its own restarts back for a call; this holds
# back the ones asked for by hand (or by Edmund, of himself). A call the
# daemon has not ended is a row in data/db/calls.db with no end time.
refuse_during_call() {
  local db="$REPO_ROOT/data/db/calls.db" live
  [ "${EDMUND_FORCE:-}" = "1" ] && return 0
  [ -f "$db" ] || return 0
  live=$(sqlite3 -readonly "$db" "SELECT COUNT(*) FROM calls WHERE ended_at IS NULL" 2>/dev/null || echo 0)
  if [ "${live:-0}" -gt 0 ]; then
    echo "Edmund is on a call, and this would cut it off. Wait for the call to end, or run again with EDMUND_FORCE=1." >&2
    exit 1
  fi
}

# Render a plist template into place, substituting the machine-specific paths
# the committed templates leave as placeholders. The repo ships portable
# templates (__HARNESS_ROOT__ / __HOME__); the resolved copy lands in
# ~/Library/LaunchAgents. This is what makes a fresh checkout work on any
# machine without hand-editing absolute paths. The destination is removed
# first: if it is a symlink to the template, writing through it would empty
# the template, and launchd would keep running the placeholders.
render_plist() {
  # launchd opens an agent's output files before it starts the agent, and
  # does not create the folder they are in.
  mkdir -p "$REPO_ROOT/logs/services" "$REPO_ROOT/data/run"
  rm -f "$2"
  sed -e "s|__HARNESS_ROOT__|$REPO_ROOT|g" -e "s|__HOME__|$HOME|g" "$1" > "$2"
}

job_loaded() {
  launchctl print "$DOMAIN/$1" >/dev/null 2>&1
}

# One top-level field of `launchctl print` for a job: "pid", "state",
# "minimum runtime" (its ThrottleInterval). Empty when the job has none.
job_field() {
  launchctl print "$DOMAIN/$1" 2>/dev/null | awk -F' = ' -v want="$2" '
    /^\t[^\t]/ { key = $1; sub(/^\t/, "", key); if (key == want) { print $2; exit } }'
}

# Seconds a process has been running, from ps (`[[dd-]hh:]mm:ss`). Empty when
# there is no such process.
process_age_s() {
  ps -o etime= -p "$1" 2>/dev/null | awk '
    NF { n = split($1, part, /[-:]/); s = 0
         if (n == 2) s = part[1] * 60 + part[2]
         if (n == 3) s = part[1] * 3600 + part[2] * 60 + part[3]
         if (n == 4) s = part[1] * 86400 + part[2] * 3600 + part[3] * 60 + part[4]
         print s }'
}

# Unload a job and wait until launchd has finished with it. `bootout` returns
# first, and both a bootstrap and a claim that it has stopped are wrong until
# `print` no longer finds the job.
unload_agent() {
  local label="$1" i
  launchctl bootout "$DOMAIN/$label" >/dev/null 2>&1 || true
  for i in $(seq 1 $((UNLOAD_WAIT_S * 10))); do
    job_loaded "$label" || return 0
    sleep 0.1
  done
  echo "$label is still loaded ${UNLOAD_WAIT_S} s after it was told to stop" >&2
  return 1
}

# Load a job from its plist. RunAtLoad starts it at once; nothing here kicks
# it again. A load can be refused for a moment after an unload ("Bootstrap
# failed: 5: Input/output error"), so it is tried again before giving up. The
# same error is what a job that is already loaded gets, so a job found loaded
# once the tries are spent was loaded by someone else, and that is enough.
# Not sooner: a job still unloading is found loaded too, and then is not.
load_agent() {
  local label="$1" plist="$2" i said=""
  launchctl enable "$DOMAIN/$label" >/dev/null 2>&1 || true
  for i in 1 2 3 4 5 6 7 8; do
    if said=$(launchctl bootstrap "$DOMAIN" "$plist" 2>&1); then return 0; fi
    sleep 0.25
  done
  job_loaded "$label" && return 0
  echo "could not load $label: $said" >&2
  return 1
}

# Load an agent in place of any loaded copy. Between the unload and the load
# the job does not exist, and nothing would bring it back: on 2026-10-29 a
# load that failed in that window left the daemon down until it was loaded by
# hand. So the window ignores an interrupt, a hangup and a timeout's SIGTERM,
# and a job that would not unload is restarted in place instead.
reload_agent() {
  local label="$1" plist="$2" rc=0
  trap '' INT HUP TERM
  if unload_agent "$label"; then
    load_agent "$label" "$plist" || rc=$?
  else
    launchctl kickstart -k "$DOMAIN/$label" || rc=$?
  fi
  trap - INT HUP TERM
  return $rc
}

# Restart a job without waiting on launchd. A job that has been up longer
# than its ThrottleInterval is restarted in place, which never leaves it
# unloaded. A younger one (or one launchd is holding back after an exit)
# would be held for the rest of the interval, so it is unloaded and loaded.
restart_agent() {
  local label="$1" src="$2" dest="$3" pid min age
  if ! job_loaded "$label"; then
    render_plist "$src" "$dest"
    load_agent "$label" "$dest"
    return
  fi
  pid=$(job_field "$label" pid)
  min=$(job_field "$label" "minimum runtime")
  age=""
  [ -n "$pid" ] && age=$(process_age_s "$pid")
  if [ -n "$age" ] && [ "$age" -ge "$(( ${min:-10} + 2 ))" ]; then
    launchctl kickstart -k "$DOMAIN/$label"
  else
    render_plist "$src" "$dest"
    reload_agent "$label" "$dest"
  fi
}

show_status() {
  local label="$1" hint="$2"
  if job_loaded "$label"; then
    launchctl print "$DOMAIN/$label" | grep -E "state|pid|last exit code" | head -5
  else
    echo "not loaded — run: $hint"
  fi
}

# One agent, by its short name. `strays` is a pgrep pattern for copies of the
# service started by hand, which would fight the launchd one.
manage() {
  local name="$1" sub="$2"
  local label src dest strays="" log="" hint
  case "$name" in
    harness)
      label="$LABEL"; strays='bun run.*src/main.ts'; log="$DAEMON_LOG"
      hint="$0 install" ;;
    dashboard)
      label="$LABEL.dashboard"; strays='bun.*dashboard/server/main.ts'
      log="$REPO_ROOT/logs/dashboard.log"; hint="$0 dashboard install" ;;
    fishing)
      label="$LABEL.fishing"; strays='fishctl serve'
      log="$REPO_ROOT/logs/services/fishing.launchd.out.log"; hint="$0 fishing install" ;;
    *)
      label="$LABEL.$name"; hint="$0 $name install" ;;
  esac
  src="$REPO_ROOT/scripts/launchd/$label.plist"
  dest="$AGENTS_DIR/$label.plist"

  # Whatever takes a running daemon down waits for a call to end.
  guard() { [ "$name" != harness ] || ! job_loaded "$label" || refuse_during_call; }
  need_template() { [[ -f "$src" ]] || { echo "plist not found: $src" >&2; exit 1; }; }

  case "$sub" in
    install)
      echo "→ installing $label"
      need_template
      guard
      mkdir -p "$AGENTS_DIR"
      render_plist "$src" "$dest"
      if [ -n "$strays" ] && pgrep -f "$strays" >/dev/null 2>&1; then
        echo "→ killing stray $name processes"
        pkill -f "$strays" || true
        sleep 1
      fi
      reload_agent "$label" "$dest"
      show_status "$label" "$hint"
      ;;
    uninstall)
      echo "→ uninstalling $label"
      guard
      unload_agent "$label" || true
      rm -f "$dest"
      echo "→ done."
      ;;
    start)
      if job_loaded "$label" && [ "$(job_field "$label" state)" = running ]; then
        echo "$label is already running (pid $(job_field "$label" pid))"
        return 0
      fi
      need_template
      mkdir -p "$AGENTS_DIR"
      render_plist "$src" "$dest"
      # Loaded but not running is launchd holding a start back; a fresh load
      # starts it now.
      reload_agent "$label" "$dest"
      ;;
    stop)
      guard
      if ! job_loaded "$label"; then
        echo "$label is not loaded"
        return 0
      fi
      unload_agent "$label"
      ;;
    restart)
      need_template
      guard
      mkdir -p "$AGENTS_DIR"
      restart_agent "$label" "$src" "$dest"
      ;;
    status)
      show_status "$label" "$hint"
      ;;
    logs)
      if [ -z "$log" ]; then
        log=$(plutil -extract StandardOutPath raw "$dest" 2>/dev/null || true)
      fi
      if [ -n "$log" ]; then tail -F "$log"; else echo "no log path in $dest" >&2; fi
      ;;
    *)
      echo "usage: $0 $name {install|uninstall|start|stop|restart|status|logs}" >&2
      exit 2
      ;;
  esac
}

main() {
  local cmd="${1:-status}"
  case "$cmd" in
    install|uninstall|start|stop|restart|status|logs)
      manage harness "$cmd"
      ;;

    errors)
      tail -F "$ERR_LOG"
      ;;

    debug)
      # Flip EDMUND_LOG_LEVEL=debug in the plist + restart. Debug logging
      # surfaces stream events, per-tool arg payloads, scheduler rearm, and
      # lock waits — useful when chasing a bug, noisy otherwise.
      local state="${2:-show}" current
      case "$state" in
        on)
          /usr/libexec/PlistBuddy -c "Delete :EnvironmentVariables:EDMUND_LOG_LEVEL" "$SRC_PLIST" 2>/dev/null || true
          /usr/libexec/PlistBuddy -c "Add :EnvironmentVariables:EDMUND_LOG_LEVEL string debug" "$SRC_PLIST"
          echo "→ debug logging ON — reinstalling service"
          manage harness install
          ;;
        off)
          /usr/libexec/PlistBuddy -c "Delete :EnvironmentVariables:EDMUND_LOG_LEVEL" "$SRC_PLIST" 2>/dev/null || true
          echo "→ debug logging OFF — reinstalling service"
          manage harness install
          ;;
        show|"")
          current=$(/usr/libexec/PlistBuddy -c "Print :EnvironmentVariables:EDMUND_LOG_LEVEL" "$SRC_PLIST" 2>/dev/null || echo "(unset)")
          echo "EDMUND_LOG_LEVEL = $current"
          ;;
        *)
          echo "usage: $0 debug {on|off|show}" >&2
          exit 2
          ;;
      esac
      ;;

    dashboard|fishing|kitchen-host|sms-tunnel|grok-tunnel)
      manage "$cmd" "${2:-status}"
      ;;

    *)
      echo "usage: $0 {install|uninstall|start|stop|restart|status|logs|errors|debug|dashboard|fishing|kitchen-host|sms-tunnel|grok-tunnel}" >&2
      exit 2
      ;;
  esac
}

# Sourced by its tests for the functions alone.
if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  main "$@"
fi
