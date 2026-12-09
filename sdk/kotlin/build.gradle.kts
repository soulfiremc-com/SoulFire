import org.jetbrains.kotlin.gradle.ExperimentalWasmDsl

plugins {
  `maven-publish`
  alias(libs.plugins.kotlin.multiplatform)
  alias(libs.plugins.wire)
}

description = "Kotlin Multiplatform SDK for SoulFire servers"

kotlin {
  explicitApi()
  jvmToolchain(25)

  jvm()
  js {
    browser()
    nodejs()
  }
  @OptIn(ExperimentalWasmDsl::class)
  wasmJs {
    browser()
    nodejs()
  }
  linuxX64()
  linuxArm64()
  mingwX64()
  macosArm64()
  iosArm64()
  iosSimulatorArm64()

  sourceSets {
    commonMain {
      kotlin.srcDir("src/generated/kotlin")
      dependencies {
        api(libs.kotlinx.coroutines.core)
        api(libs.wire.runtime)
        api(libs.ktor.client.core)
      }
    }
    commonTest {
      dependencies {
        implementation(kotlin("test"))
        implementation(libs.kotlinx.coroutines.test)
        implementation(libs.ktor.client.mock)
      }
    }
    jvmMain {
      dependencies {
        implementation(libs.ktor.client.java)
      }
    }
    webMain {
      dependencies {
        implementation(libs.ktor.client.js)
      }
    }
    appleMain {
      dependencies {
        implementation(libs.ktor.client.darwin)
      }
    }
    linuxMain {
      dependencies {
        implementation(libs.ktor.client.curl)
      }
    }
    mingwMain {
      dependencies {
        implementation(libs.ktor.client.winhttp)
      }
    }
  }
}

// Kotlin classes for the SoulFire protocol, generated from the same schema as
// the Java, TypeScript, and Python bindings.
wire {
  sourcePath {
    srcDir(rootProject.file("proto/src/main/proto"))
  }
  protoPath {
    srcJar("com.google.protobuf:protobuf-java:${libs.versions.protobuf.get()}")
  }
  protoPath {
    srcJar("com.google.api.grpc:proto-google-common-protos:2.83.0")
  }
  kotlin {
    rpcRole = "none"
    // The SDK reads the schema options at generation time, not at run time.
    emitAppliedOptions = false
    emitDeclaredOptions = false
  }
}

publishing {
  repositories {
    val repoName = if (version.toString().endsWith("SNAPSHOT")) "maven-snapshots" else "maven-releases"
    maven("https://repo.codemc.org/repository/$repoName/") {
      name = "codemc"
      credentials {
        username = System.getenv("CODEMC_USERNAME")
        password = System.getenv("CODEMC_PASSWORD")
      }
    }
  }
}

// Writes the SDK version that the handshake reports.
val generateBuildInfo = tasks.register("generateBuildInfo") {
  val output = layout.buildDirectory.dir("generated/buildInfo/kotlin")
  val sdkVersion = version.toString()
  inputs.property("version", sdkVersion)
  outputs.dir(output)
  doLast {
    val file = output.get().file("com/soulfiremc/sdk/BuildInfo.kt").asFile
    file.parentFile.mkdirs()
    file.writeText(
      """
      |package com.soulfiremc.sdk
      |
      |/** Version of this SDK. */
      |public const val SDK_VERSION: String = "$sdkVersion"
      |
      """.trimMargin(),
    )
  }
}

kotlin.sourceSets.commonMain {
  kotlin.srcDir(generateBuildInfo)
}
