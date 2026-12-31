plugins {
    id("com.android.library")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
}

val official = file("vendor/android-native/app")
android {
    namespace = "me.yetone.alma"
    compileSdk = 36
    defaultConfig {
        minSdk = 26 // API 26–27 use the existing U-Brain client.
        buildConfigField("int", "VERSION_CODE", "706")
        buildConfigField("String", "VERSION_NAME", "\"10.51\"")
        buildConfigField("boolean", "EMBEDDED", "true")
        consumerProguardFiles(official.resolve("proguard-rules.pro"))
    }
    sourceSets["main"].setRoot(official.resolve("src/main").absolutePath)
    sourceSets["main"].java.srcDir("src/main/kotlin")
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    buildFeatures { compose = true; buildConfig = true }
}
kotlin {
    compilerOptions {
        jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
        freeCompilerArgs.addAll(listOf("-opt-in=kotlin.time.ExperimentalTime", "-opt-in=androidx.compose.material3.ExperimentalMaterial3Api", "-opt-in=androidx.compose.foundation.ExperimentalFoundationApi"))
    }
}

composeCompiler {
    stabilityConfigurationFiles.add(layout.projectDirectory.file("vendor/android-native/app/compose_stability.conf"))
}

dependencies {
    val composeBom = platform("androidx.compose:compose-bom:2025.07.00")
    implementation(composeBom)
    // sherpa-onnx (SenseVoice voice input, artifacts/SenseVoice.kt); the model itself downloads on demand.
    compileOnly(files("vendor/sherpa.aar"))
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.ui:ui-graphics")
    implementation("androidx.compose.ui:ui-tooling-preview")
    implementation("androidx.compose.foundation:foundation")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.material:material-icons-extended")
    implementation("androidx.compose.animation:animation")
    debugImplementation("androidx.compose.ui:ui-tooling")

    implementation("androidx.core:core-ktx:1.16.0")
    implementation("androidx.profileinstaller:profileinstaller:1.4.1")
    // WebViewCompat.addDocumentStartJavaScript (agents/FirewoodWeb.kt holds the kept page's sound).
    implementation("androidx.webkit:webkit:1.18.0")
    // The Android host uses the same WindowManager for folding features.
    api("androidx.window:window:1.4.0")
    // Video re-encoding (chat/VideoExport.kt), AVAssetExportSession's stand-in.
    implementation("androidx.media3:media3-transformer:1.5.1")
    implementation("androidx.media3:media3-effect:1.5.1")
    implementation("androidx.media3:media3-common:1.5.1")
    // Push: the Android counterpart of APNs (app/AlmaMessagingService.kt).
    implementation(platform("com.google.firebase:firebase-bom:33.16.0"))
    implementation("com.google.firebase:firebase-messaging")
    implementation("dev.chrisbanes.haze:haze:1.6.10")
    implementation("androidx.activity:activity-compose:1.10.1")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.9.1")
    implementation("androidx.lifecycle:lifecycle-process:2.9.1")
    implementation("androidx.navigation:navigation-compose:2.9.1")

    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.10.2")
    implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.9.0")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("org.java-websocket:Java-WebSocket:1.6.0")

    // Markdown AST (rendered by our own Compose blocks, see markdown/).
    implementation("org.commonmark:commonmark:0.24.0")
    implementation("org.commonmark:commonmark-ext-gfm-tables:0.24.0")
    implementation("org.commonmark:commonmark-ext-gfm-strikethrough:0.24.0")
    implementation("org.commonmark:commonmark-ext-task-list-items:0.24.0")
    implementation("org.commonmark:commonmark-ext-autolink:0.24.0")
    // LaTeX in chat ($…$, $$…$$), drawn as a Drawable (markdown/MarkdownExtras.kt).
    implementation("ru.noties:jlatexmath-android:0.2.0")

    // QR pairing.
    implementation("androidx.camera:camera-camera2:1.4.2")
    implementation("androidx.camera:camera-lifecycle:1.4.2")
    implementation("androidx.camera:camera-view:1.4.2")
    implementation("com.google.mlkit:barcode-scanning:17.3.0")

    // Live Browser / Screen video (artifacts/BrowserRTC.kt) and the Terminal tab's emulator.
    implementation("io.getstream:stream-webrtc-android:1.3.10")
    // A master commit: bitmaps, Sixel (DCS q) and iTerm2 images (OSC 1337)
    // came after the last release, v0.118.1 (termux-app 3b270134a5). JitPack's
    // module metadata for it names an .aar it never published; the release
    // variant's is there, by its classifier (its one dependency below).
    implementation("com.github.termux.termux-app:terminal-emulator:5dbc6ec29f:release@aar")
    implementation("androidx.annotation:annotation:1.9.0")

}
