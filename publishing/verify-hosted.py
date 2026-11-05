#!/usr/bin/env python3
"""Verify anonymous downloads from GitHub, npm and pub.dev against frozen files."""

import argparse
import hashlib
import io
import json
from pathlib import Path
import tarfile
from urllib.request import urlopen


def fetch(url):
    with urlopen(url, timeout=60) as response:
        return response.read()


def archive_files(data):
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as archive:
        return {member.name: archive.extractfile(member).read()
                for member in archive.getmembers() if member.isfile()}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--release", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--channel", choices=("github", "npm", "flutter"), required=True)
    args = parser.parse_args()
    release = args.release.resolve()
    output = args.output.resolve()
    output.mkdir(parents=True, exist_ok=True)
    manifest = json.loads((release / "distribution.json").read_text())
    version = manifest["version"]
    results = []
    for entry in manifest["assets"]:
        original = release / entry["file"]
        if args.channel == "github":
            url = f"https://github.com/mobileAiDev/ai-app-bridge/releases/download/{version}/{original.name}"
        elif args.channel == "npm" and entry["kind"] == "npm":
            metadata = json.loads(fetch(f"https://registry.npmjs.org/{entry['name']}/{version}"))
            url = metadata["dist"]["tarball"]
        elif args.channel == "flutter" and entry["kind"] == "flutter":
            metadata = json.loads(fetch(f"https://pub.dev/api/packages/{entry['name']}/versions/{version}"))
            url = metadata["archive_url"]
        else:
            continue
        data = fetch(url)
        actual = hashlib.sha256(data).hexdigest()
        if args.channel == "flutter":
            if actual != metadata["archive_sha256"]:
                raise ValueError("pub.dev archive checksum differs from its API metadata")
            expected_files = archive_files(original.read_bytes())
            downloaded_files = archive_files(data)
            if downloaded_files != expected_files:
                changed = [name for name in expected_files.keys() | downloaded_files.keys()
                           if expected_files.get(name) != downloaded_files.get(name)]
                raise ValueError(f"pub.dev file content differs: {changed}")
        elif actual != entry["sha256"]:
            raise ValueError(f"Published archive checksum mismatch: {url}")
        (output / original.name).write_bytes(data)
        results.append({"name": entry["name"], "url": url, "sha256": actual,
                        "archiveByteIdentical": data == original.read_bytes(),
                        "fileContentIdentical": True})
        (output / "report.json").write_text(json.dumps(results, indent=2) + "\n")
        print(entry["name"] + " anonymous download verified", flush=True)


if __name__ == "__main__":
    main()
