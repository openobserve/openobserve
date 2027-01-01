plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

fun env(name: String, default: String) = System.getenv(name)?.ifEmpty { null } ?: default

val o2SdkVersion = env("O2_ANDROID_SDK_VERSION", "0.2.0")
val ddSdkVersion = env("DD_ANDROID_SDK_VERSION", "3.17.0")

android {
    namespace = "com.o2coexist"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.o2coexist"
        minSdk = 24
        targetSdk = 35
        versionCode = 1
        versionName = "1.0"

        buildConfigField("String", "OO_HOST", "\"${env("O2_RUM_HOST", "http://10.0.2.2:5080")}\"")
        buildConfigField("String", "OO_ORG", "\"${env("O2_RUM_ORG", "default")}\"")
        buildConfigField("String", "OO_TOKEN", "\"${env("O2_RUM_TOKEN", "REPLACE_ME")}\"")
        buildConfigField("String", "OO_ENV", "\"${env("O2_RUM_ENV", "testing")}\"")
        buildConfigField("String", "DD_INTAKE", "\"${env("DD_INTAKE_URL", "http://10.0.2.2:5199")}\"")
    }

    buildFeatures { buildConfig = true }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
}

// A transitive androidx.core 1.17+ needs a newer Android Gradle Plugin than this fixture uses.
configurations.all { resolutionStrategy.force("androidx.core:core:1.15.0", "androidx.core:core-ktx:1.15.0") }

dependencies {
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")

    for (module in listOf("rum", "logs", "session-replay", "okhttp", "trace", "webview", "ndk")) {
        implementation("ai.openobserve:o2-sdk-android-$module:$o2SdkVersion")
        implementation("com.datadoghq:dd-sdk-android-$module:$ddSdkVersion")
    }
}
