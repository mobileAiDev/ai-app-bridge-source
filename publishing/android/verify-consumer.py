#!/usr/bin/env python3
"""Build the native Android sample against exclusively staged Maven artifacts."""

import argparse
import json
from pathlib import Path
import re
import shutil
import subprocess

from template.install import GROUP, MODULES, PLUGINS, artifact_path, read_release, require, sha256


def prepare_consumer(project, destination, repository_url, version, mode):
    shutil.copytree(project / "examples/android-native-sample", destination,
                    ignore=shutil.ignore_patterns("build", ".gradle", "local.properties"))
    metadata_sources = "gradleMetadata(); mavenPom()"
    if mode == "pom":
        metadata_sources = "mavenPom(); ignoreGradleMetadataRedirection()"
    metadata_configuration = f"metadataSources {{ {metadata_sources} }}"
    if mode in ("default", "jitpack-markers"):
        metadata_configuration = ""
    binary_repository = f'''
        exclusiveContent {{
            forRepository {{
                maven {{
                    url = uri("{repository_url}")
                    {metadata_configuration}
                }}
            }}
            filter {{
                includeGroup("{GROUP}")
                includeGroup("{PLUGINS[0]}")
                includeGroup("{PLUGINS[1]}")
            }}
        }}
'''
    resolution = ""
    if mode != "markers":
        plugin_artifact = "ai-app-bridge-gradle-plugin"
        if mode == "jitpack-markers":
            plugin_artifact = "${requested.id.id}.gradle.plugin"
        resolution = f'''
    resolutionStrategy {{
        eachPlugin {{
            if (requested.id.id in setOf("{PLUGINS[0]}", "{PLUGINS[1]}")) {{
                useModule("{GROUP}:{plugin_artifact}:${{requested.version}}")
            }}
        }}
    }}
'''
    settings = f'''pluginManagement {{
    repositories {{
        {binary_repository}
        google()
        mavenCentral()
        gradlePluginPortal()
    }}
    {resolution}
}}
dependencyResolutionManagement {{
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {{
        {binary_repository}
        google()
        mavenCentral()
    }}
}}
rootProject.name = "binary-publication-consumer-{mode}"
include(":app")
'''
    (destination / "settings.gradle.kts").write_text(settings)
    app_build = destination / "app/build.gradle.kts"
    build = "import java.security.MessageDigest\n\n" + app_build.read_text()
    for plugin in PLUGINS:
        build = build.replace(f'id("{plugin}")', f'id("{plugin}") version "{version}"')
    build, count = re.subn(r'project\(":(ai-app-bridge[^"]+)"\)',
                          lambda match: f'"{GROUP}:{match.group(1)}:{version}"', build)
    require(count == 4, "Sample project dependencies changed, update consumer verification")
    build += '''
tasks.register("verifyBinaryArtifacts") {
    doLast {
        val configurationsToCheck = listOf("debugRuntimeClasspath", "debugAndroidTestRuntimeClasspath")
        val appArtifacts = configurationsToCheck.flatMap {
            configurations.getByName(it).resolvedConfiguration.resolvedArtifacts
        }
        val pluginArtifacts = buildscript.configurations.getByName("classpath").resolvedConfiguration.resolvedArtifacts
        val bridgeArtifacts = (appArtifacts + pluginArtifacts).filter {
            it.moduleVersion.id.group == "com.github.mobileAiDev.ai-app-bridge"
        }.distinctBy { it.moduleVersion.id.toString() }
        val result = bridgeArtifacts.map {
            val digest = MessageDigest.getInstance("SHA-256").digest(it.file.readBytes())
            mapOf("module" to it.moduleVersion.id.name, "version" to it.moduleVersion.id.version,
                  "file" to it.file.absolutePath, "sha256" to digest.joinToString("") { byte -> "%02x".format(byte) })
        }
        layout.buildDirectory.file("binary-artifacts.json").get().asFile.apply {
            parentFile.mkdirs()
            writeText(groovy.json.JsonOutput.prettyPrint(groovy.json.JsonOutput.toJson(result)) + "\\n")
        }
    }
}
'''
    app_build.write_text(build)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--release", type=Path, required=True)
    repository_source = parser.add_mutually_exclusive_group(required=True)
    repository_source.add_argument("--maven-repository", type=Path)
    repository_source.add_argument("--jitpack", action="store_true")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    manifest, payload = read_release(args.release.resolve())
    repository_url = "https://jitpack.io"
    modes = ("default", "module", "pom", "jitpack-markers")
    if args.maven_repository:
        repository = args.maven_repository.resolve()
        require(all((repository / name).read_bytes() == data for name, data in payload.items()), "Installed repository differs")
        repository_url = repository.as_uri()
        modes = ("module", "pom", "markers")
    project = Path(__file__).resolve().parents[2]
    output = args.output.resolve()
    output.mkdir(parents=True, exist_ok=False)
    results = []
    for mode in modes:
        destination = output / mode
        prepare_consumer(project, destination, repository_url, manifest["version"], mode)
        command = [str(project / "gradlew"), "-p", str(destination), "--no-daemon", "--console=plain",
                   ":app:assembleDebug", ":app:assembleDebugAndroidTest", ":app:verifyBinaryArtifacts"]
        with (output / f"{mode}.log").open("w") as log:
            subprocess.run(command, stdout=log, stderr=subprocess.STDOUT, check=True)
        artifacts = json.loads((destination / "app/build/binary-artifacts.json").read_text())
        require({artifact["module"] for artifact in artifacts} == set(MODULES), "Consumer did not resolve all eight modules")
        for artifact in artifacts:
            name = artifact_path(GROUP, artifact["module"], manifest["version"], MODULES[artifact["module"]])
            require(artifact["version"] == manifest["version"], "Consumer resolved a different release")
            require(artifact["sha256"] == sha256(payload[name]), "Consumer binary bytes differ")
        apks = sorted((destination / "app/build/outputs/apk").rglob("*.apk"))
        require(len(apks) == 2, "Expected application and instrumentation APKs")
        results.append({"mode": mode, "artifacts": artifacts,
                        "apks": [{"path": str(apk), "sha256": sha256(apk.read_bytes())} for apk in apks]})
        (output / "report.json").write_text(json.dumps(results, indent=2) + "\n")
        print(f"{mode}: eight artifacts verified, two APKs built", flush=True)


if __name__ == "__main__":
    main()
