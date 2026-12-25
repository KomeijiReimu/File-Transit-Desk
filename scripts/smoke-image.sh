#!/usr/bin/env bash
# Run from the repository root after building the native server image.
set -euo pipefail
image=${1:?Provide the local server image name}
container=''
volume=$(docker volume create)
cleanup() {
  if [[ -n "$container" ]]; then docker rm -f "$container" >/dev/null || true; fi
  docker volume rm "$volume" >/dev/null
}
trap cleanup EXIT

# Only the throwaway volume receives credentials or SQLite state. Pass the
# password/hash over stdin, never via command arguments, logs or the checkout.
export TMPDIR="${RUNNER_TEMP:-$PWD/.slim/temp}"
python3 -c 'import secrets; print(secrets.token_urlsafe(32))' |
  python3 scripts/hash-admin-password.py --format bootstrap |
  docker run --pull never --rm -i --read-only --network none --log-driver none \
    --mount "type=volume,src=$volume,dst=/data" --entrypoint /bin/sh "$image" -ec '
      umask 077
      test "$(id -u)" -ne 0
      cat > /data/config.yaml
      test -s /data/config.yaml
      sed "s/^  totp_enabled: true$/  totp_enabled: false/" /usr/local/bin/settings.example.yaml > /data/settings.yaml
      mkdir -p /data/data /data/uploads
    '

# Exercise the image's real USER, ENTRYPOINT and CMD, with no mounted Web tree.
container=$(docker run --pull never -d --read-only --log-driver none \
  --mount "type=volume,src=$volume,dst=/data" --publish 127.0.0.1::17878 "$image")
endpoint=$(docker port "$container" 17878/tcp)
[[ "$endpoint" =~ ^127\.0\.0\.1:[0-9]+$ ]] || { echo 'Unexpected published address' >&2; exit 1; }
origin="http://$endpoint"
curl --noproxy '*' -fsS --max-time 4 --retry 12 --retry-delay 1 --retry-all-errors \
  "$origin/api/health/ready" | jq -e '.ok == true and .ready == true' >/dev/null
docker exec "$container" grep -Eq '^Uid:[[:space:]]+[1-9][0-9]*[[:space:]]+[1-9][0-9]*[[:space:]]' /proc/1/status
curl --noproxy '*' -fsS --max-time 5 "$origin/" | cmp - backend/web/dist/index.html
curl --noproxy '*' -fsS --max-time 5 "$origin/appearance.js" | cmp - backend/web/dist/appearance.js
