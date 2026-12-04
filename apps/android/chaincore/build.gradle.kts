import org.gradle.api.tasks.PathSensitivity
import org.gradle.api.tasks.testing.Test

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

kotlin {
    jvmToolchain(17)
    sourceSets {
        main {
            kotlin.setSrcDirs(areas.map { "$it/src/main/kotlin" })
        }
        test {
            kotlin.setSrcDirs(areas.map { "$it/src/test/kotlin" } + listOf(
                "testsupport/src/main/kotlin",
                "testsupport/src/test/kotlin",
            ))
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
    testRuntimeOnly("org.junit.platform:junit-platform-launcher")
}

val repositoryRoot = layout.projectDirectory.dir("../../..")

tasks.withType<Test>().configureEach {
    useJUnitPlatform()
    systemProperty("opensquadron.repoRoot", repositoryRoot.asFile.absolutePath)
    // External data must invalidate the test result even when Kotlin did not change.
    inputs.dir(repositoryRoot.dir("packages/vectors/out"))
        .withPathSensitivity(PathSensitivity.RELATIVE)
    inputs.dir(repositoryRoot.dir("packages/contracts/fixtures/core"))
        .withPathSensitivity(PathSensitivity.RELATIVE)
    reports.junitXml.required.set(true)
    reports.html.required.set(true)
    testLogging {
        events("failed", "skipped")
    }
}
