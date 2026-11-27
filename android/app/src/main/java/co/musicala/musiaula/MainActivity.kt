package co.musicala.musiaula

import android.Manifest
import android.annotation.SuppressLint
import android.content.Intent
import android.content.pm.PackageManager
import android.media.projection.MediaProjectionManager
import android.net.Uri
import android.os.Bundle
import android.os.CancellationSignal
import android.provider.Settings
import android.util.Base64
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.PermissionRequest
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.activity.addCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.credentials.CredentialManager
import androidx.credentials.CredentialManagerCallback
import androidx.credentials.CustomCredential
import androidx.credentials.GetCredentialRequest
import androidx.credentials.GetCredentialResponse
import androidx.credentials.exceptions.GetCredentialCancellationException
import androidx.credentials.exceptions.GetCredentialException
import androidx.credentials.exceptions.NoCredentialException
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import com.google.android.libraries.identity.googleid.GetSignInWithGoogleOption
import com.google.android.libraries.identity.googleid.GoogleIdTokenCredential
import org.json.JSONObject

/**
 * La app es el aula web dentro de un WebView, más lo que el navegador de una
 * tablet o celular no puede hacer: compartir pantalla e iniciar sesión con
 * Google. La página sigue siendo la misma del navegador (se carga desde
 * internet), así que cada mejora publicada llega a la app sin reinstalarla.
 */
class MainActivity : AppCompatActivity() {

    companion object {
        /** La publicada, salvo que se compile con -PaulaUrl=… para probar. */
        private val URL_AULA: String = BuildConfig.URL_AULA
        private val URI_AULA: Uri = Uri.parse(URL_AULA)
        private val HOST_AULA: String = URI_AULA.host ?: "musiaula-virtual.web.app"
        /** Esquema + dominio (+ puerto): solo este origen puede usar el puente. */
        private val ORIGEN_AULA: String = "${URI_AULA.scheme}://${URI_AULA.authority}"
        /** Dominio de Firebase Auth: tiene que poder abrirse dentro de la app. */
        private const val HOST_AUTH = "musiaula-virtual.firebaseapp.com"
    }

    private lateinit var web: WebView
    private var proxy: JavaScriptReplyProxy? = null
    private var permisoPendiente: PermissionRequest? = null
    private var puedeMandarBytes = false

