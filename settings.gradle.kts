enableFeaturePreview("TYPESAFE_PROJECT_ACCESSORS")

pluginManagement {
  repositories {
    mavenCentral()
    gradlePluginPortal()
  }
}

plugins {
  id("com.gradle.develocity") version "4.6.2"
  id("org.gradle.toolchains.foojay-resolver-convention") version "1.0.0"
}

dependencyResolutionManagement {
  versionCatalogs {
    create("libs") {
      file("gradle/libs.versions.toml")
    }
  }
}

develocity {
  buildScan {
    val isCi = !System.getenv("CI").isNullOrEmpty()
    if (isCi) {
      termsOfUseUrl = "https://gradle.com/help/legal-terms-of-use"
      termsOfUseAgree = "yes"
      tag("CI")
    }
    publishing.onlyIf { isCi }
  }
}

include(
  "build-data",
  "vulkan-runtime",
  "proto",
  "mod",
  "bootstrap",
  "launcher",
  "j8-launcher",
  "client-launcher",
  "dedicated-launcher",
  "javadoc",
  "sdk-kotlin",
)

project(":sdk-kotlin").projectDir = file("sdk/kotlin")

rootProject.name = "soulfire"
