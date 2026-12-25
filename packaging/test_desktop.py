"""Exercise platform packaging with a temporary checkout and stub native tools."""

import json
import os
from pathlib import Path
import plistlib
import subprocess
import tarfile
import tempfile
import unittest
from unittest.mock import patch
import zipfile

import desktop


def windows_exe(subsystem=2):
    data = bytearray(128 + 24 + 240)
    data[:2] = b"MZ"
    data[0x3C:0x40] = (128).to_bytes(4, "little")
    data[128:132] = b"PE\0\0"
    data[148:150] = (240).to_bytes(2, "little")
    data[152:154] = b"\x0b\x02"
    data[220:222] = subsystem.to_bytes(2, "little")
    return data


class IconPackagingTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="desk icon ")
        self.addCleanup(temp.cleanup)
        self.addCleanup(os.chdir, Path.cwd())
        os.chdir(temp.name)
        env = patch.dict(os.environ, RUNNER_TEMP=temp.name, GITHUB_ENV="output", TRUSTED_TAG="false",
                         GITHUB_SHA="a" * 40, ARCH="amd64")
        env.start()
        self.addCleanup(env.stop)
        Path("backend/cmd/desktop").mkdir(parents=True)
        for name in ("packaging/icons/FileTransitDesk.ico", "packaging/icons/FileTransitDesk.icns",
                     "frontend/public/workbench-mark.svg", "backend/web/dist/index.html",
                     "backend/web/dist/appearance.js", "LICENSE"):
            path = Path(name)
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b"fixture")

    def build(self, system, arch="amd64", fail=False):
        os.environ.update(SYSTEM=system, ARCH=arch)
        triple, machine = {"amd64": ("x86_64", b"\x64\x86"), "arm64": ("aarch64", b"\x64\xaa")}[arch]
        triple += "-w64-mingw32"
        obj = Path(f"backend/cmd/desktop/resource_windows_{arch}.syso").absolute()
        go = dict(GOHOSTOS=system, GOOS=system, GOHOSTARCH=arch, GOARCH=arch, CGO_ENABLED="1")

        def run(args, *, cwd, check, **options):
            if args[0] != "go":
                self.assertEqual(args, [triple + "-windres", "-J", "rc", "-O", "coff", "-i", "app.rc", "-o", str(obj)])
                icon = Path("packaging/icons/FileTransitDesk.ico").resolve().as_posix()
                self.assertEqual((cwd / "app.rc").read_text(), f'1 ICON "{icon}"\n')
                obj.write_bytes(machine)
                return
            flags = args[args.index("-ldflags") + 1].split()
            self.assertEqual(flags[:2], ["-X", "main.version=dev-aaaaaaaaaaaa"])
            self.assertEqual("-H=windowsgui" in flags, system == "windows")
            if system == "windows":
                self.assertEqual(options["env"]["CC"], triple + "-gcc")
                self.assertEqual(obj.read_bytes(), machine)
            if fail:
                raise subprocess.CalledProcessError(1, args)
            Path(args[args.index("-o") + 1]).write_bytes(windows_exe() if system == "windows" else b"exe")

        with patch.object(desktop.subprocess, "check_output", side_effect=[json.dumps(go), triple]), \
                patch.object(desktop.shutil, "which", side_effect=lambda tool, **_: tool), \
                patch.object(desktop.subprocess, "run", side_effect=run):
            desktop.build()
        for line in Path("output").read_text().splitlines():
            key, value = line.split("=", 1)
            os.environ[key] = value
        return Path(os.environ["PACKAGE"])

    def test_windows_icon_and_cleanup(self):
        package = self.build("windows")
        desktop.archive()
        with zipfile.ZipFile(package) as archive:
            self.assertEqual(archive.namelist(), ["FileTransitDesk.exe", "LICENSE"])
        with patch.object(desktop.subprocess, "check_output", return_value="v1\n") as run:
            self.assertEqual(desktop.archived_version(package, Path.cwd()), "v1")
            run.assert_called_once_with([str(Path.cwd() / "FileTransitDesk.exe"), "-version"],
                                        cwd=Path.cwd(), text=True, timeout=30)
        with self.assertRaises(subprocess.CalledProcessError):
            self.build("windows", "arm64", fail=True)
        self.assertFalse(list(Path.cwd().rglob("*.syso")))
        self.assertFalse(list(Path.cwd().rglob("app.rc")))

    def test_console_and_invalid_windows_packages_are_rejected_before_execution(self):
        for data in (windows_exe(3), windows_exe()[:221], b"not a PE"):
            with self.subTest(size=len(data)), patch.object(desktop.subprocess, "check_output") as run:
                package = Path("candidate.zip")
                with zipfile.ZipFile(package, "w") as archive:
                    archive.writestr("FileTransitDesk.exe", data)
                with self.assertRaises(SystemExit):
                    desktop.archived_version(package, Path.cwd())
                run.assert_not_called()

    def test_existing_windows_resource_is_untouched(self):
        obj = Path("backend/cmd/desktop/resource_windows_amd64.syso")
        obj.write_bytes(b"existing")
        with self.assertRaises(FileExistsError):
            self.build("windows")
        self.assertEqual(obj.read_bytes(), b"existing")

    def test_wrong_windres_machine_is_rejected_and_cleaned(self):
        def write_x64(args, **kwargs):
            Path(args[-1]).write_bytes(b"\x64\x86")

        with patch.object(desktop.shutil, "which", side_effect=lambda tool, **_: tool if '-' not in tool else None), \
                patch.object(desktop.subprocess, "check_output", return_value="aarch64-w64-mingw32"), \
                patch.object(desktop.subprocess, "run", side_effect=write_x64), \
                self.assertRaisesRegex(SystemExit, "architecture"), desktop.windows_icon(Path.cwd(), "arm64"):
            self.fail("Mismatched COFF reached the Go build")
        self.assertFalse(list(Path.cwd().rglob("*.syso")))
        self.assertFalse(Path("app.rc").exists())

    def test_macos_icon_and_strict_whitelist(self):
        package = self.build("darwin")
        contents = package.parent / "FileTransitDesk.app/Contents"
        info = plistlib.loads((contents / "Info.plist").read_bytes())
        self.assertEqual(info["CFBundleIconFile"], "FileTransitDesk.icns")
        extra = contents / "Resources/private.pem"
        extra.touch()
        with self.assertRaises(SystemExit):
            desktop.archive()
        extra.unlink()
        with patch.object(desktop.subprocess, "run"):
            desktop.archive()
        icon = package.parent / "image/FileTransitDesk.app/Contents/Resources/FileTransitDesk.icns"
        self.assertEqual(icon.read_bytes(), b"fixture")

    def test_linux_archive_still_consumes_cli(self):
        package = self.build("linux")
        desktop.archive()
        with tarfile.open(package) as archive:
            self.assertEqual(archive.getnames(), ["FileTransitDesk", "LICENSE", "workbench-mark.svg"])
            self.assertEqual(archive.getmember("workbench-mark.svg").mode, 0o644)
        with patch.object(desktop.subprocess, "check_output", return_value="v1\n"):
            self.assertEqual(desktop.archived_version(package, Path.cwd()), "v1")


if __name__ == "__main__":
    unittest.main()
