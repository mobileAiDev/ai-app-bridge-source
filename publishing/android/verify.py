#!/usr/bin/env python3
"""Check a binary export, including retry, collision and source-leak regressions."""

import argparse
import ast
import concurrent.futures
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import zipfile

from template.install import install, read_release, require, sha256


def expect_rejected(action, reason):
    try:
        action()
    except ValueError as error:
        require(reason in str(error), f"Unexpected rejection {error}")
        return str(error)
    raise AssertionError(f"Expected rejection containing {reason}")


def verify(source, release):
    ast.parse((release / "install.py").read_text(), feature_version=(3, 4))
    manifest, payload = read_release(release)
    comparisons = []
    for name, data in payload.items():
        original = (source / name).read_bytes()
        if name.endswith(".module"):
            metadata = json.loads(original)
            metadata["variants"] = [variant for variant in metadata["variants"]
                                    if variant["attributes"].get("org.gradle.category") != "documentation"]
            require(json.loads(data) == metadata, f"Runtime metadata changed {name}")
        else:
            require(data == original, f"Binary or POM changed {name}")
        comparisons.append({"path": name, "sha256": sha256(data), "byteIdentical": original == data})

    environment = dict(os.environ, VERSION=manifest["version"], JITPACK="true",
                       GROUP="com.github.mobileAiDev", ARTIFACT="ai-app-bridge")
    regressions = ["installer parses with Python 3.4 grammar"]
    with tempfile.TemporaryDirectory(prefix="aab-binary-verification-") as temporary:
        workspace = Path(temporary)
        repository = workspace / "installed"
        command = [sys.executable, str(release / "install.py"), "--repository", str(repository)]
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as executor:
            futures = [executor.submit(subprocess.run, command, env=environment, check=True, capture_output=True)
                       for _ in range(2)]
            for future in futures:
                future.result()
        install(release, repository, environment)
        require(all((repository / name).read_bytes() == data for name, data in payload.items()), "Installed bytes differ")
        regressions.append("parallel install and same-byte retry")

        target = workspace / "rejected"
        expect_rejected(lambda: install(release, target, dict(environment, VERSION="9.9.9")), "VERSION")
        require(not target.exists(), "Version rejection wrote output")
        regressions.append("wrong release version rejected before writes")
        expect_rejected(lambda: install(release, target, dict(environment, GROUP="com.github.someone")), "identity")
        require(not target.exists(), "Identity rejection wrote output")
        regressions.append("wrong JitPack owner rejected before writes")

        conflict = target / sorted(payload)[-1]
        conflict.parent.mkdir(parents=True)
        conflict.write_bytes(b"existing different release")
        expect_rejected(lambda: install(release, target, environment), "Refusing to replace")
        require([file for file in target.rglob("*") if file.is_file() and not file.name.startswith(".")] == [conflict],
                "Collision preflight wrote artifacts")
        require(conflict.read_bytes() == b"existing different release", "Collision replaced bytes")
        regressions.append("existing different artifact rejected before payload writes")

        mutated = workspace / "mutated"
        shutil.copytree(release, mutated)
        name = next(name for name in payload if name.endswith(".aar"))
        (mutated / "repository" / name).write_bytes(b"tampered")
        expect_rejected(lambda: read_release(mutated), "Checksum mismatch")
        regressions.append("binary tampering rejected")
        (mutated / "repository" / name).write_bytes(payload[name])
        extra = mutated / "repository" / "accidental-sources.jar"
        extra.write_bytes(b"private source")
        expect_rejected(lambda: read_release(mutated), "Unexpected or missing repository file")
        extra.unlink()
        regressions.append("unlisted source archive rejected")

        metadata_name = next(name for name in payload if name.endswith(".module"))
        metadata = json.loads(payload[metadata_name])
        metadata["variants"].append({"name": "sourcesElements", "attributes": {"org.gradle.category": "documentation"}})
        data = (json.dumps(metadata) + "\n").encode()
        (mutated / "repository" / metadata_name).write_bytes(data)
        manifest["files"][metadata_name] = {"sha256": sha256(data), "size": len(data)}
        (mutated / "manifest.json").write_text(json.dumps(manifest))
        expect_rejected(lambda: read_release(mutated), "documentation variant")
        regressions.append("source variant rejected even with matching manifest hash")

        (mutated / "repository" / metadata_name).write_bytes(payload[metadata_name])
        manifest["files"][metadata_name] = {"sha256": sha256(payload[metadata_name]), "size": len(payload[metadata_name])}
        archive_bytes = io.BytesIO(payload[name])
        with zipfile.ZipFile(archive_bytes, "a") as archive:
            archive.writestr("accidental/PrivateSource.kt", "class PrivateSource")
        data = archive_bytes.getvalue()
        (mutated / "repository" / name).write_bytes(data)
        manifest["files"][name] = {"sha256": sha256(data), "size": len(data)}
        (mutated / "manifest.json").write_text(json.dumps(manifest))
        expect_rejected(lambda: read_release(mutated), "Source file in binary artifact")
        regressions.append("embedded source rejected even with matching manifest hash")
    return {"version": manifest["version"], "files": comparisons, "regressions": regressions}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--maven-repository", type=Path, required=True)
    parser.add_argument("--release", type=Path, required=True)
    args = parser.parse_args()
    print(json.dumps(verify(args.maven_repository.resolve(), args.release.resolve()), indent=2))


if __name__ == "__main__":
    main()
