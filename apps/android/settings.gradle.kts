pluginManagement {
    repositories {
        maven("https://maven.aliyun.com/repository/google")
        maven("https://maven.aliyun.com/repository/gradle-plugin")
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}
dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        maven("https://maven.aliyun.com/repository/google")
        maven("https://maven.aliyun.com/repository/public")
        google()
        mavenCentral()
        maven("https://jitpack.io")
    }
}

rootProject.name = "UBrainMobile"
val prepareAlma = ProcessBuilder("node", "alma/prepare.mjs").directory(rootDir).inheritIO().start()
check(prepareAlma.waitFor() == 0) { "无法准备 Alma 原版客户端" }
include(":app", ":alma")
