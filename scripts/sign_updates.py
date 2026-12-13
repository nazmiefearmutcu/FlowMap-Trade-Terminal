"""Sign only the staged native update packages, using the release environment."""
import json
import os
from pathlib import Path
import subprocess

TARGETS = {
    "windows-x86_64-nsis": "x64-setup.exe",
    "windows-x86_64-msi": "x64_en-US.msi",
    "windows-aarch64-nsis": "arm64-setup.exe",
    "windows-aarch64-msi": "arm64_en-US.msi",
    "linux-x86_64-appimage": "amd64.AppImage",
    "linux-x86_64-deb": "amd64.deb",
    "darwin-aarch64-app": "aarch64.app.tar.gz",
    "darwin-x86_64-app": "x86_64.app.tar.gz",
}


def main():
    root = Path(__file__).resolve().parents[1]
    version = json.loads((root / "app/src-tauri/tauri.conf.json").read_text())["version"]
    if os.environ["TAG"] != f"v{version}":
        raise ValueError("Release version mismatch")
    repo = "nazmiefearmutcu/FlowMap-Trade-Terminal"
    if os.environ["GITHUB_REPOSITORY"].lower() != repo.lower():
        raise ValueError("Unexpected release repository")
    cli = Path(__file__).parent / "updater/node_modules/@tauri-apps/cli/tauri.js"
    stage = Path("stage")
    platforms = {}
    for target, suffix in TARGETS.items():
        package = stage / f"FlowMap_{version}_{suffix}"
        if not package.is_file() or package.is_symlink() or not package.stat().st_size:
            raise ValueError(f"Missing update package {package}")
        subprocess.run(["node", str(cli), "signer", "sign", "--app-version", version, str(package)],
                       check=True, stdout=subprocess.DEVNULL)
        signature = Path(str(package) + ".sig")
        platforms[target] = {
            "url": f"https://github.com/{repo}/releases/download/v{version}/{package.name}",
            "signature": signature.read_text().strip(),
        }
        signature.unlink()
    manifest = {"version": version, "platforms": platforms}
    (stage / "FlowMap_latest.json").write_text(json.dumps(manifest, indent=2) + "\n")


if __name__ == "__main__":
    main()
