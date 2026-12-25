#!/usr/bin/env bash
# Keep socket timings distinct from the in-process HTTP handler samples.
set -euo pipefail
cd -- "${1:?expected backend directory}"
export GOMAXPROCS=2 GOWORK=off
log=$(mktemp "${RUNNER_TEMP:?}/tcp-download.XXXXXXXX")
trap 'rm -f -- "$log"' EXIT
go test -mod=readonly -run='^$' -bench='^BenchmarkTransportTCP$' -benchmem \
  -benchtime=8x -count=5 -timeout=60s ./internal/server | tee "$log"
awk '
  $1 ~ /^BenchmarkTransportTCP\/(full|range)-2$/ && $2 == 8 && $5 > 0 && $6 == "MB/s" { seen[$1]++ }
  END { if (seen["BenchmarkTransportTCP/full-2"] != 5 || seen["BenchmarkTransportTCP/range-2"] != 5) {
    print "Missing TCP download samples" > "/dev/stderr"; exit 1
  } }
' "$log"
