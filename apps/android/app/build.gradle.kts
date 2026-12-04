import com.android.build.api.variant.ApplicationVariant
import groovy.json.JsonSlurper
import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
    alias(libs.plugins.kotlin.compose)
}

// ---------------------------------------------------------------------------------------------
// Inputs from the rest of the repository (see README.md, "What the build reads").
// ---------------------------------------------------------------------------------------------

val repoRoot: Directory = rootProject.layout.projectDirectory.dir("../..")
val tokensOut: Directory = repoRoot.dir("packages/ui-tokens/out")
val tokenFonts: Directory = repoRoot.dir("packages/ui-tokens/fonts")
val brandRes: Directory = repoRoot.dir("packages/ui-tokens/brand/android")
val contractFixtures: Directory = repoRoot.dir("packages/contracts/fixtures")
val panelIdSchema: RegularFile = repoRoot.file("packages/contracts/schema/core/DetailPanelId.json")
val sourceRoot: Directory = layout.projectDirectory.dir("src/main/kotlin/opensquadron")

/** A decision from docs/decisions/owner.json: the owner's answer once given, otherwise the default. */
fun ownerDecision(key: String): Map<*, *> {
    val file = repoRoot.file("docs/decisions/owner.json").asFile
    val decisions = (JsonSlurper().parse(file) as Map<*, *>)["decisions"] as List<*>
    val decision = decisions.map { it as Map<*, *> }.singleOrNull { it["key"] == key }
        ?: throw GradleException("docs/decisions/owner.json has no decision with key \"$key\"")
    val answer = decision["answer"] as? Map<*, *>
    return if (decision["answered"] == true && answer != null) answer else decision["default"] as Map<*, *>
}

val appId = ownerDecision("appId")["androidApplicationId"] as String
val webHost = ownerDecision("domain")["host"] as String
val serverUrl: String = providers.gradleProperty("opensquadron.serverUrl")
    .orElse(providers.environmentVariable("OPENSQUADRON_SERVER_URL"))
    .getOrElse("")
val versionNameValue: String = providers.gradleProperty("opensquadron.versionName").getOrElse("0.1.0")
val versionCodeValue: Int = providers.gradleProperty("opensquadron.versionCode").getOrElse("1").toInt()
// The push service is enabled only when Firebase config is present (task A-12).
val pushEnabled = layout.projectDirectory.file("google-services.json").asFile.exists()

android {
    namespace = "opensquadron.app"
    compileSdk = 35

    defaultConfig {
        applicationId = appId
        minSdk = 26
        targetSdk = 35
        versionCode = versionCodeValue
        versionName = versionNameValue
        manifestPlaceholders["webHost"] = webHost
        manifestPlaceholders["pushEnabled"] = pushEnabled.toString()
        buildConfigField("String", "WEB_HOST", "\"$webHost\"")
        buildConfigField("String", "SERVER_URL", "\"$serverUrl\"")
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"))
        }
    }

    sourceSets {
        getByName("main") {
            kotlin.srcDir(tokensOut)
            res.srcDir(brandRes)
        }
        getByName("debug") {
            // The debug manifest sits with the fixture server it registers.
            manifest.srcFile("src/debug/kotlin/opensquadron/fixture/AndroidManifest.xml")
        }
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    packaging {
        resources.excludes += "/META-INF/{AL2.0,LGPL2.1}"
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_17)
    }
}

// data/fixture carries its own standalone JVM build (A-23a): its tests and Gradle scripts are not app code.
tasks.withType<org.jetbrains.kotlin.gradle.tasks.KotlinCompile>().configureEach {
    exclude("opensquadron/data/fixture/src/**", "opensquadron/data/fixture/build/**", "**/*.kts")
}

dependencies {
    implementation(platform(libs.androidx.compose.bom))
    implementation(libs.androidx.compose.ui)
    implementation(libs.androidx.compose.ui.text)
    implementation(libs.androidx.compose.foundation)
    implementation(libs.androidx.compose.animation)
    implementation(libs.androidx.compose.material3)
    implementation(libs.androidx.activity.compose)
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.navigation.compose)
    // chaincore (contract model, decoders, transaction builders) through the composite build.
    implementation("opensquadron:chaincore:0.1.0")
}

