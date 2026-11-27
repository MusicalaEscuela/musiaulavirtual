/* ===== Puente con la app Android de MusiAula =====
   El aula es la misma página en el navegador y en la app. Dentro de la app,
   Android inyecta el objeto "MusiAulaNativo" (solo para este dominio: ningún
   recurso incrustado de otro sitio lo ve). En un navegador normal no existe,
   y este archivo no hace nada.

   Lo que la app agrega:
   - Compartir pantalla en tablets y celulares. Android captura la pantalla y
     manda cada cuadro como imagen; aquí se dibuja en un lienzo y el lienzo se
     entrega como si fuera la pantalla compartida de siempre. Por eso el resto
     del aula (enviar, Marcar, dejar de compartir) funciona sin cambios.
   - "Continuar con Google", que Google no permite dentro de un WebView.

   Es un script clásico que corre ANTES de app.js: cuando el aula pregunta si
   se puede compartir pantalla, la respuesta ya es "sí". */
(function () {
  var puente = window.MusiAulaNativo;
  if (!puente) return;

  document.documentElement.classList.add("app-nativa");

  var escuchas = [];
  puente.onmessage = function (evento) {
    var datos = evento.data;
    var copia = escuchas.slice();
    for (var i = 0; i < copia.length; i++) {
      try { copia[i](datos); } catch (e) { console.warn("Puente nativo", e); }
    }
  };

  function enviar(obj) {
    try { puente.postMessage(JSON.stringify(obj)); } catch (e) { console.warn("Puente nativo", e); }
  }
  function escuchar(fn) {
    escuchas.push(fn);
    return function () { escuchas = escuchas.filter(function (f) { return f !== fn; }); };
  }
  function comoJson(datos) {
    if (typeof datos !== "string") return null;
    try { return JSON.parse(datos); } catch (e) { return null; }
  }

  window.MusiAulaApp = { esApp: true, listo: false, enviar: enviar, escuchar: escuchar };

  // El saludo le da a la app el canal para responder. Mandado muy temprano
  // (mientras la página aún carga) la respuesta se puede perder: se repite
  // hasta que la app conteste "listo".
  var quitarSaludo = escuchar(function (datos) {
    var m = comoJson(datos);
    if (m && m.tipo === "listo") {
      window.MusiAulaApp.listo = true;
      window.MusiAulaApp.version = m.version;
      clearInterval(reintento);
      quitarSaludo();
    }
  });
  var intentos = 0;
  var reintento = setInterval(function () {
    if (++intentos > 20) { clearInterval(reintento); return; }
    enviar({ tipo: "hola" });
  }, 500);
  enviar({ tipo: "hola" });

  /* --- Compartir pantalla con la captura de Android --- */
  if (!navigator.mediaDevices) return;

  navigator.mediaDevices.getDisplayMedia = function () {
    return new Promise(function (resolver, rechazar) {
      var lienzo = document.createElement("canvas");
      lienzo.width = 1280;
      lienzo.height = 720;
      var ctx = lienzo.getContext("2d");
      var stream = null;
      var pista = null;
      var terminado = false;

      function dibujar(blob) {
        return createImageBitmap(blob).then(function (bmp) {
          if (lienzo.width !== bmp.width || lienzo.height !== bmp.height) {
            lienzo.width = bmp.width;   // al girar la tablet cambia la forma
            lienzo.height = bmp.height;
          }
          ctx.drawImage(bmp, 0, 0);
          bmp.close();
        });
      }

      function terminarDesdeAndroid() {
        if (terminado) return;
        terminado = true;
        quitar();
        if (!pista) return;
        pista.__detener();
        // El aula escucha "ended" para volver a la cámara: se avisa igual que
        // cuando se corta desde el botón del navegador.
        try { pista.dispatchEvent(new Event("ended")); } catch (e) {}
      }

      var quitar = escuchar(function (datos) {
        var m = comoJson(datos);
        if (m) {
          if (m.tipo === "pantallaCancelada" && !stream) {
            quitar();
            rechazar(new DOMException("Se canceló la captura", "NotAllowedError"));
          } else if (m.tipo === "pantallaError" && !stream) {
            quitar();
            rechazar(new DOMException(m.mensaje || "Sin captura", "NotSupportedError"));
          } else if (m.tipo === "pantallaTerminada") {
            terminarDesdeAndroid();
          } else if (m.tipo === "cuadro64") {
            // WebView viejo sin mensajes binarios: el cuadro llega como texto.
            var bin = atob(m.datos);
            var bytes = new Uint8Array(bin.length);
            for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
            recibir(new Blob([bytes], { type: "image/jpeg" }));
          }
          return;
        }
        if (datos instanceof ArrayBuffer) recibir(new Blob([datos], { type: "image/jpeg" }));
      });

      function recibir(blob) {
        dibujar(blob).catch(function () {}).then(function () {
          // Control de flujo: Android manda el siguiente cuadro solo después
          // de este aviso, así nunca se acumula una cola atrasada.
          enviar({ tipo: "cuadroListo" });
          if (stream || terminado) return;
          stream = lienzo.captureStream(15);
          pista = stream.getVideoTracks()[0];
          try { pista.contentHint = "detail"; } catch (e) {}
          var detenerOriginal = pista.stop.bind(pista);
          pista.__detener = detenerOriginal;
          // Cuando el aula deja de compartir, también se corta en Android.
          pista.stop = function () {
            if (!terminado) {
              terminado = true;
              quitar();
              enviar({ tipo: "detenerPantalla" });
            }
            detenerOriginal();
          };
          resolver(stream);
        });
      }

      enviar({ tipo: "iniciarPantalla" });
    });
  };
})();
