# Teyrin Companion R8 / ProGuard rules
# Keep stack traces readable and preserve annotations/generics required by serialization and Compose.
-keepattributes SourceFile,LineNumberTable
-keepattributes *Annotation*,Signature,InnerClasses,EnclosingMethod

# ---------------------------------------------------------------------------
# Kotlinx Serialization & Companion Protocol DTOs
# ---------------------------------------------------------------------------
-keep,includedescriptorclasses class com.teyrin.companion.data.**$$serializer { *; }
-keepclassmembers class com.teyrin.companion.data.** {
    *** Companion;
}
-keepclasseswithmembers class com.teyrin.companion.data.** {
    kotlinx.serialization.KSerializer serializer(...);
}
-keep @kotlinx.serialization.Serializable class com.teyrin.companion.data.** { *; }
-keep enum com.teyrin.companion.ui.theme.ThemeMode { *; }
-keep enum com.teyrin.companion.data.ConnectionState { *; }

# Keep kotlinx.serialization runtime entrypoints and metadata
-keepattributes RuntimeVisibleAnnotations,AnnotationDefault
-dontnote kotlinx.serialization.AnnotationsKt
-keepclassmembers class kotlinx.serialization.json.** {
    *** Companion;
}
-keepclasseswithmembers class kotlinx.serialization.json.** {
    kotlinx.serialization.KSerializer serializer(...);
}
-keep,includedescriptorclasses class **$serializer { *; }
-keepclassmembers class * {
    @kotlinx.serialization.SerialName <fields>;
}

# ---------------------------------------------------------------------------
# Jetpack Compose
# ---------------------------------------------------------------------------
-keep class androidx.compose.runtime.** { *; }
-keepclassmembers class * {
    @androidx.compose.runtime.Composable <methods>;
}

# ---------------------------------------------------------------------------
# OkHttp & Okio (suppress optional JVM/TLS platform warnings)
# ---------------------------------------------------------------------------
-dontwarn okhttp3.**
-dontwarn okio.**
-dontwarn javax.annotation.**
-dontwarn org.conscrypt.**
-dontwarn org.bouncycastle.**
-dontwarn org.openjsse.**
-dontwarn org.codehaus.mojo.animal_sniffer.**

# ---------------------------------------------------------------------------
# AndroidX Biometric & Android Keystore
# ---------------------------------------------------------------------------
-keep class androidx.biometric.** { *; }
-keep class com.teyrin.companion.security.BiometricApprovalHelper { *; }
-keep class com.teyrin.companion.data.KeystoreVault { *; }
-keep class com.teyrin.companion.data.KeystoreVault$* { *; }

# ---------------------------------------------------------------------------
# App Components (Application, Activity, Receivers, Services, Tile, Widget)
# ---------------------------------------------------------------------------
-keep class com.teyrin.companion.TeyrinApplication { *; }
-keep class com.teyrin.companion.MainActivity { *; }
-keep class com.teyrin.companion.notifications.ApprovalActionReceiver { *; }
-keep class com.teyrin.companion.notifications.CompanionSyncService { *; }
-keep class com.teyrin.companion.notifications.TeyrinFirebaseMessagingService { *; }
-keep class com.teyrin.companion.tile.TeyrinQuickCaptureTileService { *; }
-keep class com.teyrin.companion.widget.TeyrinWidgetProvider { *; }

# ---------------------------------------------------------------------------
# QR scanner (Google ML Kit)
# ML Kit starts these classes by name. Its own rule keeps the classes but not
# their constructors, which R8 now removes, so opening the scanner crashed.
# ---------------------------------------------------------------------------
-keep class * implements com.google.firebase.components.ComponentRegistrar {
    <init>();
}
