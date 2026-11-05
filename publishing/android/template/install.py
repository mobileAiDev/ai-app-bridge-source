#!/usr/bin/env python3
"""Install frozen binaries using the Python 3.4+ standard library on JitPack."""

import argparse
import fcntl
import hashlib
import io
import json
import os
from pathlib import Path
import re
import tempfile
import xml.etree.ElementTree as ET
import zipfile

GROUP = "com.github.mobileAiDev.ai-app-bridge"
MODULES = {
    "ai-app-bridge-android": "aar",
    "ai-app-bridge-gradle-plugin": "jar",
    "ai-app-bridge-test-core": "aar",
    "ai-app-bridge-test-instrumentation": "aar",
    "ai-app-bridge-test-espresso": "aar",
    "ai-app-bridge-test-espresso-web": "aar",
    "ai-app-bridge-test-compose": "aar",
    "ai-app-bridge-test-uia": "aar",
}
PLUGINS = (
    "io.github.mobileaidev.aiappbridge.android",
    "io.github.mobileaidev.aiappbridge.test",
)
NS = {"m": "http://maven.apache.org/POM/4.0.0"}
SOURCE_SUFFIXES = {".java", ".kt", ".kts", ".c", ".h", ".cpp", ".swift", ".dart", ".js", ".ts", ".map"}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def read_bytes(file):
    with file.open("rb") as stream:
        return stream.read()


def artifact_path(group, artifact, version, extension):
    return "{}/{}/{}/{}-{}.{}".format(group.replace(".", "/"), artifact, version, artifact, version, extension)


def coordinates(version):
    require(re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9][A-Za-z0-9.-]*)?", version),
            "Release version must be a fixed numeric version or prerelease")
    require("SNAPSHOT" not in version, "Snapshot versions are unsupported")
    entries = []
    for artifact, extension in MODULES.items():
        for suffix in ("pom", extension, "module"):
            entries.append((GROUP, artifact, suffix))
    for plugin in PLUGINS:
        entries.append((plugin, plugin + ".gradle.plugin", "pom"))
    return entries


def validate_dependency(group, artifact, version, release_version):
    if artifact in MODULES:
        require((group, version) == (GROUP, release_version),
                "Incorrect internal dependency {}:{}:{}".format(group, artifact, version))
    if group == GROUP:
        require(artifact in MODULES, "Unknown internal module " + artifact)


def validate_pom(data, group, artifact, version):
    root = ET.fromstring(data)
    actual = tuple(root.findtext("m:" + key, namespaces=NS) for key in ("groupId", "artifactId", "version"))
    require(actual == (group, artifact, version), "Incorrect POM identity " + str(actual))
    dependencies = root.findall("m:dependencies/m:dependency", NS)
    for dependency in dependencies:
        values = [dependency.findtext("m:" + key, namespaces=NS) for key in ("groupId", "artifactId", "version")]
        validate_dependency(values[0], values[1], values[2], version)
    if group in PLUGINS:
        require(len(dependencies) == 1, "Plugin marker must have exactly one dependency")
        dependency = dependencies[0]
        actual = tuple(dependency.findtext("m:" + key, namespaces=NS) for key in ("groupId", "artifactId", "version"))
        require(actual == (GROUP, "ai-app-bridge-gradle-plugin", version), "Incorrect plugin marker target")


def validate_archive(data, name):
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        require(archive.testzip() is None, "Corrupt archive " + name)
        for member in archive.namelist():
            require(Path(member).suffix.lower() not in SOURCE_SUFFIXES,
                    "Source file in binary artifact {}!{}".format(name, member))
            if member.endswith(".jar"):
                validate_archive(archive.read(member), "{}!{}".format(name, member))


