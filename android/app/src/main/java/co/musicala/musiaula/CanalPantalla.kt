package co.musicala.musiaula

import java.util.concurrent.atomic.AtomicBoolean

/**
 * Lo que une al servicio de captura con la pantalla de la app.
 *
 * Control de flujo: el servicio solo codifica y manda un cuadro nuevo cuando
 * la página avisó que ya dibujó el anterior ("cuadroListo"). Así la velocidad
 * se adapta sola al equipo: una tablet lenta recibe menos cuadros en vez de
 * acumular una cola que se atrasa y se come la memoria.
 */
object CanalPantalla {
    /** La actividad lo pone para recibir cada cuadro JPEG (en cualquier hilo). */
    @Volatile var alCuadro: ((ByteArray) -> Unit)? = null

    /** La actividad lo pone para enterarse de que la captura terminó. */
    @Volatile var alTerminar: (() -> Unit)? = null

    /** true = la página está libre para recibir el siguiente cuadro. */
    val paginaLista = AtomicBoolean(true)

    /** Cuándo se mandó el último cuadro: si la página no responde, se reintenta. */
    @Volatile var ultimoEnvio = 0L

    fun cuadroDibujado() = paginaLista.set(true)
}
