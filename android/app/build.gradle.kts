plugins {
    id("com.android.application") version "8.11.1"
    id("org.jetbrains.kotlin.android") version "2.1.21"
    id("org.jetbrains.kotlin.plugin.compose") version "2.1.21"
}

val emulatorTest = providers.gradleProperty("emulatorTest").orNull == "true"

android {
    namespace = "desk.transit"
    compileSdk = 36

    defaultConfig {
        applicationId = "desk.transit"
        minSdk = 26
        targetSdk = 36
        versionCode = providers.environmentVariable("APK_VERSION_CODE").orNull?.toInt() ?: 1
        versionName = providers.environmentVariable("APK_VERSION").orNull ?: "dev"
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    buildTypes {
        debug { ndk { abiFilters += if (emulatorTest) "x86_64" else "arm64-v8a" } }
        release { ndk { abiFilters += "arm64-v8a" } }
    }

    if (emulatorTest) {
        sourceSets.getByName("debug") {
            manifest.srcFile("src/emulator/AndroidManifest.xml")
            res.srcDir("src/emulator/res")
            java.srcDir("src/emulator/java")
        }
        sourceSets.getByName("androidTest").java.srcDir("src/emulatorTest/java")
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    buildFeatures { compose = true }
    packaging { jniLibs { useLegacyPackaging = false } }
}

kotlin { jvmToolchain(17) }

dependencies {
    debugImplementation(files(if (emulatorTest) "libs/emulator.aar" else "libs/transit.aar"))
    releaseImplementation(files("libs/transit.aar"))
    androidTestImplementation(platform("androidx.compose:compose-bom:2025.06.01"))
    androidTestImplementation("androidx.compose.ui:ui-test-junit4")
    androidTestImplementation("androidx.test:runner:1.6.2")
    androidTestImplementation("androidx.test.ext:junit:1.2.1")
    implementation(platform("androidx.compose:compose-bom:2025.06.01"))
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.foundation:foundation")
    implementation("androidx.activity:activity-compose:1.10.1")
    implementation("androidx.core:core-ktx:1.16.0")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.9.1")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.9.1")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.10.2")
    implementation("com.google.zxing:core:3.5.3")
}
