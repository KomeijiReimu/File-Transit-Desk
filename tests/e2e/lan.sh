#!/usr/bin/env bash
# Exercise automatic LAN selection without exposing the desk on a runner NIC.
# The two endpoints share only a private test scratch directory, not loopback.
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted && $EUID != 0 ]] || exit 2
umask 077
# Chromium's profile sockets need a short path even in long workspace names.
root=$(mktemp -d "${RUNNER_TEMP:?}/lan.XXXXXXXX")
desk=ftd-desk-$$
visitor=ftd-peer-$$
namespaces=()
cleanup() {
  for ns in "${namespaces[@]}"; do
    sudo -n ip netns del "$ns" || true
  done
  rm -rf -- "$root"
}
trap cleanup EXIT
for ns in "$desk" "$visitor"; do
  sudo -n ip netns add "$ns"
  namespaces+=("$ns")
  sudo -n ip -n "$ns" link set lo up
done
# Both ends are created inside the isolated network. No bridge, forwarding,
# host route or default gateway is configured.
sudo -n ip -n "$desk" link add eth0 type veth peer name peer0
sudo -n ip -n "$desk" link set peer0 netns "$visitor"
sudo -n ip -n "$visitor" link set peer0 name eth0
sudo -n ip -n "$desk" addr add 192.168.97.1/30 dev eth0
sudo -n ip -n "$visitor" addr add 192.168.97.2/30 dev eth0
for ns in "${namespaces[@]}"; do
  sudo -n ip -n "$ns" link set eth0 up
done

mkdir "$root"/{desk,visitor,bin,install}
install -m 700 "$TMPDIR/desktop" "$root/install/desktop"
# Capture the Linux desktop's single interactive launch in place of opening
# the system browser. Never print the one-time control URL or persist it in CI.
cat >"$root/bin/xdg-open" <<'END'
#!/bin/sh
set -eu
umask 077
printf '%s\n' "$1" >"$LAN_ROOT/launch"
mv "$LAN_ROOT/launch" "$LAN_ROOT/control.url"
END
chmod 700 "$root/bin/xdg-open"

endpoint() {
  local ns=$1 role=$2
  # Drop privileges before invoking any checkout, application or browser code.
  sudo -n ip netns exec "$ns" /usr/bin/setpriv --reuid="$UID" --regid="$(id -g)" --clear-groups \
    /usr/bin/env -i HOME="$root/$role" XDG_CONFIG_HOME="$root/$role/config" PATH="$root/bin:$PATH" \
    TMPDIR="$root/$role" LANG=C.UTF-8 PLAYWRIGHT_BROWSERS_PATH="${PLAYWRIGHT_BROWSERS_PATH:-$HOME/.cache/ms-playwright}" \
    GITHUB_ACTIONS=true RUNNER_ENVIRONMENT=github-hosted LAN_ROOT="$root" DESKTOP_BIN="$root/install/desktop" \
    /usr/bin/timeout -k 5s 100s "$(command -v node)" lan.mjs "$role"
}

endpoint "$visitor" visitor &
peer=$!
result=0
endpoint "$desk" desk || result=1
wait "$peer" || result=1
exit "$result"
