plugins {
    base
}

tasks.named<UpdateDaemonJvm>("updateDaemonJvm") {
    languageVersion = JavaLanguageVersion.of(25)
}

allprojects {
  group = "com.soulfiremc"
  version = property("maven_version")!!
  description = "Minecraft bots that run the real game client. Automate gameplay, stress test servers, and build bots from an app, CLI, SDK, or API."

  repositories {
    exclusiveContent {
      forRepository {
        maven {
          name = "MavenCentralNetty"
          url = uri("https://repo.maven.apache.org/maven2/")
        }
      }
      filter {
        includeGroup("io.netty")
      }
    }
    maven("https://repo.viaversion.com") {
      name = "ViaVersion Repository"
      content {
        includeGroup("com.viaversion")
        includeGroup("com.viaversion.mcstructs")
        includeGroup("net.raphimc")
      }
    }
    maven("https://stackanvil-maven.pistonmaster.net/") {
      name = "StackAnvil Repository"
      content {
        includeGroup("io.github.stackanvil")
        includeModule("dev.opencollab", "libdatachannel-java")
        includeModule("dev.opencollab", "libdatachannel-java-arch-detect")
      }
    }
    maven("https://jitpack.io") {
      name = "Jitpack Repository"
      content {
        includeGroupByRegex("com\\.github\\..*")
        excludeGroup("com.github.ben-manes.caffeine")
        includeGroup("dev.kastle.NetworkCompatible")
      }
    }
    maven("https://libraries.minecraft.net") {
      name = "Minecraft Repository"
      content {
        includeGroup("net.minecraft")
        includeGroup("com.mojang")
        // Mojang publishes patched builds of these libraries here.
        includeGroup("at.yawk.lz4")
        includeGroup("net.java.dev.jna")
        includeGroup("org.lwjgl")
      }
    }
    maven("https://nexus.lucko.me/repository/hosted/") {
      name = "Lucko Nexus"
      content {
        includeGroup("me.lucko")
        includeModule("net.kyori", "adventure-text-feature-pagination")
      }
    }
    maven("https://maven.fabricmc.net") {
      name = "FabricMC"
      content {
        includeGroup("net.fabricmc")
        includeGroup("net.fabricmc.fabric-api")
      }
    }
    maven("https://central.sonatype.com/repository/maven-snapshots/") {
      name = "Sonatype Snapshot Repository"
      mavenContent { snapshotsOnly() }
    }
    maven("https://maven.lenni0451.net/everything") {
      name = "Lenni0451 Repository"
      content {
        includeGroup("net.raphimc")
        includeModule("net.lenni0451.commons", "httpclient")
      }
    }
    maven("https://repo.opencollab.dev/maven-snapshots") {
      name = "OpenCollab Snapshot Repository"
      content {
        includeGroup("org.cloudburstmc.netty")
        includeGroup("dev.opencollab")
      }
    }
    mavenCentral()
  }

  // StackAnvil POMs since 0.4.33 reference CubeConverter by its unpublished upstream coordinate.
  configurations.configureEach {
    resolutionStrategy.dependencySubstitution {
      substitute(module("org.oryxel.cube:vv-json"))
        .using(module("io.github.stackanvil:cubeconverter-stackanvil:${rootProject.libs.versions.stackanvil.get()}"))
    }
  }
}
