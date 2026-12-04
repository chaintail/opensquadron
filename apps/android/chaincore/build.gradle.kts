import org.gradle.api.tasks.PathSensitivity
import org.gradle.api.tasks.testing.Test
import org.gradle.api.tasks.testing.TestDescriptor
import org.gradle.api.tasks.testing.TestOutputEvent
import org.gradle.api.tasks.testing.TestOutputListener
import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    `java-library`
    kotlin("jvm") version "2.1.21"
    kotlin("plugin.serialization") version "2.1.21"
}

group = "opensquadron"
version = "0.1.0"

// This is also the composite-build dependency coordinate: opensquadron:chaincore.
val areas = listOf(
    "rpc",
    "accounts",
    "model",
    "tx/vote",
    "tx/execute",
    "tx/wire",
    "tx/create",
    "decode/core",
    "decode/extra",
    "decode/percolator",
    "decode/phoenix",
    "verify",
)

val repositoryRoot = layout.projectDirectory.dir("../../..")

// QA-02: the differential decode suite (Kotlin against the TypeScript hashes of the committed
// vectors and the 500-message corpus) lives with its harness under tools/proof/diff.
val differentialDiff = repositoryRoot.dir("tools/proof/diff")
val differentialTests = differentialDiff.dir("kotlin/src/test/kotlin")
val differentialCorpus = differentialDiff.dir("corpus")

// Bytecode 17 from whichever JDK (17 or newer) runs Gradle: CI uses 17, the run-box gate 21.
// A toolchain request would need that exact JDK installed or a download resolver.
java {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
}

tasks.withType<JavaCompile>().configureEach {
    options.release.set(17)
}

kotlin {
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_17)
        freeCompilerArgs.add("-Xjdk-release=17")
    }
    sourceSets {
        main {
            kotlin.setSrcDirs(areas.map { "$it/src/main/kotlin" })
        }
        test {
            kotlin.setSrcDirs(areas.map { "$it/src/test/kotlin" } + listOf(
                "testsupport/src/main/kotlin",
                "testsupport/src/test/kotlin",
            ) + listOfNotNull(differentialTests.asFile.takeIf { it.isDirectory }?.path))
        }
    }
}

sourceSets {
    main {
        java.setSrcDirs(areas.map { "$it/src/main/java" })
        resources.setSrcDirs(areas.map { "$it/src/main/resources" })
    }
    test {
        java.setSrcDirs(areas.map { "$it/src/test/java" })
        resources.setSrcDirs(areas.map { "$it/src/test/resources" } +
            "testsupport/src/test/resources")
    }
}

dependencies {
    api("org.jetbrains.kotlinx:kotlinx-serialization-json:1.8.1")
    testImplementation(platform("org.junit:junit-bom:5.12.2"))
    testImplementation("org.junit.jupiter:junit-jupiter")
    testImplementation(kotlin("test-junit5"))
    // RPC tests (A-02) serve recorded JSON-RPC replies from a local HTTP server.
    testImplementation("com.squareup.okhttp3:mockwebserver:4.12.0")
    testRuntimeOnly("org.junit.platform:junit-platform-launcher")
}

tasks.withType<Test>().configureEach {
    useJUnitPlatform()
    systemProperty("opensquadron.repoRoot", repositoryRoot.asFile.absolutePath)
    // External data must invalidate the test result even when Kotlin did not change.
    inputs.dir(repositoryRoot.dir("packages/vectors/out"))
        .withPathSensitivity(PathSensitivity.RELATIVE)
    inputs.dir(repositoryRoot.dir("packages/contracts/fixtures/core"))
        .withPathSensitivity(PathSensitivity.RELATIVE)
    if (differentialCorpus.asFile.isDirectory) {
        inputs.dir(differentialCorpus).withPathSensitivity(PathSensitivity.RELATIVE)
    }
    // The differential suite prints one QA02-KOTLIN-DIFF digest line; it goes to the build log.
    val log = logger
    addTestOutputListener(object : TestOutputListener {
        override fun onOutput(descriptor: TestDescriptor, event: TestOutputEvent) {
            if (event.message.startsWith("QA02-KOTLIN-DIFF")) log.lifecycle(event.message.trimEnd())
        }
    })
    reports.junitXml.required.set(true)
    reports.html.required.set(true)
    testLogging {
        events("failed", "skipped")
    }
}
