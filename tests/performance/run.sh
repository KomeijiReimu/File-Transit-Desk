#!/usr/bin/env bash
set -euo pipefail

case "${1:-quick}" in
  quick)  workers=2; duration=200ms; repeats=3; uploads=16;  flags=(-short) ;;
  stress) workers=4; duration=5s;    repeats=5; uploads=128; flags=() ;;
  *) echo 'Expected quick or stress' >&2; exit 2 ;;
esac

export TMPDIR="$PWD/.slim/temp" GOMAXPROCS="$workers" GOWORK=off GOTOOLCHAIN=local
mkdir -p "$TMPDIR"
cd -- "${2:-backend}"
if (( $(df -Pk "$TMPDIR" | awk 'NR == 2 {print $4}') < 2097152 )); then
  echo 'At least 2 GiB free space required' >&2
  exit 1
fi
# Bash -f uses KiB. This also bounds any individual intermediate build file.
ulimit -f 131072
printf 'workers: %d\nduration: %s\nrepeats: %d\nuploads: %d\n' "$workers" "$duration" "$repeats" "$uploads"
common=(-mod=readonly -p=1 -run='^$' -benchmem -count="$repeats" "${flags[@]}")
timeout -k 15s 14m go test "${common[@]}" -benchtime="$duration" \
  -bench='^BenchmarkTransit(Directory|Registry|Download|SQLiteMixed)$' \
  ./internal/fsutil ./internal/server ./internal/store
timeout -k 15s 2m go test "${common[@]}" -benchtime="${uploads}x" \
  -bench='^BenchmarkTransit(RawUpload|UploadPrimitives)$' ./internal/server
