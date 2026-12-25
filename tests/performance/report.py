"""Summarize Go benchmark samples; refuse incomplete comparisons."""

import re
import sys
from collections import defaultdict
from pathlib import Path
from statistics import median


UPLOAD_STAGES = {
    "RawUpload": ("lease", "admit", "stream", "reply", "cleanup"),
    "UploadPrimitives": ("temp", "copy", "sync", "fence", "publish", "receipt-audit"),
}


def read_samples(path, profile):
    samples = defaultdict(lambda: defaultdict(list))
    for line in path.read_text().splitlines():
        if not line.startswith("BenchmarkTransit"):
            continue
        name, iterations, *fields = line.split()
        if not re.fullmatch(r"BenchmarkTransit[\w=/.-]+", name) or not iterations.isdigit():
            raise ValueError(f"unexpected benchmark line in {path}")
        if not fields or len(set(fields[1::2])) != len(fields[1::2]):
            raise ValueError(f"{path}: empty or duplicate metrics for {name}")
        for value, unit in zip(fields[::2], fields[1::2], strict=True):
            samples[name][unit].append(float(value))

    repeats = {"quick": 3, "stress": 5}[profile]
    # A typo in -bench or a skipped package must not produce a green empty run.
    expected = {"Directory": 4 if profile == "quick" else 6, "Registry": 2,
                "Download": 3, "SQLiteMixed": 1, **dict.fromkeys(UPLOAD_STAGES, 1)}
    for group, count in expected.items():
        if sum(name.startswith("BenchmarkTransit" + group) for name in samples) != count:
            raise ValueError(f"{path}: expected {count} cases for {group}")
    result = {}
    for name, metrics in samples.items():
        required = {"ns/op", "B/op", "allocs/op"}
        if name.startswith("BenchmarkTransitDownload"):
            required.add("MB/s")
        for group, stages in UPLOAD_STAGES.items():
            if name.startswith("BenchmarkTransit" + group):
                required.add("MB/s")
                required.update(f"{stage}-ns/op" for stage in stages)
        if name.startswith("BenchmarkTransitSQLiteMixed"):
            required.update(("waits/op", "wait-ns/op"))
        if not required <= metrics.keys() or any(len(v) != repeats for v in metrics.values()):
            raise ValueError(f"{path}: missing metrics or samples for {name}")
        result[name] = {unit: median(values) for unit, values in metrics.items()}
    return result


def main(directory, profile, head_sha, base_sha=""):
    root = Path(directory)
    head = read_samples(root / "head.txt", profile)
    base = read_samples(root / "base.txt", profile) if base_sha else {}
    if base_sha and head.keys() != base.keys():
        raise ValueError("different benchmark names or worker counts")
    print(f"## Backend benchmarks · {profile}\n\nHead `{head_sha}`")
    if base_sha:
        print(f" vs. base `{base_sha}`")
    print("\nMedians; Δ = head / base − 1. Lower time and allocations are better. "
          "Throughput is payload only. No significance test.\n")
    print("RawUpload: lease insertion → setup/admission → first read through EOF → "
          "handler reply → checks and cleanup. UploadPrimitives is a separate probe "
          "with explicit file Sync; do not add its timings to RawUpload.\n")
    print("| Benchmark | Metric | Base | Head | Δ |\n|---|---|---:|---:|---:|")
    for name, metrics in head.items():
        if base_sha and metrics.keys() != base[name].keys():
            raise ValueError(f"incompatible metrics for {name}")
        for unit, value in metrics.items():
            old = base.get(name, {}).get(unit)
            delta = f"{value / old - 1:+.1%}" if old else "—"
            previous = f"{old:,.6g}" if old is not None else "—"
            print(f"| `{name.removeprefix('BenchmarkTransit')}` | {unit} | {previous} | {value:,.6g} | {delta} |")


if __name__ == "__main__":
    main(*sys.argv[1:])
