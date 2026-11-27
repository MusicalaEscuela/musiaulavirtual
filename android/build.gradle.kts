// Versiones elegidas porque ya están en la caché de Gradle de este equipo:
// el proyecto compila sin descargar el plugin de Android ni Kotlin otra vez.
plugins {
    id("com.android.application") version "8.9.1" apply false
    id("org.jetbrains.kotlin.android") version "2.0.21" apply false
}
