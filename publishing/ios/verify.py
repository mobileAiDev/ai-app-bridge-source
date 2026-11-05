#!/usr/bin/env python3
"""Compile the native sample and verify the consumer-controlled activation gate."""

import argparse
import hashlib
import json
from pathlib import Path
import re
import shutil
import subprocess


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--package", type=Path, required=True)
    parser.add_argument("--runtime", type=Path)
    parser.add_argument("--git-tag", help="Resolve the public repository at an exact tag")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    package = args.package.resolve()
    output = args.output.resolve()
    output.mkdir(parents=True, exist_ok=False)
    project = Path(__file__).resolve().parents[2]
    consumer = output / "consumer"
    shutil.copytree(project / "examples/ios-native-sample", consumer,
                    ignore=shutil.ignore_patterns("build", "xcuserdata"))
    pbxproj = consumer / "AiAppBridgeIOSSample.xcodeproj/project.pbxproj"
    contents = pbxproj.read_text()
    if 'relativePath = "../../ios/ai-app-bridge-ios";' not in contents:
        raise ValueError("Native sample package reference changed")
    if args.git_tag:
        contents = contents.replace("XCLocalSwiftPackageReference", "XCRemoteSwiftPackageReference")
        contents = contents.replace('relativePath = "../../ios/ai-app-bridge-ios";',
                                    'repositoryURL = "https://github.com/mobileAiDev/ai-app-bridge.git";\n'
                                    '            requirement = { kind = exactVersion; version = "' + args.git_tag + '"; };')
        contents = contents.replace('productName = AiAppBridgeIOS;',
                                    'package = 000000000000000000000040;\n            productName = AiAppBridgeIOS;')
    else:
        contents = contents.replace('relativePath = "../../ios/ai-app-bridge-ios";',
                                    'relativePath = "' + str(package) + '";')
    pbxproj.write_text(contents)
    results = []
    for platform, destination, sdk in (("device", "iOS", "iphoneos"), ("simulator", "iOS Simulator", "iphonesimulator")):
        for configuration in ("Debug", "Release"):
            name = platform + "-" + configuration.lower()
            derived = output / (name + "-derived")
            with (output / (name + ".log")).open("w") as log:
                subprocess.run(["xcodebuild", "-project", str(pbxproj.parent), "-scheme", "AiAppBridgeIOSSample",
                                "-configuration", configuration, "-destination", "generic/platform=" + destination,
                                "-derivedDataPath", str(derived), "build", "CODE_SIGNING_ALLOWED=NO"],
                               stdout=log, stderr=subprocess.STDOUT, check=True)
            app = derived / ("Build/Products/" + configuration + "-" + sdk) / "AiAppBridgeIOSSample.app"
            binary = app / "Frameworks/AiAppBridgeIOSRuntime.framework/AiAppBridgeIOSRuntime"
            if not binary.is_file():
                raise ValueError("Consumer did not embed the binary runtime")
            results.append({"platform": platform, "configuration": configuration,
                            "application": str(app), "embeddedRuntimeSha256": hashlib.sha256(binary.read_bytes()).hexdigest()})
            (output / "report.json").write_text(json.dumps(results, indent=2) + "\n")
            print(name + " built with the binary runtime", flush=True)
    runtime_root = args.runtime.resolve() if args.runtime else package / "Artifacts/AiAppBridgeIOSRuntime.xcframework"
    runtime = runtime_root / "ios-arm64_x86_64-simulator"
    sdk = subprocess.check_output(["xcrun", "--sdk", "iphonesimulator", "--show-sdk-path"], text=True).strip()
    activation = []
    for configuration in ("Debug", "Release"):
        sil = output / ("activation-" + configuration.lower() + ".sil")
        command = ["xcrun", "swiftc", "-module-name", "AiAppBridgeIOSAdapterProbe", "-parse-as-library",
                   "-emit-sil", "-O", "-swift-version", "5", "-target", "arm64-apple-ios15.0-simulator",
                   "-sdk", sdk, "-F", str(runtime), str(package / "Sources/AiAppBridgeIOS/AiAppBridge.swift"),
                   "-o", str(sil)]
        if configuration == "Debug":
            command.extend(["-D", "DEBUG"])
        subprocess.run(command, check=True)
        body = re.search(r"^sil [^\n]*AiAppBridgeIOSAdapterProbe[^\n]*5start7appNameySS_tF :[^\n]*\{(.*?)^}",
                         sil.read_text(), re.MULTILINE | re.DOTALL)
        if body is None:
            raise ValueError("Activation wrapper SIL was not found")
        invokes_runtime = re.search(r"AiAppBridgeIOSRuntime[^\n]*5start", body.group(1)) is not None
        if invokes_runtime != (configuration == "Debug"):
            raise ValueError("Consumer build configuration failed to gate runtime activation")
        activation.append({"configuration": configuration, "invokesRuntimeStart": invokes_runtime})
    (output / "activation.json").write_text(json.dumps(activation, indent=2) + "\n")
    print("Debug/Release activation gate verified")


if __name__ == "__main__":
    main()
