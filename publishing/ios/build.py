#!/usr/bin/env python3
"""Build a source-free iOS runtime XCFramework with public Swift interfaces."""

import argparse
import hashlib
import json
from pathlib import Path
import re
import shutil
import subprocess

PACKAGE = '''// swift-tools-version: 5.9
import PackageDescription
let package = Package(
    name: "AiAppBridgeIOSRuntime",
    platforms: [.iOS(.v13)],
    products: [.library(name: "AiAppBridgeIOSRuntime", type: .dynamic, targets: ["AiAppBridgeIOSRuntime"])],
    targets: [
        .target(name: "SegmentedFactStoreC", path: "Sources/SegmentedFactStoreC", publicHeadersPath: "include"),
        .target(name: "AiAppBridgeFactStoreC", dependencies: ["SegmentedFactStoreC"], path: "Sources/AiAppBridgeFactStoreC", publicHeadersPath: "include", linkerSettings: [.linkedFramework("Foundation")]),
        .target(name: "AiAppBridgeIOSRuntime", dependencies: ["AiAppBridgeFactStoreC"], path: "Sources/AiAppBridgeIOS")
    ]
)
'''


def run(command, directory, log):
    with log.open("w") as stream:
        subprocess.run(command, cwd=directory, stdout=stream, stderr=subprocess.STDOUT, check=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    project = Path(__file__).resolve().parents[2]
    output = args.output.resolve()
    output.mkdir(parents=True, exist_ok=False)
    source = output / "source"
    source.mkdir()
    shutil.copytree(project / "ios/ai-app-bridge-ios/Sources", source / "Sources")
    for name in ("AutomaticLogCapture.swift", "SegmentedFactStore.swift"):
        file = source / "Sources/AiAppBridgeIOS" / name
        file.write_text(file.read_text().replace("import AiAppBridgeFactStoreC", "@_implementationOnly import AiAppBridgeFactStoreC"))
    (source / "Package.swift").write_text(PACKAGE)
    wrapper = project / "publishing/ios/AiAppBridge.swift"
    public_types = set()
    for file in (source / "Sources/AiAppBridgeIOS").rglob("*.swift"):
        public_types.update(re.findall(r"^public (?:final )?(?:class|struct|enum|typealias) (\w+)", file.read_text(), re.MULTILINE))
    wrapper_types = set(re.findall(r"^public (?:final )?(?:class|typealias) (\w+)", wrapper.read_text(), re.MULTILINE))
    if public_types != wrapper_types:
        raise ValueError("Public iOS type list changed, update and verify the Swift wrapper")
    frameworks = []
    for name, platform, sdk in (("device", "iOS", "iphoneos"), ("simulator", "iOS Simulator", "iphonesimulator")):
        archive = output / (name + ".xcarchive")
        derived = output / (name + "-derived")
        run(["xcodebuild", "-scheme", "AiAppBridgeIOSRuntime", "-configuration", "Release",
             "-destination", "generic/platform=" + platform, "-archivePath", str(archive),
             "-derivedDataPath", str(derived), "archive", "BUILD_LIBRARY_FOR_DISTRIBUTION=YES",
             "SKIP_INSTALL=NO", "SWIFT_ACTIVE_COMPILATION_CONDITIONS=DEBUG", "CODE_SIGNING_ALLOWED=NO",
             "IPHONEOS_DEPLOYMENT_TARGET=13.0", "SWIFT_VERSION=5.0", "ONLY_ACTIVE_ARCH=NO"],
            source, output / (name + ".log"))
        framework = archive / "Products/usr/local/lib/AiAppBridgeIOSRuntime.framework"
        products = derived / "Build/Intermediates.noindex/ArchiveIntermediates/AiAppBridgeIOSRuntime/BuildProductsPath"
        module = products / ("Release-" + sdk) / "AiAppBridgeIOSRuntime.swiftmodule"
        target = framework / "Modules/AiAppBridgeIOSRuntime.swiftmodule"
        target.mkdir(parents=True)
        interfaces = list(module.glob("*.swiftinterface"))
        for interface in interfaces:
            if interface.name.endswith((".private.swiftinterface", ".package.swiftinterface")):
                continue
            text = interface.read_text()
            if "import AiAppBridgeFactStoreC" in text or "import SegmentedFactStoreC" in text:
                raise ValueError("Internal C module leaked into the public Swift interface")
            shutil.copyfile(interface, target / interface.name)
        if not list(target.glob("*.swiftinterface")):
            raise ValueError("Missing Swift interfaces")
        frameworks.append(framework)
    xcframework = output / "AiAppBridgeIOSRuntime.xcframework"
    command = ["xcodebuild", "-create-xcframework"]
    for framework in frameworks:
        command.extend(["-framework", str(framework)])
    command.extend(["-output", str(xcframework)])
    run(command, project, output / "xcframework.log")
    archive = output / "AiAppBridgeIOSRuntime.xcframework.zip"
    subprocess.run(["ditto", "-c", "-k", "--keepParent", "--norsrc", str(xcframework), str(archive)], check=True)
    version_file = project / "ios/ai-app-bridge-ios/Sources/AiAppBridgeIOS/AiAppBridge.swift"
    version = re.search(r'private let bridgeVersion = "([^"]+)"', version_file.read_text()).group(1)
    manifest = {"version": version, "artifact": archive.name,
                "sha256": hashlib.sha256(archive.read_bytes()).hexdigest(),
                "toolchain": subprocess.check_output(["xcodebuild", "-version"], text=True).strip(),
                "publicTypes": sorted(public_types), "deploymentTarget": "13.0", "runtimeDebugCode": True,
                "activation": "The public Swift wrapper compiles start() using the consumer DEBUG condition"}
    (output / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
    print(json.dumps(manifest, indent=2))


if __name__ == "__main__":
    main()
