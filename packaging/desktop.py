"""Native packaging helpers. Run from the repository root on a clean checkout."""

import gzip
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import zipfile


def matrix():
    targets = [
        ("windows-2025", "windows", "amd64"),
        ("ubuntu-24.04", "linux", "amd64"),
    ]
    if os.environ["FULL"] == "true":
        targets += [
            ("ubuntu-24.04-arm", "linux", "arm64"),
            ("macos-15", "darwin", "arm64"),
            ("macos-15-intel", "darwin", "amd64"),
        ]
    if os.environ["WINDOWS_ARM64"] == "true":
        targets.append(("windows-11-arm", "windows", "arm64"))
    entries = []
    for runner, system, arch in targets:
        sign = (system == "windows" and os.environ["SIGN_WINDOWS"] == "true") or (
            system == "darwin" and os.environ["SIGN_MACOS"] == "true"
        )
        if sign and os.environ["TRUSTED_TAG"] != "true":
            raise SystemExit("Signing requires a protected release tag")
        entries.append(dict(runner=runner, system=system, arch=arch, sign=sign))
    print("matrix=" + json.dumps({"include": entries}, separators=(",", ":")))


def check_web(directory):
    # The theme bootstrap must run before the bundled application loads.
    if directory.is_symlink() or not all((directory / name).is_file() for name in ("index.html", "appearance.js")):
        raise SystemExit(f"Invalid Web build: {directory}")
    for path in directory.rglob("*"):
        name = path.relative_to(directory).as_posix()
        if path.is_symlink() or not (
            (name == "assets" and path.is_dir())
            or (path.is_file() and (
                name in ("index.html", "appearance.js", "workbench-mark.svg", "relay-prism.svg")
                or re.fullmatch(r"assets/[\w.-]+\.(js|css|svg|png|webp|woff2?)", name)
            ))
        ):
            raise SystemExit(f"Unexpected Web file: {name}")


def build_version():
    # Keep untrusted refs out of the linker's space-separated option language.
    if os.environ["TRUSTED_TAG"] == "true":
        tag = os.environ["GITHUB_REF_NAME"]
        if not re.fullmatch(r"v[A-Za-z0-9][A-Za-z0-9._+-]{0,126}", tag):
            raise SystemExit("Invalid release version")
        return tag
    sha = os.environ["GITHUB_SHA"]
    if not re.fullmatch(r"[0-9a-f]{40}", sha):
        raise SystemExit("Invalid commit SHA")
    return "dev-" + sha[:12]


def build():
    check_web(Path("backend/web/dist"))
    version = build_version()
    system, arch = os.environ["SYSTEM"], os.environ["ARCH"]
    go = json.loads(subprocess.check_output(
        ["go", "env", "-json", "GOHOSTOS", "GOHOSTARCH", "GOOS", "GOARCH", "CGO_ENABLED"],
        cwd="backend",
    ))
    if (go["GOHOSTOS"], go["GOHOSTARCH"], go["GOOS"], go["GOARCH"], go["CGO_ENABLED"]) != (
        system, arch, system, arch, "1"
    ):
        raise SystemExit(f"Expected native CGO {system}/{arch}: {go}")
    if system == "windows":
        compiler = "gcc"
        if arch == "arm64" and shutil.which("aarch64-w64-mingw32-gcc"):
            compiler = "aarch64-w64-mingw32-gcc"
        triple = subprocess.check_output([compiler, "-dumpmachine"], text=True).strip()
        expected = "aarch64" if arch == "arm64" else "x86_64"
        if not triple.startswith(expected + "-") or "mingw" not in triple:
            raise SystemExit(f"Native {expected} MinGW required; found {triple}")
        os.environ["CC"] = compiler

    stage = Path(tempfile.mkdtemp(prefix="desk-", dir=os.environ["RUNNER_TEMP"]))
    exe = stage / ("FileTransitDesk.exe" if system == "windows" else "FileTransitDesk")
    suffix = {"darwin": "dmg", "windows": "zip", "linux": "tar.gz"}[system]
    platform = "macOS" if system == "darwin" else system.capitalize()
    cpu = "x64" if arch == "amd64" else arch
    package = stage / f"FileTransitDesk-{platform}-{cpu}.{suffix}"
    if system == "darwin":
        app = stage / "FileTransitDesk.app"
        exe = app / "Contents/MacOS/FileTransitDesk"
        exe.parent.mkdir(parents=True)
        numeric = re.match(r"v(\d+\.\d+\.\d+)", version)
        with (app / "Contents/Info.plist").open("wb") as info:
            plistlib.dump({
                "CFBundleIdentifier": "org.filetransitdesk.desktop",
                "CFBundleExecutable": exe.name,
                "CFBundleName": "File Transit Desk",
                "CFBundlePackageType": "APPL",
                "CFBundleShortVersionString": numeric[1] if numeric else "0.0.0",
                "CFBundleVersion": numeric[1] if numeric else "1",
            }, info)
    # Keep the Windows console subsystem: headless startup writes to stdout.
    subprocess.run(["go", "build", "-mod=readonly", "-trimpath", "-buildvcs=false",
                    "-tags", "embedweb", "-ldflags", f"-X main.version={version}", "-o", str(exe), "./cmd/desktop"],
                   cwd="backend", check=True)
    with open(os.environ["GITHUB_ENV"], "a", encoding="utf-8") as output:
        print(f"EXE={exe}\nPACKAGE={package}", file=output)