    // --- Permisos de cámara y micrófono que pide la página ---
    private val pedirPermisos =
        registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
            val req = permisoPendiente ?: return@registerForActivityResult
            permisoPendiente = null
            concederLoQueHaya(req)
        }

    // --- Ventana del sistema "¿Permitir que MusiAula grabe tu pantalla?" ---
    private val pedirCaptura =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { r ->
            val datos = r.data
            if (r.resultCode == RESULT_OK && datos != null) {
                CanalPantalla.paginaLista.set(true)
                PantallaService.iniciar(this, r.resultCode, datos)
            } else {
                enviar(JSONObject().put("tipo", "pantallaCancelada"))
            }
        }

    private val pedirNotificaciones =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        // Pantalla siempre encendida en clase (el "wake lock" de la página no
        // existe dentro de un WebView).
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        web = WebView(this)
        val contenedor = FrameLayout(this)
        contenedor.addView(web, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        setContentView(contenedor)

        // Android 15 dibuja la app de borde a borde: sin esto, la barra de
        // estado y la de navegación taparían los botones del aula.
        ViewCompat.setOnApplyWindowInsetsListener(contenedor) { v, insets ->
            val barras = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.ime())
            v.setPadding(barras.left, barras.top, barras.right, barras.bottom)
            WindowInsetsCompat.CONSUMED
        }

        with(web.settings) {
            javaScriptEnabled = true
            domStorageEnabled = true
            // Que el sonido de la clase suene sin esperar un toque: en el
            // navegador esto obliga al botón "Toca para escuchar la clase".
            mediaPlaybackRequiresUserGesture = false
            // La página sabe que está dentro de la app.
            userAgentString = "$userAgentString MusiAulaApp/${BuildConfig.VERSION_NAME}"
        }
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)

        web.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                // Los recursos incrustados (Docs, YouTube, Canva) navegan libres
                // dentro de su recuadro.
                if (!request.isForMainFrame) return false
                val host = request.url.host ?: return false
                if (host == HOST_AULA || host == HOST_AUTH) return false
                // Todo lo demás ("Abrir en pestaña nueva", enlaces externos) se
                // abre en el navegador del equipo, para no sacar a nadie del aula.
                return try {
                    startActivity(Intent(Intent.ACTION_VIEW, request.url))
                    true
                } catch (e: Exception) {
                    false
                }
            }
        }

        web.webChromeClient = object : WebChromeClient() {
            override fun onPermissionRequest(request: PermissionRequest) {
                runOnUiThread { manejarPermiso(request) }
            }
            override fun onPermissionRequestCanceled(request: PermissionRequest) {
                if (permisoPendiente == request) permisoPendiente = null
            }
        }

        montarPuente()

        CanalPantalla.alCuadro = { bytes -> runOnUiThread { enviarCuadro(bytes) } }
        CanalPantalla.alTerminar = { runOnUiThread { enviar(JSONObject().put("tipo", "pantallaTerminada")) } }

        // "Atrás" sin página anterior NO cierra la app: la manda a segundo
        // plano, como el botón de inicio. Cerrarla cortaría la clase, y un
        // niño toca "atrás" sin querer con mucha facilidad. Para salir de la
        // clase está el botón "Salir" del aula.
        onBackPressedDispatcher.addCallback(this) {
            if (web.canGoBack()) web.goBack() else moveTaskToBack(true)
        }

        if (savedInstanceState != null) {
            web.restoreState(savedInstanceState)
        } else {
            web.loadUrl(urlDesde(intent) ?: URL_AULA)
        }
    }

    // Un enlace de clase tocado con la app ya abierta.
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        urlDesde(intent)?.let { web.loadUrl(it) }
    }

    private fun urlDesde(intent: Intent?): String? {
        val u = intent?.data ?: return null
        return if ("${u.scheme}://${u.authority}" == ORIGEN_AULA) u.toString() else null
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        web.saveState(outState)
    }

    // OJO: no se pausa el WebView al ir a segundo plano. Quien comparte
    // pantalla abre otra app y la clase tiene que seguir andando.

    override fun onDestroy() {
        CanalPantalla.alCuadro = null
        CanalPantalla.alTerminar = null
        PantallaService.detener(this)
        web.destroy()
        super.onDestroy()
    }

    // ===================== Permisos =====================

    private fun manejarPermiso(req: PermissionRequest) {
        // Solo el aula pide cámara o micrófono; ningún recurso incrustado.
        if (req.origin.host != HOST_AULA) {
            req.deny()
            return
        }
        val necesarios = mutableListOf<String>()
        if (PermissionRequest.RESOURCE_VIDEO_CAPTURE in req.resources) necesarios += Manifest.permission.CAMERA
        if (PermissionRequest.RESOURCE_AUDIO_CAPTURE in req.resources) necesarios += Manifest.permission.RECORD_AUDIO
        val faltan = necesarios.filter { !tiene(it) }
        if (faltan.isEmpty()) {
            concederLoQueHaya(req)
        } else {
            permisoPendiente = req
            pedirPermisos.launch(faltan.toTypedArray())
        }
    }

    // Se concede lo que Android permitió. Si negaron todo, la página recibe el
    // error normal y muestra su ayuda (que en la app lleva a los ajustes).
    private fun concederLoQueHaya(req: PermissionRequest) {
        val ok = req.resources.filter {
            (it == PermissionRequest.RESOURCE_VIDEO_CAPTURE && tiene(Manifest.permission.CAMERA)) ||
                (it == PermissionRequest.RESOURCE_AUDIO_CAPTURE && tiene(Manifest.permission.RECORD_AUDIO))
        }
        if (ok.isEmpty()) req.deny() else req.grant(ok.toTypedArray())
    }

    private fun tiene(permiso: String) =
        ContextCompat.checkSelfPermission(this, permiso) == PackageManager.PERMISSION_GRANTED

    // ===================== Puente con la página =====================

    private fun montarPuente() {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return
        puedeMandarBytes = WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_ARRAY_BUFFER)

        // Solo la página del aula puede hablar con la app: un recurso
        // incrustado de otro sitio no ve este objeto ni puede usarlo.
        WebViewCompat.addWebMessageListener(web, "MusiAulaNativo", setOf(ORIGEN_AULA)) {
                _, mensaje, _, esMarcoPrincipal, respuesta ->
            if (!esMarcoPrincipal) return@addWebMessageListener
            proxy = respuesta
            val m = try { JSONObject(mensaje.data ?: return@addWebMessageListener) } catch (e: Exception) {
                return@addWebMessageListener
            }
            when (m.optString("tipo")) {
                "hola" -> enviar(JSONObject()
                    .put("tipo", "listo")
                    .put("version", BuildConfig.VERSION_NAME)
                    .put("bytes", puedeMandarBytes))
                "iniciarPantalla" -> iniciarPantalla()
                "detenerPantalla" -> PantallaService.detener(this)
                "cuadroListo" -> CanalPantalla.cuadroDibujado()
                "loginGoogle" -> loginGoogle()
                "abrirAjustes" -> abrirAjustes()
            }
        }
    }

    private fun enviar(json: JSONObject) {
        try { proxy?.postMessage(json.toString()) } catch (_: Exception) {}
    }

    private fun enviarCuadro(bytes: ByteArray) {
        val p = proxy
        if (p == null) {
            CanalPantalla.cuadroDibujado()
            return
        }
        try {
            if (puedeMandarBytes) {
                p.postMessage(bytes)
            } else {
                // WebView viejo sin mensajes binarios: más lento, pero funciona.
                p.postMessage(JSONObject()
                    .put("tipo", "cuadro64")
                    .put("datos", Base64.encodeToString(bytes, Base64.NO_WRAP))
                    .toString())
            }
        } catch (_: Exception) {
            CanalPantalla.cuadroDibujado()
        }
    }

    // ===================== Compartir pantalla =====================

    private fun iniciarPantalla() {
        // La notificación de "compartiendo" deja cortar desde cualquier app;
        // en Android 13+ hay que pedir permiso para mostrarla (si lo niegan,
        // la captura funciona igual).
        if (android.os.Build.VERSION.SDK_INT >= 33 && !tiene(Manifest.permission.POST_NOTIFICATIONS)) {
            pedirNotificaciones.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
        PantallaService.detener(this)
        val mpm = getSystemService(MediaProjectionManager::class.java)
        try {
            pedirCaptura.launch(mpm.createScreenCaptureIntent())
        } catch (e: Exception) {
            enviar(JSONObject().put("tipo", "pantallaError").put("mensaje", e.message ?: "sin captura"))
        }
    }

    // ===================== Google =====================

    private fun loginGoogle() {
        val clienteWeb = getString(R.string.web_client_id)
        if (clienteWeb.isBlank() || clienteWeb.startsWith("PENDIENTE")) {
            enviar(JSONObject().put("tipo", "errorGoogle").put("motivo", "sin-configurar"))
            return
        }
        val opcion = GetSignInWithGoogleOption.Builder(clienteWeb).build()
        val pedido = GetCredentialRequest.Builder().addCredentialOption(opcion).build()

        CredentialManager.create(this).getCredentialAsync(
            this, pedido, CancellationSignal(), ContextCompat.getMainExecutor(this),
            object : CredentialManagerCallback<GetCredentialResponse, GetCredentialException> {
                override fun onResult(result: GetCredentialResponse) {
                    val c = result.credential
                    if (c is CustomCredential && c.type == GoogleIdTokenCredential.TYPE_GOOGLE_ID_TOKEN_CREDENTIAL) {
                        val token = GoogleIdTokenCredential.createFrom(c.data).idToken
                        enviar(JSONObject().put("tipo", "tokenGoogle").put("idToken", token))
                    } else {
                        enviar(JSONObject().put("tipo", "errorGoogle").put("motivo", "otro"))
                    }
                }

                override fun onError(e: GetCredentialException) {
                    val motivo = when (e) {
                        is GetCredentialCancellationException -> "cancelado"
                        is NoCredentialException -> "sin-cuentas"
                        else -> "otro"
                    }
                    enviar(JSONObject().put("tipo", "errorGoogle").put("motivo", motivo)
                        .put("mensaje", e.message ?: ""))
                }
            })
    }

    // Si alguien negó cámara o micrófono "para siempre", Android ya no vuelve a
    // preguntar: la única salida es la pantalla de ajustes de la app.
    private fun abrirAjustes() {
        try {
            startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                Uri.fromParts("package", packageName, null)))
        } catch (_: Exception) {}
    }
}
