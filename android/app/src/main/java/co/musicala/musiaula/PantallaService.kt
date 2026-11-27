package co.musicala.musiaula

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.PixelFormat
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.ImageReader
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.os.SystemClock
import android.util.DisplayMetrics
import android.view.Display
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import java.io.ByteArrayOutputStream

/**
 * Captura la pantalla del equipo y se la pasa a la página, cuadro por cuadro.
 *
 * Por qué así y no con la videollamada nativa: el aula entera es la página web
 * (la misma del navegador). En vez de rehacer la llamada en Android, la app solo
 * hace lo que el navegador de una tablet no puede: capturar la pantalla. La
 * página dibuja los cuadros en un lienzo y lo manda por la llamada como
 * cualquier pantalla compartida. Un solo código para navegador y app.
 *
 * Corre como servicio en primer plano porque Android lo exige para capturar la
 * pantalla, y con tipo "micrófono" porque Android silencia el micrófono de las
 * apps que pasan a segundo plano: quien comparte pantalla suele abrir otra app
 * (un PDF, una partitura) mientras sigue hablando con su estudiante.
 */
class PantallaService : Service() {

    companion object {
        private const val CANAL = "pantalla"
        private const val ID_NOTIFICACION = 7
        private const val ACCION_DETENER = "co.musicala.musiaula.DETENER_PANTALLA"
        private const val EXTRA_CODIGO = "codigo"
        private const val EXTRA_DATOS = "datos"

        /** Lado más largo de la imagen enviada: más no se nota en una clase. */
        private const val LADO_MAXIMO = 1280
        /** Tope de cuadros por segundo, aunque la página pida más. */
        private const val MS_ENTRE_CUADROS = 66L
        /** Si la página no confirma un cuadro en este tiempo, se manda otro igual. */
        private const val MS_ESPERA_PAGINA = 1500L
        private const val CALIDAD_JPEG = 62

        fun iniciar(ctx: Context, codigo: Int, datos: Intent) {
            val i = Intent(ctx, PantallaService::class.java)
                .putExtra(EXTRA_CODIGO, codigo)
                .putExtra(EXTRA_DATOS, datos)
            ContextCompat.startForegroundService(ctx, i)
        }

        fun detener(ctx: Context) {
            ctx.stopService(Intent(ctx, PantallaService::class.java))
        }
    }

    private var hilo: HandlerThread? = null
    private var manejador: Handler? = null
    private var proyeccion: MediaProjection? = null
    private var pantallaVirtual: VirtualDisplay? = null
    private var lector: ImageReader? = null
    private var ancho = 0
    private var alto = 0
    private var dpi = 0

    // Se reutilizan entre cuadros para no generar basura en cada uno.
    private var bmpConRelleno: Bitmap? = null
    private var bmpFinal: Bitmap? = null
    private val jpeg = ByteArrayOutputStream(256 * 1024)
    private var ultimoCuadro = 0L

    private val escuchaPantalla = object : DisplayManager.DisplayListener {
        override fun onDisplayAdded(displayId: Int) {}
        override fun onDisplayRemoved(displayId: Int) {}
        // Al girar la tablet cambia el tamaño: se rehace la captura para que
        // la imagen no llegue estirada.
        override fun onDisplayChanged(displayId: Int) {
            if (displayId == Display.DEFAULT_DISPLAY) manejador?.post { ajustarTamano() }
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACCION_DETENER) {
            stopSelf()
            return START_NOT_STICKY
        }

        val codigo = intent?.getIntExtra(EXTRA_CODIGO, 0) ?: 0
        @Suppress("DEPRECATION")
        val datos: Intent? = if (Build.VERSION.SDK_INT >= 33) {
            intent?.getParcelableExtra(EXTRA_DATOS, Intent::class.java)
        } else {
            intent?.getParcelableExtra(EXTRA_DATOS)
        }
        if (datos == null) {
            stopSelf()
            return START_NOT_STICKY
        }

        // Android 14 exige estar ya en primer plano ANTES de pedir la proyección.
        entrarEnPrimerPlano()

        val mpm = getSystemService(MediaProjectionManager::class.java)
        val p = try {
            mpm.getMediaProjection(codigo, datos)
        } catch (e: Exception) {
            null
        }
        if (p == null) {
            stopSelf()
            return START_NOT_STICKY
        }
        proyeccion = p

        hilo = HandlerThread("captura-pantalla").also { it.start() }
        manejador = Handler(hilo!!.looper)

        // Android 14 exige registrar el callback antes de crear la pantalla
        // virtual. onStop llega si la persona corta desde el sistema.
        p.registerCallback(object : MediaProjection.Callback() {
            override fun onStop() {
                stopSelf()
            }
        }, manejador)

        manejador!!.post { crearCaptura() }
        getSystemService(DisplayManager::class.java).registerDisplayListener(escuchaPantalla, manejador)
        return START_NOT_STICKY
    }