def archive():
    package, exe = Path(os.environ["PACKAGE"]), Path(os.environ["EXE"])
    # Never archive the working directory, smoke data, or the signing keychain.
    files = [exe, Path("LICENSE")]
    if package.suffix == ".zip":
        with zipfile.ZipFile(package, "x", compression=zipfile.ZIP_DEFLATED) as archive:
            for path in files:
                archive.writestr(zipfile.ZipInfo(path.name), path.read_bytes(), zipfile.ZIP_DEFLATED)
    elif package.suffix == ".gz":
        with package.open("xb") as raw, gzip.GzipFile(fileobj=raw, mtime=0) as gz, \
                tarfile.open(fileobj=gz, mode="w") as archive:
            for path in files:
                info = tarfile.TarInfo(path.name)
                info.mode = 0o755 if path == exe else 0o644
                info.size = path.stat().st_size
                with path.open("rb") as stream:
                    archive.addfile(info, stream)
    else:
        app = exe.parents[2]
        allowed = {"Contents", "Contents/Info.plist", "Contents/MacOS", "Contents/MacOS/FileTransitDesk",
                   "Contents/_CodeSignature", "Contents/_CodeSignature/CodeResources"}
        for path in app.rglob("*"):
            if path.is_symlink() or path.relative_to(app).as_posix() not in allowed:
                raise SystemExit(f"Unexpected app file: {path}")
        subprocess.run(["codesign", "--verify", "--strict", str(app)], check=True)
        source = package.parent / "image"
        source.mkdir()
        app.rename(source / app.name)
        shutil.copyfile("LICENSE", source / "LICENSE")
        subprocess.run(["hdiutil", "create", "-volname", "File Transit Desk", "-format", "UDZO",
                        "-srcfolder", str(source), str(package)], check=True)


def checksum(path):
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    line = f"{digest.hexdigest()}  {path.name}\n"
    Path(str(path) + ".sha256").write_bytes(line.encode("ascii"))
    return line


def archived_version(package, root):
    def read_version(exe):
        return subprocess.check_output([str(exe), "-version"], cwd=root, text=True, timeout=30).strip()

    if package.suffix == ".dmg":
        mount = root / "volume"
        mount.mkdir()
        subprocess.run(["hdiutil", "attach", "-readonly", "-nobrowse", "-mountpoint", str(mount),
                        str(package)], check=True)
        try:
            return read_version(mount / "FileTransitDesk.app/Contents/MacOS/FileTransitDesk")
        finally:
            subprocess.run(["hdiutil", "detach", str(mount)], check=True)

    # Extract just the known CLI entry, never arbitrary archive paths.
    if package.suffix == ".zip":
        exe = root / "FileTransitDesk.exe"
        with zipfile.ZipFile(package) as archive:
            exe.write_bytes(archive.read(exe.name))
    else:
        exe = root / "FileTransitDesk"
        with tarfile.open(package, "r:gz") as archive:
            member = archive.getmember(exe.name)
            if not member.isfile() or not member.mode & 0o100:
                raise SystemExit("Missing executable in Linux package")
            stream = archive.extractfile(member)
            if stream is None:
                raise SystemExit("Cannot read Linux executable")
            with stream:
                exe.write_bytes(stream.read())
        exe.chmod(0o700)
    return read_version(exe)


def verify_package(package):
    signed = os.environ["SIGNED"]
    if signed != os.environ["SIGN_REQUESTED"]:
        raise SystemExit("Signing steps did not match the requested signing policy")
    with tempfile.TemporaryDirectory(dir=os.environ["RUNNER_TEMP"]) as tmp:
        actual = archived_version(package, Path(tmp))
    if actual != build_version():
        raise SystemExit("Packaged CLI version does not match the release tag or commit")
    # The draft job cannot run foreign binaries. Bind the native check to the
    # exact bytes being uploaded, including any platform signatures and staple.
    line = checksum(package)
    Path(str(package) + ".version").write_bytes(f"{actual} {signed} {line}".encode("ascii"))


if __name__ == "__main__":
    {"matrix": matrix, "check-web": check_web, "build": build, "archive": archive,
     "checksum": checksum, "verify-package": verify_package}[sys.argv[1]](*(Path(arg) for arg in sys.argv[2:]))
