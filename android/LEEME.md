# MusiAula para Android

La app es **el mismo aula web** dentro de un WebView, más lo que el navegador
de una tablet o un celular no puede hacer:

- **Compartir pantalla.** Android captura la pantalla (`PantallaService`, con
  MediaProjection) y manda cada cuadro a la página por un puente seguro. La
  página (`nativo.js`) lo dibuja en un lienzo y lo entrega como si fuera la
  pantalla compartida de siempre: el resto del aula (enviar, ✏️ Marcar, dejar
  de compartir) funciona igual que en el computador.
- **Continuar con Google.** Google no permite su inicio de sesión dentro de un
  WebView; lo hace Android (Credential Manager) y le pasa el token a la página.
- Sonido sin el botón "toca para escuchar", pantalla siempre encendida, y el
  micrófono sigue activo mientras se comparte pantalla desde otra app.

La página se carga desde internet (`https://musiaula-virtual.web.app/`), así
que **cada cambio que se publique en el aula llega a la app sin reinstalarla**.
Solo hay que recompilar el APK si se cambia algo dentro de esta carpeta.

## Compilar

Desde esta carpeta (`android/`), con el Java 21 de Microsoft (el Java 25 que
trae Android Studio es demasiado nuevo para Gradle 8.14):

```bash
export JAVA_HOME="/c/Program Files/Microsoft/jdk-21.0.11.10-hotspot"
./gradlew assembleRelease
```

El APK queda en `app/build/outputs/apk/release/app-release.apk`.

También se puede abrir esta carpeta en Android Studio (File → Open → `android`).
Si Android Studio se queja de la versión de Java: Settings → Build Tools →
Gradle → Gradle JDK → elegir el JDK 21.

## Probar cambios de la página sin publicarlos

```bash
./gradlew assembleDebug -PaulaUrl=http://localhost:8080/
adb reverse tcp:8080 tcp:8080
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

Con el servidor local del aula corriendo en el puerto 8080. En la versión de
depuración se puede inspeccionar la página desde Chrome del PC en
`chrome://inspect`.

## La llave de firma (importante)

Por ahora el APK se firma con la **llave de depuración de este equipo**
(`~/.android/debug.keystore`). Es la que está registrada en Firebase
(proyecto `musiaula-virtual`, app Android `co.musicala.musiaula`) y en
`/.well-known/assetlinks.json` del sitio:

- SHA-1: `59:51:FF:31:2F:A8:7B:9B:D9:18:55:03:6B:56:A3:2A:36:D7:F4:84`
- SHA-256: `C9:6B:CB:61:E3:8C:E3:F9:11:51:DB:B7:26:7C:96:72:8F:6C:EA:C5:EB:EE:C7:62:68:94:5B:80:A3:ED:8B:5D`

Si se compila en **otro computador**, su llave de depuración es distinta y:
"Continuar con Google" falla y los enlaces de clase no abren solos la app.
Hay que registrar la nueva huella:

```bash
keytool -list -v -keystore ~/.android/debug.keystore -alias androiddebugkey -storepass android
firebase apps:android:sha:create 1:693379433521:android:509eaa483e70911b1f4110 <SHA-1> --project musiaula-virtual
```

y agregar su SHA-256 a `.well-known/assetlinks.json` (y publicar).

**Para la Play Store** hay que crear una llave propia (Android Studio → Build →
Generate Signed App Bundle), guardarla con su contraseña en un lugar seguro
(si se pierde, no se puede actualizar la app nunca más), y registrar su huella
igual que arriba. Play Store además pide declarar el uso de captura de
pantalla y del servicio en primer plano.

## Cómo se instala (sin Play Store)

1. Pasar el APK al teléfono o tablet (WhatsApp, Drive, cable).
2. Abrirlo. Android pide permitir "instalar apps de origen desconocido" para
   esa app (WhatsApp, Archivos…): permitir.
3. Instalar. Aparece MusiAula con el logo de Musicala.

## Versiones

Cada APK nuevo debe subir `versionCode` (y `versionName`) en
`app/build.gradle.kts`; si no, Android no deja instalarlo encima del anterior.
