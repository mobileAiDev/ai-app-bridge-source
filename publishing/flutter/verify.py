#!/usr/bin/env python3
"""Build isolated Flutter consumers using the frozen distribution packages."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tarfile


def run(command, cwd, log, env):
    with log.open("w") as stream:
        subprocess.run(command, cwd=cwd, env=env, stdout=stream,
                       stderr=subprocess.STDOUT, check=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--packages", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--platform", choices=("android", "ios-pods", "ios-spm"), required=True)
    parser.add_argument("--flutter", type=Path, required=True)
    parser.add_argument("--maven-repository")
    args = parser.parse_args()
    root = Path(__file__).resolve().parents[2]
    output = args.output.resolve()
    output.mkdir(parents=True, exist_ok=False)
    env = os.environ.copy()
    env["NO_PROXY"] = env["no_proxy"] = "localhost,127.0.0.1,::1"
    flutter = str(args.flutter.resolve())
    manifests = json.loads((args.packages / "manifest.json").read_text())
    for manifest in manifests:
        archive = args.packages / manifest["artifact"]
        if hashlib.sha256(archive.read_bytes()).hexdigest() != manifest["sha256"]:
            raise ValueError("Flutter archive checksum mismatch")
        package = output / "packages" / manifest["name"]
        package.mkdir(parents=True)
        with tarfile.open(archive) as tar:
            for member in tar.getmembers():
                if not member.isfile() or member.name.startswith("/") or ".." in Path(member.name).parts:
                    raise ValueError("Unexpected Flutter archive entry")
            tar.extractall(package)
    app = output / "consumer"
    app.mkdir()
    sample = root / "examples/flutter-workflow-sample"
    shutil.copytree(sample / "lib", app / "lib")
    pubspec = (sample / "pubspec.yaml").read_text()
    pubspec = pubspec.replace("path: ../../flutter/ai_app_bridge_flutter",
                              "path: ../packages/ai_app_bridge_flutter")
    pubspec = pubspec.replace("dev_dependencies:\n", "dev_dependencies:\n"
                              "  ai_app_bridge_test:\n    path: ../packages/ai_app_bridge_test\n"
                              "  integration_test:\n    sdk: flutter\n")
    if args.platform != "android":
        spm = "true" if args.platform == "ios-spm" else "false"
        pubspec = pubspec.replace("  uses-material-design: true", "  uses-material-design: true\n"
                                  f"  config:\n    enable-swift-package-manager: {spm}")
    (app / "pubspec.yaml").write_text(pubspec)
    results = []
    if args.platform == "android":
        if not args.maven_repository:
            raise ValueError("Android verification requires an explicit Maven repository")
        shutil.copytree(sample / "android", app / "android",
                        ignore=shutil.ignore_patterns("build", ".gradle", "local.properties"))
        settings = app / "android/settings.gradle.kts"
        settings.write_text(settings.read_text().split('include(":ai-app-bridge-android")')[0]
                            .replace('version "8.9.1"', 'version "9.1.0"')
                            .replace('version "2.1.0"', 'version "2.4.0"'))
        wrapper = app / "android/gradle/wrapper/gradle-wrapper.properties"
        wrapper.write_text(wrapper.read_text().replace("gradle-8.13-all.zip", "gradle-9.3.1-all.zip"))
        build = app / "android/build.gradle.kts"
        build.write_text('''allprojects {
    repositories {
        exclusiveContent {
            forRepository { maven { url = uri("%s") } }
            filter { includeGroup("com.github.mobileAiDev.ai-app-bridge") }
        }
        google()
        mavenCentral()
    }
}
val newBuildDir = rootProject.layout.buildDirectory.dir("../../build").get()
rootProject.layout.buildDirectory.value(newBuildDir)
subprojects {
    layout.buildDirectory.value(newBuildDir.dir(project.name))
}
subprojects {
    evaluationDependsOn(":app")
}
tasks.register<Delete>("clean") { delete(rootProject.layout.buildDirectory) }
''' % args.maven_repository)
        (app / "integration_test").mkdir()
        (app / "integration_test/bridge_test.dart").write_text(
            "import 'package:ai_app_bridge_test/ai_app_bridge_test.dart';\n"
            "import 'package:bridge_workflow_lab/main.dart' as app;\n"
            "void main() => aiAppBridgeTest(app.main);\n")
        modes = [("debug", ["--debug"], True),
                 ("profile", ["--profile"], False),
                 ("profile-enabled", ["--profile", "--dart-define=AI_APP_BRIDGE_PROFILE=true"], True),
                 ("release", ["--release"], False),
                 ("integration-test", ["--debug", "-t", "integration_test/bridge_test.dart"], True)]
        sdk = Path(env.get("ANDROID_HOME", str(Path.home() / "Library/Android/sdk")))
        analyzer = sdk / "cmdline-tools/latest/bin/apkanalyzer"
        for name, options, expected in modes:
            run([flutter, "build", "apk", *options], app, output / (name + ".log"), env)
            mode = "profile" if name.startswith("profile") else "release" if name == "release" else "debug"
            artifact = output / (name + ".apk")
            shutil.copyfile(app / f"build/app/outputs/flutter-apk/app-{mode}.apk", artifact)
            dex = subprocess.check_output([str(analyzer), "dex", "packages", "--defined-only", str(artifact)],
                                          env=env, text=True)
            (output / (name + "-dex.txt")).write_text(dex)
            present = any(line.split()[-1:] == ["io.github.mobileaidev.aiappbridge.android.AiAppBridge"]
                          for line in dex.splitlines())
            if present != expected:
                raise AssertionError(f"{name}: SDK presence {present}, expected {expected}")
            results.append({"mode": name, "sdkPresent": present,
                            "sha256": hashlib.sha256(artifact.read_bytes()).hexdigest()})
            (output / "report.json").write_text(json.dumps(results, indent=2) + "\n")
            print(name + " built and SDK inclusion verified", flush=True)
    else:
        run([flutter, "create", "--platforms=ios", "--no-pub", "--project-name", "bridge_workflow_lab",
             "--org", "io.github.mobileaidev", "."], app, output / "create.log", env)
        # Keep the explicit consumer dependencies and project-local SPM choice.
        (app / "pubspec.yaml").write_text(pubspec)
        for mode, options in (("simulator-debug", ["--simulator", "--debug"]),
                              ("device-release", ["--release"])):
            run([flutter, "build", "ios", "--no-codesign", *options], app, output / (mode + ".log"), env)
            platform = "iphonesimulator" if mode.startswith("simulator") else "iphoneos"
            product = app / "build/ios" / platform / "Runner.app"
            binary = product / "Frameworks/AiAppBridgeIOSRuntime.framework/AiAppBridgeIOSRuntime"
            if not binary.is_file():
                raise AssertionError("Flutter iOS app did not embed the runtime framework")
            results.append({"mode": mode, "application": str(product),
                            "runtimeSha256": hashlib.sha256(binary.read_bytes()).hexdigest()})
            (output / "report.json").write_text(json.dumps(results, indent=2) + "\n")
            print(mode + " built with the binary runtime", flush=True)


if __name__ == "__main__":
    main()
