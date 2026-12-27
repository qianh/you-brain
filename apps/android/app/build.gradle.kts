import groovy.json.JsonOutput
import java.io.File
import java.io.IOException
import java.security.GeneralSecurityException
import java.security.KeyStore
import java.security.MessageDigest
import java.util.HexFormat

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
    id("org.jetbrains.kotlin.plugin.serialization")
}

val releaseStore = providers.environmentVariable("YOU_BRAIN_ANDROID_KEYSTORE").orNull?.let(::File)
val releaseStorePassword = providers.environmentVariable("YOU_BRAIN_ANDROID_STORE_PASSWORD").orNull
val releaseKeyAlias = providers.environmentVariable("YOU_BRAIN_ANDROID_KEY_ALIAS").orNull
val releaseKeyPassword = providers.environmentVariable("YOU_BRAIN_ANDROID_KEY_PASSWORD").orNull
val releaseFingerprintFile = rootProject.file("release-signing.sha256")
val repositoryPath = rootProject.rootDir.parentFile.parentFile.canonicalFile.toPath()

android {
    namespace = "ai.youbrain.mobile"
    compileSdk = 36

    defaultConfig {
        applicationId = "ai.youbrain.mobile"
        minSdk = 26
        targetSdk = 35
        versionCode = 43
        versionName = "1.0.23"
        resourceConfigurations += listOf("zh", "en")
        val atelier = providers.fileContents(rootProject.layout.projectDirectory.file("../../packages/core/src/deck/atelier.json"))
        buildConfigField("String", "ATELIER_THEMES", JsonOutput.toJson(atelier.asText.get()))
    }

    androidResources { noCompress += "ttf" }
    packaging.resources.excludes += setOf("META-INF/*.kotlin_module", "META-INF/versions/**")

    signingConfigs {
        create("publication") {
            storeFile = releaseStore
            storePassword = releaseStorePassword
            keyAlias = releaseKeyAlias
            keyPassword = releaseKeyPassword
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            signingConfig = signingConfigs.getByName("publication")
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
        }
        debug {
            applicationIdSuffix = ".debug"
            isMinifyEnabled = false
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    packaging {
        resources {
            excludes += listOf(
                "/META-INF/{AL2.0,LGPL2.1}",
                "META-INF/DEPENDENCIES",
                "META-INF/LICENSE*",
                "META-INF/NOTICE*",
                "DebugProbesKt.bin",
                "kotlin-tooling-metadata.json",
            )
        }
    }

    testOptions {
        unitTests.isReturnDefaultValues = true
    }
}

val verifyReleaseSigning by tasks.registering {
    doLast {
        val store = releaseStore ?: throw GradleException("Missing YOU_BRAIN_ANDROID_KEYSTORE; release blocked.")
        if (!store.isAbsolute || !store.isFile || store.canonicalFile.toPath().startsWith(repositoryPath)) {
            throw GradleException("Release keystore must be an existing file outside the repository.")
        }
        val storePassword = releaseStorePassword?.takeIf { it.isNotEmpty() }
            ?: throw GradleException("Missing YOU_BRAIN_ANDROID_STORE_PASSWORD; release blocked.")
        val alias = releaseKeyAlias?.takeIf { it.isNotBlank() }
            ?: throw GradleException("Missing YOU_BRAIN_ANDROID_KEY_ALIAS; release blocked.")
        if (releaseKeyPassword.isNullOrEmpty()) {
            throw GradleException("Missing YOU_BRAIN_ANDROID_KEY_PASSWORD; release blocked.")
        }
        val certificate = try {
            val keyStore = KeyStore.getInstance(store, storePassword.toCharArray())
            keyStore.getCertificate(alias)?.takeIf { keyStore.isKeyEntry(alias) }
        } catch (_: GeneralSecurityException) {
            null
        } catch (_: IOException) {
            null
        } ?: throw GradleException("Cannot use the configured release signing key; release blocked.")
        val fingerprint = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(certificate.encoded))
        if (fingerprint != releaseFingerprintFile.readText().trim()) {
            throw GradleException("Release signing certificate does not match the published APKs; release blocked.")
        }
    }
}

tasks.matching { it.name == "preReleaseBuild" || it.name == "validateSigningRelease" }.configureEach {
    dependsOn(verifyReleaseSigning)
}

dependencies {
    implementation(project(":alma"))
    implementation(files("../alma/vendor/sherpa.aar"))
    implementation(platform("androidx.compose:compose-bom:2024.10.01"))
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.ui:ui-tooling-preview")

    implementation("androidx.activity:activity-compose:1.9.3")
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.8.7")
    implementation("androidx.lifecycle:lifecycle-viewmodel-compose:2.8.7")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.8.7")

    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.9.0")
    implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.7.3")
    // 仅直接使用纯轻量 Ed25519/X25519 原语类，绝不调用 Security.addProvider，方便 R8 彻底裁剪无用算法。
    implementation("org.bouncycastle:bcprov-jdk18on:1.78.1")
    // 原生终端模拟引擎（仅使用纯 Java VT100/ANSI 状态机 TerminalEmulator + WcWidth，不启动本地 PTY 子进程）。
    implementation("com.github.termux.termux-app:terminal-emulator:5dbc6ec29f:release@aar")

    testImplementation("junit:junit:4.13.2")
    testImplementation("org.jetbrains.kotlinx:kotlinx-coroutines-test:1.9.0")
}