// ---------------------------------------------------------------------------------------------
// Generated sources and resources.
// ---------------------------------------------------------------------------------------------

/**
 * Writes `opensquadron.shell.generated.ShellRegistry` from the folders `feature/<name>/Feature.kt`
 * and `panel/<id>/Panel.kt`. Each file declares one top-level object in package
 * `opensquadron.feature.<name>` or `opensquadron.panel.<id>`. Panels follow the order of
 * `DetailPanelId` in packages/contracts.
 */
abstract class GenerateShellRegistry : DefaultTask() {
    @get:InputFiles
    @get:PathSensitive(PathSensitivity.RELATIVE)
    abstract val featureFiles: ConfigurableFileCollection

    @get:InputFiles
    @get:PathSensitive(PathSensitivity.RELATIVE)
    abstract val panelFiles: ConfigurableFileCollection

    @get:InputFile
    @get:PathSensitive(PathSensitivity.NONE)
    abstract val panelIds: RegularFileProperty

    @get:OutputDirectory
    abstract val outputDir: DirectoryProperty

    private val folderName = Regex("^[a-z][a-z0-9]*$")
    private val packageLine = Regex("^package\\s+([A-Za-z0-9_.]+)", RegexOption.MULTILINE)
    private val topLevelObject = Regex(
        "^(?:public\\s+|internal\\s+)?(?:data\\s+)?object\\s+([A-Za-z_][A-Za-z0-9_]*)",
        RegexOption.MULTILINE,
    )

    private fun entry(file: File, kind: String): Pair<String, String> {
        val folder = file.parentFile.name
        val where = "$kind/$folder/${file.name}"
        if (!folderName.matches(folder)) {
            throw GradleException("$where: folder name must be lower case letters and digits")
        }
        val text = file.readText()
        val pkg = packageLine.find(text)?.groupValues?.get(1)
        val expected = "opensquadron.$kind.$folder"
        if (pkg != expected) throw GradleException("$where: package must be $expected, found ${pkg ?: "none"}")
        val objects = topLevelObject.findAll(text).map { it.groupValues[1] }.toList()
        if (objects.size != 1) {
            throw GradleException("$where: declare exactly one top-level object, found ${objects.size}")
        }
        return folder to "$expected.${objects.single()}"
    }

    @TaskAction
    fun generate() {
        val schema = JsonSlurper().parse(panelIds.get().asFile) as Map<*, *>
        val order = (schema["enum"] as List<*>).map { it as String }
        val features = featureFiles.files.map { entry(it, "feature") }.sortedBy { it.first }
        val panels = panelFiles.files.map { entry(it, "panel") }
        panels.firstOrNull { it.first !in order }?.let {
            throw GradleException("panel/${it.first}: not a DetailPanelId; known ids are ${order.joinToString()}")
        }
        val orderedPanels = panels.sortedBy { order.indexOf(it.first) }

        val out = outputDir.get().asFile.resolve("opensquadron/shell/generated")
        out.mkdirs()
        val text = buildString {
            appendLine("// Generated by the generate<Variant>ShellRegistry Gradle task from the feature/ and panel/ folders. Do not edit.")
            appendLine("package opensquadron.shell.generated")
            appendLine()
            appendLine("import opensquadron.shell.DetailPanel")
            appendLine("import opensquadron.shell.Feature")
            appendLine()
            appendLine("object ShellRegistry {")
            appendLine("    /** One entry per folder under feature/, sorted by folder name. */")
            appendLine("    val features: List<Feature> = listOf(")
            features.forEach { appendLine("        ${it.second},") }
            appendLine("    )")
            appendLine()
            appendLine("    /** One entry per folder under panel/, in DetailPanelId order. */")
            appendLine("    val panels: List<DetailPanel<*>> = listOf(")
            orderedPanels.forEach { appendLine("        ${it.second},") }
            appendLine("    )")
            appendLine()
            appendLine("    /** DetailPanelId values in display order, from packages/contracts. */")
            appendLine("    val panelOrder: List<String> = listOf(${order.joinToString { "\"$it\"" }})")
            appendLine("}")
        }
        out.resolve("ShellRegistry.kt").writeText(text)
    }
}

