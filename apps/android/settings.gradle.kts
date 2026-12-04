// OpenSquadron Android build. Run from CI only; see README.md for the commands.

pluginManagement {
    repositories {
        google {
            content {
                includeGroupByRegex("com\\.android.*")
                includeGroupByRegex("com\\.google.*")
                includeGroupByRegex("androidx.*")
            }
        }
        mavenCentral()
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
    }
}

rootProject.name = "opensquadron-android"

include(":app")

// chaincore is a plain JVM build of its own (task A-00). It joins as a composite build once its folder exists.
if (file("chaincore/settings.gradle.kts").exists()) {
    includeBuild("chaincore")
}
