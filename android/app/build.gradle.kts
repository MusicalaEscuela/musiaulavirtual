plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "co.musicala.musiaula"
    compileSdk = 35

    defaultConfig {
        applicationId = "co.musicala.musiaula"
        minSdk = 26          // Android 8: WebView actualizable con WebRTC completo
        targetSdk = 35
        versionCode = 1
        versionName = "1.0"

        // Dirección del aula. Normalmente la publicada; para probar cambios de
        // la página sin publicarlos:  gradlew assembleDebug -PaulaUrl=http://localhost:8080/
        // (con "adb reverse tcp:8080 tcp:8080", el localhost del teléfono es el del PC).
        val urlAula = (project.findProperty("aulaUrl") as String?) ?: "https://musiaula-virtual.web.app/"
        buildConfigField("String", "URL_AULA", "\"$urlAula\"")
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            // Etapa piloto: el APK de producción se firma con la llave de
            // depuración de ESTE equipo, que es la que está registrada en
            // Firebase (sin esa huella, "Continuar con Google" falla). Para
            // publicar en Play Store hay que crear una llave propia y registrar
            // su huella: ver android/LEEME.md.
            signingConfig = signingConfigs.getByName("debug")
        }
    }

    buildFeatures {
        buildConfig = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

// Se compila con el JDK que corre Gradle (21) generando código para Java 17.
// Sin "jvmToolchain": exigiría un JDK 17 instalado aparte.
kotlin {
    compilerOptions {
        jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
    }
}

dependencies {
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.activity:activity-ktx:1.9.3")
    // Puente seguro con la página: mensajes solo desde el origen del aula,
    // y cuadros de pantalla como bytes (sin pasar por texto base64).
    implementation("androidx.webkit:webkit:1.12.1")
    // "Continuar con Google" nativo: Google no permite su inicio de sesión
    // dentro de un WebView, así que lo hace Android y le pasa el token a la página.
    implementation("androidx.credentials:credentials:1.2.0-rc01")
    implementation("androidx.credentials:credentials-play-services-auth:1.2.0-rc01")
    implementation("com.google.android.libraries.identity.googleid:googleid:1.1.0")
}
