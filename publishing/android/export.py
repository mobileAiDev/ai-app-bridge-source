#!/usr/bin/env python3
"""Export a JitPack binary repository from a private Gradle Maven publication."""

import argparse
import json
from pathlib import Path
import re
import shutil
import tempfile

from template.install import GROUP, artifact_path, coordinates, require, sha256, validate_payload


def export_release(source, destination, version):
    payload = {}
    removed_variants = []
    for group, artifact, extension in coordinates(version):
        name = artifact_path(group, artifact, version, extension)
        data = (source / name).read_bytes()
        if extension == "module":
            metadata = json.loads(data)
            variants = metadata["variants"]
            metadata["variants"] = [variant for variant in variants
                                    if variant["attributes"].get("org.gradle.category") != "documentation"]
            removed_variants.extend(f"{artifact}/{variant['name']}" for variant in variants
                                    if variant not in metadata["variants"])
            if metadata["variants"] != variants:
                data = (json.dumps(metadata, indent=2) + "\n").encode()
        payload[name] = data
    validate_payload(payload, version)
    require(not destination.exists(), f"Output already exists {destination}")
    manifest = {
        "schemaVersion": 1,
        "group": GROUP,
        "version": version,
        "files": {name: {"sha256": sha256(data), "size": len(data)} for name, data in sorted(payload.items())},
    }
    destination.parent.mkdir(parents=True, exist_ok=True)
    project = Path(__file__).resolve().parents[2]
    with tempfile.TemporaryDirectory(dir=destination.parent) as temporary:
        stage = Path(temporary) / "release"
        stage.mkdir()
        for name, data in payload.items():
            target = stage / "repository" / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
        (stage / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
        for name in ("install.py", "jitpack.yml"):
            shutil.copyfile(Path(__file__).parent / "template" / name, stage / name)
        for name in ("LICENSE", "NOTICE"):
            shutil.copyfile(project / name, stage / name)
        # This descriptor lets JitPack detect the Maven project and its group.
        (stage / "pom.xml").write_text(
            '<project xmlns="http://maven.apache.org/POM/4.0.0">\n'
            '  <modelVersion>4.0.0</modelVersion>\n'
            '  <groupId>com.github.mobileAiDev</groupId>\n'
            '  <artifactId>ai-app-bridge</artifactId>\n'
            f'  <version>{version}</version>\n'
            '  <packaging>pom</packaging>\n'
            '</project>\n')
        (stage / "README.md").write_text(
            f"# AI App Bridge Android {version}\n\n"
            "Frozen Android binaries, Maven metadata and plugin markers.\n\n"
            "```kotlin\n"
            f'implementation("{GROUP}:ai-app-bridge-android:{version}")\n'
            "```\n\n"
            "JitPack installs the checked artifacts using `python3 install.py`.\n"
            "The requested tag must match the version in `manifest.json`.\n"
            "Artifact SHA-256 hashes and sizes are recorded in that manifest.\n")
        stage.rename(destination)
    return {"version": version, "files": len(payload), "removedDocumentationVariants": removed_variants,
            "output": str(destination)}


def validate_source_version(version):
    coordinates(version)
    project = Path(__file__).resolve().parents[2]
    sdk = project / "android/ai-app-bridge-android/src/main/kotlin/io/github/mobileaidev/aiappbridge/android/AiAppBridge.kt"
    embedded_version = re.search(r'private const val bridgeVersion = "([^"]+)"', sdk.read_text()).group(1)
    require(embedded_version == version, "SDK source version differs from the requested release version")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--maven-repository", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--version", required=True)
    args = parser.parse_args()
    validate_source_version(args.version)
    print(json.dumps(export_release(args.maven_repository.resolve(), args.output.resolve(), args.version), indent=2))


if __name__ == "__main__":
    main()
