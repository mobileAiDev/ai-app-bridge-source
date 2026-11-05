#!/usr/bin/env python3
"""Stage pub packages with Dart/native adapters and a prebuilt iOS core."""

import argparse
import hashlib
import json
from pathlib import Path
import re
import shutil
import tarfile


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ios-package", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    project = Path(__file__).resolve().parents[2]
    output = args.output.resolve()
    runtime = args.ios_package.resolve() / "Artifacts/AiAppBridgeIOSRuntime.xcframework"
    if not runtime.is_dir():
        raise ValueError("The verified local iOS package must contain its XCFramework")
    runtime_manifest = json.loads((args.ios_package / "runtime-manifest.json").read_text())
    actual_files = {file.relative_to(runtime).as_posix(): hashlib.sha256(file.read_bytes()).hexdigest()
                    for file in runtime.rglob("*") if file.is_file()}
    if actual_files != runtime_manifest["files"]:
        raise ValueError("The iOS runtime differs from its verified export")
    for name in ("ai_app_bridge_flutter", "ai_app_bridge_test"):
        version = re.search(r"^version: (.+)$", (project / "flutter" / name / "pubspec.yaml").read_text(), re.MULTILINE).group(1)
        if version != runtime_manifest["version"]:
            raise ValueError("Flutter and iOS runtime versions must match")
    output.mkdir(parents=True, exist_ok=False)
    results = []
    for name in ("ai_app_bridge_flutter", "ai_app_bridge_test"):
        source = project / "flutter" / name
        package = output / name
        package.mkdir()
        for file in ("pubspec.yaml", "README.md", "CHANGELOG.md", "LICENSE", "NOTICE"):
            shutil.copyfile(source / file, package / file)
        shutil.copytree(source / "lib", package / "lib")
        version = re.search(r"^version: (.+)$", (package / "pubspec.yaml").read_text(), re.MULTILINE).group(1)
        if name == "ai_app_bridge_flutter":
            shutil.copytree(source / "android", package / "android",
                            ignore=shutil.ignore_patterns("build", ".gradle", "local.properties"))
            ios = package / "ios/ai_app_bridge_flutter"
            plugin = "Sources/ai_app_bridge_flutter/AiAppBridgeFlutterPlugin.swift"
            (ios / plugin).parent.mkdir(parents=True)
            shutil.copyfile(source / "ios/ai_app_bridge_flutter" / plugin, ios / plugin)
            wrapper = ios / "Sources/AiAppBridgeIOS/AiAppBridge.swift"
            wrapper.parent.mkdir(parents=True)
            shutil.copyfile(project / "publishing/ios/AiAppBridge.swift", wrapper)
            shutil.copytree(runtime, ios / "Frameworks/AiAppBridgeIOSRuntime.xcframework")
            (ios / "Package.swift").write_text('''// swift-tools-version: 5.9
import PackageDescription
let package = Package(
    name: "ai_app_bridge_flutter",
    platforms: [.iOS(.v13)],
    products: [.library(name: "ai-app-bridge-flutter", targets: ["ai_app_bridge_flutter"])],
    dependencies: [.package(name: "FlutterFramework", path: "../FlutterFramework")],
    targets: [
        .binaryTarget(name: "AiAppBridgeIOSRuntime", path: "Frameworks/AiAppBridgeIOSRuntime.xcframework"),
        .target(name: "ai_app_bridge_flutter", dependencies: [
            .product(name: "FlutterFramework", package: "FlutterFramework"), "AiAppBridgeIOSRuntime"
        ], path: "Sources")
    ]
)
''')
            (package / "ios/ai_app_bridge_flutter.podspec").write_text(f'''Pod::Spec.new do |s|
  s.name = 'ai_app_bridge_flutter'
  s.version = '{version}'
  s.summary = 'Flutter adapter for the AI App Bridge binary runtime.'
  s.description = 'Flutter widget inspection and capture with a prebuilt native core.'
  s.homepage = 'https://github.com/mobileAiDev/ai-app-bridge'
  s.license = {{ :file => '../LICENSE' }}
  s.author = {{ 'mobileAiDev' => 'https://github.com/mobileAiDev' }}
  s.source = {{ :path => '.' }}
  s.source_files = 'ai_app_bridge_flutter/Sources/**/*.swift'
  s.vendored_frameworks = 'ai_app_bridge_flutter/Frameworks/AiAppBridgeIOSRuntime.xcframework'
  s.dependency 'Flutter'
  s.platform = :ios, '13.0'
  s.swift_version = '5.9'
  s.pod_target_xcconfig = {{ 'DEFINES_MODULE' => 'YES' }}
end
''')
        archive = output / (name + "-" + version + ".tar.gz")
        files = sorted(file for file in package.rglob("*") if file.is_file())
        with tarfile.open(archive, "w:gz") as tar:
            for file in files:
                tar.add(file, arcname=file.relative_to(package).as_posix(), recursive=False)
        results.append({"name": name, "version": version, "artifact": archive.name,
                        "sha256": hashlib.sha256(archive.read_bytes()).hexdigest(),
                        "files": [file.relative_to(package).as_posix() for file in files],
                        "publicCode": "Dart framework integration and native plugin registration/adapters"})
    (output / "manifest.json").write_text(json.dumps(results, indent=2) + "\n")
    print(json.dumps([{"name": entry["name"], "version": entry["version"], "files": len(entry["files"])} for entry in results]))


if __name__ == "__main__":
    main()
