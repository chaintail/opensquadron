// Scoped CI entry point until A-00 adds this test-only dependency to the shared build.
gradle.projectsEvaluated {
    rootProject.allprojects.forEach { project ->
        if (project.name == "chaincore" && project.group.toString() == "opensquadron") {
            project.dependencies.add("testImplementation", "com.squareup.okhttp3:mockwebserver:4.12.0")
        }
    }
}