def validate_module(data, artifact, version, binary):
    metadata = json.loads(data.decode("utf-8"))
    require(metadata["formatVersion"] == "1.1", "Unsupported Gradle metadata format")
    component = metadata["component"]
    require((component["group"], component["module"], component["version"]) == (GROUP, artifact, version),
            "Incorrect Gradle metadata identity")
    require(metadata["variants"], "Missing Gradle variants")
    for variant in metadata["variants"]:
        require(variant["attributes"]["org.gradle.category"] == "library", "Unexpected documentation variant")
        require("available-at" not in variant, "External variant redirect is unsupported")
        for dependency in variant.get("dependencies", []):
            validate_dependency(dependency["group"], dependency["module"], dependency["version"]["requires"], version)
        expected_name = "{}-{}.{}".format(artifact, version, MODULES[artifact])
        require(len(variant["files"]) == 1, "Expected one binary per Gradle variant")
        file = variant["files"][0]
        require(file["name"] == file["url"] == expected_name, "Unexpected Gradle artifact reference")
        require(file["size"] == len(binary), "Gradle artifact size mismatch")
        for algorithm in ("sha512", "sha256", "sha1", "md5"):
            require(file[algorithm] == hashlib.new(algorithm, binary).hexdigest(), "Gradle artifact checksum mismatch")


def validate_payload(payload, version):
    entries = coordinates(version)
    expected = {artifact_path(group, artifact, version, extension) for group, artifact, extension in entries}
    require(set(payload) == expected, "Payload must contain exactly eight modules and two markers")
    for group, artifact, extension in entries:
        name = artifact_path(group, artifact, version, extension)
        data = payload[name]
        if extension == "pom":
            validate_pom(data, group, artifact, version)
        elif extension == "module":
            binary = payload[artifact_path(group, artifact, version, MODULES[artifact])]
            validate_module(data, artifact, version, binary)
        else:
            validate_archive(data, name)


def read_release(root):
    manifest = json.loads(read_bytes(root / "manifest.json").decode("utf-8"))
    require(manifest["schemaVersion"] == 1 and manifest["group"] == GROUP, "Incorrect manifest identity")
    version = manifest["version"]
    expected = {artifact_path(g, a, version, e) for g, a, e in coordinates(version)}
    require(set(manifest["files"]) == expected, "Unexpected manifest file list")
    repository = root / "repository"
    files = list(repository.rglob("*"))
    require(not any(file.is_symlink() for file in files), "Release payload contains a symlink")
    require({file.relative_to(repository).as_posix() for file in files if file.is_file()} == expected,
            "Unexpected or missing repository file")
    payload = {}
    for name, metadata in manifest["files"].items():
        data = read_bytes(repository / name)
        require({"sha256": sha256(data), "size": len(data)} == metadata, "Checksum mismatch " + name)
        payload[name] = data
    validate_payload(payload, version)
    return manifest, payload


def install(root, destination, environment):
    manifest, payload = read_release(root)
    require(environment.get("VERSION") == manifest["version"], "VERSION must match the frozen release")
    if environment.get("JITPACK") == "true":
        require((environment.get("GROUP"), environment.get("ARTIFACT")) == ("com.github.mobileAiDev", "ai-app-bridge"),
                "JitPack repository identity differs from this release")
    os.makedirs(str(destination), exist_ok=True)
    # Serialize local installers. A failed copy can be retried with the same bytes.
    with (destination / ".ai-app-bridge-install.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        for name, data in payload.items():
            target = destination / name
            require(not target.exists() or read_bytes(target) == data,
                    "Refusing to replace a different artifact " + name)
        for name, data in payload.items():
            target = destination / name
            os.makedirs(str(target.parent), exist_ok=True)
            with tempfile.NamedTemporaryFile(dir=str(target.parent), delete=False) as temporary:
                temporary.write(data)
                temporary_name = temporary.name
            try:
                os.replace(temporary_name, str(target))
            finally:
                if os.path.exists(temporary_name):
                    os.unlink(temporary_name)
    return {"version": manifest["version"], "files": len(payload), "repository": str(destination)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repository", type=Path, default=Path(os.path.expanduser("~/.m2/repository")))
    args = parser.parse_args()
    destination = Path(os.path.abspath(str(args.repository)))
    print(json.dumps(install(Path(__file__).resolve().parent, destination, os.environ)))


if __name__ == "__main__":
    main()
