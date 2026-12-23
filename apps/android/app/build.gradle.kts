plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.plugin.compose")
}

val tokens = rootDir.resolve("../../packages/tokens")
val core = layout.buildDirectory.dir("generated/astra-core").get().asFile

android {
    namespace = "ai.mindify.astra"
    compileSdk {
        version = release(37) { minorApiLevel = 1 }
    }
    ndkVersion = "28.2.13676358"

    defaultConfig {
        // Not the Tauri app's id (ai.mindify.astra), so both can be on one phone while this one is a preview.
        applicationId = "ai.mindify.astra.preview"
        minSdk = 29
        targetSdk = 37
        versionCode = 1
        versionName = "0.8.2"
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
        ndk { abiFilters += listOf("arm64-v8a", "x86_64") }
    }

    sourceSets {
        getByName("main") {
            kotlin.directories.add(core.resolve("kotlin").path)
            kotlin.directories.add(tokens.resolve("src/generated/native/android").path)
            res.directories.add(tokens.resolve("native").path)
            jniLibs.directories.add(core.resolve("jniLibs").path)
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    lint {
        warningsAsErrors = false
        abortOnError = true
        // The bindings are generated.
        disable += "NewerVersionAvailable"
    }
}

// The Rust core and its Kotlin bindings. Cargo works out what is stale, so this always runs.
val buildCore = tasks.register<Exec>("buildCore") {
    description = "Builds crates/astra-mobile for Android and writes its Kotlin bindings."
    commandLine(rootDir.resolve("build-core.sh").path, core.path)
    environment("ANDROID_NDK_HOME", androidComponents.sdkComponents.ndkDirectory.get().asFile.path)
}
tasks.named("preBuild") { dependsOn(buildCore) }

dependencies {
    implementation(platform("androidx.compose:compose-bom:2026.12.00"))
    implementation("androidx.compose.foundation:foundation")
    implementation("androidx.compose.ui:ui")
    implementation("androidx.activity:activity-compose:1.13.0")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.11.1")
    implementation("androidx.lifecycle:lifecycle-viewmodel-ktx:2.11.1")
    implementation("androidx.browser:browser:1.10.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.11.0")
    // What the generated bindings call the Rust library through.
    implementation("net.java.dev.jna:jna:5.19.1@aar")

    debugImplementation("androidx.compose.ui:ui-test-manifest")
    androidTestImplementation(platform("androidx.compose:compose-bom:2026.12.00"))
    androidTestImplementation("androidx.compose.ui:ui-test-junit4")
    androidTestImplementation("androidx.test.ext:junit:1.3.0")
    androidTestImplementation("androidx.test:runner:1.7.0")
}
