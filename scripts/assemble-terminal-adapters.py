"""Populate npm's terminal directory from the approved standalone archives only."""
import hashlib
import json
from pathlib import Path
import stat
import subprocess
import sys
import tarfile
import zipfile


def launchers(directory, commit):
    if (directory / "source-commit.txt").read_text().strip() != commit:
        raise ValueError("Wrong candidate source commit")
    sums = {}
    for line in (directory / "SHA256SUMS").read_text().splitlines():
        digest, name = line.split()
        if name in sums:
            raise ValueError(f"Duplicate candidate checksum for {name}")
        sums[name] = digest
    for system in ("darwin", "linux", "windows"):
        for arch in ("arm64", "x64"):
            target = f"{system}-{arch}"
            windows = system == "windows"
            name = f"volt-{target}" + (".zip" if windows else ".tar.gz")
            archive = directory / name
            if hashlib.sha256(archive.read_bytes()).hexdigest() != sums[name]:
                raise ValueError(f"Invalid checksum for {name}")
            exe = "volt.exe" if windows else "volt"
            required = {exe, "standalone-build-manifest.json", "standalone-file-manifest.json"}
            # Take the notices from the same pinned toolchain as the executables.
            if target == "linux-x64":
                required.update({"LICENSES/terminal/rust-library.html", "LICENSES/terminal/musl-COPYRIGHT"})
            data = {}
            if windows:
                with zipfile.ZipFile(archive) as z:
                    for member in z.infolist():
                        if member.filename in required:
                            if member.filename in data or not stat.S_ISREG(member.external_attr >> 16):
                                raise ValueError(f"Invalid {member.filename} in {name}")
                            data[member.filename] = z.read(member)
            else:
                with tarfile.open(archive, "r:gz") as tar:
                    for member in tar:
                        path = member.name.removeprefix("volt/")
                        if path in required and member.name == "volt/" + path:
                            if path in data or not member.isreg():
                                raise ValueError(f"Invalid {path} in {name}")
                            data[path] = tar.extractfile(member).read()
            build = json.loads(data["standalone-build-manifest.json"])
            if build["target"] != target or build["sourceCommit"] != commit or build["sourceTreeClean"] is not True:
                raise ValueError(f"Wrong build provenance for {target}")
            digest = hashlib.sha256(data[exe]).hexdigest()
            files = json.loads(data["standalone-file-manifest.json"])["files"]
            entry, = [item for item in files if item["path"] == exe]
            if entry["mode"] != "0755" or digest != entry["sha256"] or digest != build["terminal"]["sha256"]:
                raise ValueError(f"Invalid terminal launcher for {target}")
            if target == "linux-x64":
                for license_name in ("rust-library.html", "musl-COPYRIGHT"):
                    notice = data["LICENSES/terminal/" + license_name]
                    yield Path("LICENSES", license_name), notice, None
            folder = f"win32-{arch}" if windows else target
            yield Path(folder, "volt-ui.exe" if windows else "volt-ui"), data[exe], digest


if __name__ == "__main__":
    head = subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
    output = Path("packages/coding-agent/dist/core/npm/terminal")
    for path, content, checksum in list(launchers(Path(sys.argv[1]), head)):
        dest = output / path
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(content)
        if checksum is None:
            dest.chmod(0o644)
            continue
        dest.chmod(0o755)
        dest.with_name(dest.name + ".sha256").write_text(checksum + "\n")
        print(path, checksum)
