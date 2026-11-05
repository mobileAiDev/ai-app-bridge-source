#!/usr/bin/env python3
"""Assemble the public distribution tree from frozen, verified channel artifacts."""

import argparse
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile


def digest(file):
    return hashlib.sha256(file.read_bytes()).hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--android", type=Path, required=True)
    parser.add_argument("--npm", type=Path, required=True)
    parser.add_argument("--ios", type=Path, required=True)
    parser.add_argument("--flutter", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    project = Path(__file__).resolve().parents[1]
    output = args.output.resolve()
    sys.path.insert(0, str(project / "publishing/android"))
    from template.install import read_release
    android, _ = read_release(args.android)
    version = android["version"]
    output.mkdir(parents=True, exist_ok=False)
    for name in ("LICENSE", "NOTICE", "install.py", "jitpack.yml", "manifest.json", "pom.xml"):
        shutil.copyfile(args.android / name, output / name)
    shutil.copytree(args.android / "repository", output / "repository")
    assets = []

    def copy_asset(directory, entry, kind):
        if entry["version"] != version:
            raise ValueError("Channel version mismatch")
        artifact = directory / entry["artifact"]
        if digest(artifact) != entry["sha256"]:
            raise ValueError("Frozen artifact checksum mismatch")
        destination = output / "artifacts" / kind / artifact.name
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(artifact, destination)
        assets.append({"name": entry.get("name", "AiAppBridgeIOS"), "kind": kind,
                       "file": destination.relative_to(output).as_posix(),
                       "sha256": digest(destination), "bytes": destination.stat().st_size})

    for kind in ("cli", "web"):
        directory = args.npm / kind
        copy_asset(directory, json.loads((directory / "manifest.json").read_text()), "npm")
    ios = json.loads((args.ios / "manifest.json").read_text())
    copy_asset(args.ios, ios, "ios")
    binary_url = f"https://github.com/mobileAiDev/ai-app-bridge/releases/download/{version}/{ios['artifact']}"
    with tempfile.TemporaryDirectory(prefix="bridge-swift-package-") as temp:
        package = Path(temp) / "package"
        subprocess.run(["python3", str(project / "publishing/ios/export.py"),
                        "--artifact-directory", str(args.ios.resolve()), "--output", str(package),
                        "--url", binary_url], stdout=subprocess.DEVNULL, check=True)
        shutil.copyfile(package / "Package.swift", output / "Package.swift")
        shutil.copytree(package / "Sources", output / "Sources")
    for entry in json.loads((args.flutter / "manifest.json").read_text()):
        copy_asset(args.flutter, entry, "flutter")
    manifest = {
        "schemaVersion": 1, "version": version, "assets": assets,
        "androidManifest": "manifest.json",
        "publicCode": {
            "android": "Precompiled AAR/JAR with Maven metadata and publication installer",
            "npmCli": "Minified JavaScript, recipes, Python Script SDK, WDA signing integration and native prebuilds",
            "web": "Minified JavaScript and usage examples",
            "ios": "Public Swift adapter, Swift interfaces and compiled runtime",
            "flutter": "Dart framework/test integration, native registration adapters and compiled iOS runtime"
        }
    }
    (output / "distribution.json").write_text(json.dumps(manifest, indent=2) + "\n")
    readme = (project / "publishing/public-README.md").read_text().replace("__VERSION__", version)
    (output / "README.md").write_text(readme)
    files = sorted(p for p in output.rglob("*") if p.is_file())
    (output / "checksums.sha256").write_text("".join(
        f"{digest(file)}  {file.relative_to(output).as_posix()}\n" for file in files))
    print(json.dumps({"version": version, "files": len(files) + 1, "assets": len(assets),
                      "output": str(output)}, indent=2))


if __name__ == "__main__":
    main()
