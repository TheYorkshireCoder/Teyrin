import java.util.Properties

plugins {
  alias(libs.plugins.android.application)
  alias(libs.plugins.compose.compiler)
  alias(libs.plugins.kotlin.serialization)
}

val hasGoogleServices = file("google-services.json").exists()
if (hasGoogleServices) {
  apply(plugin = "com.google.gms.google-services")
}

val sideBySidePreview = providers.gradleProperty("teyrinSideBySidePreview")
    .map { it.toBooleanStrict() }
    .orElse(false)

android {
  namespace = "com.teyrin.companion"
  compileSdk = 36
  defaultConfig {
    applicationId = "com.teyrin.companion"
    minSdk = 28
    targetSdk = 36
    versionCode = 26
    versionName = "1.5.12"
    manifestPlaceholders["launcherLabel"] = "@string/app_name"
    buildConfigField("boolean", "CLOUD_PUSH_CONFIGURED", hasGoogleServices.toString())
    testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
  }

  // Google Play builds only. scripts/release-android.mjs names the file, which
  // stays outside the repository. Without it a release build is left unsigned.
  val uploadKey = providers.environmentVariable("TEYRIN_PLAY_KEY_FILE").orNull
    ?.let { path -> Properties().apply { file(path).inputStream().use(::load) } }
  if (uploadKey != null) {
    signingConfigs.create("upload") {
      storeFile = file(uploadKey.getProperty("storeFile"))
      storePassword = uploadKey.getProperty("password")
      keyAlias = uploadKey.getProperty("alias")
      keyPassword = uploadKey.getProperty("password")
    }
  }

  buildTypes {
    debug {
      if (sideBySidePreview.get()) {
        applicationIdSuffix = ".preview"
        manifestPlaceholders["launcherLabel"] = "Teyrin Preview"
      }
    }
    release {
      signingConfig = signingConfigs.findByName("upload")
      isMinifyEnabled = true
      isShrinkResources = true
      proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
    }
  }
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
  buildFeatures {
    compose = true
    aidl = false
    buildConfig = true
    shaders = false
  }

  testOptions {
    unitTests.isReturnDefaultValues = true
  }

  packaging {
    resources {
      excludes += "/META-INF/{AL2.0,LGPL2.1}"
    }
  }
}

kotlin {
  jvmToolchain(21)
}

dependencies {
  val composeBom = platform(libs.androidx.compose.bom)
  implementation(composeBom)
  androidTestImplementation(composeBom)

  // Core Android dependencies
  implementation(libs.androidx.core.ktx)
  implementation(libs.androidx.lifecycle.runtime.ktx)
  implementation(libs.androidx.activity.compose)

  // Arch Components
  implementation(libs.androidx.lifecycle.runtime.compose)
  implementation(libs.androidx.lifecycle.viewmodel.compose)

  // Compose
  implementation(libs.androidx.compose.ui)
  implementation(libs.androidx.compose.ui.tooling.preview)
  implementation(libs.androidx.compose.material3)
  // Tooling
  debugImplementation(libs.androidx.compose.ui.tooling)
  // Instrumented tests
  androidTestImplementation(libs.androidx.compose.ui.test.junit4)
  debugImplementation(libs.androidx.compose.ui.test.manifest)

  // Local tests: jUnit, coroutines, Android runner
  testImplementation(libs.junit)
  testImplementation(libs.kotlinx.coroutines.test)

  // Instrumented tests: jUnit rules and runners
  androidTestImplementation(libs.androidx.test.core)
  androidTestImplementation(libs.androidx.test.ext.junit)
  androidTestImplementation(libs.androidx.test.runner)
  androidTestImplementation(libs.androidx.test.espresso.core)

  // Navigation
  implementation(libs.androidx.navigation3.ui)
  implementation(libs.androidx.navigation3.runtime)
  implementation(libs.androidx.lifecycle.viewmodel.navigation3)

  // Companion networking, serialization, icons, QR scanner, biometric
  implementation(libs.okhttp)
  implementation(libs.kotlinx.serialization.json)
  implementation(libs.androidx.compose.material.icons.extended)
  implementation(libs.play.services.code.scanner)
  implementation(libs.androidx.biometric)
  implementation(libs.androidx.fragment.ktx)
  implementation(libs.play.billing.ktx)
  implementation(libs.firebase.messaging)
}