/**
 * Copies the two token fonts into `font/` under the resource names `OsFontFace` declares in
 * Tokens.kt, so `R.font.<name>` follows the token file.
 */
abstract class TokenFonts : DefaultTask() {
    @get:InputFile
    @get:PathSensitive(PathSensitivity.NONE)
    abstract val tokensKt: RegularFileProperty

    @get:InputFile
    @get:PathSensitive(PathSensitivity.NONE)
    abstract val sans: RegularFileProperty

    @get:InputFile
    @get:PathSensitive(PathSensitivity.NONE)
    abstract val mono: RegularFileProperty

    @get:OutputDirectory
    abstract val outputDir: DirectoryProperty

    @TaskAction
    fun copy() {
        val names = Regex("resource\\s*=\\s*\"([a-z0-9_]+)\"")
            .findAll(tokensKt.get().asFile.readText())
            .map { it.groupValues[1] }
            .toList()
        if (names.size != 2) throw GradleException("Tokens.kt: expected 2 font resource names in OsFontFace, found ${names.size}")
        val fontDir = outputDir.get().asFile.resolve("font")
        fontDir.deleteRecursively()
        fontDir.mkdirs()
        sans.get().asFile.copyTo(fontDir.resolve("${names[0]}.ttf"))
        mono.get().asFile.copyTo(fontDir.resolve("${names[1]}.ttf"))
    }
}

/** Copies the contract fixtures into `fixtures/` for the debug assets. */
abstract class FixtureAssets : DefaultTask() {
    @get:InputDirectory
    @get:PathSensitive(PathSensitivity.RELATIVE)
    abstract val source: DirectoryProperty

    @get:OutputDirectory
    abstract val outputDir: DirectoryProperty

    @TaskAction
    fun copy() {
        val root = source.get().asFile
        val target = outputDir.get().asFile.resolve("fixtures")
        target.deleteRecursively()
        root.walkTopDown().filter { it.isFile && it.extension == "json" }.forEach {
            it.copyTo(target.resolve(it.relativeTo(root).path))
        }
    }
}

fun ApplicationVariant.taskName(prefix: String, suffix: String) =
    prefix + name.replaceFirstChar { it.uppercase() } + suffix

androidComponents {
    onVariants { variant ->
        val registry = tasks.register<GenerateShellRegistry>(variant.taskName("generate", "ShellRegistry")) {
            featureFiles.from(fileTree(sourceRoot.dir("feature")) { include("*/Feature.kt") })
            panelFiles.from(fileTree(sourceRoot.dir("panel")) { include("*/Panel.kt") })
            panelIds.set(panelIdSchema)
        }
        // Through the java source set: the Kotlin plugin compiles .kt files found there, while a
        // directory added through `sources.kotlin` is not passed to compile<Variant>Kotlin.
        variant.sources.java?.addGeneratedSourceDirectory(registry, GenerateShellRegistry::outputDir)

        val fonts = tasks.register<TokenFonts>(variant.taskName("copy", "TokenFonts")) {
            tokensKt.set(tokensOut.file("Tokens.kt"))
            sans.set(tokenFonts.file("Archivo.ttf"))
            mono.set(tokenFonts.file("MartianMono.ttf"))
        }
        variant.sources.res?.addGeneratedSourceDirectory(fonts, TokenFonts::outputDir)

        if (variant.buildType == "debug") {
            val fixtures = tasks.register<FixtureAssets>(variant.taskName("copy", "FixtureAssets")) {
                source.set(contractFixtures)
            }
            variant.sources.assets?.addGeneratedSourceDirectory(fixtures, FixtureAssets::outputDir)
        }
    }
}
