#!/usr/bin/env python3
"""Create a Swift package around the verified runtime binary and public adapter."""

import argparse
import hashlib
import json
from pathlib import Path
import shutil
import zipfile


def export_package(artifact_directory, output, url=None):
    project = Path(__file__).resolve().parents[2]
    manifest = json.loads((artifact_directory / "manifest.json").read_text())
    archive = artifact_directory / manifest["artifact"]
    version = json.loads((project / "desktop/ai-app-bridge-cli/package.json").read_text())["sdkReleaseVersion"]
    if manifest["version"] != version or hashlib.sha256(archive.read_bytes()).hexdigest() != manifest["sha256"]:
        raise ValueError("iOS artifact version or checksum differs from the frozen candidate")
    output.mkdir(parents=True, exist_ok=False)
    wrapper = output / "Sources/AiAppBridgeIOS"
    wrapper.mkdir(parents=True)
    shutil.copyfile(project / "publishing/ios/AiAppBridge.swift", wrapper / "AiAppBridge.swift")
    if url:
        binary = f'url: "{url}", checksum: "{manifest["sha256"]}"'
    else:
        with zipfile.ZipFile(archive) as package:
            for name in package.namelist():
                if not name.startswith("AiAppBridgeIOSRuntime.xcframework/") or ".." in Path(name).parts:
                    raise ValueError("Unexpected iOS binary archive path")
            package.extractall(output / "Artifacts")
        binary = 'path: "Artifacts/AiAppBridgeIOSRuntime.xcframework"'
        runtime = output / "Artifacts/AiAppBridgeIOSRuntime.xcframework"
        (output / "runtime-manifest.json").write_text(json.dumps({
            "version": version, "archiveSha256": manifest["sha256"],
            "files": {file.relative_to(runtime).as_posix(): hashlib.sha256(file.read_bytes()).hexdigest()
                      for file in sorted(runtime.rglob("*")) if file.is_file()}
        }, indent=2) + "\n")
    (output / "Package.swift").write_text(f'''// swift-tools-version: 5.9
import PackageDescription
let package = Package(
    name: "AiAppBridgeIOS",
    platforms: [.iOS(.v13)],
    products: [.library(name: "AiAppBridgeIOS", targets: ["AiAppBridgeIOS"])],
    targets: [
        .binaryTarget(name: "AiAppBridgeIOSRuntime", {binary}),
        .target(name: "AiAppBridgeIOS", dependencies: ["AiAppBridgeIOSRuntime"])
    ]
)
''')
    for name in ("LICENSE", "NOTICE"):
        shutil.copyfile(project / name, output / name)
    return manifest


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--artifact-directory", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--url")
    args = parser.parse_args()
    print(json.dumps(export_package(args.artifact_directory.resolve(), args.output.resolve(), args.url), indent=2))


if __name__ == "__main__":
    main()