    private fun entrarEnPrimerPlano() {
        val nm = getSystemService(NotificationManager::class.java)
        if (nm.getNotificationChannel(CANAL) == null) {
            nm.createNotificationChannel(
                NotificationChannel(CANAL, getString(R.string.canal_pantalla), NotificationManager.IMPORTANCE_LOW)
            )
        }

        val detener = PendingIntent.getService(
            this, 0,
            Intent(this, PantallaService::class.java).setAction(ACCION_DETENER),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        val abrir = PendingIntent.getActivity(
            this, 1,
            Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )

        val notificacion: Notification = NotificationCompat.Builder(this, CANAL)
            .setSmallIcon(R.drawable.ic_pantalla)
            .setContentTitle(getString(R.string.compartiendo_titulo))
            .setContentText(getString(R.string.compartiendo_texto))
            .setOngoing(true)
            .setContentIntent(abrir)
            .addAction(0, getString(R.string.dejar_de_compartir), detener)
            .build()

        var tipos = 0
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            tipos = ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION
            val tieneMicro = ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) ==
                PackageManager.PERMISSION_GRANTED
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R && tieneMicro) {
                tipos = tipos or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
            }
        }
        ServiceCompat.startForeground(this, ID_NOTIFICACION, notificacion, tipos)
    }

    private fun medirPantalla(): Triple<Int, Int, Int> {
        val dm = getSystemService(DisplayManager::class.java)
        val metricas = DisplayMetrics()
        @Suppress("DEPRECATION")
        dm.getDisplay(Display.DEFAULT_DISPLAY).getRealMetrics(metricas)
        val escala = minOf(1f, LADO_MAXIMO.toFloat() / maxOf(metricas.widthPixels, metricas.heightPixels))
        // Dimensiones pares: algunos codificadores de video las exigen.
        val w = ((metricas.widthPixels * escala).toInt() / 2) * 2
        val h = ((metricas.heightPixels * escala).toInt() / 2) * 2
        return Triple(maxOf(2, w), maxOf(2, h), metricas.densityDpi)
    }

    private fun crearCaptura() {
        val p = proyeccion ?: return
        val (w, h, d) = medirPantalla()
        ancho = w; alto = h; dpi = d
        val r = nuevoLector(w, h)
        lector = r
        pantallaVirtual = p.createVirtualDisplay(
            "MusiAula-pantalla", w, h, d,
            DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
            r.surface, null, manejador
        )
    }

    private fun ajustarTamano() {
        val vd = pantallaVirtual ?: return
        val (w, h, d) = medirPantalla()
        if (w == ancho && h == alto) return
        ancho = w; alto = h; dpi = d
        val viejo = lector
        val r = nuevoLector(w, h)
        lector = r
        vd.resize(w, h, d)
        vd.surface = r.surface
        viejo?.close()
        bmpConRelleno = null
        bmpFinal = null
    }

    private fun nuevoLector(w: Int, h: Int): ImageReader {
        val r = ImageReader.newInstance(w, h, PixelFormat.RGBA_8888, 2)
        r.setOnImageAvailableListener({ lectorActual ->
            val imagen = try { lectorActual.acquireLatestImage() } catch (e: Exception) { null }
                ?: return@setOnImageAvailableListener
            try {
                val ahora = SystemClock.elapsedRealtime()
                val paginaLibre = CanalPantalla.paginaLista.get() ||
                    ahora - CanalPantalla.ultimoEnvio > MS_ESPERA_PAGINA
                if (!paginaLibre || ahora - ultimoCuadro < MS_ENTRE_CUADROS) return@setOnImageAvailableListener

                val plano = imagen.planes[0]
                val pasoPixel = plano.pixelStride
                val pasoFila = plano.rowStride
                val anchoConRelleno = pasoFila / pasoPixel
                val w = imagen.width
                val h = imagen.height

                var conRelleno = bmpConRelleno
                if (conRelleno == null || conRelleno.width != anchoConRelleno || conRelleno.height != h) {
                    conRelleno = Bitmap.createBitmap(anchoConRelleno, h, Bitmap.Config.ARGB_8888)
                    bmpConRelleno = conRelleno
                }
                conRelleno.copyPixelsFromBuffer(plano.buffer)

                // Las filas pueden traer relleno a la derecha: se recorta
                // dibujando sobre un bitmap del tamaño justo (sin crear otro).
                val final: Bitmap = if (anchoConRelleno == w) conRelleno else {
                    var b = bmpFinal
                    if (b == null || b.width != w || b.height != h) {
                        b = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
                        bmpFinal = b
                    }
                    Canvas(b).drawBitmap(conRelleno, 0f, 0f, null)
                    b
                }

                jpeg.reset()
                final.compress(Bitmap.CompressFormat.JPEG, CALIDAD_JPEG, jpeg)
                ultimoCuadro = ahora
                CanalPantalla.ultimoEnvio = ahora
                CanalPantalla.paginaLista.set(false)
                CanalPantalla.alCuadro?.invoke(jpeg.toByteArray())
            } catch (e: Exception) {
                // Un cuadro malo no debe tumbar la captura: se sigue con el próximo.
            } finally {
                imagen.close()
            }
        }, manejador)
        return r
    }

    override fun onDestroy() {
        try {
            getSystemService(DisplayManager::class.java).unregisterDisplayListener(escuchaPantalla)
        } catch (_: Exception) {}
        try { pantallaVirtual?.release() } catch (_: Exception) {}
        try { lector?.close() } catch (_: Exception) {}
        try { proyeccion?.stop() } catch (_: Exception) {}
        pantallaVirtual = null
        lector = null
        proyeccion = null
        hilo?.quitSafely()
        hilo = null
        CanalPantalla.paginaLista.set(true)
        CanalPantalla.alTerminar?.invoke()
        super.onDestroy()
    }
}
