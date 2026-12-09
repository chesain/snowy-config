#!/bin/sh
# snowy-hook fallback for machines without cc: the same protocol as snowy-hook.c, through
# `curl --unix-socket` (~15 ms instead of ~3 ms). Fail-open: any problem means exit 0, no output.
# Usage: snowy-hook <claude|codex> <NativeEvent>   (hook JSON on stdin)
[ "$1" = --version ] && { echo 'snowy-hook 1 (sh)'; exit 0; }
agent=$1 event=$2
case $agent in claude|codex) ;; *) exit 0 ;; esac
case $event in ''|*[!A-Za-z0-9]*) exit 0 ;; esac
command -v curl >/dev/null 2>&1 || exit 0

if [ -n "${SNOWY_RUNTIME_DIR:-}" ]; then rt=$SNOWY_RUNTIME_DIR
elif [ -n "${XDG_RUNTIME_DIR:-}" ]; then rt=$XDG_RUNTIME_DIR/snowy
else t=${TMPDIR:-/tmp}; rt=${t%/}/snowy-$(id -u); fi
sock=$rt/snowy.sock pidf=$rt/daemon.pid
tmp=$(mktemp -d "${TMPDIR:-/tmp}/snowy-hook.XXXXXX") || exit 0
trap 'rm -rf "$tmp"' EXIT
cat >"$tmp/in" || exit 0
t0=$(date +%s)000000
notice=

deliver() {
  set -- -s --max-time 5 --unix-socket "$sock" -o "$tmp/out" -D "$tmp/hdr" -w '%{http_code}' \
    -H 'X-Snowy: 1' -H 'X-Snowy-Client: sh1' -H "X-Snowy-T0: $t0" -H "X-Snowy-Cwd: $(pwd)" \
    -H 'Content-Type: application/json' --data-binary "@$tmp/in"
  [ -n "${HERDR_PANE_ID:-}" ] && set -- "$@" -H "X-Snowy-Herdr-Pane: $HERDR_PANE_ID"
  [ -n "${TMUX_PANE:-}" ] && set -- "$@" -H "X-Snowy-Tmux-Pane: $TMUX_PANE"
  [ -n "${ITERM_SESSION_ID:-}" ] && set -- "$@" -H "X-Snowy-Iterm: $ITERM_SESSION_ID"
  [ -n "$notice" ] && set -- "$@" -H "X-Snowy-Notice: $notice"
  code=$(curl "$@" "http://snowy/v1/hook/$agent/$event" 2>/dev/null) || return 1
  [ "$code" = 200 ] || return 0
  x=$(tr -d '\r' <"$tmp/hdr" | sed -n 's/^[Xx]-[Ss]nowy-[Ee]xit: *//p')
  if [ "$x" = 2 ]; then cat "$tmp/out" >&2; exit 2; fi
  cat "$tmp/out"
}

notify() {
  if [ -n "${SNOWY_NOTIFY_CMD:-}" ]; then "$SNOWY_NOTIFY_CMD" snowy "$1" </dev/null >/dev/null 2>&1 &
  elif [ -z "${SNOWY_HOME:-}" ] || [ "$SNOWY_HOME" = "$HOME" ]; then
    "${SNOWY_OSASCRIPT:-/usr/bin/osascript}" -e "display notification \"$1\" with title \"snowy\"" </dev/null >/dev/null 2>&1 &
  fi
}

deliver && exit 0
ensure=0
case $agent:$event in codex:*|claude:SessionStart|claude:UserPromptSubmit) ensure=1 ;; esac
crashed=0
if [ -f "$pidf" ]; then
  pid=$(cat "$pidf" 2>/dev/null)
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then exit 0; fi
  crashed=1
  last=$(date -r "$pidf" +%H:%M 2>/dev/null || echo '?')
  mv -f "$pidf" "$rt/daemon.crashed" 2>/dev/null
  notice="snowy: the event daemon stopped unexpectedly (last alive $last)"
fi
if [ $ensure = 0 ]; then
  [ $crashed = 1 ] && { notify "$notice"; printf '{"systemMessage":"%s; it restarts with your next prompt or `snowy daemon start`"}\n' "$notice"; }
  exit 0
fi
bin=${SNOWY_BIN:-${SNOWY_HOME:-$HOME}/.local/bin/snowy}
started=0
# `snowy daemon start` detaches the daemon into its own session and returns once it answers
[ -x "$bin" ] && "$bin" daemon start --quiet </dev/null >/dev/null 2>&1 && started=1
if [ $crashed = 1 ]; then
  if [ $started = 1 ]; then notice="$notice; restarted it"; else notice="$notice; restart failed, run \`snowy daemon start\`"; fi
  notify "$notice"
fi
[ $started = 1 ] && deliver && exit 0
[ $crashed = 1 ] && [ "$event" != SessionEnd ] && printf '{"systemMessage":"%s"}\n' "$notice"
exit 0
