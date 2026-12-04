import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins { kotlin("jvm") version "2.1.21" }

kotlin {
    compilerOptions { jvmTarget.set(JvmTarget.JVM_17) }
    sourceSets {
        main {
            kotlin.setSrcDirs(listOf("../api", "."))
            kotlin.exclude("src/test/**", "build/**")
        }
        test { kotlin.setSrcDirs(listOf("src/test/kotlin")) }
    }
}
java {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
}
dependencies {
    implementation("opensquadron:chaincore:0.1.0")
    testImplementation(platform("org.junit:junit-bom:5.12.2"))
    testImplementation("org.junit.jupiter:junit-jupiter")
    testImplementation(kotlin("test-junit5"))
    testRuntimeOnly("org.junit.platform:junit-platform-launcher")
}
val repositoryRoot = layout.projectDirectory.dir("../../../../../../../../..")
tasks.test {
    useJUnitPlatform()
    systemProperty("opensquadron.repoRoot", repositoryRoot.asFile.absolutePath)
    inputs.dir(repositoryRoot.dir("packages/contracts/fixtures/core"))
    inputs.dir(layout.projectDirectory.dir("assets"))
}
