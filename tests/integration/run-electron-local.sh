#!/usr/bin/env bash
# Run only the opt-in Linux Electron test. Never fall back to the caller's session or network.
set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."
fail() { echo "Kiln Electron integration: $*" >&2; exit 2; }
[[ ${KILN_CLOUD_LOCAL:-} == 1 ]] || fail 'opt in with KILN_CLOUD_LOCAL=1 bash tests/integration/run-electron-local.sh'
[[ $OSTYPE == linux* && $EUID != 0 ]] || fail 'requires Linux as a non-root user'
for tool in node unshare ip mount setpriv timeout realpath dbus-daemon gnome-keyring-daemon xauth mcookie; do
  command -v "$tool" >/dev/null || fail "missing $tool"
done
xvfb=$(command -v "${KILN_XVFB:-Xvfb}") || fail 'install Xvfb or set KILN_XVFB to its executable'
backend=${KILN_CONVEX_LOCAL_BACKEND:-}
if [[ -z $backend ]]; then
  for binary in "$HOME"/.cache/convex/binaries/precompiled-*/convex-local-backend; do
    if [[ -x $binary ]]; then backend=$binary; fi
  done
fi
[[ -f $backend && -x $backend ]] || fail 'set KILN_CONVEX_LOCAL_BACKEND to a cached convex-local-backend executable'

root=$(mktemp -d /tmp/kiln-electron.XXXXXXXX)
trap 'rm -rf -- "$root"' EXIT
mkdir "$root"/{home,runtime,tmp}
# The PID namespace also takes down daemonized helpers and a paused backend if the test crashes.
# Keep the caller's uid for Electron. Drop the namespace capabilities before starting the keyring.
env -i PATH="$PATH" LANG=C.UTF-8 HOME="$root/home" TMPDIR="$root/tmp" XDG_RUNTIME_DIR="$root/runtime" \
  DBUS_SYSTEM_BUS_ADDRESS="unix:path=$root/no-system-bus" DBUS_SESSION_BUS_ADDRESS="unix:path=$root/runtime/bus" \
  XDG_CURRENT_DESKTOP=GNOME XDG_SESSION_TYPE=x11 XAUTHORITY="$root/xauth" KILN_XVFB="$xvfb" \
  KILN_CONVEX_LOCAL_BACKEND="$(realpath "$backend")" KILN_ELECTRON_LOCAL="$root" \
  timeout -k 5s 6m unshare --map-current-user --keep-caps --net --pid --fork --kill-child --mount-proc \
  bash -euc '
    ip link set lo up
    mount --bind "$PWD" "$PWD"
    mount -o remount,bind,ro "$PWD"
    exec setpriv --inh-caps=-all --ambient-caps=-all bash -euo pipefail -s
  ' <<'SESSION'
# A fresh authenticated display. Wait for Xvfb itself to announce readiness before any X client runs.
number=$((1000 + RANDOM))
[[ ! -e /tmp/.X$number-lock && ! -e /tmp/.X11-unix/X$number ]] || { echo "Display $number busy, retry." >&2; exit 1; }
export DISPLAY=:$number
touch "$XAUTHORITY"
xauth add "$DISPLAY" . "$(mcookie)"
"$KILN_XVFB" "$DISPLAY" -auth "$XAUTHORITY" -nolisten tcp -screen 0 1920x1080x24 \
  -displayfd 3 3>"$TMPDIR/display" 2>"$TMPDIR/xvfb.log" &
xvfb=$!
trap 'kill "$xvfb" 2>/dev/null || true; wait "$xvfb" || true' EXIT
for ((i=0; i<100; i++)); do
  [[ -s $TMPDIR/display ]] && break
  kill -0 "$xvfb" 2>/dev/null || break
  sleep 0.1
done
[[ $(cat "$TMPDIR/display") == "$number" ]] || { echo 'Xvfb failed to start.' >&2; cat "$TMPDIR/xvfb.log" >&2; exit 1; }
dbus-daemon --session --address="$DBUS_SESSION_BUS_ADDRESS" --fork 2>"$TMPDIR/bus.log" || { cat "$TMPDIR/bus.log" >&2; exit 1; }
mcookie | gnome-keyring-daemon --unlock --components=secrets >/dev/null
node --import tsx --test --test-force-exit --test-reporter=spec tests/integration/electron-local.test.ts
SESSION
