#!/usr/bin/env python3
"""Download and compare a completed JitPack release with its frozen export."""

import argparse
import concurrent.futures
import json
from pathlib import Path
import subprocess
import xml.etree.ElementTree as ET

from template.install import GROUP, MODULES, NS, PLUGINS, artifact_path, coordinates, read_release, require, sha256


def pom_content(element):
    return element.tag, (element.text or "").strip(), tuple(pom_content(child) for child in element)


def download(url, target):
    target.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(["curl", "--fail-with-body", "--silent", "--show-error", "--location", "--max-time", "60",
                    "--output", str(target), url], check=True)
    return target.read_bytes()


def verify_artifact(entry, version, payload, output):
    group, artifact, extension = entry
    name = artifact_path(group, artifact, version, extension)
    # JitPack serves plugin markers in the repository's multi-module group.
    public_group = GROUP if group in PLUGINS else group
    public_name = artifact_path(public_group, artifact, version, extension)
    url = "https://jitpack.io/" + public_name
    data = download(url, output / public_name)
    original = payload[name]
    if extension == "pom":
        expected = ET.fromstring(original)
        expected.find("m:groupId", NS).text = public_group
        actual = ET.fromstring(data)
        for child in expected:
            counterpart = actual.find(child.tag)
            require(counterpart is not None and pom_content(counterpart) == pom_content(child),
                    f"Public POM field differs {child.tag} in {url}")
        descriptive_fields = {"name", "description", "url", "inceptionYear", "licenses", "developers", "scm"}
        permitted_additions = {"{" + NS["m"] + "}" + name for name in descriptive_fields}
        require({child.tag for child in actual} - {child.tag for child in expected} <= permitted_additions,
                f"Unexpected public POM field {url}")
    elif extension == "module":
        expected = json.loads(original)
        # Record JitPack's existing metadata rewrite separately from binary identity.
        expected["component"]["group"] = "com.github.mobileAiDev"
        expected["component"]["module"] = "ai-app-bridge"
        for variant in expected["variants"]:
            variant["attributes"] = {key: str(value) for key, value in variant["attributes"].items()}
        require(json.loads(data) == expected, f"Unexpected public Gradle metadata change {url}")
    else:
        require(data == original, f"Public binary differs {url}")
    return {"path": public_name, "url": url, "sha256": sha256(data), "byteIdentical": data == original}


def verify_source_absent(artifact, version):
    name = artifact_path(GROUP, artifact, version, "jar").replace(".jar", "-sources.jar")
    url = "https://jitpack.io/" + name
    result = subprocess.run(["curl", "--silent", "--show-error", "--location", "--max-time", "60",
                             "--output", "/dev/null", "--write-out", "%{http_code}", url],
                            check=True, capture_output=True, text=True)
    require(result.stdout == "404", f"Unexpected source archive HTTP status {result.stdout} for {url}")
    return {"url": url, "status": 404}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--release", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--commit", required=True)
    args = parser.parse_args()
    manifest, payload = read_release(args.release.resolve())
    version = manifest["version"]
    output = args.output.resolve()
    output.mkdir(parents=True, exist_ok=False)
    status = json.loads(download(f"https://jitpack.io/api/builds/com.github.mobileAiDev/ai-app-bridge/{version}",
                                 output / "status.json"))
    require(status["status"] == "ok" and status["commit"] == args.commit, "JitPack build identity/status mismatch")
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as executor:
        futures = [executor.submit(verify_artifact, entry, version, payload, output / "repository")
                   for entry in coordinates(version)]
        artifacts = [future.result() for future in futures]
        source_futures = [executor.submit(verify_source_absent, module, version) for module in MODULES]
        source_archives = [future.result() for future in source_futures]
    aggregate_url = f"https://jitpack.io/com/github/mobileAiDev/ai-app-bridge/{version}/ai-app-bridge-{version}.pom"
    aggregate = ET.fromstring(download(aggregate_url, output / "aggregate.pom"))
    dependencies = [tuple(dependency.findtext("m:" + key, namespaces=NS) for key in ("groupId", "artifactId", "version"))
                    for dependency in aggregate.findall("m:dependencies/m:dependency", NS)]
    require({(GROUP, module, version) for module in MODULES}.issubset(set(dependencies)),
            "Aggregate POM is missing a module")
    report = {"version": version, "commit": status["commit"], "artifacts": artifacts,
              "aggregateDependencies": dependencies,
              "sourceArchives": source_archives,
              "gradleMetadataRewrite": "JitPack replaces component identity with the repository root and stringifies variant attributes"}
    (output / "report.json").write_text(json.dumps(report, indent=2) + "\n")
    print(f"Verified {len(artifacts)} public artifacts and aggregate POM for {version}")


if __name__ == "__main__":
    main()
