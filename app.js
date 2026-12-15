import { initializeApp } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
import {
  getDatabase, ref, set, update, push, remove, get,
  onValue, onChildAdded, onDisconnect, query, limitToLast
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-database.js";
import {
  getAuth, onAuthStateChanged, signOut,
  GoogleAuthProvider, signInWithPopup, signInAnonymously, signInWithCredential,
  signInWithEmailAndPassword, createUserWithEmailAndPassword, sendPasswordResetEmail
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import { firebaseConfig } from "./firebase-config.js";
import { loadBiblioteca } from "./biblioteca.js?v=4";
import { isAuthorizedTeacher, sugerenciasDeCorreo, recordarCorreo } from "./docentes-hub.js?v=5";
import { listTeachers } from "./docentes-hub.js?v=5";
import { personalRoomFor, isAdminEmail } from "./sala.js?v=2";
import { estadoDeSala, textoCuando, proximaOcurrencia, ABRE_ANTES_MIN } from "./agenda-core.js?v=1";
import { cargarApiYouTube, idDeYouTube, posicionEsperada } from "./reproductor.js?v=1";

const NOTES = ["Do", "Re", "Mi", "Fa", "Sol", "La", "Si"];
const STORAGE_KEY = "musiaula_prototipo_v2";

// TURN de respaldo: cuando la red del estudiante (datos móviles, WiFi de
// colegio) bloquea la conexión directa, el audio/video viaja por este relé
// en vez de caerse. Para activarlo: crear cuenta gratis en
// https://dashboard.metered.ca/signup (0,5 GB/mes gratis) o en Cloudflare
// Calls, copiar las URLs y credenciales del panel y pegarlas aquí.
const TURN_SERVER = {
  urls: [
    "turn:standard.relay.metered.ca:80",
    "turn:standard.relay.metered.ca:80?transport=tcp",
    "turn:standard.relay.metered.ca:443",
    "turns:standard.relay.metered.ca:443?transport=tcp"
  ],
  username: "bf961b913a6313d442e27725",
  credential: "lgFN2S3/nYFP5yyb"
};

const RTC_CONFIG = {
  iceServers: [
    { urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] },
    // Solo se incluye el TURN si ya tiene credenciales configuradas.
    ...(TURN_SERVER.urls.length && TURN_SERVER.username ? [TURN_SERVER] : [])
  ],
  // Con más candidatos (directos + relé) el navegador elige el mejor camino.
  iceCandidatePoolSize: 4
};

const defaultResources = [
  {
    id: cryptoId(),
    title: "Mapa de notas naturales",
    desc: "Do → Re → Mi → Fa → Sol → La → Si → Do. Úsalo para ubicar la secuencia circular desde cualquier punto."
  },
  {
    id: cryptoId(),
    title: "Ejercicio vocal hablado",
    desc: "Decir la secuencia primero hablando, luego con pulso, luego cantando. Sí, paso a paso, esa tecnología ancestral."
  },
  {
    id: cryptoId(),
    title: "Reto de cambio de inicio",
    desc: "El profe dice una nota inicial y el estudiante continúa la secuencia hasta volver a la misma nota."
  }
];

const dom = {};
let db = null;
let auth = null;
let currentUser = null;
let firebaseReady = false;
let roomPath = null;
let presenceRef = null;
let participantsCount = 0;
let unsubscribers = [];
let pendingAutoJoin = null;

// Malla WebRTC: una conexión por pareja de participantes.
// clientId -> { pc, name, stream, tile, videoEl, audioNode, pendingCandidates }
let peers = new Map();
let lastParticipants = {}; // último snapshot de presencia, para reconectar
let localStream = null;
let screenStream = null;
let micOn = true;
let camOn = true;
let musicMode = localStorage.getItem("musiaula-music-mode") === "1";
// Ganancia de recuperación del micrófono. Sin los filtros de voz nada
// amplifica el instrumento, y un bajo o una guitarra acústica entran muy
// flojos: este control lo sube sin volver a meter el procesado que aplasta.
let micBoost = Number(localStorage.getItem("musiaula-mic-boost")) || 1;
let micChain = null; // { src, gain, dest } cuando el micrófono pasa por Web Audio
// Volumen del clic del metrónomo. Es local a cada dispositivo: el estudiante
// puede subirlo sin afectar al docente, que quizá ya lo oye bien.
let metroVolume = localStorage.getItem("musiaula-metro-vol") !== null
  ? Number(localStorage.getItem("musiaula-metro-vol"))
  : 0.55;
let speakerOn = true; // en móvil el audio debe salir por el altavoz, no por el auricular
let audioOutputs = [];
let audioOutputIndex = 0;
let statsTimer = null;

let audioContext = null;
let stageTimer = null;
let answeredQuizIds = new Set();

// Metrónomo sincronizado: estado compartido + reloj del servidor
let serverTimeOffset = 0;
let metro = null;            // { running, bpm, meter, startAt } (startAt en tiempo de servidor)
let metroSchedulerTimer = null;
let metroNextBeat = 0;       // índice del próximo pulso a agendar
let pulseTapsUnsub = null;

// Identificador único de este dispositivo para ignorar mis propios eventos
// al transmitir lo que toco en los instrumentos.
const CLIENT_ID = cryptoId();
let instrumentPlaySince = 0;

// Biblioteca Musicala (solo lado docente; se carga al abrir la pestaña Recursos)
let biblioItems = [];
let biblioLoading = false;
let biblioLoaded = false;
let biblioVisible = 30; // cuántos resultados filtrados se muestran

let appState = {
  room: "",
  displayName: "",
  role: "docente",
  classMode: "musica", // "musica" | "danza": cambia herramientas y prioridad de audio
  activeResource: null,
  activeExercise: null,
  stage: null,
  resources: defaultResources,
  responses: []
};

document.addEventListener("DOMContentLoaded", init);

function init() {
  bindDom();
  loadLocal();

  try {
    const app = initializeApp(firebaseConfig);
    db = getDatabase(app);
    auth = getAuth(app);
    firebaseReady = true;
  } catch (error) {
    console.error("No se pudo inicializar Firebase", error);
    toast("Error al conectar con Firebase. Revisa firebase-config.js.");
  }

  const params = new URLSearchParams(location.search);
  const roomParam = params.get("room");
  const nameParam = params.get("name");
  const roleParam = params.get("role");

  dom.roomName.value = roomParam || makeRoomName();
  dom.displayName.value = nameParam || appState.displayName || "";
  dom.role.value = roleParam || appState.role || "docente";
  dom.classMode.value = appState.classMode === "danza" ? "danza" : "musica";

  setupEvents();
  montarPipMovible();
  montarOcultarControles();
  renderAll();
  llenarCorreosDocentes();

  if (roomParam) {
    pendingAutoJoin = { room: roomParam, name: nameParam, role: roleParam };
  }

  if (!auth) return;

  onAuthStateChanged(auth, user => {
    currentUser = user;
    if (user) {
      dom.authGate.classList.add("hidden");
      dom.userBadge.textContent = `Sesión: ${user.email || user.displayName || "usuario"}`;
      if (!dom.displayName.value && user.displayName) {
        dom.displayName.value = user.displayName;
      }
      setupPersonalRoom(user.email);
      syncObserverPanel();
      // Reloj del servidor para el metrónomo sincronizado
      onValue(ref(db, ".info/serverTimeOffset"), snap => {
        serverTimeOffset = snap.val() || 0;
      });

      if (pendingAutoJoin) {
        const { room, name, role } = pendingAutoJoin;
        pendingAutoJoin = null;
        enterClass({
          room,
          displayName: name || user.displayName || dom.displayName.value || "Estudiante",
          role: role || "estudiante"
        });
      } else if (dom.app.classList.contains("hidden")) {
        dom.lobby.classList.remove("hidden");
      }
    } else if (pendingAutoJoin) {
      // Invitado por enlace: entra sin login con sesión anónima y se conecta de una.
      dom.authGate.classList.add("hidden");
      signInAnonymously(auth).catch(error => {
        console.error("No se pudo iniciar sesión anónima", error);
        dom.authGate.classList.remove("hidden");
        toast("Habilita el acceso anónimo en Firebase (Authentication → Sign-in method → Anónimo).");
      });
    } else {
      dom.authGate.classList.remove("hidden");
      dom.lobby.classList.add("hidden");
      dom.app.classList.add("hidden");
    }
  });
}


/* ===== Aula personal del docente =====
   Cada docente tiene UNA sala que no cambia nunca, derivada de su correo:
   el enlace se comparte una sola vez y sirve para todas las clases, sin
   crear reuniones nuevas y sin que dos docentes compartan cuenta.

   El nombre sale del correo, así que el mismo correo siempre da la misma
   sala en cualquier dispositivo, sin guardar nada. Se le añaden cuatro
   caracteres derivados del correo completo para que dos personas con el
   mismo usuario en dominios distintos no caigan en la misma aula. */

let personalRoom = "";

// Enlace permanente que el estudiante usa para TODAS las clases con este docente.
function personalStudentLink() {
  const url = new URL(location.href);
  url.search = "";
  url.searchParams.set("room", personalRoom);
  url.searchParams.set("role", "estudiante");
  return url.toString();
}

async function setupPersonalRoom(email) {
  if (!email) {
    dom.personalRoomCard?.classList.add("hidden");
    return;
  }

  const check = await isAuthorizedTeacher(email);
  if (!check.ok) {
    // No es docente: no tiene aula propia, entra por el enlace que le pasen.
    dom.personalRoomCard?.classList.add("hidden");
    return;
  }

  if (check.shared) {
    // Cuenta del equipo: no tiene aula propia; se elige la del docente.
    dom.personalRoomCard?.classList.add("hidden");
    sugerirAulasDeDocentes();
    return;
  }

  recordarCorreo(email, check.data?.name);
  if (!dom.displayName.value && check.data?.name) dom.displayName.value = check.data.name;

  personalRoom = personalRoomFor(email, check.data);
  if (!personalRoom) return;

  dom.personalRoomName.textContent = personalRoom;
  dom.personalRoomCard.classList.remove("hidden");
  syncObserverPanel();

  // Se propone como sala por defecto, pero se puede escribir otra (clases
  // grupales, reemplazos, pruebas).
  if (!dom.roomName.value) dom.roomName.value = personalRoom;
}






// Para la cuenta del equipo: el campo de sala sugiere el aula de cada docente.
async function sugerirAulasDeDocentes() {
  const input = dom.roomName;
  if (!input) return;
  input.placeholder = "Escribe tu nombre o tu correo y elige tu aula";
  if (!input.dataset.compartida) input.value = "";
  input.dataset.compartida = "1";
  toast("Cuenta del equipo Musicala: elige en «Nombre de sala» el aula del docente que da la clase.");
  try {
    const docentes = await listTeachers();
    let lista = document.getElementById("aulasDocentes");
    if (!lista) {
      lista = document.createElement("datalist");
      lista.id = "aulasDocentes";
      document.body.appendChild(lista);
    }
    lista.innerHTML = "";
    docentes.filter(d => d.enabled !== false).forEach(d => {
      const opt = document.createElement("option");
      opt.value = personalRoomFor(d.email, d);
      opt.label = `${d.name || ""} · ${d.email}`;
      opt.textContent = opt.label;
      lista.appendChild(opt);
    });
    input.setAttribute("list", "aulasDocentes");
  } catch (e) {
    console.warn("No se pudo cargar la lista de docentes", e);
  }
}

// Lista de a quién se le puede echar una mano. Solo la ve coordinación.
function renderRemoteHelp() {
  if (!dom.remoteHelp) return;
  const puede = puedoAyudar();
  dom.remoteHelp.classList.toggle("hidden", !puede);
  if (!puede) return;

  const esDocente = appState.role === "docente";
  const acciones = esDocente
    ? ACCIONES_DOCENTE
    : Object.fromEntries(Object.entries(ACCIONES_REMOTAS).map(([k, d]) => [k, d.etiqueta]));
  const titulo = dom.remoteHelp.querySelector(".label");
  const pista = dom.remoteHelp.querySelector(".hint");
  if (titulo) titulo.textContent = esDocente ? "Ayudar al estudiante" : "Auxilio remoto";
  if (pista) pista.textContent = esDocente
    ? "Mira si te ve, te oye y le suena la clase. Si falta algo, pídeselo: le sale una ventana grande con un solo botón y los pasos para su navegador."
    : "Arréglale los controles a quien se atascó. Se le avisa siempre en pantalla.";

  const gente = Object.entries(lastParticipants || {})
    .filter(([id, p]) => id !== CLIENT_ID && p?.role !== "observador");

  if (!gente.length) {
    dom.remoteTargets.innerHTML = `<p class="hint">Nadie más en la sala todavía.</p>`;
    return;
  }

  dom.remoteTargets.innerHTML = gente.map(([id, p]) => `
    <div class="remote-target">
      <strong>${escapeHtml(p.name || "Participante")}</strong>
      <span class="agenda-chip">${escapeHtml(p.role || "")}</span>
      <div class="media-chips">${chipsDeMedios(p.medios)}</div>
      <div class="actions wrap">
        ${Object.entries(acciones).map(([accion, etiqueta]) => `
          <button class="${ACCIONES_REMOTAS[accion]?.pregunta ? "secondary" : "ghost"} tiny"
                  data-remote="${escapeHtml(id)}|${accion}">${escapeHtml(etiqueta)}</button>
        `).join("")}
      </div>
    </div>
  `).join("");

  dom.remoteTargets.querySelectorAll("[data-remote]").forEach(btn => {
    btn.addEventListener("click", () => {
      const [id, accion] = btn.dataset.remote.split("|");
      enviarAuxilio(id, accion);
    });
  });
}

/* ===== Auxilio remoto =====
   Coordinación puede arreglarle los controles a un docente o estudiante que
   se atascó, sin explicárselo por WhatsApp en plena clase.

   Dos reglas de diseño, y no son un detalle:

   1. APAGAR se hace solo; ENCENDER se pide. Silenciar un micrófono, cerrar
      un modo de audio o cortar una pantalla compartida son acciones que
      quitan, y se aplican de una. Encender la cámara o el micrófono de otra
      persona a distancia no: eso convierte una herramienta de apoyo en una
      de vigilancia, así que llega como una pregunta que la persona acepta.

   2. Nada es silencioso. Toda acción remota se anuncia en la pantalla de
      quien la recibe, con el nombre de quien la hizo. Que alguien te
      arregle algo está bien; que te lo cambie sin que lo sepas, no. */

const ACCIONES_REMOTAS = {
  "modo-voz":      { etiqueta: "Pasar a modo voz",        aviso: "puso tu audio en modo voz" },
  "modo-instrumento": { etiqueta: "Pasar a modo instrumento", aviso: "puso tu audio en modo instrumento" },
  "silenciar":     { etiqueta: "Silenciar micrófono",     aviso: "silenció tu micrófono" },
  "camara-off":    { etiqueta: "Apagar cámara",           aviso: "apagó tu cámara" },
  "dejar-pantalla":{ etiqueta: "Dejar de compartir",      aviso: "detuvo lo que estabas compartiendo" },
  "bajar-boost":   { etiqueta: "Bajar volumen instrumento", aviso: "bajó el volumen de tu instrumento" },
  "subir-metronomo": { etiqueta: "Subir volumen metrónomo", aviso: "subió el volumen de tu metrónomo" },
  "reconectar":    { etiqueta: "Reconectar video",        aviso: "reinició tu conexión de video" },
  // Estas dos ENCIENDEN captura: no se aplican solas, se preguntan.
  "pedir-micro":   { etiqueta: "Pedir que active el micrófono", pregunta: "quiere que actives tu micrófono" },
  "pedir-camara":  { etiqueta: "Pedir que active la cámara",    pregunta: "quiere que actives tu cámara" },
  "pedir-pantalla":{ etiqueta: "Pedir que comparta pantalla",   pregunta: "quiere que compartas tu pantalla" }
};

// El docente ayuda a SU estudiante con lo básico: pedir (nunca forzar) que
// encienda cámara, micrófono o pantalla, y reconectar. El resto de acciones
// sigue siendo de coordinación.
const ACCIONES_DOCENTE = {
  "modo-voz":       "🎤 Pasar a modo voz",
  "pedir-camara":   "📷 Pedir cámara",
  "pedir-micro":    "🎙️ Pedir micrófono",
  "pedir-pantalla": "🖥️ Pedir pantalla",
  "reconectar":     "↻ Reconectar"
};

function puedoAyudar() {
  return appState.role === "docente" || (isObserver() && isAdminEmail(currentUser?.email));
}

let remotoUnsub = null;

function escucharAuxilioRemoto() {
  if (!firebaseReady || !roomPath) return;
  const buzon = ref(db, `${roomPath}/remote/${CLIENT_ID}`);
  remove(buzon).catch(() => {});
  remotoUnsub = listen(buzon, null, snap => {
    const orden = snap.val();
    remove(snap.ref).catch(() => {});
    if (orden?.action) aplicarAuxilio(orden);
  });
  unsubscribers.push(() => { try { remotoUnsub?.(); } catch {} });
}

function aplicarAuxilio(orden) {
  const def = ACCIONES_REMOTAS[orden.action];
  if (!def) return;
  const quien = orden.by || "Coordinación";

  // Lo que enciende captura se pregunta, nunca se hace solo.
  if (def.pregunta) {
    const tipo = { "pedir-micro": "micro", "pedir-camara": "camara", "pedir-pantalla": "pantalla" }[orden.action];
    if (tipo) abrirGuiaMedios(tipo, quien);
    else mostrarPeticionRemota(orden.action, quien, def.pregunta);
    return;
  }

  switch (orden.action) {
    case "modo-voz":
      if (musicMode) toggleMusicMode();
      break;
    case "modo-instrumento":
      if (!musicMode) toggleMusicMode();
      break;
    case "silenciar":
      if (micOn) dom.toggleMic?.click();
      break;
    case "camara-off":
      if (camOn) dom.toggleCam?.click();
      break;
    case "dejar-pantalla":
      stopScreenShare(true);
      stopAudioOnlyShare(true);
      break;
    case "bajar-boost":
      if (dom.micBoost) { dom.micBoost.value = "1"; setMicBoost(1); }
      break;
    case "subir-metronomo":
      if (dom.metroVolume) {
        dom.metroVolume.value = "0.85";
        metroVolume = 0.85;
        localStorage.setItem("musiaula-metro-vol", "0.85");
      }
      break;
    case "reconectar":
      reconnectAllPeers();
      break;
  }

  toast(`🛟 ${quien} ${def.aviso}.`);
}

// Petición visible y grande: se acepta con un toque, no se cuela.
function mostrarPeticionRemota(action, quien, texto) {
  const previa = document.getElementById("remoteAsk");
  previa?.remove();

  const caja = document.createElement("div");
  caja.id = "remoteAsk";
  caja.className = "remote-ask";
  caja.innerHTML = `
    <p><strong>${escapeHtml(quien)}</strong> ${escapeHtml(texto)}.</p>
    <div class="actions">
      <button class="primary" data-si>Sí, activar</button>
      <button class="ghost" data-no>Ahora no</button>
    </div>
  `;
  document.body.appendChild(caja);

  caja.querySelector("[data-si]").addEventListener("click", () => {
    if (action === "pedir-micro" && !micOn) dom.toggleMic?.click();
    if (action === "pedir-camara" && !camOn) dom.toggleCam?.click();
    caja.remove();
  });
  caja.querySelector("[data-no]").addEventListener("click", () => caja.remove());
}

// Enviar una orden (solo coordinación observando).
function enviarAuxilio(targetId, action) {
  if (!firebaseReady || !roomPath) return;
  const esAdmin = isObserver() && isAdminEmail(currentUser?.email);
  const docentePuede = appState.role === "docente" && action in ACCIONES_DOCENTE;
  if (!esAdmin && !docentePuede) return;
  set(ref(db, `${roomPath}/remote/${targetId}`), {
    action,
    by: appState.displayName || currentUser?.email || "Coordinación",
    at: Date.now()
  }).then(() => toast("Enviado.")).catch(() => toast("No se pudo enviar."));
}

/* ===== Ayudar a entrar bien: cámara, micrófono, sonido y pantalla =====
   El caso real que lo motivó: un estudiante entra por el enlace, el
   navegador no le da cámara ni micrófono (lo negó sin darse cuenta, o el
   permiso quedó bloqueado de otra vez) y además le bloquea el sonido porque
   no tocó nada antes de que empezara la clase. Resultado: no se ve, no se
   oye, y no sabe por qué. Niños pequeños y personas mayores no van a
   encontrar el candado de la barra de direcciones por su cuenta.

   Nadie puede encender la cámara de otra persona a distancia: el navegador
   no lo permite, y está bien que no lo permita. Lo que sí hacemos:

   1. Cada quien publica en su presencia cómo está: cámara, micrófono y
      sonido. El docente lo ve y sabe QUÉ falla, no solo que "algo falla".
   2. El docente puede PEDIR cámara, micrófono o pantalla. Al estudiante le
      aparece una ventana grande con un solo botón. Ese toque es el gesto
      que el navegador exige para abrir los permisos.
   3. Si el permiso está bloqueado, la ventana explica paso a paso cómo
      desbloquearlo EN SU navegador (no hay una sola receta: Chrome, Safari
      en iPhone y Android lo esconden en sitios distintos).
   4. Si el sonido está bloqueado, sale un botón enorme "Toca para escuchar
      la clase". Un toque y listo. */

// Estado de los medios propios: "ok" | "apagado" | "bloqueado" |
// "sin-dispositivo" | "ocupado" | "error" | "pendiente"
let estadoMedios = { cam: "pendiente", mic: "pendiente" };
let sonidoBloqueado = false;

function clasificarErrorMedios(error) {
  const nombre = error?.name || "";
  if (nombre === "NotAllowedError" || nombre === "SecurityError" || nombre === "PermissionDeniedError") return "bloqueado";
  if (nombre === "NotFoundError" || nombre === "DevicesNotFoundError" || nombre === "OverconstrainedError") return "sin-dispositivo";
  if (nombre === "NotReadableError" || nombre === "TrackStartError" || nombre === "AbortError") return "ocupado";
  return "error";
}

// Lo que el docente ve de cada estudiante. Solo estados, nada de contenido.
function publicarEstadoMedios() {
  if (!presenceRef || isObserver()) return;
  update(presenceRef, {
    medios: {
      cam: estadoMedios.cam,
      mic: estadoMedios.mic,
      sonido: sonidoBloqueado ? "bloqueado" : "ok",
      pantalla: screenStream ? "compartiendo" : "no",
      modo: musicMode ? "instrumento" : "voz",
      red: estadoRed
    }
  }).catch(() => {});
}

// Pide al navegador lo que falte. Debe llamarse desde un toque (gesto del
// usuario): así el navegador vuelve a mostrar su ventanita de permiso.
async function pedirMedios({ video = true, audio = true, renegociar = true } = {}) {
  if (isObserver()) return { ok: false, motivo: "observador" };

  const faltaVideo = video && !localStream?.getVideoTracks().length;
  const faltaAudio = audio && !localStream?.getAudioTracks().length;
  if (!faltaVideo && !faltaAudio) return { ok: true };

  const pedir = async (conVideo, conAudio) => navigator.mediaDevices.getUserMedia({
    video: conVideo ? { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } } : false,
    audio: conAudio ? audioConstraints() : false
  });

  let nuevo = null;
  let fallo = null;
  try {
    nuevo = await pedir(faltaVideo, faltaAudio);
  } catch (error) {
    fallo = error;
    // Si pidió las dos cosas y no hay cámara, que al menos entre el micrófono
    // (y al revés): medio estudiante se oye mejor que ninguno.
    if (faltaVideo && faltaAudio) {
      try { nuevo = await pedir(false, true); } catch {}
      if (!nuevo) { try { nuevo = await pedir(true, false); } catch {} }
    }
  }

  if (nuevo) {
    if (!localStream) {
      localStream = nuevo;
    } else {
      nuevo.getTracks().forEach(t => localStream.addTrack(t));
    }
    tagAudioAsMusic(localStream);
    localStream.getVideoTracks().forEach(t => { try { t.contentHint = "motion"; } catch {} });
    if (!screenStream) dom.localVideo.srcObject = localStream;
  }

  const motivo = fallo ? clasificarErrorMedios(fallo) : "ok";
  if (faltaVideo) estadoMedios.cam = localStream?.getVideoTracks().length ? "ok" : motivo;
  if (faltaAudio) estadoMedios.mic = localStream?.getAudioTracks().length ? "ok" : motivo;

  // Lo que llegó se enciende de verdad y los botones lo reflejan.
  if (localStream?.getVideoTracks().length && !camOn) dom.toggleCam?.click();
  if (localStream?.getAudioTracks().length && !micOn) dom.toggleMic?.click();

  publicarEstadoMedios();

  // Conexiones nuevas con mis tracks: la llamada se renegocia completa.
  if (renegociar && nuevo && peers.size) reconnectAllPeers();

  const ok = (!faltaVideo || estadoMedios.cam === "ok") && (!faltaAudio || estadoMedios.mic === "ok");
  return { ok, motivo, error: fallo };
}

/* --- Instrucciones según el navegador --- */

function navegadorActual() {
  if (window.MusiAulaApp?.esApp) return "app";
  const ua = navigator.userAgent;
  const ios = /iPhone|iPad|iPod/.test(ua) || (navigator.maxTouchPoints > 1 && /Mac/.test(ua));
  if (ios) return "ios";
  if (/Android/.test(ua)) return "android";
  if (/Edg\//.test(ua)) return "edge";
  if (/Firefox\//.test(ua)) return "firefox";
  if (/Safari\//.test(ua) && !/Chrome\//.test(ua)) return "safari";
  return "chrome";
}

function pasosParaDesbloquear() {
  switch (navegadorActual()) {
    case "app":
      return [
        "Toca el botón <strong>Abrir ajustes de la app</strong> (abajo).",
        "Entra a <strong>Permisos</strong>.",
        "Pon <strong>Cámara</strong> y <strong>Micrófono</strong> en <strong>Permitir</strong>.",
        "Vuelve al aula y toca <strong>Intentar de nuevo</strong>."
      ];
    case "ios":
      return [
        "Arriba, en la barra de la dirección, toca <strong>aA</strong> (o el ícono de la izquierda).",
        "Toca <strong>Configuración del sitio web</strong>.",
        "Pon <strong>Cámara</strong> y <strong>Micrófono</strong> en <strong>Permitir</strong>.",
        "Toca el botón <strong>Recargar la clase</strong> de abajo."
      ];
    case "android":
      return [
        "Arriba, al lado de la dirección, toca el <strong>candado 🔒</strong> o el ícono <strong>ⓘ</strong>.",
        "Toca <strong>Permisos</strong>.",
        "Activa <strong>Cámara</strong> y <strong>Micrófono</strong>.",
        "Toca el botón <strong>Recargar la clase</strong> de abajo."
      ];
    case "safari":
      return [
        "En el menú de arriba, toca <strong>Safari → Configuración para este sitio web</strong>.",
        "Pon <strong>Cámara</strong> y <strong>Micrófono</strong> en <strong>Permitir</strong>.",
        "Toca el botón <strong>Recargar la clase</strong> de abajo."
      ];
    case "firefox":
      return [
        "Arriba, a la izquierda de la dirección, toca el ícono de la <strong>cámara tachada</strong> o el candado 🔒.",
        "Quita el bloqueo de <strong>Cámara</strong> y <strong>Micrófono</strong>.",
        "Toca el botón <strong>Recargar la clase</strong> de abajo."
      ];
    default: // Chrome y Edge
      return [
        "Arriba, a la izquierda de la dirección, toca el <strong>candado 🔒</strong> (o el ícono de ajustes).",
        "Busca <strong>Cámara</strong> y <strong>Micrófono</strong> y elige <strong>Permitir</strong>.",
        "Toca el botón <strong>Recargar la clase</strong> de abajo."
      ];
  }
}

function textoDeFallo(motivo, que) {
  if (motivo === "bloqueado") {
    return `El navegador está bloqueando ${que}. No pasa nada, se arregla en un minuto:`;
  }
  if (motivo === "ocupado") {
    return `Otro programa está usando ${que} (Zoom, Meet, Teams, WhatsApp, la app de Cámara…). Ciérralo y toca «Intentar de nuevo».`;
  }
  if (motivo === "sin-dispositivo") {
    return `No encontramos ${que} en este equipo. Si es un computador de escritorio, revisa que esté conectado. Si no tienes, igual puedes seguir la clase.`;
  }
  return `No se pudo encender ${que}. Toca «Intentar de nuevo»; si sigue igual, toca «Recargar la clase».`;
}

/* --- La ventana grande de ayuda --- */

// tipo: "entrada" | "camara" | "micro" | "pantalla"
function abrirGuiaMedios(tipo, quien = "") {
  if (isObserver()) return;
  document.getElementById("mediaGuide")?.remove();

  const esPantalla = tipo === "pantalla";
  const quiere = {
    entrada: { icono: "📷🎙️", titulo: "Enciende tu cámara y tu micrófono", boton: "Encender cámara y micrófono", que: "la cámara y el micrófono", video: true, audio: true },
    camara: { icono: "📷", titulo: "Enciende tu cámara", boton: "Encender mi cámara", que: "la cámara", video: true, audio: false },
    micro: { icono: "🎙️", titulo: "Enciende tu micrófono", boton: "Encender mi micrófono", que: "el micrófono", video: false, audio: true },
    pantalla: { icono: "🖥️", titulo: "Comparte tu pantalla", boton: "Compartir mi pantalla", que: "la pantalla" }
  }[tipo] || null;
  if (!quiere) return;

  const intro = quien
    ? `<strong>${escapeHtml(quien)}</strong> te pide que ${esPantalla ? "compartas tu pantalla" : `enciendas ${quiere.que}`}.`
    : "Para que tu profe te vea y te escuche en la clase:";

  const ayudaPantalla = esPantalla ? `
    <ol class="guide-steps">
      <li>Toca el botón grande de abajo.</li>
      <li>Se abre una ventanita: elige <strong>Pantalla completa</strong> o la <strong>ventana</strong> que quieres mostrar.</li>
      <li>Toca <strong>Compartir</strong>. ¡Listo! Para terminar, toca ⏹ Dejar pantalla.</li>
    </ol>` : "";

  const caja = document.createElement("div");
  caja.id = "mediaGuide";
  caja.className = "media-guide";
  caja.setAttribute("role", "dialog");
  caja.setAttribute("aria-modal", "true");
  caja.innerHTML = `
    <div class="media-guide-card">
      <div class="guide-icon" aria-hidden="true">${quiere.icono}</div>
      <h2>${escapeHtml(quiere.titulo)}</h2>
      <p>${intro}</p>
      ${ayudaPantalla}
      <div class="guide-result" data-resultado></div>
      <div class="guide-actions">
        <button type="button" class="primary guide-big" data-accion>${escapeHtml(quiere.boton)}</button>
        <button type="button" class="ghost" data-cerrar>Ahora no</button>
      </div>
    </div>
  `;
  document.body.appendChild(caja);

  const resultado = caja.querySelector("[data-resultado]");
  const boton = caja.querySelector("[data-accion]");
  caja.querySelector("[data-cerrar]").addEventListener("click", () => caja.remove());

  // Un toque en la ventana también destraba el sonido: aprovechamos el gesto.
  caja.addEventListener("pointerdown", desbloquearSonido, { once: true });

  boton.addEventListener("click", async () => {
    boton.disabled = true;
    boton.textContent = "Un momento…";

    if (esPantalla) {
      if (!puedeCompartirPantalla()) {
        resultado.innerHTML = `<p class="guide-warn">Desde un celular o tablet no se puede compartir la pantalla. Para esto se necesita un computador.</p>`;
        boton.remove();
        return;
      }
      caja.classList.add("hidden"); // que el selector del navegador quede limpio
      await toggleScreenShare();
      if (screenStream) { caja.remove(); return; }
      caja.classList.remove("hidden");
      resultado.innerHTML = `<p class="guide-warn">No se compartió nada. Si cerraste la ventanita sin querer, inténtalo otra vez.</p>`;
      boton.disabled = false;
      boton.textContent = "Intentar de nuevo";
      return;
    }

    const r = await pedirMedios({ video: quiere.video, audio: quiere.audio });
    if (r.ok) {
      caja.remove();
      toast("¡Listo! Ya te ven y te escuchan. 🎉");
      return;
    }

    const pasos = r.motivo === "bloqueado"
      ? `<ol class="guide-steps">${pasosParaDesbloquear().map(p => `<li>${p}</li>`).join("")}</ol>`
      : "";
    resultado.innerHTML = `
      <p class="guide-warn">${escapeHtml(textoDeFallo(r.motivo, quiere.que))}</p>
      ${pasos}
      ${r.motivo === "bloqueado" && window.MusiAulaApp?.esApp
        ? `<button type="button" class="primary" data-ajustes>⚙️ Abrir ajustes de la app</button>` : ""}
      <button type="button" class="secondary" data-recargar>↻ Recargar la clase</button>
    `;
    resultado.querySelector("[data-recargar]").addEventListener("click", () => location.reload());
    resultado.querySelector("[data-ajustes]")?.addEventListener("click", () => {
      window.MusiAulaApp.enviar({ tipo: "abrirAjustes" });
    });
    boton.disabled = false;
    boton.textContent = "Intentar de nuevo";
  });
}

/* --- Sonido bloqueado por el navegador ---
   Si la clase empieza sin que la persona haya tocado nada (entró por el
   enlace), el navegador no deja sonar nada hasta el primer toque. */

function avisarSonidoBloqueado() {
  if (sonidoBloqueado) return;
  sonidoBloqueado = true;
  publicarEstadoMedios();

  if (document.getElementById("soundUnlock")) return;
  const boton = document.createElement("button");
  boton.id = "soundUnlock";
  boton.type = "button";
  boton.className = "sound-unlock";
  boton.innerHTML = `<span class="sound-unlock-ico">🔊</span><span><strong>Toca aquí para escuchar la clase</strong><small>Tu navegador espera un toque antes de dejar sonar algo.</small></span>`;
  boton.addEventListener("click", desbloquearSonido);
  document.body.appendChild(boton);
}

function desbloquearSonido() {
  try { ensureAudio().resume?.().catch(() => {}); } catch {}
  peers.forEach(entry => {
    if (entry.videoEl) entry.videoEl.play().catch(() => {});
  });
  document.getElementById("soundUnlock")?.remove();
  if (sonidoBloqueado) {
    sonidoBloqueado = false;
    publicarEstadoMedios();
  }
}

// Revisa si el sonido de la clase está pudiendo salir.
function revisarSonido() {
  if (!peers.size) return;
  if (audioContext && audioContext.state === "suspended" && musicMode && audioRoute === "webaudio") {
    avisarSonidoBloqueado();
  }
}

// Cualquier toque en la página también destraba el sonido.
document.addEventListener("pointerdown", () => {
  if (sonidoBloqueado || audioContext?.state === "suspended") desbloquearSonido();
}, { passive: true });

function puedeCompartirPantalla() {
  return typeof navigator.mediaDevices?.getDisplayMedia === "function";
}

/* Cuando el equipo no puede compartir pantalla (tablets y celulares: ni
   Android ni iPad lo permiten desde el navegador), el botón NO se esconde.
   Escondido, la docente solo veía "menos botones" que los demás y no sabía
   por qué. Visible, explica qué pasa y qué hacer en su lugar. */
function explicarSinPantalla() {
  document.getElementById("mediaGuide")?.remove();
  const esDocente = appState.role === "docente";
  const caja = document.createElement("div");
  caja.id = "mediaGuide";
  caja.className = "media-guide";
  caja.setAttribute("role", "dialog");
  caja.setAttribute("aria-modal", "true");
  caja.innerHTML = `
    <div class="media-guide-card">
      <div class="guide-icon" aria-hidden="true">🖥️</div>
      <h2>Este equipo no puede compartir pantalla</h2>
      <p>Las tablets y los celulares no dejan que una página web comparta la pantalla (pasa igual con Zoom y Meet en el navegador). No es un error del aula.</p>
      <ol class="guide-steps">
        ${esDocente ? `<li><strong>Para mostrar un PDF, partitura, imagen o video:</strong> usa la pestaña <strong>Recursos</strong> y toca <strong>📺 Ver juntos</strong>. Sale en grande en las dos pantallas, y puedes señalar y dibujar encima.</li>` : ""}
        <li><strong>Para compartir otra cosa</strong> (un programa, una página): entra a la clase desde un <strong>computador</strong>.</li>
        ${esDocente ? `<li>O pídele al estudiante que comparta él, si está en computador: <strong>Aula → Ayudar al estudiante → 🖥️ Pedir pantalla</strong>.</li>` : ""}
      </ol>
      <div class="guide-actions">
        ${esDocente ? `<button type="button" class="primary guide-big" data-ir-recursos>📚 Ir a Recursos</button>` : ""}
        <button type="button" class="${esDocente ? "ghost" : "primary guide-big"}" data-cerrar>Entendido</button>
      </div>
    </div>
  `;
  document.body.appendChild(caja);
  caja.querySelector("[data-cerrar]").addEventListener("click", () => caja.remove());
  caja.querySelector("[data-ir-recursos]")?.addEventListener("click", () => {
    caja.remove();
    activateTab("tab-recursos");
    if (document.body.classList.contains("focus-mode")) dom.focusToolsBtn?.click();
  });
}

/* --- Lo que ve el docente ---
   Un aviso la primera vez que un estudiante entra sin cámara, sin micrófono
   o sin sonido, para no tener que adivinarlo por la cara de confusión. */

const avisosDados = new Set();

function avisarProblemasDeMedios() {
  if (appState.role !== "docente") return;
  Object.entries(lastParticipants || {}).forEach(([id, p]) => {
    if (id === CLIENT_ID || p?.role === "observador" || !p?.medios) return;
    const nombre = p.name || "El estudiante";
    const m = p.medios;
    const faltas = [];
    if (m.cam && !["ok", "pendiente", "apagado"].includes(m.cam)) faltas.push("cámara");
    if (m.mic && !["ok", "pendiente", "apagado"].includes(m.mic)) faltas.push("micrófono");
    if (m.sonido === "bloqueado") faltas.push("sonido");
    if (m.modo === "instrumento" && !avisosDados.has(`${id}:instrumento`)) {
      avisosDados.add(`${id}:instrumento`);
      toast(`🎼 ${nombre} está en modo instrumento (sin cancelación de eco). Si oyes tu voz de vuelta, pásalo a modo voz: Aula → Ayudar al estudiante.`);
    }
    if (m.modo !== "instrumento") avisosDados.delete(`${id}:instrumento`);

    // "inestable" no se le avisa al docente: puede ser de su propia red, y
    // ya lo ve en el chip. Solo lo que es claramente del estudiante.
    if ((m.red === "lenta" || m.red === "equipo") && !avisosDados.has(`${id}:red`)) {
      avisosDados.add(`${id}:red`);
      toast(m.red === "lenta"
        ? `📶 La conexión de ${nombre} está lenta: por eso su video se ve entrecortado. Ya le sugerimos apagar su cámara.`
        : `💻 El equipo de ${nombre} va al límite: por eso su video se ve lento.`);
    }
    if (m.red !== "lenta" && m.red !== "equipo") avisosDados.delete(`${id}:red`);

    const clave = `${id}:${faltas.join(",")}`;
    if (!faltas.length || avisosDados.has(clave)) return;
    avisosDados.add(clave);
    toast(`⚠️ ${nombre} está sin ${faltas.join(", ")}. Ayúdale desde Aula → Ayudar al estudiante.`);
  });
}

// Chips de estado para el panel de ayuda.
function chipsDeMedios(m) {
  if (!m) return `<span class="media-chip">Revisando…</span>`;
  const chip = (ok, siOk, siNo, titulo) =>
    `<span class="media-chip ${ok ? "ok" : "mal"}" title="${escapeHtml(titulo)}">${ok ? siOk : siNo}</span>`;
  const camOk = m.cam === "ok";
  const micOk = m.mic === "ok";
  const sonOk = m.sonido !== "bloqueado";
  return [
    chip(camOk, "📷 Cámara", "🚫 Sin cámara", `Cámara: ${m.cam}`),
    chip(micOk, "🎙️ Micrófono", "🔇 Sin micrófono", `Micrófono: ${m.mic}`),
    chip(sonOk, "🔊 Escucha", "🔈 No escucha", sonOk ? "Le suena la clase" : "Su navegador bloqueó el sonido: aparece un botón grande para tocar"),
    m.pantalla === "compartiendo" ? `<span class="media-chip ok">🖥️ Compartiendo</span>` : "",
    m.modo === "instrumento"
      ? `<span class="media-chip aviso" title="Sin cancelación de eco: si no usa audífonos, te devuelve tu propia voz">🎼 Instrumento · sin anti-eco</span>`
      : "",
    m.red === "lenta"
      ? `<span class="media-chip aviso" title="Su internet no alcanza para enviar video: lo ves entrecortado. Ya le apareció un aviso con la opción de apagar la cámara.">📶 Red lenta</span>`
      : m.red === "inestable"
        ? `<span class="media-chip aviso" title="Su conexión pierde datos o tiene mucha demora. Puede ser su red o la tuya.">📶 Conexión inestable</span>`
      : m.red === "equipo"
        ? `<span class="media-chip aviso" title="Su computador o celular va al límite: le sugerimos cerrar otras pestañas.">💻 Equipo lento</span>`
        : ""
  ].join("");
}


/* ===== Blindaje del observador =====
   Ocultar los botones con CSS no es una garantía: siguen en el documento y
   sus manejadores siguen vivos. Y hay un camino especialmente peligroso,
   toggleMusicMode, que pide el micrófono de nuevo para cambiar de modo.

   Aquí se cierran cinco puertas, de la más profunda a la más superficial.
   La primera es la que de verdad manda: se anulan las funciones del
   navegador que abren cámara y micrófono, de modo que NINGÚN camino del
   código —ni uno que se agregue mañana por error— pueda encenderlas. */

let mediosBlindados = false;

function blindarMedios() {
  if (mediosBlindados || !navigator.mediaDevices) return;
  mediosBlindados = true;

  const negar = motivo => () =>
    Promise.reject(new DOMException(motivo, "NotAllowedError"));

  try {
    navigator.mediaDevices.getUserMedia = negar(
      "Modo observador: la cámara y el micrófono están bloqueados."
    );
    navigator.mediaDevices.getDisplayMedia = negar(
      "Modo observador: compartir pantalla está bloqueado."
    );
  } catch (error) {
    // Si el navegador no deja reemplazarlas, quedan las otras cuatro capas.
    console.warn("No se pudieron blindar los medios", error);
  }

  // Los botones no se esconden: se van del documento. Lo que no existe no
  // se puede pulsar ni por accidente ni con las herramientas del navegador.
  ["toggleMic", "toggleCam", "toggleMusicMode", "shareScreen", "shareAudioOnly",
   "reconnectVideo", "micBoostBar", "timingToggle", "localVideo"]
    .forEach(id => document.getElementById(id)?.remove());
}

/* Comprobación en vivo: recorre las conexiones y confirma que este
   dispositivo no está enviando NADA. Si algo se colara, lo corta y avisa en
   vez de fallar en silencio. Devuelve el detalle para poder revisarlo. */
function verificarObservadorMudo() {
  const hallazgos = [];

  peers.forEach(({ pc, id }) => {
    pc.getSenders().forEach(sender => {
      if (sender.track) {
        hallazgos.push(`${sender.track.kind} hacia ${id}`);
        try { sender.track.stop(); } catch {}
        sender.replaceTrack(null).catch(() => {});
      }
    });
  });

  if (localStream) {
    hallazgos.push("stream local abierto");
    localStream.getTracks().forEach(track => { try { track.stop(); } catch {} });
    localStream = null;
  }

  if (hallazgos.length) {
    console.error("Observador enviando medios:", hallazgos);
    toast("⚠️ Se detectó envío de medios en modo observador y se cortó.");
  }
  return hallazgos;
}

/* ===== Elegir qué clase observar =====
   Un observador no tiene sala propia: viene a mirar la de otro. Sin esta
   lista tendría que adivinar el nombre del aula ajena, que es justo lo que
   la sala personal hace imposible de recordar. */

async function renderObserverClasses() {
  if (!dom.observerList) return;
  dom.observerList.textContent = "Cargando clases…";

  let data = null;
  try {
    const snap = await get(ref(db, "agenda"));
    data = snap.val();
  } catch (error) {
    dom.observerList.textContent = "No se pudo leer la agenda.";
    return;
  }

  const ahora = serverNow();
  const items = [];
  for (const [room, porSala] of Object.entries(data || {})) {
    for (const [id, clase] of Object.entries(porSala || {})) {
      if (!clase || clase.active === false) continue;
      const inicio = proximaOcurrencia(clase, ahora);
      if (inicio === null) continue; // clase única ya pasada
      const estado = estadoDeSala({ [id]: clase }, ahora);
      items.push({ room, clase, inicio, enCurso: estado.abierto });
    }
  }

  if (!items.length) {
    dom.observerList.innerHTML = `<p class="hint">No hay clases agendadas. Agenda una desde el panel de coordinación.</p>`;
    return;
  }

  // Las que están pasando ahora, primero: es lo que se viene a observar.
  items.sort((a, b) => (b.enCurso - a.enCurso) || (a.inicio - b.inicio));

  dom.observerList.innerHTML = items.slice(0, 12).map(item => `
    <button type="button" class="observer-item${item.enCurso ? " en-curso" : ""}" data-observe="${escapeHtml(item.room)}">
      <span class="observer-item-main">
        <strong>${escapeHtml(item.clase.studentName || "Sin nombre")}</strong>
        <span class="hint">${escapeHtml(item.clase.teacherEmail || "")}</span>
      </span>
      <span class="observer-item-when">
        ${item.enCurso ? '<span class="observer-live">● En curso</span>' : escapeHtml(textoCuando(item.inicio))}
      </span>
    </button>
  `).join("");

  dom.observerList.querySelectorAll("[data-observe]").forEach(btn => {
    btn.addEventListener("click", () => {
      enterClass({
        room: btn.dataset.observe,
        displayName: dom.displayName.value.trim() || currentUser?.displayName || "Coordinación",
        role: "observador"
      });
    });
  });
}

// El panel solo tiene sentido para coordinación y con el rol observador puesto.
function syncObserverPanel() {
  const esObservador = dom.role?.value === "observador";
  const puede = esObservador && isAdminEmail(currentUser?.email);
  dom.observerPanel?.classList.toggle("hidden", !puede);
  // El aula propia no sirve para observar: se aparta para no confundir.
  if (personalRoom) dom.personalRoomCard?.classList.toggle("hidden", esObservador);
  if (puede) renderObserverClasses();
}


/* ===== Recuperación automática de la conexión =====
   El caso real: la profe entra, hay dos personas en la sala, pero no se ve
   ni se oye a nadie hasta que alguien pulsa Rescate. Eso pasa cuando la
   negociación se pierde (una señal que llegó antes de tiempo, la red del
   celular cambiando de antena) y nadie la vuelve a intentar.

   En vez de pedirle al docente que sepa qué botón tocar, la clase se
   arregla sola: si hay alguien más en la sala y pasados unos segundos
   seguimos sin recibir su audio o su video, se reintenta. */

let vigiaConexion = null;
let intentosAuto = 0;
let desdeCuandoSolos = 0;

function hayAlguienConectado() {
  for (const { pc, stream } of peers.values()) {
    // Conectado es conectado, aunque el otro no esté mandando nada: un
    // estudiante sin cámara ni micrófono SÍ está en la clase, y reiniciarle
    // la conexión cada 8 segundos le cortaba justo lo que sí le llegaba.
    if (pc.connectionState === "connected") return true;
    if (stream && pc.connectionState !== "failed" && pc.connectionState !== "closed") return true;
  }
  return false;
}

function iniciarVigiaConexion() {
  detenerVigiaConexion();
  intentosAuto = 0;
  desdeCuandoSolos = 0;

  vigiaConexion = setInterval(() => {
    const otros = Math.max(participantsCount - 1, 0);

    // Solos en la sala: no hay nada que reparar.
    if (otros < 1) {
      desdeCuandoSolos = 0;
      intentosAuto = 0;
      return;
    }

    if (hayAlguienConectado()) {
      desdeCuandoSolos = 0;
      intentosAuto = 0;
      return;
    }

    // Hay alguien más pero no llega su medio: se cuenta el tiempo.
    if (!desdeCuandoSolos) desdeCuandoSolos = Date.now();
    const esperando = Date.now() - desdeCuandoSolos;

    // Ocho segundos son de sobra para una negociación normal.
    if (esperando < 8000) return;

    if (intentosAuto >= 3) {
      setStatus("No se pudo conectar · usa 🚑 Rescate", false);
      return;
    }

    intentosAuto++;
    desdeCuandoSolos = Date.now();
    setStatus(`Reconectando sola... (intento ${intentosAuto} de 3)`, false);
    toast("La conexión no se estableció. Reintentando automáticamente...");
    reconnectAllPeers();
  }, 2000);

  unsubscribers.push(detenerVigiaConexion);
}

function detenerVigiaConexion() {
  if (vigiaConexion) clearInterval(vigiaConexion);
  vigiaConexion = null;
}

/* ===== Control de horario =====
   El aula personal es permanente, y eso abre un hueco: sin control, el
   estudiante de las 3:00 podría entrar a las 2:00 y meterse en la clase de
   otro. Por eso la sala solo se abre en la ventana de su clase agendada,
   igual para el docente que para el estudiante.

   La hora que manda es la del SERVIDOR (serverNow), no la del dispositivo:
   un celular con la hora corrida no debe poder abrir el aula antes. */

async function salaAbiertaAhora(room) {
  if (!firebaseReady) return { abierto: true, motivo: "sin-firebase" };

  // Coordinación entra siempre: son quienes prueban y arreglan.
  if (isAdminEmail(currentUser?.email)) return { abierto: true, motivo: "admin" };

  let clases = null;
  let error = null;
  // Dos intentos: un tropiezo de red no debería abrir todas las aulas, que es
  // justo lo que pasaría si un fallo pasajero contara como "no se pudo leer".
  for (let intento = 0; intento < 2; intento++) {
    try {
      const snap = await get(ref(db, `agenda/${room}`));
      clases = snap.val();
      error = null;
      break;
    } catch (e) {
      error = e;
      if (intento === 0) await new Promise(r => setTimeout(r, 700));
    }
  }

  if (error) {
    // Tras dos fallos se deja entrar: a esas alturas el problema es de red y
    // la clase no va a poder darse igual. Queda avisado, no silencioso.
    console.warn("No se pudo leer la agenda", error);
    toast("No se pudo verificar el horario de la clase; entras igual para no frenarla.");
    return { abierto: true, motivo: "sin-agenda-legible" };
  }

  // Una sala sin clases agendadas está CERRADA: conocer el nombre del aula ya
  // no alcanza para entrar. Es el candado más fuerte, y su precio es que todo
  // tiene que estar agendado antes, incluidas las pruebas.
  return estadoDeSala(clases || {}, serverNow());
}

// Pantalla de espera: dice cuándo es la clase en vez de un error seco.
function mostrarEspera(estado) {
  dom.lobby.classList.add("hidden");
  dom.app.classList.add("hidden");
  dom.authGate.classList.add("hidden");
  dom.waitRoom.classList.remove("hidden");

  if (estado.inicio) {
    dom.waitTitle.textContent = "Todavía no es la hora de tu clase";
    dom.waitWhen.textContent = `Tu próxima clase es el ${textoCuando(estado.inicio)}.`;
    dom.waitHint.textContent = `El aula se abre ${ABRE_ANTES_MIN} minutos antes. Deja esta página abierta: entra sola cuando sea la hora.`;
    iniciarCuentaAtras(estado.inicio);
  } else {
    dom.waitTitle.textContent = "Esta aula no tiene clases agendadas";
    dom.waitWhen.textContent = "Para entrar, la clase tiene que estar en la agenda de Musicala.";
    dom.waitHint.textContent = "Si crees que es un error, escríbele a coordinación con tu nombre y el horario de tu clase.";
  }
}

let waitTimer = null;

function iniciarCuentaAtras(inicioMs) {
  if (waitTimer) clearInterval(waitTimer);
  const abre = inicioMs - ABRE_ANTES_MIN * 60000;

  const pintar = () => {
    const faltan = abre - serverNow();
    if (faltan <= 0) {
      clearInterval(waitTimer);
      waitTimer = null;
      dom.waitCountdown.textContent = "¡Ya puedes entrar!";
      // Entra sola: el estudiante no tiene que estar recargando.
      location.reload();
      return;
    }
    const h = Math.floor(faltan / 3600000);
    const m = Math.floor((faltan % 3600000) / 60000);
    const s = Math.floor((faltan % 60000) / 1000);
    dom.waitCountdown.textContent = h > 0
      ? `Faltan ${h} h ${m} min`
      : `Faltan ${m} min ${String(s).padStart(2, "0")} s`;
  };
  pintar();
  waitTimer = setInterval(pintar, 1000);
}

/* ===== Autenticación ===== */

const AUTH_ERRORS = {
  "auth/invalid-email": "El correo no es válido.",
  "auth/user-not-found": "No existe una cuenta con ese correo. Usa «Crear cuenta nueva».",
  "auth/wrong-password": "Contraseña incorrecta.",
  "auth/invalid-credential": "Correo o contraseña incorrectos.",
  "auth/email-already-in-use": "Ya existe una cuenta con ese correo. Inicia sesión.",
  "auth/weak-password": "La contraseña debe tener al menos 6 caracteres.",
  "auth/popup-closed-by-user": "Cerraste la ventana de Google antes de terminar.",
  "auth/too-many-requests": "Demasiados intentos. Espera un momento y vuelve a intentar.",
  "auth/operation-not-allowed": "Este método de acceso no está habilitado en Firebase (Authentication → Sign-in method)."
};

function authError(error) {
  console.warn("Auth error", error);
  toast(AUTH_ERRORS[error?.code] || "No se pudo iniciar sesión. Intenta de nuevo.");
}

// Llena la lista de correos que ofrece el campo de inicio de sesión.
// Si no hay ninguno (equipo nuevo y Hub sin responder) se esconde el aviso
// para no prometer una lista que no está.
let docentesConocidos = [];

async function llenarCorreosDocentes() {
  if (!dom.teacherEmails) return;
  try {
    docentesConocidos = await sugerenciasDeCorreo();
  } catch (error) {
    console.warn("No se pudieron cargar los correos sugeridos", error);
    docentesConocidos = [];
  }
  dom.teacherEmails.innerHTML = "";
  docentesConocidos.forEach(d => {
    const option = document.createElement("option");
    option.value = d.email;
    if (d.name) option.label = d.name;
    dom.teacherEmails.appendChild(option);
  });
  dom.authEmailHint?.classList.toggle("hidden", docentesConocidos.length === 0);
}

// Al elegir un correo de la lista, el nombre del docente ya queda escrito.
function nombreDelCorreo(email) {
  const normalized = String(email || "").trim().toLowerCase();
  return docentesConocidos.find(d => d.email === normalized)?.name || "";
}

/* ===== Botones: siempre, solos o nunca =====
   Aunque ya no flotan encima del video, ocupan una franja. Tres maneras,
   rotando con el mismo botón de la barra de arriba (que nunca tapa nada):

   - "siempre": la franja fija debajo del video. Lo más fácil de entender.
   - "auto": como YouTube o Meet. Los botones flotan SOBRE el video solo
     mientras se mueve el mouse (o se toca la pantalla) y se desvanecen a
     los 3 segundos quietos. Flotan en vez de quedarse en la franja porque
     si la franja apareciera y desapareciera, el video cambiaría de tamaño
     cada vez y eso marea.
   - "ocultos": no están; el video ocupa todo. */
const CONTROLES_KEY = "musiaula-controles-modo";
const MODOS_CONTROLES = ["siempre", "auto", "ocultos"];
const ROTULO_CONTROLES = {
  siempre: "🎛️ Botones: siempre",
  auto: "✨ Botones: se esconden solos",
  ocultos: "🙈 Botones: ocultos"
};
const AVISO_CONTROLES = {
  siempre: "Botones siempre visibles, debajo del video.",
  auto: "Los botones se esconden solos: mueve el mouse o toca el video para que aparezcan.",
  ocultos: "Botones ocultos. Para volver a verlos, toca este mismo botón arriba."
};
let modoControles = "siempre";
let dormirTimer = null;

function despertarControles() {
  if (modoControles !== "auto") return;
  document.body.classList.remove("controles-dormidos");
  clearTimeout(dormirTimer);
  dormirTimer = setTimeout(() => {
    // No se esconden mientras el mouse está encima de ellos ni mientras uno
    // de ellos tiene el foco del teclado: sería quitarle el botón de la mano.
    const barra = document.querySelector(".video-controls");
    if (barra && (barra.matches(":hover") || barra.contains(document.activeElement))) {
      despertarControles();
      return;
    }
    document.body.classList.add("controles-dormidos");
  }, 3000);
}

function montarOcultarControles() {
  const btn = dom.toggleControls;
  if (!btn) return;

  const aplicar = modo => {
    modoControles = MODOS_CONTROLES.includes(modo) ? modo : "siempre";
    document.body.classList.toggle("controles-ocultos", modoControles === "ocultos");
    document.body.classList.toggle("controles-auto", modoControles === "auto");
    document.body.classList.remove("controles-dormidos");
    clearTimeout(dormirTimer);
    btn.classList.toggle("on", modoControles !== "siempre");
    btn.textContent = ROTULO_CONTROLES[modoControles];
    if (modoControles === "auto") despertarControles();
  };

  let guardado = "siempre";
  try {
    guardado = localStorage.getItem(CONTROLES_KEY)
      // Quien ya había elegido "ocultar" con la versión anterior lo conserva.
      || (localStorage.getItem("musiaula-controles-ocultos") === "1" ? "ocultos" : "siempre");
  } catch {}
  aplicar(guardado);

  btn.addEventListener("click", () => {
    const siguiente = MODOS_CONTROLES[(MODOS_CONTROLES.indexOf(modoControles) + 1) % MODOS_CONTROLES.length];
    aplicar(siguiente);
    try { localStorage.setItem(CONTROLES_KEY, siguiente); } catch {}
    toast(AVISO_CONTROLES[siguiente]);
  });

  // Cualquier señal de vida sobre el video los trae de vuelta.
  const panel = document.querySelector(".video-panel");
  ["pointermove", "pointerdown", "touchstart"].forEach(evento => {
    panel?.addEventListener(evento, despertarControles, { passive: true });
  });
  document.addEventListener("keydown", despertarControles);
}

/* ===== ¿Es la red? Avisar como Meet =====
   Cuando el video va "lentico", nadie sabe si es el aula, el otro o su propio
   internet. El navegador sí lo sabe: cada pocos segundos miramos las
   estadísticas de la llamada y, si el problema es MI conexión (o MI equipo),
   me lo decimos a mí, con algo concreto que hacer: apagar la cámara deja
   todo el ancho de banda al audio, que es lo que no se puede perder en una
   clase de música. Al docente le aparece quién tiene la red lenta.

   Para no asustar por un bache de un segundo: se necesitan dos mediciones
   malas seguidas para avisar y tres buenas para dar el aviso por superado. */

let vigiaRed = null;
let estadoRed = "buena";         // "buena" | "lenta" | "equipo"
let malasSeguidas = 0;
let buenasSeguidas = 0;
let redPrevio = { lost: 0, recv: 0 };
let avisoRedCalladoHasta = 0;

// Al arrancar, el navegador no sabe cuánto internet hay: empieza mandando
// poco (~300 kbps) y va subiendo durante los primeros 10 a 30 segundos.
// Mientras sube, sus estadísticas dicen "limitado por ancho de banda" aunque
// la red sea excelente. Por eso:
//   - las parejas recién conectadas no se miden (CALENTAMIENTO_MS);
//   - "limitado por ancho de banda" NO cuenta por sí solo: lo que cuenta es
//     lo que de verdad se nota (pocos cuadros por segundo, pérdida, demora).
const CALENTAMIENTO_MS = 30000;

async function medirRed() {
  let rtt = 0;
  let salidaDisponible = Infinity;
  let lost = 0;
  let recv = 0;
  let fpsEnviados = null;
  let limitadoPorCpu = false;
  let medidas = 0;

  for (const entry of peers.values()) {
    const { pc } = entry;
    if (pc.connectionState !== "connected") continue;
    if (!entry.conectadoDesde || Date.now() - entry.conectadoDesde < CALENTAMIENTO_MS) continue;
    let reporte;
    try { reporte = await pc.getStats(); } catch { continue; }
    medidas++;
    reporte.forEach(r => {
      if (r.type === "candidate-pair" && r.nominated && r.state === "succeeded") {
        if (r.currentRoundTripTime) rtt = Math.max(rtt, r.currentRoundTripTime * 1000);
        if (r.availableOutgoingBitrate) salidaDisponible = Math.min(salidaDisponible, r.availableOutgoingBitrate);
      }
      if (r.type === "inbound-rtp") {
        lost += r.packetsLost || 0;
        recv += r.packetsReceived || 0;
      }
      if (r.type === "outbound-rtp" && r.kind === "video") {
        if (typeof r.framesPerSecond === "number") {
          fpsEnviados = fpsEnviados === null ? r.framesPerSecond : Math.min(fpsEnviados, r.framesPerSecond);
        }
        if (r.qualityLimitationReason === "cpu") limitadoPorCpu = true;
      }
    });
  }

  if (!medidas) return null; // nadie conectado hace más de 30 s: nada que opinar

  const dLost = Math.max(0, lost - redPrevio.lost);
  const dRecv = Math.max(0, recv - redPrevio.recv);
  redPrevio = { lost, recv };
  const perdida = dLost + dRecv > 50 ? dLost / (dLost + dRecv) : 0;

  return { rtt, perdida, salidaDisponible, fpsEnviados, limitadoPorCpu };
}

// "lenta": MI subida no da (yo mando poco video aunque la cámara esté prendida).
// "inestable": se pierden datos o hay mucha demora en el camino; puede ser
//   mi red o la del otro, así que no se le echa la culpa a nadie.
// "equipo": el procesador no alcanza a codificar el video.
function clasificarRed(m) {
  if (!m) return "buena";
  const mandaCamara = !!localStream?.getVideoTracks().some(t => t.enabled && t.readyState === "live") && !screenStream;

  if (mandaCamara && m.limitadoPorCpu && m.fpsEnviados !== null && m.fpsEnviados < 12) return "equipo";
  if (mandaCamara && (m.salidaDisponible < 180000 || (m.fpsEnviados !== null && m.fpsEnviados < 8))) return "lenta";
  if (m.perdida > 0.08 || m.rtt > 600) return "inestable";
  return "buena";
}

function iniciarVigiaRed() {
  detenerVigiaRed();
  estadoRed = "buena";
  malasSeguidas = 0;
  buenasSeguidas = 0;
  redPrevio = { lost: 0, recv: 0 };

  vigiaRed = setInterval(async () => {
    const lectura = clasificarRed(await medirRed());

    if (lectura === "buena") {
      malasSeguidas = 0;
      buenasSeguidas++;
      if (estadoRed !== "buena" && buenasSeguidas >= 3) cambiarEstadoRed("buena");
      return;
    }

    buenasSeguidas = 0;
    malasSeguidas++;
    if (malasSeguidas >= 3 && estadoRed !== lectura) cambiarEstadoRed(lectura);
  }, 4000);

  unsubscribers.push(detenerVigiaRed);
}

function detenerVigiaRed() {
  if (vigiaRed) clearInterval(vigiaRed);
  vigiaRed = null;
  document.getElementById("netWarning")?.remove();
}

function cambiarEstadoRed(nuevo) {
  estadoRed = nuevo;
  publicarEstadoMedios();

  if (nuevo === "buena") {
    document.getElementById("netWarning")?.remove();
    return;
  }
  if (Date.now() < avisoRedCalladoHasta) return;
  mostrarAvisoRed(nuevo);
}

function mostrarAvisoRed(tipo) {
  document.getElementById("netWarning")?.remove();
  const camaraPrendida = !isObserver() && camOn && !!localStream?.getVideoTracks().length && !screenStream;

  const caja = document.createElement("div");
  caja.id = "netWarning";
  caja.className = "net-warning";
  caja.setAttribute("role", "status");
  caja.innerHTML = tipo === "equipo"
    ? `<p><strong>💻 Tu equipo va al límite.</strong> Tu video puede verse lento. Cierra otras pestañas y programas que no estés usando.</p>`
    : tipo === "lenta"
      ? `<p><strong>📶 Tu internet no alcanza para enviar video.</strong> Los demás te pueden ver entrecortado.${camaraPrendida ? " Apagar tu cámara deja toda la conexión para el sonido." : " Acercarte al router o desconectar otros equipos ayuda."}</p>`
      : `<p><strong>📶 La conexión de la clase está inestable.</strong> Puede ser tu internet o el de la otra persona: el video puede congelarse a ratos.${camaraPrendida ? " Si sigue, apagar tu cámara ayuda a que el sonido no se corte." : ""}</p>`;

  const acciones = document.createElement("div");
  acciones.className = "net-actions";
  if (camaraPrendida) {
    const apagar = document.createElement("button");
    apagar.type = "button";
    apagar.className = "primary tiny";
    apagar.textContent = "📷 Apagar mi cámara";
    apagar.addEventListener("click", () => {
      if (camOn) dom.toggleCam?.click();
      caja.remove();
      toast("Cámara apagada: te siguen oyendo. Préndela cuando mejore la conexión.");
    });
    acciones.appendChild(apagar);
  }
  const ok = document.createElement("button");
  ok.type = "button";
  ok.className = "ghost tiny";
  ok.textContent = "Entendido";
  ok.addEventListener("click", () => {
    caja.remove();
    avisoRedCalladoHasta = Date.now() + 5 * 60 * 1000; // no volver a insistir en 5 min
  });
  acciones.appendChild(ok);
  caja.appendChild(acciones);
  document.body.appendChild(caja);
}

/* ===== Mi cámara movible =====
   El recuadro con la cámara propia tapaba una esquina del estudiante. Se
   arrastra a la esquina que estorbe menos y, con doble clic, se achica. La
   elección queda guardada en este equipo. */
const PIP_KEY = "musiaula-pip-esquina";
const PIP_MINI_KEY = "musiaula-pip-mini";

function montarPipMovible() {
  const v = dom.localVideo;
  const area = dom.videoArea;
  if (!v || !area) return;

  const esquinas = ["pip-tl", "pip-tr", "pip-bl", "pip-br"];
  const ponerEsquina = esq => {
    v.classList.remove(...esquinas);
    v.classList.add(`pip-${esq}`);
  };

  let guardada = "br";
  try { guardada = localStorage.getItem(PIP_KEY) || "br"; } catch {}
  ponerEsquina(guardada);
  try { if (localStorage.getItem(PIP_MINI_KEY) === "1") v.classList.add("pip-mini"); } catch {}
  v.title = "Arrástrame a otra esquina si tapo algo. Doble clic para achicarme o agrandarme.";

  const limpiarPosicion = () => {
    v.style.left = "";
    v.style.top = "";
    v.style.right = "";
    v.style.bottom = "";
  };

  let arrastre = null;

  v.addEventListener("pointerdown", e => {
    const r = v.getBoundingClientRect();
    arrastre = { dx: e.clientX - r.left, dy: e.clientY - r.top, a: area.getBoundingClientRect(), movio: false };
    try { v.setPointerCapture(e.pointerId); } catch {}
  });

  v.addEventListener("pointermove", e => {
    if (!arrastre) return;
    const { a } = arrastre;
    const x = Math.min(Math.max(0, e.clientX - a.left - arrastre.dx), a.width - v.offsetWidth);
    const y = Math.min(Math.max(0, e.clientY - a.top - arrastre.dy), a.height - v.offsetHeight);
    arrastre.movio = true;
    v.classList.add("pip-arrastrando");
    v.style.left = `${x}px`;
    v.style.top = `${y}px`;
    v.style.right = "auto";
    v.style.bottom = "auto";
  });

  const soltar = () => {
    if (!arrastre) return;
    const { a, movio } = arrastre;
    arrastre = null;
    v.classList.remove("pip-arrastrando");
    if (!movio) return;
    // Se acomoda en la esquina más cercana a donde se soltó.
    const r = v.getBoundingClientRect();
    const cx = r.left + r.width / 2 - a.left;
    const cy = r.top + r.height / 2 - a.top;
    const esq = (cy < a.height / 2 ? "t" : "b") + (cx < a.width / 2 ? "l" : "r");
    limpiarPosicion();
    ponerEsquina(esq);
    try { localStorage.setItem(PIP_KEY, esq); } catch {}
  };
  v.addEventListener("pointerup", soltar);
  v.addEventListener("pointercancel", soltar);

  v.addEventListener("dblclick", () => {
    const mini = v.classList.toggle("pip-mini");
    try { localStorage.setItem(PIP_MINI_KEY, mini ? "1" : "0"); } catch {}
  });
}

function loginGoogleEnApp() {
  const quitar = window.MusiAulaApp.escuchar(datos => {
    if (typeof datos !== "string") return;
    let m;
    try { m = JSON.parse(datos); } catch { return; }
    if (m.tipo === "tokenGoogle") {
      quitar();
      signInWithCredential(auth, GoogleAuthProvider.credential(m.idToken)).catch(authError);
    } else if (m.tipo === "errorGoogle") {
      quitar();
      if (m.motivo === "cancelado") return;
      toast(m.motivo === "sin-cuentas"
        ? "No hay cuentas de Google en este equipo. Agrega una en los Ajustes de Android, o entra con tu correo y contraseña."
        : m.motivo === "sin-configurar"
          ? "El inicio con Google en la app aún no está listo. Por ahora entra con tu correo y contraseña."
          : "No se pudo iniciar sesión con Google. Intenta de nuevo o entra con tu correo y contraseña.", 7000);
    }
  });
  window.MusiAulaApp.enviar({ tipo: "loginGoogle" });
}

function setupAuthEvents() {
  dom.authEmail.addEventListener("change", () => {
    const nombre = nombreDelCorreo(dom.authEmail.value);
    if (nombre && !dom.displayName.value) dom.displayName.value = nombre;
  });

  dom.googleLogin.addEventListener("click", () => {
    // Dentro de la app Android, Google no permite su ventana de inicio de
    // sesión (bloquea los WebView): lo hace Android y nos pasa el token.
    if (window.MusiAulaApp?.esApp) { loginGoogleEnApp(); return; }
    signInWithPopup(auth, new GoogleAuthProvider()).catch(authError);
  });

  dom.emailForm.addEventListener("submit", event => {
    event.preventDefault();
    signInWithEmailAndPassword(auth, dom.authEmail.value.trim(), dom.authPassword.value)
      .catch(authError);
  });

  dom.registerBtn.addEventListener("click", () => {
    const email = dom.authEmail.value.trim();
    const password = dom.authPassword.value;
    if (!email || password.length < 6) {
      toast("Escribe tu correo y una contraseña de mínimo 6 caracteres.");
      return;
    }
    createUserWithEmailAndPassword(auth, email, password)
      .then(() => toast("Cuenta creada. ¡Bienvenido a Musicala! 🎵"))
      .catch(authError);
  });

  dom.resetPassword.addEventListener("click", () => {
    const email = dom.authEmail.value.trim();
    if (!email) {
      toast("Escribe tu correo arriba y vuelve a tocar aquí.");
      return;
    }
    sendPasswordResetEmail(auth, email)
      .then(() => toast("Te enviamos un correo para restablecer la contraseña."))
      .catch(authError);
  });

  dom.logoutBtn.addEventListener("click", () => {
    signOut(auth).then(() => toast("Sesión cerrada."));
  });
}

function bindDom() {
  [
    "toast", "lobby", "app", "joinForm", "displayName", "role", "classMode", "roomName", "randomRoom",
    "btnShareMusic", "danceMusicVol",
    "copyLobbyLink", "roomTitle", "connectionStatus", "copyClassLink",
    "leaveClass", "activeResourceTitle", "activeResourceDesc", "activeExerciseTitle", "activeExerciseBody",
    "responsesList", "resourceList", "addResource", "resourceTitle", "resourceDesc",
    "createResource", "rootNote", "exerciseMode", "scalePreview", "previewScale",
    "launchScale", "bpm", "toggleMetronome", "beatIndicator", "sendState",
    "stageArea", "stageNote", "btnStageNote", "btnStageSeq", "btnStageQuiz",
    "btnStagePulse", "btnStageCelebrate", "btnStageClear",
    "btnStagePiano", "btnStageGuitar", "btnStageBass", "btnStageViolin", "btnStageDrums", "btnStageAccButtons", "btnStageAccKeys",
    "btnStageTuner", "btnStageBoard", "btnStageMusic", "fixedTools",
    "btnStageSimon", "btnStageEar", "btnStageMatch", "btnStageCountdown",
    "videoArea", "videoGrid", "remotePlaceholder", "localVideo",
    "toggleMic", "toggleCam", "toggleMusicMode", "toggleSpeaker", "audioModeChip",
    "micBoostBar", "micBoost", "micBoostValue", "toggleStats", "statsPanel", "reconnectVideo", "reloadClass",
    "shareScreen", "shareAudioOnly", "screenPaintBtn", "screenPaint", "screenPaintCanvas",
    "screenPaintClose", "screenPaintColors", "screenPaintUndo", "screenPaintClear",
    "screenPaintInput", "biblioRefresh", "biblioStatus", "biblioSearch", "biblioArea",
    "biblioCategoria", "biblioNivel", "biblioList", "biblioMore",
    "chatForm", "chatInput",
    "authGate", "googleLogin", "emailForm", "authEmail", "authPassword",
    "registerBtn", "resetPassword", "logoutBtn", "userBadge", "toggleControls", "teacherEmails", "authEmailHint",
    "personalRoomCard", "personalRoomName", "copyPersonalLink", "usePersonalRoom",
    "observerPanel", "observerList",
    "waitRoom", "waitTitle", "waitWhen", "waitHint", "waitCountdown",
    "metroChip", "metroStateText", "beatIndicatorAula", "meter", "observerChip",
    "tipsPanel", "tipsList", "tipsClose", "tipsGo", "tipsMute", "tipsOpen",
    "metroVolume", "focusToolsBtn", "beatDots", "beatDotsAula",
    "timingToggle", "timingReadout", "echoWarning", "fixEcho", "remoteHelp", "remoteTargets"
  ].forEach(id => dom[id] = document.getElementById(id));

  dom.tabs = Array.from(document.querySelectorAll(".tab"));
  dom.quickResponses = Array.from(document.querySelectorAll("[data-response]"));
}

function setupEvents() {
  setupAuthEvents();

  // El audio (altavoz remoto + metrónomo) necesita un gesto para arrancar en móvil.
  const resumeAudio = () => ensureAudio();
  document.addEventListener("pointerdown", resumeAudio);
  document.addEventListener("touchstart", resumeAudio, { passive: true });

  // Al volver a la pestaña, el sistema ya soltó el wake lock: lo pedimos de nuevo.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && localStream) keepScreenAwake();
  });

  dom.joinForm.addEventListener("submit", event => {
    event.preventDefault();
    enterClass({
      room: normalizeRoom(dom.roomName.value),
      displayName: dom.displayName.value.trim(),
      role: dom.role.value
    });
  });

  dom.randomRoom.addEventListener("click", () => {
    dom.roomName.value = makeRoomName();
    toast("Sala aleatoria creada. Copia el enlace para el otro dispositivo.");
  });

  dom.copyLobbyLink.addEventListener("click", () => copyLink());
  dom.copyClassLink.addEventListener("click", () => copyLink());

  dom.leaveClass.addEventListener("click", leaveClass);

  dom.tabs.forEach(tab => {
    tab.addEventListener("click", () => activateTab(tab.dataset.tab));
  });

  dom.sendState.addEventListener("click", () => {
    syncFullState();
    toast("Estado enviado a la sala.");
  });

  dom.addResource.addEventListener("click", () => {
    const demo = {
      id: cryptoId(),
      title: "Recurso demo " + (appState.resources.length + 1),
      desc: "Describe aquí una consigna, enlace o material. Esto queda local y puede activarse en la clase."
    };
    appState.resources.unshift(demo);
    saveLocal();
    renderResources();
    syncPatch({ resources: appState.resources });
  });

  dom.createResource.addEventListener("click", () => {
    const title = dom.resourceTitle.value.trim();
    const desc = dom.resourceDesc.value.trim();

    if (!title) {
      toast("Ponle título al recurso, tampoco le pidamos telepatía al prototipo.");
      return;
    }

    const resource = { id: cryptoId(), title, desc: desc || "Sin descripción." };
    appState.resources.unshift(resource);
    dom.resourceTitle.value = "";
    dom.resourceDesc.value = "";
    saveLocal();
    renderResources();
    syncPatch({ resources: appState.resources });
    toast("Recurso guardado.");
  });

  dom.previewScale.addEventListener("click", renderScalePreview);
  dom.rootNote.addEventListener("change", renderScalePreview);
  dom.exerciseMode.addEventListener("change", renderScalePreview);

  dom.launchScale.addEventListener("click", () => {
    const exercise = buildScaleExercise();
    appState.activeExercise = exercise;
    saveLocal();
    renderAula();
    syncPatch({ activeExercise: exercise });
    toast("Ejercicio lanzado.");
  });

  dom.toggleMetronome.addEventListener("click", () => {
    if (metro?.running) {
      stopSharedMetronome();
    } else {
      startSharedMetronome();
    }
  });

  dom.bpm.addEventListener("change", () => {
    if (metro?.running) startSharedMetronome(); // reinicia con el nuevo BPM
  });

  dom.meter.addEventListener("change", () => {
    if (metro?.running) startSharedMetronome();
  });

  dom.quickResponses.forEach(button => {
    button.addEventListener("click", () => {
      sendResponse(button.dataset.response);
    });
  });

  dom.chatForm.addEventListener("submit", event => {
    event.preventDefault();
    const text = dom.chatInput.value.trim();
    if (!text) return;
    sendResponse(text);
    dom.chatInput.value = "";
    dom.chatInput.focus();
  });

  dom.btnStageNote.addEventListener("click", () => {
    const note = resolveStageNote(dom.stageNote.value);
    launchStage({ kind: "bigNote", note });
    toast(`Nota gigante en pantalla de todos: ${note}.`);
  });

  dom.btnStageSeq.addEventListener("click", () => {
    const exercise = buildScaleExercise();
    launchStage({
      kind: "sequence",
      title: exercise.title,
      sequence: exercise.sequence,
      bpm: Math.max(40, Math.min(240, Number(dom.bpm.value) || 80))
    });
    toast("Secuencia animada lanzada.");
  });

  dom.btnStageQuiz.addEventListener("click", () => {
    const root = dom.rootNote.value;
    const index = NOTES.indexOf(root);
    const correct = NOTES[(index + 1) % NOTES.length];
    launchStage({
      kind: "quiz",
      question: `¿Qué nota sigue después de ${root}?`,
      options: [...NOTES],
      correct
    });
    toast("Juego lanzado. Espera la respuesta del estudiante.");
  });

  dom.btnStagePulse.addEventListener("click", () => {
    if (!metro?.running) startSharedMetronome();
    launchStage({
      kind: "pulse",
      title: "Marca el pulso 🥁",
      taps: 16
    });
    toast("Juego de pulso lanzado. El estudiante debe tocar al ritmo del metrónomo.");
  });

  dom.btnStageCelebrate.addEventListener("click", () => {
    launchStage({ kind: "celebrate" });
    toast("🎉 Celebración enviada.");
  });

  dom.btnStagePiano.addEventListener("click", () => {
    launchStage({ kind: "instrument", instrument: "piano", title: "Piano 🎹" });
    toast("Piano en pantalla del estudiante. ¡Suena al tocarlo!");
  });

  dom.btnStageGuitar.addEventListener("click", () => {
    launchStage({ kind: "instrument", instrument: "guitar", title: "Guitarra 🎸" });
    toast("Diagrama de guitarra lanzado. Toca las cuerdas y trastes.");
  });

  dom.btnStageBass.addEventListener("click", () => {
    launchStage({ kind: "instrument", instrument: "bass", title: "Bajo 🎸" });
    toast("Diapasón de bajo lanzado. Toca las cuerdas y trastes.");
  });

  dom.btnStageTuner.addEventListener("click", () => {
    launchStage({ kind: "tuner", title: "Afinador 🎯" });
    toast("Afinador en pantalla. Cada quien afina con SU propio micrófono.");
  });

  dom.btnStageBoard.addEventListener("click", () => {
    launchStage({ kind: "board", id: cryptoId(), title: "Pizarrón 🖍️" });
    toast("Pizarrón abierto. Los dos pueden dibujar.");
  });

  renderHerramientasFijas();

  dom.tipsOpen.addEventListener("click", abrirTips);
  dom.tipsClose.addEventListener("click", cerrarTips);
  dom.tipsGo.addEventListener("click", cerrarTips);
  dom.tipsPanel.addEventListener("click", event => {
    // Tocar fuera de la tarjeta también cierra.
    if (event.target === dom.tipsPanel) cerrarTips();
  });

  dom.btnStageMusic.addEventListener("click", () => {
    launchStage({ kind: "music", title: "Música 🎵" });
    toast("Reproductor abierto. Pega un enlace de YouTube y suena en ambos.");
  });

  dom.btnStageViolin.addEventListener("click", () => {
    launchStage({ kind: "instrument", instrument: "violin", title: "Violín 🎻" });
    toast("Diagrama de violín lanzado.");
  });

  dom.btnStageDrums.addEventListener("click", () => {
    launchStage({ kind: "instrument", instrument: "drums", title: "Batería 🥁" });
    toast("Batería en pantalla. ¡Toca los tambores!");
  });

  dom.btnStageAccButtons.addEventListener("click", () => {
    launchStage({ kind: "instrument", instrument: "accButtons", title: "Acordeón de botones 🪗" });
    toast("Acordeón de botones (Sol-Do-Fa) en pantalla. Cambia entre abrir y cerrar el fuelle.");
  });

  dom.btnStageAccKeys.addEventListener("click", () => {
    launchStage({ kind: "instrument", instrument: "accKeys", title: "Acordeón de teclado 🪗" });
    toast("Acordeón de teclado en pantalla, con bajos y acordes.");
  });

  dom.btnStageSimon.addEventListener("click", () => {
    launchStage({ kind: "simon", title: "Simón dice 🎵" });
    toast("Juego de memoria lanzado. El estudiante repite la secuencia.");
  });

  dom.btnStageEar.addEventListener("click", () => {
    const note = NOTES[Math.floor(Math.random() * NOTES.length)];
    launchStage({ kind: "earQuiz", note, options: [...NOTES] });
    toast("Juego de oído lanzado. El estudiante adivina la nota que suena.");
  });

  dom.btnStageMatch.addEventListener("click", () => {
    launchStage({ kind: "match", title: "Pares musicales 🃏" });
    toast("Juego de memoria de sonidos lanzado.");
  });

  dom.btnStageCountdown.addEventListener("click", () => {
    launchStage({ kind: "countdown", from: 3 });
    toast("Cuenta regresiva en pantalla de todos.");
  });

  dom.btnStageClear.addEventListener("click", () => clearStage());

  dom.toggleMic.addEventListener("click", () => {
    if (isObserver()) return;
    // Sin micrófono que encender, el botón no puede "fingir" que lo prende:
    // abre la ayuda para conseguirlo.
    if (!localStream?.getAudioTracks().length) { abrirGuiaMedios("micro"); return; }
    micOn = !micOn;
    localStream?.getAudioTracks().forEach(track => track.enabled = micOn);
    dom.toggleMic.classList.toggle("off", !micOn);
    setBtn(dom.toggleMic, micOn ? "🎙️" : "🔇", micOn ? "Micrófono" : "Silenciado");
    estadoMedios.mic = micOn ? "ok" : "apagado";
    publicarEstadoMedios();
  });

  dom.toggleCam.addEventListener("click", () => {
    if (isObserver()) return;
    if (!localStream?.getVideoTracks().length) { abrirGuiaMedios("camara"); return; }
    camOn = !camOn;
    localStream?.getVideoTracks().forEach(track => track.enabled = camOn);
    dom.toggleCam.classList.toggle("off", !camOn);
    setBtn(dom.toggleCam, camOn ? "📷" : "🚫", camOn ? "Cámara" : "Sin cámara");
    estadoMedios.cam = camOn ? "ok" : "apagado";
    publicarEstadoMedios();
  });

  dom.metroVolume.value = String(metroVolume);
  dom.metroVolume.addEventListener("input", () => {
    metroVolume = Number(dom.metroVolume.value);
    localStorage.setItem("musiaula-metro-vol", String(metroVolume));
    // Un clic de muestra para oír el cambio sin esperar al siguiente pulso.
    try { clickAt(ensureAudio(), ensureAudio().currentTime + 0.01, false); } catch {}
  });

  dom.timingToggle.addEventListener("click", () => {
    if (timingOn) stopTimingMeter();
    else if (!metro?.running) toast("Enciende el metrónomo primero: la medición es contra el pulso.");
    else startTimingMeter();
  });

  dom.focusToolsBtn.addEventListener("click", () => {
    document.body.classList.toggle("tools-open");
  });

  dom.fixEcho.addEventListener("click", () => {
    if (musicMode) toggleMusicMode();
  });

  dom.role.addEventListener("change", syncObserverPanel);

  dom.usePersonalRoom.addEventListener("click", () => {
    if (!personalRoom) return;
    dom.roomName.value = personalRoom;
    toast("Listo: entrarás a tu aula personal.");
  });

  dom.copyPersonalLink.addEventListener("click", async () => {
    if (!personalRoom) return;
    const link = personalStudentLink();
    try {
      await navigator.clipboard.writeText(link);
      toast("Enlace copiado. Sirve para todas las clases: compártelo una sola vez.");
    } catch {
      prompt("Copia este enlace para tus estudiantes:", link);
    }
  });

  dom.toggleMusicMode.addEventListener("click", toggleMusicMode);
  dom.micBoost.value = String(micBoost);
  dom.micBoostValue.textContent = `×${micBoost}`;
  dom.micBoost.addEventListener("input", () => setMicBoost(Number(dom.micBoost.value)));
  renderAudioMode();
  dom.toggleSpeaker.addEventListener("click", cycleAudioOutput);

  dom.toggleStats.addEventListener("click", () => {
    const show = dom.statsPanel.classList.toggle("hidden") === false;
    dom.toggleStats.classList.toggle("on", show);
    if (show) startStats();
    else stopStats();
  });

  dom.reconnectVideo.addEventListener("click", () => {
    toast("Reiniciando conexiones de video...");
    reconnectAllPeers();
  });

  // Botón de emergencia: recarga la página conservando sala, nombre y rol,
  // así se vuelve a entrar a la clase de una y la conexión arranca limpia.
  dom.reloadClass.addEventListener("click", () => {
    toast("🚑 Reconectando la clase...");
    const url = appState.room ? buildClassUrl(true) : location.href;
    setTimeout(() => location.replace(url), 300);
  });

  dom.shareScreen.addEventListener("click", toggleScreenShare);
  // El botón se ve siempre, también en tablet y celular: si el equipo no
  // puede compartir, al tocarlo explica por qué y qué hacer en su lugar.
  dom.screenPaintBtn?.addEventListener("click", toggleMarcarPantalla);
  dom.shareAudioOnly.addEventListener("click", toggleAudioOnlyShare);

  // Modo baile: compartir música usa el mismo flujo de compartir pantalla,
  // pero pidiendo el audio de la pestaña (ver toggleScreenShare).
  dom.btnShareMusic?.addEventListener("click", toggleScreenShare);
  dom.danceMusicVol?.addEventListener("input", () => {
    if (musicMixer) musicMixer.gain.gain.value = Number(dom.danceMusicVol.value);
  });

  dom.biblioRefresh.addEventListener("click", () => initBiblioteca({ force: true }));
  dom.biblioSearch.addEventListener("input", () => { biblioVisible = 30; renderBiblioteca(); });
  [dom.biblioArea, dom.biblioCategoria, dom.biblioNivel].forEach(select => {
    select.addEventListener("change", () => { biblioVisible = 30; renderBiblioteca(); });
  });
  dom.biblioMore.addEventListener("click", () => {
    biblioVisible += 30;
    renderBiblioteca();
  });
}

function launchStage(stage) {
  appState.stage = { id: cryptoId(), at: new Date().toISOString(), ...stage };
  saveLocal();
  renderStage();
  syncPatch({ stage: appState.stage });
}

function clearStage() {
  const stageId = appState.stage?.id;
  appState.stage = null;
  saveLocal();
  renderStage();
  syncPatch({ stage: null });
  // Borra las anotaciones del recurso que se cerró para no dejar basura en RTDB.
  if (stageId && firebaseReady && roomPath) {
    remove(ref(db, `${roomPath}/annot/${stageId}`)).catch(() => {});
  }
  toast("Escenario limpio.");
}

/* ===== Modo de clase: música o baile =====
   "musica": todas las herramientas visuales e instrumentos.
   "danza": prioridad al audio — se ocultan las herramientas de notas y se
   habilita compartir música desde una pestaña, mezclada con la voz. */

function applyClassMode(mode) {
  const m = mode === "danza" ? "danza" : "musica";
  const changed = appState.classMode !== m || !document.body.dataset.modeApplied;
  appState.classMode = m;
  document.body.dataset.modeApplied = "1";
  document.body.classList.toggle("mode-danza", m === "danza");
  if (dom.classMode && dom.classMode.value !== m) dom.classMode.value = m;

  // En baile la música de fondo debe llegar completa: audio sin filtros de
  // voz desde el arranque (equivale a encender el modo música 🎼).
  if (m === "danza" && !musicMode) {
    if (localStream) {
      toggleMusicMode();
    } else {
      musicMode = true;
      dom.toggleMusicMode?.classList.add("on");
      localStorage.setItem("musiaula-music-mode", "1");
    }
    if (changed) toast("💃 Modo baile: audio de alta calidad activado.");
  }
}


/* ===== Cadena del micrófono con ganancia =====
   En modo instrumento el audio va sin ningún filtro, que es lo correcto para
   la fidelidad pero deja el instrumento flojo: los filtros de voz eran los que
   subían el volumen de paso. Aquí el micrófono pasa por Web Audio y se le
   aplica una ganancia limpia, que sube el nivel sin comprimir ni recortar. */

function buildMicChain() {
  const micTrack = localStream?.getAudioTracks()[0];
  if (!micTrack) return null;
  try {
    const ctx = ensureAudio();
    const src = ctx.createMediaStreamSource(new MediaStream([micTrack]));
    const gain = ctx.createGain();
    gain.gain.value = micBoost;
    const dest = ctx.createMediaStreamDestination();
    src.connect(gain);
    gain.connect(dest);
    tagAudioAsMusic(dest.stream);
    return { src, gain, dest };
  } catch (error) {
    console.warn("No se pudo crear la cadena del micrófono", error);
    return null;
  }
}

function destroyMicChain() {
  try { micChain?.src.disconnect(); } catch {}
  try { micChain?.gain.disconnect(); } catch {}
  micChain = null;
}

// El track que realmente se envía a la clase, según lo que esté activo.
function outgoingMicTrack() {
  if (micChain) return micChain.dest.stream.getAudioTracks()[0];
  return localStream?.getAudioTracks()[0] || null;
}

// Reconstruye la cadena (tras cambiar de modo o de micrófono) y reenvía.
function applyMicChain() {
  destroyMicChain();
  // Solo hace falta cuando hay que amplificar: si no, se manda el track
  // original, que es un camino más corto y con menos latencia.
  if (musicMode && micBoost > 1) micChain = buildMicChain();

  if (musicMixer) {
    refreshMixerMic();
    return;
  }
  const track = outgoingMicTrack();
  if (track) forEachSender("audio", sender => sender.replaceTrack(track).catch(console.warn));
}

function setMicBoost(value) {
  micBoost = value;
  localStorage.setItem("musiaula-mic-boost", String(value));
  if (dom.micBoostValue) dom.micBoostValue.textContent = `×${value}`;

  // Si la cadena ya existe basta con mover la ganancia: cambiar el track en
  // caliente cortaría el audio un instante.
  if (micChain && value > 1) {
    micChain.gain.gain.value = value;
    if (musicMixer) musicMixer.micGain && (musicMixer.micGain.gain.value = value);
    return;
  }
  applyMicChain();
}

// Deja claro en pantalla en qué modo está el audio: el botón solo se pintaba
// de otro color y no se entendía cuál era cuál.
function renderAudioMode() {
  dom.toggleMusicMode?.classList.toggle("on", musicMode);
  if (dom.toggleMusicMode) {
    setBtn(dom.toggleMusicMode, musicMode ? "🎼" : "🎤", musicMode ? "Instrumento" : "Modo voz");
    dom.toggleMusicMode.title = musicMode
      ? "Modo instrumento: sin filtros, fiel al instrumento. Toca para volver a voz."
      : "Modo voz: cancelación de eco encendida. Toca para pasar a instrumento.";
  }
  if (dom.audioModeChip) {
    dom.audioModeChip.textContent = musicMode ? "🎼 Modo instrumento" : "🎤 Modo voz";
    dom.audioModeChip.classList.toggle("music", musicMode);
  }
  dom.micBoostBar?.classList.toggle("hidden", !musicMode);
  renderEchoWarning();
  applyAudioRoute();       // la ruta depende del modo: ver routeEntryAudio
  publicarEstadoMedios();  // el docente ve en qué modo está cada uno
}

/* El modo instrumento apaga la cancelación de eco: es lo correcto para la
   fidelidad del instrumento, pero sin audífonos el micrófono vuelve a captar
   todo lo que suena por los parlantes (voces, metrónomo) y lo reenvía. Con
   tres dispositivos eso se oye como voces dobles y pulsos repetidos. */
function renderEchoWarning() {
  if (!dom.echoWarning) return;
  const riesgo = musicMode && participantsCount > 1 && !isObserver();
  dom.echoWarning.classList.toggle("hidden", !riesgo);
}

/* ===== Mezcla de música (modo baile) =====
   El audio de la pestaña compartida (YouTube, Spotify Web...) se mezcla con
   el micrófono en un solo track (Web Audio) y se envía por la llamada que ya
   existe, sin renegociar. El slider controla solo el volumen de la música. */

let musicMixer = null; // { dest, micSrc, musicSrc, gain, tabTrack }

function startMusicMix(tabTrack) {
  try {
    const ctx = ensureAudio();
    const dest = ctx.createMediaStreamDestination();
    const gain = ctx.createGain();
    gain.gain.value = Number(dom.danceMusicVol?.value || 0.8);

    const musicSrc = ctx.createMediaStreamSource(new MediaStream([tabTrack]));
    musicSrc.connect(gain);
    gain.connect(dest);

    let micSrc = null;
    let micGain = null;
    const micTrack = localStream?.getAudioTracks()[0];
    if (micTrack) {
      micSrc = ctx.createMediaStreamSource(new MediaStream([micTrack]));
      micGain = ctx.createGain();
      micGain.gain.value = musicMode ? micBoost : 1;
      micSrc.connect(micGain);
      micGain.connect(dest);
    }

    musicMixer = { dest, micSrc, micGain, musicSrc, gain, tabTrack };

    const mixedTrack = dest.stream.getAudioTracks()[0];
    forEachSender("audio", sender => sender.replaceTrack(mixedTrack).catch(console.warn));
    toast("🎶 Música compartida: tu voz y la música viajan juntas a la clase.");

    if (ctx.state !== "running") {
      ctx.resume().catch(() => {});
      setTimeout(() => {
        if (ctx.state !== "running") {
          toast("⚠️ El navegador tiene el sonido en pausa: toca cualquier parte del aula para que la música llegue a la clase.");
        }
      }, 800);
    }
    vigilarSonidoDePestana(ctx, musicSrc, tabTrack);
  } catch (error) {
    console.warn("No se pudo mezclar la música de la pestaña", error);
    toast("No se pudo mezclar el audio de la pestaña; el video sí se comparte.");
  }
}

// Crea o despierta el contexto de audio DENTRO del toque del botón, antes
// de esperar al selector de pestañas (después ya no cuenta como toque).
function despertarAudioParaMezcla() {
  try { ensureAudio(); } catch {}
}

// ¿De verdad está llegando sonido de esa pestaña? Si a los 6 segundos no hay
// nada, casi siempre es una de dos: la pestaña no está sonando, o se eligió
// una ventana/pantalla (que no comparten audio) en vez de una PESTAÑA.
function vigilarSonidoDePestana(ctx, fuente, pista) {
  let analizador;
  try {
    analizador = ctx.createAnalyser();
    analizador.fftSize = 1024;
    fuente.connect(analizador);
  } catch { return; }

  const datos = new Float32Array(analizador.fftSize);
  let hubo = false;
  const inicio = Date.now();
  const revisar = setInterval(() => {
    if (!musicMixer || musicMixer.tabTrack !== pista || pista.readyState !== "live") {
      clearInterval(revisar);
      try { fuente.disconnect(analizador); } catch {}
      return;
    }
    analizador.getFloatTimeDomainData(datos);
    let suma = 0;
    for (let i = 0; i < datos.length; i++) suma += datos[i] * datos[i];
    if (Math.sqrt(suma / datos.length) > 0.003) hubo = true;

    if (hubo || Date.now() - inicio > 6000) {
      clearInterval(revisar);
      try { fuente.disconnect(analizador); } catch {}
      if (!hubo) {
        toast("🔇 No está llegando sonido de esa pestaña. ¿Ya le diste play? Si ya suena y aun así no llega, deja de compartir y vuelve a hacerlo eligiendo una PESTAÑA (no ventana ni pantalla) con «Compartir audio» marcado.");
      }
    }
  }, 300);
}

function stopMusicMix() {
  if (!musicMixer) return;
  try { musicMixer.musicSrc.disconnect(); } catch {}
  try { musicMixer.micSrc?.disconnect(); } catch {}
  try { musicMixer.micGain?.disconnect(); } catch {}
  musicMixer = null;

  const track = outgoingMicTrack();
  if (track) forEachSender("audio", sender => sender.replaceTrack(track).catch(console.warn));
}

// Si el micrófono cambia (modo música/voz) mientras hay mezcla activa,
// se reconecta el mic nuevo a la mezcla en lugar de reemplazar el track enviado.
function refreshMixerMic() {
  if (!musicMixer) return;
  try { musicMixer.micSrc?.disconnect(); } catch {}
  const micTrack = localStream?.getAudioTracks()[0];
  if (micTrack) {
    musicMixer.micSrc = ensureAudio().createMediaStreamSource(new MediaStream([micTrack]));
    musicMixer.micSrc.connect(musicMixer.dest);
  }
}

/* ===== Sala: Firebase ===== */

async function enterClass({ room, displayName, role }) {
  if (!displayName) {
    toast("Falta el nombre para entrar.");
    return;
  }

  // Observador: reservado a coordinación. No es un rol para "entrar sin
  // cámara": es supervisión, y quien supervisa tiene que estar identificado.
  if (role === "observador" && !isAdminEmail(currentUser?.email)) {
    toast("El modo observador es solo para coordinación. Entra como docente o estudiante.");
    dom.lobby.classList.remove("hidden");
    return;
  }

  // Rol docente: solo correos autorizados en el Directorio del Hub de Docentes.
  if ((role || "docente") !== "estudiante" && role !== "observador") {
    const check = await isAuthorizedTeacher(currentUser?.email);
    if (!check.ok) {
      toast(check.reason === "sin-email"
        ? "Para entrar como docente inicia sesión con tu correo de Musicala."
        : "Tu correo no está autorizado como docente en el Hub. Pide acceso a coordinación o entra como estudiante.");
      dom.lobby.classList.remove("hidden");
      return;
    }
    if (check.reason === "sin-verificar") {
      toast("No se pudo verificar tu acceso con el Hub; entras igual para no frenar la clase.");
    }
  }

  // Control de horario: se aplica DESPUÉS de validar el rol y antes de tocar
  // nada de la sala, para que nadie deje rastro en una clase que no es suya.
  const sala = normalizeRoom(room);
  const estado = await salaAbiertaAhora(sala);
  if (!estado.abierto) {
    mostrarEspera(estado);
    return;
  }

  appState.room = sala;
  appState.displayName = displayName;
  appState.role = role || "docente";
  if (appState.role !== "docente" && musicMode) {
    musicMode = false;
    try { localStorage.setItem("musiaula-music-mode", "0"); } catch {}
    renderAudioMode();
  }
  saveLocal();

  // El observador no maneja el escenario: ve lo mismo que el estudiante, pero
  // sin controles de cámara ni micrófono, que no tendrían nada que controlar.
  document.body.classList.toggle("role-estudiante", appState.role !== "docente");
  document.body.classList.toggle("role-docente", appState.role === "docente");
  document.body.classList.toggle("role-observador", isObserver());

  // Se blinda apenas se fija el rol, antes de crear ninguna conexión.
  if (isObserver()) blindarMedios();

  // El tipo de clase lo decide el docente; el estudiante lo recibe por la sala.
  // El observador tampoco lo decide: mira, no manda.
  if (appState.role === "docente") {
    appState.classMode = dom.classMode?.value === "danza" ? "danza" : "musica";
  }
  applyClassMode(appState.classMode);

  const url = buildClassUrl(true);
  history.replaceState(null, "", url);

  dom.roomTitle.textContent = appState.room;
  dom.lobby.classList.add("hidden");
  dom.app.classList.remove("hidden");

  renderAll();
  connectRoom();
}

async function connectRoom() {
  if (!firebaseReady) {
    setStatus("Sin Firebase", false);
    toast("Firebase no está disponible. Revisa la configuración y la consola.");
    return;
  }

  roomPath = `rooms/${appState.room}`;
  setStatus("Conectando", false);

  // El observador no pide cámara ni micrófono: no tiene nada que enviar, y
  // así el navegador ni siquiera le enciende la luz de la cámara.
  if (!isObserver()) await ensureLocalMedia();

  try {
    // Presencia: aparezco en la sala y desaparezco solo si me desconecto.
    presenceRef = ref(db, `${roomPath}/participants/${CLIENT_ID}`);
    await set(presenceRef, {
      name: appState.displayName,
      role: appState.role,
      joinedAt: new Date().toISOString()
    });
    onDisconnect(presenceRef).remove();
    publicarEstadoMedios();
  } catch (error) {
    console.error("No se pudo escribir en Realtime Database", error);
    setStatus("Error de base de datos", false);
    toast("No se pudo conectar a Realtime Database. ¿Creaste la base y las reglas permiten escribir?");
    return;
  }

  // Buzón de señalización propio: aquí me dejan ofertas/respuestas/candidatos.
  listenSignals();

  listen(ref(db, `${roomPath}/participants`), snapshot => {
    lastParticipants = snapshot.val() || {};
    participantsCount = Object.keys(lastParticipants).length;
    renderStatusCount();
    renderRemoteHelp();
    avisarProblemasDeMedios();
    renderEchoWarning();
    syncPeers();
  });

  // Estado vivo del aula: el docente lo siembra, todos lo escuchan.
  const liveRef = ref(db, `${roomPath}/live`);
  const existing = await get(liveRef).catch(() => null);

  if (appState.role === "docente" && (!existing || !existing.exists())) {
    await set(liveRef, publicState()).catch(console.warn);
  }

  listen(liveRef, snapshot => {
    const value = snapshot.val();
    if (value) mergeState(value);
  });

  listenTiming();
  escucharAuxilioRemoto();

  // Vigilancia continua: si algún camino futuro llegara a colar un track, se
  // corta solo en vez de que el observador aparezca sin darse cuenta.
  if (isObserver()) {
    const vigia = setInterval(verificarObservadorMudo, 4000);
    unsubscribers.push(() => clearInterval(vigia));
  }

  // El chat es de ESTA clase: se abre la sesión antes de escuchar, para no
  // arrastrar los mensajes de la clase anterior en la misma sala.
  await abrirSesionDeChat();

  // Respuestas: cola compartida, cada una llega una sola vez.
  listen(query(ref(db, `${roomPath}/responses`), limitToLast(30)), null, snap => {
    const response = snap.val();
    if (!response || response.session !== chatSession) return;
    if (appState.responses.some(r => r.id === response.id)) return;
    appState.responses.unshift(response);
    saveLocal();
    renderResponses();
    if (response.name !== appState.displayName) {
      toast(`${response.name}: ${response.text}`);
    }
  });

  // Instrumentos en vivo: lo que un lado toca, el otro lo ve y lo escucha.
  instrumentPlaySince = Date.now();
  listen(query(ref(db, `${roomPath}/instrumentPlay`), limitToLast(20)), null, snap => {
    const ev = snap.val();
    if (!ev || ev.by === CLIENT_ID || (ev.at || 0) < instrumentPlaySince) return;
    applyRemotePlay(ev);
  });

  setStatus("En sala", true);
  iniciarVigiaConexion();
  iniciarVigiaRed();
  quizasMostrarTips();
}

function listen(reference, onValueCb, onChildCb) {
  if (onValueCb) unsubscribers.push(onValue(reference, onValueCb));
  if (onChildCb) unsubscribers.push(onChildAdded(reference, onChildCb));
}

function syncPatch(patch) {
  if (!firebaseReady || !roomPath) return;
  update(ref(db, `${roomPath}/live`), patch).catch(error => {
    console.warn("No se pudo sincronizar", error);
    toast("No se pudo sincronizar con la sala.");
  });
}

function syncFullState() {
  if (!firebaseReady || !roomPath) return;
  set(ref(db, `${roomPath}/live`), publicState()).catch(console.warn);
}

/* ===== Chat: una conversación por clase, no un historial eterno =====
   El aula personal del docente es siempre la misma sala, así que los mensajes
   guardados en rooms/<sala>/responses se veían clase tras clase (y de un
   estudiante a otro). Ahora cada clase abre su propia "sesión de chat": los
   mensajes quedan sellados con ella y solo se muestran los de la sesión
   vigente. Al abrir una sesión nueva se borran los mensajes viejos de la
   base, que además crecían sin límite.

   Quién abre sesión nueva: el docente, y solo si está entrando solo (nadie
   más en la sala) o si la sesión que hay ya está vencida. Así un docente que
   recarga en media clase NO borra el chat: el estudiante sigue presente. */

const CHAT_SESION_VENCIDA_MS = 90 * 60 * 1000; // 1h30: ninguna clase dura más
let chatSession = null;

async function abrirSesionDeChat() {
  const sesionRef = ref(db, `${roomPath}/chatSession`);
  let sesion = null;
  try {
    sesion = (await get(sesionRef)).val();
  } catch (error) {
    console.warn("No se pudo leer la sesión de chat", error);
  }

  const inicio = Number(sesion?.startedAt) || 0;
  const vencida = !inicio || Date.now() - inicio > CHAT_SESION_VENCIDA_MS;

  if (appState.role === "docente") {
    let otros = 0;
    try {
      const snap = await get(ref(db, `${roomPath}/participants`));
      Object.keys(snap.val() || {}).forEach(id => { if (id !== CLIENT_ID) otros += 1; });
    } catch (error) {
      console.warn("No se pudo mirar quién está en la sala", error);
      otros = 1; // ante la duda, no borrar nada
    }

    if (vencida || otros === 0) {
      const nueva = { startedAt: Date.now(), by: appState.displayName };
      try {
        await remove(ref(db, `${roomPath}/responses`));
        await set(sesionRef, nueva);
        sesion = nueva;
      } catch (error) {
        console.warn("No se pudo abrir la sesión de chat", error);
      }
    }
  }

  chatSession = Number(sesion?.startedAt) || Date.now();
  appState.responses = [];
  renderResponses();
}

function sendResponse(text, extra = {}) {
  const response = {
    id: cryptoId(),
    name: appState.displayName || "Participante",
    role: appState.role,
    text,
    at: new Date().toISOString(),
    session: chatSession,
    ...extra
  };

  if (firebaseReady && roomPath) {
    push(ref(db, `${roomPath}/responses`), response).catch(console.warn);
  } else {
    appState.responses.unshift(response);
    saveLocal();
    renderResponses();
  }
}

function publicState() {
  return {
    room: appState.room,
    classMode: appState.classMode || "musica",
    activeResource: appState.activeResource,
    activeExercise: appState.activeExercise,
    stage: appState.stage,
    resources: appState.resources,
    metronome: metro
  };
}

function mergeState(incoming) {
  const allowed = ["classMode", "activeResource", "activeExercise", "stage", "resources"];
  let stageChanged = false;

  allowed.forEach(key => {
    if (!(key in incoming)) {
      // RTDB omite claves con valor null: tratarlas como borradas.
      if (key === "stage" && appState.stage) {
        appState.stage = null;
        stageChanged = true;
      }
      return;
    }
    // Algunos cambios (por ejemplo, añadir un segundo material) conservan el
    // id para no perder anotaciones. Quien observa debe recibir también esos
    // cambios, no solo los lanzamientos con un id nuevo.
    if (key === "stage" && stageSignature(incoming.stage) !== stageSignature(appState.stage)) {
      stageChanged = true;
    }
    appState[key] = incoming[key];
  });

  // Metrónomo compartido: aplicar siempre (null/ausente = apagado)
  applyMetronome(incoming.metronome || null);

  if (!Array.isArray(appState.resources)) appState.resources = [];
  applyClassMode(appState.classMode);
  saveLocal();
  renderAula();
  renderResources();
  if (stageChanged) renderStage();
}

// RTDB no garantiza el orden de las claves. La firma ordenada detecta cambios
// reales del escenario sin re-renderizar por el eco de una escritura propia.
function stageSignature(value) {
  if (value == null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stageSignature).join(",")}]`;
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stageSignature(value[key])}`).join(",")}}`;
}

function setStatus(text, online) {
  dom.connectionStatus.textContent = text;
  dom.connectionStatus.className = "status " + (online ? "online" : "offline");
}

// Observador: coordinación mirando la clase. No manda cámara ni micrófono y
// no ocupa un recuadro en la pantalla de nadie. Pero SÍ se anuncia: nadie
// debería estar siendo mirado sin saberlo.
function isObserver() {
  return appState.role === "observador";
}


// Los botones llevan icono Y rótulo: cambiar el icono no debe borrar el
// nombre. Sin nombre nadie sabe qué hace cada botón, que es justo el
// problema que se quiere resolver.
function setBtn(el, icono, rotulo) {
  if (!el) return;
  const i = el.querySelector(".vc-ico");
  const r = el.querySelector(".vc-label");
  if (i) i.textContent = icono;
  if (r && rotulo) r.textContent = rotulo;
}

function renderStatusCount() {
  const roles = Object.values(lastParticipants || {});
  const observadores = roles.filter(p => p?.role === "observador").length;
  const activos = Math.max(participantsCount - observadores, 0);

  if (activos > 1) {
    setStatus(`Sincronizado · ${activos} personas`, true);
  } else if (activos === 1) {
    setStatus(isObserver() ? "Observando · nadie más en el aula" : "Solo en sala", true);
  }

  if (dom.observerChip) {
    dom.observerChip.classList.toggle("hidden", observadores === 0);
    dom.observerChip.textContent = observadores === 1
      ? "👁️ 1 observador"
      : `👁️ ${observadores} observadores`;
    dom.observerChip.title = "Alguien de coordinación está mirando la clase para apoyar y mejorar el aula. No participa ni graba.";
  }
}

function leaveClass() {
  unsubscribers.forEach(unsub => {
    try { unsub(); } catch {}
  });
  unsubscribers = [];

  if (presenceRef) remove(presenceRef).catch(() => {});
  stopTimingMeter(true);
  hangUp();
  stopMetroScheduler();
  stopStats();
  metro = null;
  location.href = location.pathname;
}

/* ===== Video: WebRTC en malla (1 a 1 o grupo pequeño) =====
   Cada pareja de participantes tiene su propia conexión directa. La
   señalización va por RTDB: cada quien tiene un "buzón" en
   rooms/X/signals/<id> donde los demás dejan ofertas, respuestas y
   candidatos. Para evitar choques, en cada pareja siempre inicia la
   conexión el participante con id menor. */

/* ===== Pantalla siempre encendida =====
   Mientras se está en clase pedimos un "wake lock" para que el celular o el
   computador no apaguen la pantalla por inactividad. El sistema lo suelta solo
   si la pestaña pasa a segundo plano, así que lo volvemos a pedir al regresar. */

let wakeLock = null;

async function keepScreenAwake() {
  if (!("wakeLock" in navigator) || wakeLock) return;
  try {
    wakeLock = await navigator.wakeLock.request("screen");
    wakeLock.addEventListener("release", () => { wakeLock = null; });
  } catch (error) {
    // Suele fallar si la batería está muy baja o la pestaña no está visible.
    console.warn("No se pudo mantener la pantalla encendida", error);
  }
}

function releaseScreenAwake() {
  wakeLock?.release().catch(() => {});
  wakeLock = null;
}

async function ensureLocalMedia() {
  keepScreenAwake();
  // El observador no pide cámara ni micrófono, venga de donde venga la llamada.
  if (isObserver()) return;
  if (localStream) return;
  const r = await pedirMedios({ video: true, audio: true, renegociar: false });
  if (r.ok) return;

  console.error("Sin acceso completo a cámara/micrófono", r.error);
  // En vez de un aviso que se va en 3 segundos, la ventana que explica
  // qué pasó y cómo arreglarlo en este navegador.
  const sinCam = estadoMedios.cam !== "ok";
  const sinMic = estadoMedios.mic !== "ok";
  abrirGuiaMedios(sinCam && sinMic ? "entrada" : sinCam ? "camara" : "micro");
}

function listenSignals() {
  const inbox = ref(db, `${roomPath}/signals/${CLIENT_ID}`);
  remove(inbox).catch(() => {});
  listen(query(inbox, limitToLast(200)), null, snap => {
    const msg = snap.val();
    remove(snap.ref).catch(() => {}); // cada mensaje se procesa una sola vez
    if (msg?.from) handleSignal(msg).catch(error => console.warn("Señal fallida", error));
  });
}

function sendSignal(toId, msg) {
  if (!firebaseReady || !roomPath) return;
  push(ref(db, `${roomPath}/signals/${toId}`), { from: CLIENT_ID, at: Date.now(), ...msg })
    .catch(console.warn);
}

// Alinea las conexiones con la lista de presentes: crea las que faltan
// (cuando me toca iniciar) y cierra las de quienes ya se fueron.
function syncPeers() {
  if (!roomPath) return;
  Object.entries(lastParticipants).forEach(([id, info]) => {
    if (id === CLIENT_ID || peers.has(id)) return;
    if (CLIENT_ID < id) initiatePeer(id, info);
  });
  [...peers.keys()].forEach(id => {
    if (!lastParticipants[id]) removePeer(id);
  });
}

function createPeerFor(id, info = {}, { asOfferer = false } = {}) {
  const pc = new RTCPeerConnection(RTC_CONFIG);
  const entry = {
    id, pc,
    name: info.name || "Participante",
    stream: null, tile: null, videoEl: null, audioNode: null,
    pendingCandidates: []
  };
  peers.set(id, entry);

  // El observador nunca añade tracks, exista o no un stream local.
  if (!isObserver()) {
    localStream?.getTracks().forEach(track => pc.addTrack(track, localStream));
  }

  // El observador es siempre una conexión de solo recepción. Declararlo tanto
  // al ofrecer como al responder evita depender de quién abrió la llamada y
  // garantiza que vea y escuche la misma clase que el estudiante.
  if (isObserver() || (!localStream && asOfferer)) {
    try {
      pc.addTransceiver("audio", { direction: "recvonly" });
      pc.addTransceiver("video", { direction: "recvonly" });
    } catch (error) {
      console.warn("No se pudieron abrir los canales de solo recepción", error);
    }
  }

  // Si ya estoy compartiendo pantalla o música, quien entra tarde recibe
  // esos tracks en lugar de la cámara y el micrófono puros.
  const screenTrack = isObserver() ? null : trackDePantallaQueSeEnvia();
  if (screenTrack) {
    const videoSender = pc.getSenders().find(s => s.track?.kind === "video");
    if (videoSender) videoSender.replaceTrack(screenTrack).catch(() => {});
    else pc.addTrack(screenTrack, screenStream); // sin cámara: la pantalla va sola
  }
  const mixedTrack = isObserver() ? null : musicMixer?.dest.stream.getAudioTracks()[0];
  if (mixedTrack) {
    pc.getSenders().find(s => s.track?.kind === "audio")?.replaceTrack(mixedTrack).catch(() => {});
  }

  pc.onicecandidate = event => {
    if (event.candidate) sendSignal(id, { type: "candidate", candidate: event.candidate.toJSON() });
  };

  pc.ontrack = event => {
    const [stream] = event.streams;
    if (stream) attachRemoteStream(entry, stream);
  };

  pc.onconnectionstatechange = () => {
    if (pc.connectionState === "connected") {
      // Para el vigía de red: los primeros segundos de una llamada no cuentan.
      if (!entry.conectadoDesde) entry.conectadoDesde = Date.now();
      renderStatusCount();
      tuneAudioLatency(pc);
      boostAudioBitrate(pc);
      videoFluido(pc);
    }
    if (["disconnected", "failed"].includes(pc.connectionState)) {
      entry.tile?.classList.add("lost");
      setStatus("Conexión perdida con un participante...", false);
      // El iniciador de la pareja la vuelve a levantar si el otro sigue presente.
      if (pc.connectionState === "failed" && lastParticipants[id] && CLIENT_ID < id) {
        removePeer(id);
        initiatePeer(id, lastParticipants[id]);
      }
    }
  };

  return entry;
}

async function initiatePeer(id, info) {
  const entry = createPeerFor(id, info, { asOfferer: true });
  try {
    const offer = await entry.pc.createOffer();
    offer.sdp = preferHiFiOpus(offer.sdp);
    await entry.pc.setLocalDescription(offer);
    sendSignal(id, { type: "offer", sdp: offer.sdp, name: appState.displayName });
  } catch (error) {
    console.warn("No se pudo iniciar la conexión", error);
  }
}

async function handleSignal(msg) {
  const from = msg.from;
  let entry = peers.get(from);

  if (msg.type === "offer") {
    // Oferta nueva del mismo participante = reinicio de su conexión.
    if (entry) removePeer(from);
    entry = createPeerFor(from, { name: msg.name || lastParticipants[from]?.name });
    await entry.pc.setRemoteDescription({ type: "offer", sdp: msg.sdp });
    await flushCandidates(entry);
    const answer = await entry.pc.createAnswer();
    answer.sdp = preferHiFiOpus(answer.sdp);
    await entry.pc.setLocalDescription(answer);
    sendSignal(from, { type: "answer", sdp: answer.sdp, name: appState.displayName });
    return;
  }

  if (msg.type === "reoffer") {
    // El otro lado pide reiniciar la pareja y a mí me toca iniciar.
    if (CLIENT_ID < from && lastParticipants[from]) {
      removePeer(from);
      initiatePeer(from, lastParticipants[from]);
    }
    return;
  }

  if (!entry) return;

  if (msg.type === "answer") {
    if (msg.name) { entry.name = msg.name; updateTileName(entry); }
    if (entry.pc.signalingState === "have-local-offer") {
      await entry.pc.setRemoteDescription({ type: "answer", sdp: msg.sdp });
      await flushCandidates(entry);
    }
  } else if (msg.type === "candidate" && msg.candidate) {
    if (entry.pc.remoteDescription) {
      await entry.pc.addIceCandidate(new RTCIceCandidate(msg.candidate)).catch(() => {});
    } else {
      entry.pendingCandidates.push(msg.candidate);
    }
  }
}

async function flushCandidates(entry) {
  const pending = entry.pendingCandidates.splice(0);
  for (const candidate of pending) {
    await entry.pc.addIceCandidate(new RTCIceCandidate(candidate)).catch(() => {});
  }
}

function attachRemoteStream(entry, stream) {
  entry.stream = stream;
  // Llegó medio de alguien: la conexión funcionó, se reinicia el contador.
  intentosAuto = 0;
  desdeCuandoSolos = 0;

  if (!entry.tile) {
    entry.tile = document.createElement("div");
    entry.tile.className = "video-tile";
    entry.videoEl = document.createElement("video");
    entry.videoEl.autoplay = true;
    entry.videoEl.playsInline = true;
    const nameTag = document.createElement("span");
    nameTag.className = "tile-name";
    entry.tile.append(entry.videoEl, nameTag);
    dom.videoGrid.appendChild(entry.tile);
  }
  entry.tile.classList.remove("lost");
  updateTileName(entry);
  entry.videoEl.srcObject = stream;
  dom.remotePlaceholder.classList.add("hidden");

  routeEntryAudio(entry);
  applyIosSpeaker();
}

function updateTileName(entry) {
  const tag = entry.tile?.querySelector(".tile-name");
  if (tag) tag.textContent = entry.name || "Participante";
}

function removePeer(id) {
  const entry = peers.get(id);
  if (!entry) return;
  try { entry.audioNode?.disconnect(); } catch {}
  try { entry.pc.close(); } catch {}
  entry.tile?.remove();
  peers.delete(id);
  if (!peers.size) dom.remotePlaceholder.classList.remove("hidden");
}

function closeAllPeers() {
  [...peers.keys()].forEach(removePeer);
}

// Botón ↻: tumba todas las conexiones y las vuelve a levantar. A las parejas
// donde inicia el otro se les pide la reconexión con una señal "reoffer".
async function reconnectAllPeers() {
  // Si la cámara/micrófono se negaron o fallaron al entrar, este es el momento
  // de volver a pedirlos: así las conexiones nuevas ya salen con mis tracks.
  if (!isObserver()) await ensureLocalMedia();
  closeAllPeers();
  syncPeers();
  Object.keys(lastParticipants).forEach(id => {
    if (id !== CLIENT_ID && !(CLIENT_ID < id)) sendSignal(id, { type: "reoffer" });
  });
}

// Aplica una función al sender de audio o video de CADA conexión activa.
function forEachSender(kind, fn) {
  peers.forEach(({ pc }) => {
    const sender = pc.getSenders().find(s => s.track?.kind === kind);
    if (sender) fn(sender, pc);
  });
}

function hangUp() {
  releaseScreenAwake();
  stopScreenShare(true);
  stopAudioOnlyShare(true);
  closeAllPeers();
  localStream?.getTracks().forEach(track => track.stop());
  localStream = null;
  if (firebaseReady && roomPath) {
    remove(ref(db, `${roomPath}/signals/${CLIENT_ID}`)).catch(() => {});
  }
}

/* ===== Compartir pantalla =====
   Reemplaza el track de la cámara por el de la pantalla en la conexión que ya
   existe (replaceTrack), sin renegociar la llamada. Al terminar vuelve a la
   cámara. La cámara sigue viva mientras tanto para poder volver a ella. */

async function toggleScreenShare() {
  if (isObserver()) return;
  if (screenStream) {
    stopScreenShare();
    return;
  }
  if (!puedeCompartirPantalla()) { explicarSinPantalla(); return; }
  despertarAudioParaMezcla(); // dentro del toque: ver startMusicMix

  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      // Se sugiere "browser" (pestaña) porque SOLO las pestañas pueden
      // compartir audio: si se sugiere "window", el navegador ni siquiera
      // muestra la casilla «Compartir audio». surfaceSwitching permite
      // cambiar de ventana sin volver a compartir.
      video: { frameRate: { ideal: 15, max: 30 }, width: { max: 1920 }, displaySurface: "browser" },
      // Se pide siempre, en música y en baile: así la casilla aparece y el
      // docente decide. Sin filtros de voz, que destrozan la música.
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      surfaceSwitching: "include",
      selfBrowserSurface: "exclude"
    });
  } catch (error) {
    // Cancelar el selector es "NotAllowedError" y no merece aviso. Cualquier
    // otra cosa es que el equipo no lo permite: se explica en vez de callar.
    if (error?.name !== "NotAllowedError" && error?.name !== "AbortError") explicarSinPantalla();
    return;
  }

  stopAudioOnlyShare(true); // una sola mezcla de audio a la vez
  screenStream = stream;
  const screenTrack = stream.getVideoTracks()[0];

  const tabAudio = stream.getAudioTracks()[0];
  if (tabAudio) {
    startMusicMix(tabAudio);
  } else if (appState.classMode === "danza" && !window.MusiAulaApp?.esApp) {
    toast("Consejo: elige una PESTAÑA y marca «Compartir audio» para que suene la música.");
  }

  let sent = 0;
  forEachSender("video", sender => {
    sender.replaceTrack(screenTrack).catch(error => console.warn("No se pudo enviar la pantalla", error));
    sent++;
  });
  // Quien no tiene cámara no tiene por dónde mandar video: se renegocia la
  // llamada para abrir ese canal con la pantalla.
  if (peers.size && sent < peers.size) {
    reconnectAllPeers();
    sent = peers.size;
  }
  publicarEstadoMedios();

  dom.localVideo.srcObject = screenStream;
  dom.shareScreen.classList.add("on");
  setBtn(dom.shareScreen, "⏹", "Dejar pantalla");
  dom.screenPaintBtn?.classList.remove("hidden"); // ya hay algo que marcar
  // El navegador tiene su propio botón "Dejar de compartir": lo escuchamos.
  screenTrack.onended = () => stopScreenShare();
  toast(sent
    ? "Compartiendo pantalla con la clase."
    : "Compartiendo pantalla. Se enviará cuando alguien se conecte.");
}


/* ===== Marcar encima de la pantalla compartida =====
   No se manda un "dibujo aparte" que el otro lado tenga que encajar sobre el
   video: se mezcla ANTES de enviar. La pantalla se pinta en un canvas, encima
   se pintan las marcas, y lo que viaja por la llamada es ese canvas
   (captureStream). Dos ventajas que valen el truco:

   - Queda alineado al pixel en cualquier pantalla, también en el celular del
     estudiante, sin coordenadas ni sincronía que se pueda desfasar.
   - El estudiante no necesita nada nuevo: le llega como video de siempre.

   El lienzo que ve el docente ES el que se envía, así que lo que ve es
   exactamente lo que ve la clase. Mientras no se use "Marcar", se envía el
   track crudo de la pantalla y no se gasta nada de procesador. */

let marcar = null; // { video, canvas, ctx, stream, raf, marcas, trazo }
let marcarTool = "draw";
let marcarColor = "#e0218a";
let marcarMontado = false;

// El track de video que debe salir hacia la clase mientras se comparte.
function trackDePantallaQueSeEnvia() {
  return marcar?.stream?.getVideoTracks()[0] || screenStream?.getVideoTracks()[0] || null;
}

function toggleMarcarPantalla() {
  if (marcar) {
    cerrarMarcarPantalla();
    return;
  }
  abrirMarcarPantalla().catch(error => {
    console.warn("No se pudo abrir el pizarrón de pantalla", error);
    toast("No se pudieron abrir las herramientas para marcar.");
    cerrarMarcarPantalla(true);
  });
}

async function abrirMarcarPantalla() {
  if (!screenStream || !dom.screenPaintCanvas) return;

  const track = screenStream.getVideoTracks()[0];
  if (!track) return;

  const ajustes = track.getSettings?.() || {};
  // Se limita a 1080p: más resolución no se nota en una clase y sí se nota en
  // el ventilador del computador.
  const escala = Math.min(1, 1920 / (ajustes.width || 1280), 1080 / (ajustes.height || 720));
  const ancho = Math.max(2, Math.round((ajustes.width || 1280) * escala / 2) * 2);
  const alto = Math.max(2, Math.round((ajustes.height || 720) * escala / 2) * 2);

  const video = document.createElement("video");
  video.srcObject = new MediaStream([track]);
  video.muted = true;
  video.playsInline = true;
  await video.play().catch(() => {});

  const canvas = dom.screenPaintCanvas;
  canvas.width = ancho;
  canvas.height = alto;
  const ctx = canvas.getContext("2d");

  marcar = { video, canvas, ctx, stream: null, raf: null, marcas: [], trazo: null };

  const pintarMarca = m => {
    ctx.strokeStyle = m.color;
    ctx.fillStyle = m.color;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.lineWidth = Math.max(2, canvas.height * 0.005);

    if (m.tipo === "trazo" && m.pts.length > 1) {
      ctx.beginPath();
      ctx.moveTo(m.pts[0].x * canvas.width, m.pts[0].y * canvas.height);
      for (let i = 1; i < m.pts.length; i++) {
        ctx.lineTo(m.pts[i].x * canvas.width, m.pts[i].y * canvas.height);
      }
      ctx.stroke();
      return;
    }

    if (m.tipo === "flecha") {
      const x1 = m.x1 * canvas.width, y1 = m.y1 * canvas.height;
      const x2 = m.x2 * canvas.width, y2 = m.y2 * canvas.height;
      const ang = Math.atan2(y2 - y1, x2 - x1);
      const punta = Math.max(10, canvas.height * 0.025);
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(x2, y2);
      ctx.lineTo(x2 - punta * Math.cos(ang - Math.PI / 7), y2 - punta * Math.sin(ang - Math.PI / 7));
      ctx.lineTo(x2 - punta * Math.cos(ang + Math.PI / 7), y2 - punta * Math.sin(ang + Math.PI / 7));
      ctx.closePath();
      ctx.fill();
      return;
    }

    if (m.tipo === "texto") {
      const tam = Math.max(14, canvas.height * 0.045);
      ctx.font = `700 ${tam}px "Roboto", system-ui, sans-serif`;
      ctx.textBaseline = "top";
      // Fondo oscuro detrás: sobre una partitura blanca el texto a secas se pierde.
      const anchoTexto = ctx.measureText(m.texto).width;
      ctx.fillStyle = "rgba(10, 10, 28, 0.72)";
      ctx.fillRect(m.x * canvas.width - 6, m.y * canvas.height - 4, anchoTexto + 12, tam * 1.25);
      ctx.fillStyle = m.color;
      ctx.fillText(m.texto, m.x * canvas.width, m.y * canvas.height);
    }
  };

  const frame = () => {
    if (!marcar) return;
    try {
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    } catch {
      // Un frame que todavía no llega: se reintenta en el siguiente.
    }
    marcar.marcas.forEach(pintarMarca);
    if (marcar.trazo) pintarMarca(marcar.trazo);
    marcar.raf = requestAnimationFrame(frame);
  };
  frame();

  // Lo que viaja a la clase pasa a ser el lienzo, no la pantalla pelada.
  marcar.stream = canvas.captureStream(15);
  const pintado = marcar.stream.getVideoTracks()[0];
  if (pintado) {
    forEachSender("video", sender => sender.replaceTrack(pintado).catch(console.warn));
  }

  // Si el docente se va a otra ventana, el navegador congela el lienzo (deja
  // de pedir cuadros) y la clase se quedaria viendo una foto fija. Mientras
  // esta de espaldas se envia la pantalla cruda, que el sistema sigue
  // capturando igual, y al volver se retoma el lienzo con sus marcas.
  const alCambiarVisibilidad = () => {
    if (!marcar) return;
    const destino = document.hidden
      ? screenStream?.getVideoTracks()[0]
      : marcar.stream?.getVideoTracks()[0];
    if (destino) forEachSender("video", sender => sender.replaceTrack(destino).catch(() => {}));
  };
  document.addEventListener("visibilitychange", alCambiarVisibilidad);
  marcar.soltarVisibilidad = () =>
    document.removeEventListener("visibilitychange", alCambiarVisibilidad);

  dom.screenPaint?.classList.remove("hidden");
  dom.screenPaintBtn?.classList.add("on");
  montarHerramientasDeMarcar();
  toast("Dibuja sobre tu pantalla: la clase ve las marcas al instante.");
}

function cerrarMarcarPantalla(silencioso = false) {
  if (!marcar) return;
  cancelAnimationFrame(marcar.raf);
  marcar.soltarVisibilidad?.();
  marcar.stream?.getTracks().forEach(t => t.stop());
  try { marcar.video.srcObject = null; } catch {}
  marcar = null;

  // Vuelve a salir la pantalla cruda (si se sigue compartiendo).
  const crudo = screenStream?.getVideoTracks()[0];
  if (crudo) forEachSender("video", sender => sender.replaceTrack(crudo).catch(console.warn));

  dom.screenPaint?.classList.add("hidden");
  dom.screenPaintBtn?.classList.remove("on");
  dom.screenPaintInput?.classList.add("hidden");
  if (!silencioso) toast("Dejaste de marcar. Tu pantalla sigue compartida.");
}

function montarHerramientasDeMarcar() {
  const canvas = dom.screenPaintCanvas;
  if (!canvas) return;

  // Los colores se pintan una sola vez. El rosado va primero: es el que más
  // se ve sobre una partitura o una diapositiva clara.
  if (dom.screenPaintColors && !dom.screenPaintColors.children.length) {
    const orden = [...TIZAS].sort((a, b) =>
      (a.color === "#e0218a" ? -1 : 0) - (b.color === "#e0218a" ? -1 : 0));
    orden.forEach((tiza, i) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.style.background = tiza.color;
      btn.title = tiza.nombre;
      if (i === 0) btn.classList.add("on");
      btn.addEventListener("click", () => {
        marcarColor = tiza.color;
        [...dom.screenPaintColors.children].forEach(b => b.classList.toggle("on", b === btn));
      });
      dom.screenPaintColors.appendChild(btn);
    });
    marcarColor = orden[0].color;
  }

  if (marcarMontado) return;
  marcarMontado = true;

  dom.screenPaint.querySelectorAll("[data-spt]").forEach(btn => {
    btn.addEventListener("click", () => {
      marcarTool = btn.dataset.spt;
      dom.screenPaint.querySelectorAll("[data-spt]").forEach(b => b.classList.toggle("on", b === btn));
      dom.screenPaintInput?.classList.add("hidden");
    });
  });

  dom.screenPaintUndo?.addEventListener("click", () => {
    if (marcar?.marcas.length) marcar.marcas.pop();
  });

  dom.screenPaintClear?.addEventListener("click", () => {
    if (marcar) marcar.marcas = [];
  });

  dom.screenPaintClose?.addEventListener("click", () => cerrarMarcarPantalla());

  // Coordenadas 0..1 sobre el lienzo, no sobre la pantalla del docente: así
  // valen igual al tamaño que se esté viendo.
  const norm = e => {
    const r = canvas.getBoundingClientRect();
    return {
      x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)),
      y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height))
    };
  };

  canvas.addEventListener("pointerdown", e => {
    if (!marcar) return;
    const p = norm(e);

    if (marcarTool === "texto") {
      e.preventDefault(); // mismo motivo que en el pizarrón
      abrirTextoDeMarca(p, e);
      return;
    }

    try { canvas.setPointerCapture(e.pointerId); } catch {}
    marcar.trazo = marcarTool === "flecha"
      ? { tipo: "flecha", x1: p.x, y1: p.y, x2: p.x, y2: p.y, color: marcarColor }
      : { tipo: "trazo", pts: [p], color: marcarColor };
  });

  canvas.addEventListener("pointermove", e => {
    if (!marcar?.trazo) return;
    const p = norm(e);
    if (marcar.trazo.tipo === "flecha") {
      marcar.trazo.x2 = p.x;
      marcar.trazo.y2 = p.y;
    } else {
      marcar.trazo.pts.push(p);
    }
  });

  const soltar = () => {
    if (!marcar?.trazo) return;
    const t = marcar.trazo;
    marcar.trazo = null;
    // Un clic suelto no deja basura en la pantalla de la clase.
    if (t.tipo === "trazo" && t.pts.length < 2) return;
    if (t.tipo === "flecha" && Math.hypot(t.x2 - t.x1, t.y2 - t.y1) < 0.01) return;
    marcar.marcas.push(t);
  };
  canvas.addEventListener("pointerup", soltar);
  canvas.addEventListener("pointercancel", soltar);
}

// Cuadro de texto: se escribe donde se tocó y queda al dar Enter.
function abrirTextoDeMarca(pos, evento) {
  const input = dom.screenPaintInput;
  const canvas = dom.screenPaintCanvas;
  if (!input || !canvas) return;

  const rPadre = (input.offsetParent || canvas).getBoundingClientRect();
  input.style.left = `${evento.clientX - rPadre.left}px`;
  input.style.top = `${evento.clientY - rPadre.top}px`;
  input.style.color = marcarColor;
  input.value = "";
  input.classList.remove("hidden");
  const abiertoEn = Date.now();
  requestAnimationFrame(() => input.focus());

  const cerrar = () => {
    input.classList.add("hidden");
    input.onkeydown = null;
    input.onblur = null;
  };

  input.onkeydown = e => {
    if (e.key === "Escape") { cerrar(); return; }
    if (e.key !== "Enter") return;
    const texto = input.value.trim();
    if (texto && marcar) {
      marcar.marcas.push({ tipo: "texto", x: pos.x, y: pos.y, texto, color: marcarColor });
    }
    cerrar();
  };
  input.onblur = () => {
    if (Date.now() - abiertoEn < 400) { requestAnimationFrame(() => input.focus()); return; }
    cerrar();
  };
}


/* ===== Compartir solo el audio de una pestaña =====
   Para poner un acompañamiento, una pista o un ejemplo sin robarle la
   pantalla a la clase: la cámara del docente sigue enviándose y solo se
   suma la música a su voz.

   El navegador no ofrece un "compartir solo audio": hay que pedir video y
   audio, y descartar el video en cuanto llega. Por eso el selector muestra
   igual la vista previa de pestañas. */

let audioOnlyStream = null;

async function toggleAudioOnlyShare() {
  if (isObserver()) return;
  if (audioOnlyStream) {
    stopAudioOnlyShare();
    return;
  }

  if (screenStream) {
    toast("Ya estás compartiendo pantalla: detenla primero.");
    return;
  }
  if (window.MusiAulaApp?.esApp) {
    toast("En la app no se puede compartir solo el sonido de otra app. Para poner música usa Escenario → 🎵 Música: suena sincronizada en los dos lados.", 8000);
    return;
  }
  if (!puedeCompartirPantalla()) { explicarSinPantalla(); return; }
  despertarAudioParaMezcla(); // dentro del toque: ver startMusicMix

  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: { displaySurface: "browser" },
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      selfBrowserSurface: "exclude"
    });
  } catch (error) {
    if (error?.name !== "NotAllowedError" && error?.name !== "AbortError") explicarSinPantalla();
    return;
  }

  const tabAudio = stream.getAudioTracks()[0];
  if (!tabAudio) {
    stream.getTracks().forEach(track => track.stop());
    toast("Faltó marcar «Compartir audio de la pestaña». Elige una PESTAÑA y marca la casilla.");
    return;
  }

  // El video se descarta: solo queríamos el audio.
  stream.getVideoTracks().forEach(track => track.stop());

  audioOnlyStream = stream;
  startMusicMix(tabAudio);
  dom.shareAudioOnly.classList.add("on");
  setBtn(dom.shareAudioOnly, "⏹", "Dejar audio");
  tabAudio.onended = () => stopAudioOnlyShare();
  toast("🔈 Compartiendo solo el audio. Tu cámara sigue en clase.");
}

function stopAudioOnlyShare(silent = false) {
  if (!audioOnlyStream) return;
  stopMusicMix();
  audioOnlyStream.getTracks().forEach(track => track.stop());
  audioOnlyStream = null;
  dom.shareAudioOnly?.classList.remove("on");
  setBtn(dom.shareAudioOnly, "🔈", "Solo audio");
  if (!silent) toast("Dejaste de compartir el audio.");
}

function stopScreenShare(silent = false) {
  if (!screenStream) return;
  cerrarMarcarPantalla(true);
  dom.screenPaintBtn?.classList.add("hidden");
  stopMusicMix();
  screenStream.getTracks().forEach(track => track.stop());
  screenStream = null;

  const cameraTrack = localStream?.getVideoTracks()[0];
  // Sin cámara a la cual volver, se deja de mandar video (y no un cuadro
  // negro congelado de la pantalla que ya se cerró).
  forEachSender("video", sender => sender.replaceTrack(cameraTrack || null).catch(console.warn));

  if (dom.localVideo) dom.localVideo.srcObject = localStream;
  publicarEstadoMedios();
  dom.shareScreen?.classList.remove("on");
  setBtn(dom.shareScreen, "🖥️", "Pantalla");
  if (!silent) toast("Dejaste de compartir pantalla. Cámara de vuelta.");
}

/* ===== Optimización de audio =====
   Prioridad: sonido del instrumento perfecto, baja latencia y salida por altavoz. */

// Ruta del audio remoto. En celular el sistema decide altavoz/auricular según
// CÓMO se reproduce: el elemento de video se trata como video-llamada (altavoz,
// como FaceTime); Web Audio con el micrófono activo suele irse al auricular.
// Por defecto usamos el elemento en móvil y Web Audio en escritorio, y el
// botón 🔊 permite alternar por si algún equipo enruta al revés.
let audioRoute = isMobileDevice() ? "elemento" : "webaudio";

function isMobileDevice() {
  return /iPhone|iPad|iPod|Android/i.test(navigator.userAgent)
    || (navigator.maxTouchPoints > 1 && /Mac/.test(navigator.userAgent)); // iPad con teclado
}

// Enruta el audio de UN participante según la ruta elegida.
function routeEntryAudio(entry) {
  if (!entry.stream || !entry.stream.getAudioTracks().length || !entry.videoEl) return;
  if (entry.audioNode) { try { entry.audioNode.disconnect(); } catch {} entry.audioNode = null; }

  // En modo voz, el audio de los demás sale por el elemento de video aunque
  // la ruta elegida sea Web Audio. La cancelación de eco de Chrome solo usa
  // como referencia lo que suena por elementos de audio/video: lo que sale
  // por Web Audio no lo "conoce", así que no lo resta del micrófono, y al
  // docente le vuelve su propia voz desde los parlantes del estudiante.
  // En modo instrumento la cancelación está apagada de todas formas (y se
  // exige audífonos), así que ahí se conserva Web Audio por su menor latencia.
  const ruta = (!musicMode && !isMobileDevice()) ? "elemento" : audioRoute;

  if (ruta === "webaudio") {
    try {
      const ctx = ensureAudio();
      entry.audioNode = ctx.createMediaStreamSource(entry.stream);
      entry.audioNode.connect(ctx.destination);
      entry.videoEl.muted = true; // evita doble salida (Web Audio + elemento)
      // El contexto queda "suspendido" si nadie ha tocado la página: no suena.
      setTimeout(revisarSonido, 600);
      return;
    } catch (error) {
      console.warn("No se pudo enrutar por Web Audio; uso el elemento de video", error);
    }
  }

  entry.videoEl.muted = false;
  entry.videoEl.play().catch(error => {
    // NotAllowedError = el navegador bloqueó el sonido hasta el primer toque.
    if (error?.name === "NotAllowedError") avisarSonidoBloqueado();
  });
}

function applyAudioRoute() {
  peers.forEach(routeEntryAudio);
}

// Restricciones del micrófono según el modo. Aun en modo voz apagamos la
// supresión de ruido y el control de ganancia: recortan instrumentos y
// dinámica (clases de música/danza). La cancelación de eco sí queda activa
// en modo voz para poder trabajar sin audífonos.
function audioConstraints() {
  return musicMode
    ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 2, sampleRate: 48000 }
    // Modo voz: la supresión de ruido también se come el eco que la
    // cancelación deja pasar (sobre todo con parlantes altos), y es lo que
    // permite dar clase sin audífonos. En voz importa hablar claro; para la
    // fidelidad del instrumento está el modo instrumento.
    : { echoCancellation: true, noiseSuppression: true, autoGainControl: false, channelCount: 2, sampleRate: 48000 };
}

// Pista de que el contenido es música: el códec evita el modo "voz" (DTX,
// recorte de silencios) y conserva el detalle del instrumento.
function tagAudioAsMusic(stream) {
  stream?.getAudioTracks().forEach(track => {
    try { track.contentHint = "music"; } catch {}
  });
}

/* ===== Salida de audio: altavoz vs auricular ===== */

// iOS (Safari 16.4+): con el micrófono activo el sistema manda el audio al
// auricular del oído. Declarar la sesión como "playback" lo fuerza al altavoz.
function applyIosSpeaker() {
  if (!("audioSession" in navigator)) return;
  try {
    navigator.audioSession.type = speakerOn ? "playback" : "auto";
  } catch (error) {
    console.warn("No se pudo cambiar la sesión de audio", error);
  }
}

// Botón 🔊: en iOS con AudioSession alterna altavoz/auricular; en otros
// celulares alterna la RUTA de reproducción (elemento vs Web Audio), que es
// lo que decide la salida; en escritorio rota entre las salidas con setSinkId.
async function cycleAudioOutput() {
  if ("audioSession" in navigator) {
    speakerOn = !speakerOn;
    applyIosSpeaker();
    dom.toggleSpeaker.textContent = speakerOn ? "🔊" : "📞";
    toast(speakerOn ? "🔊 Sonido por el altavoz." : "📞 Sonido por el auricular.");
    return;
  }

  if (isMobileDevice()) {
    audioRoute = audioRoute === "elemento" ? "webaudio" : "elemento";
    applyAudioRoute();
    dom.toggleSpeaker.textContent = audioRoute === "elemento" ? "🔊" : "📞";
    toast(audioRoute === "elemento"
      ? "🔊 Ruta de altavoz activada."
      : "📞 Ruta alternativa activada. Si no cambió la salida, toca de nuevo.");
    return;
  }

  const canSink = typeof AudioContext !== "undefined" && "setSinkId" in AudioContext.prototype;
  const canSinkVideo = "setSinkId" in HTMLMediaElement.prototype;
  if (!canSink && !canSinkVideo) {
    toast("Este navegador no permite elegir la salida; usa los controles del sistema.");
    return;
  }

  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    audioOutputs = devices.filter(d => d.kind === "audiooutput" && d.deviceId && d.deviceId !== "communications");
    if (audioOutputs.length < 2) {
      toast("Solo hay una salida de audio disponible.");
      return;
    }
    audioOutputIndex = (audioOutputIndex + 1) % audioOutputs.length;
    const device = audioOutputs[audioOutputIndex];
    const sinkId = device.deviceId === "default" ? "" : device.deviceId;

    if (canSink) await ensureAudio().setSinkId(sinkId);
    if (canSinkVideo) {
      for (const { videoEl } of peers.values()) {
        if (videoEl) await videoEl.setSinkId(sinkId).catch(() => {});
      }
    }

    toast(`🔊 Salida: ${device.label || "salida " + (audioOutputIndex + 1)}`);
  } catch (error) {
    console.warn("No se pudo cambiar la salida de audio", error);
    toast("No se pudo cambiar la salida de audio.");
  }
}

// Reduce el búfer anti-jitter al mínimo: menos latencia para tocar en tiempo real.
function tuneAudioLatency(pc) {
  if (!pc) return;
  pc.getReceivers().forEach(receiver => {
    if (receiver.track?.kind !== "audio") return;
    try { receiver.jitterBufferTarget = 0; } catch {}
    try { receiver.playoutDelayHint = 0; } catch {} // navegadores antiguos
  });
}

// Sube el bitrate del audio que enviamos para que el instrumento llegue con detalle.
// Si la red aprieta, que el video baje resolución y NO cuadros por segundo:
// así el movimiento se ve continuo ("lentico" era la cámara a pocos cuadros).
// La pantalla compartida se deja como está: ahí importa leer el detalle.
async function videoFluido(pc) {
  const sender = pc?.getSenders().find(s => s.track?.kind === "video");
  if (!sender || screenStream) return;
  try {
    const params = sender.getParameters();
    params.degradationPreference = "maintain-framerate";
    if (!params.encodings || !params.encodings.length) params.encodings = [{}];
    params.encodings[0].maxFramerate = 30;
    await sender.setParameters(params);
  } catch (error) {
    console.warn("No se pudo ajustar la fluidez del video", error);
  }
}

async function boostAudioBitrate(pc) {
  const sender = pc?.getSenders().find(s => s.track?.kind === "audio");
  if (!sender) return;
  try {
    const params = sender.getParameters();
    if (!params.encodings || !params.encodings.length) params.encodings = [{}];
    params.encodings[0].maxBitrate = 256000;
    params.encodings[0].priority = "high";
    await sender.setParameters(params);
  } catch (error) {
    console.warn("No se pudo subir el bitrate de audio", error);
  }
}

// Munge de SDP: Opus estéreo, FEC, sin DTX ni recorte, 48 kHz a buen bitrate.
function preferHiFiOpus(sdp) {
  if (!sdp) return sdp;
  const pt = (sdp.match(/a=rtpmap:(\d+)\s+opus\/48000/i) || [])[1];
  if (!pt) return sdp;

  const hifi = "stereo=1;sprop-stereo=1;maxaveragebitrate=256000;maxplaybackrate=48000;useinbandfec=1;usedtx=0;cbr=0";
  const fmtpRe = new RegExp(`a=fmtp:${pt} (.*)`);

  if (fmtpRe.test(sdp)) {
    return sdp.replace(fmtpRe, (m, params) => `a=fmtp:${pt} ${mergeFmtp(params, hifi)}`);
  }
  return sdp.replace(
    new RegExp(`(a=rtpmap:${pt} opus/48000(?:/2)?\r?\n)`),
    `$1a=fmtp:${pt} ${hifi}\r\n`
  );
}

// Combina parámetros fmtp existentes con los nuevos (los nuevos ganan en duplicados).
function mergeFmtp(existing, extra) {
  const map = new Map();
  `${existing};${extra}`.split(";").forEach(pair => {
    const t = pair.trim();
    if (!t) return;
    const [key, value] = t.split("=");
    map.set(key.trim(), value);
  });
  return [...map.entries()].map(([k, v]) => (v == null ? k : `${k}=${v}`)).join(";");
}

/* ===== Síntesis de sonido (Web Audio, sin archivos de audio) ===== */

const NOTE_MIDI = { Do: 60, Re: 62, Mi: 64, Fa: 65, Sol: 67, La: 69, Si: 71 };

function midiToFreq(midi) {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

// Tono musical con un toque de armónico y envolvente suave (timbre tipo instrumento).
function playTone(freq, { dur = 0.7, type = "triangle", gain = 0.16 } = {}) {
  try {
    const ctx = ensureAudio();
    const t = ctx.currentTime;
    const g = ctx.createGain();
    const osc = ctx.createOscillator();
    const harmonic = ctx.createOscillator();
    osc.type = type;
    harmonic.type = "sine";
    osc.frequency.value = freq;
    harmonic.frequency.value = freq * 2;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(gain, t + 0.012);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    osc.connect(g);
    harmonic.connect(g);
    g.connect(ctx.destination);
    osc.start(t); harmonic.start(t);
    osc.stop(t + dur); harmonic.stop(t + dur);
  } catch {
    /* Si el navegador bloquea audio, los juegos siguen funcionando visualmente. */
  }
}

function playMidi(midi, opts) { playTone(midiToFreq(midi), opts); }
function playNote(name, opts) { playTone(midiToFreq(NOTE_MIDI[name] ?? 60), opts); }

let _noiseBuffer = null;
function noiseBuffer(ctx) {
  if (_noiseBuffer) return _noiseBuffer;
  const buffer = ctx.createBuffer(1, ctx.sampleRate * 0.5, ctx.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
  _noiseBuffer = buffer;
  return buffer;
}

// Percusión sintetizada: bombo, redoblante, hi-hat, toms y platillo.
function playDrum(kind) {
  try {
    const ctx = ensureAudio();
    const t = ctx.currentTime;
    const out = ctx.destination;

    const tone = (f1, f2, dur, peak) => {
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.frequency.setValueAtTime(f1, t);
      osc.frequency.exponentialRampToValueAtTime(f2, t + dur);
      g.gain.setValueAtTime(peak, t);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      osc.connect(g); g.connect(out);
      osc.start(t); osc.stop(t + dur);
    };
    const noise = (type, freq, dur, peak) => {
      const src = ctx.createBufferSource();
      src.buffer = noiseBuffer(ctx);
      const filter = ctx.createBiquadFilter();
      filter.type = type; filter.frequency.value = freq;
      const g = ctx.createGain();
      g.gain.setValueAtTime(peak, t);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      src.connect(filter); filter.connect(g); g.connect(out);
      src.start(t); src.stop(t + dur);
    };

    if (kind === "kick") tone(150, 50, 0.3, 0.9);
    else if (kind === "tom1") tone(220, 110, 0.25, 0.7);
    else if (kind === "tom2") tone(160, 80, 0.28, 0.7);
    else if (kind === "snare") { tone(180, 100, 0.12, 0.4); noise("highpass", 1500, 0.2, 0.6); }
    else if (kind === "hat") noise("highpass", 8000, 0.05, 0.3);
    else if (kind === "crash") noise("highpass", 5000, 0.8, 0.4);
  } catch {
    /* silencio si el navegador bloquea audio */
  }
}

function flashEl(el) {
  if (!el) return;
  el.classList.add("lit");
  setTimeout(() => el.classList.remove("lit"), 180);
}

// Transmite a la sala que toqué algo (tecla, traste o tambor).
function emitPlay(playId, sound) {
  if (!firebaseReady || !roomPath) return;
  push(ref(db, `${roomPath}/instrumentPlay`), {
    playId, sound, by: CLIENT_ID, at: Date.now()
  }).catch(() => {});
}

// Reproduce y resalta lo que tocó el OTRO participante.
function applyRemotePlay(ev) {
  if (ev.sound?.drum) playDrum(ev.sound.drum);
  else if (Array.isArray(ev.sound?.chord)) ev.sound.chord.forEach(m => playMidi(m, ev.sound.opts));
  else if (ev.sound?.midi != null) playMidi(ev.sound.midi, ev.sound.opts);

  // Si tengo el mismo instrumento en pantalla, ilumino el punto que tocó.
  if (ev.playId && dom.stageArea) {
    const el = dom.stageArea.querySelector(`[data-play-id="${ev.playId}"]`);
    if (el) flashEl(el);
  }
}

// Toca local + transmite a la sala en un solo paso.
function playAndEmit(playId, sound, el) {
  if (sound.drum) playDrum(sound.drum);
  else if (Array.isArray(sound.chord)) sound.chord.forEach(m => playMidi(m, sound.opts));
  else playMidi(sound.midi, sound.opts);
  flashEl(el);
  emitPlay(playId, sound);
}

/* ===== Render ===== */

function renderAll() {
  renderAula();
  renderStage();
  renderResources();
  renderScalePreview();
  renderResponses();
}

function renderAula() {
  if (appState.activeResource) {
    const resource = appState.activeResource;
    const url = safeUrl(resource.url);
    dom.activeResourceTitle.textContent = resource.title;
    dom.activeResourceDesc.innerHTML =
      escapeHtml(resource.desc || "Sin descripción.") +
      (url ? `<br><a class="resource-open" href="${escapeHtml(url)}" target="_blank" rel="noreferrer">Abrir recurso ↗</a>` : "");
  } else {
    dom.activeResourceTitle.textContent = "Ninguno";
    dom.activeResourceDesc.textContent = "Activa un recurso desde la pestaña Recursos.";
  }

  if (appState.activeExercise) {
    dom.activeExerciseTitle.textContent = appState.activeExercise.title;
    dom.activeExerciseBody.innerHTML = `
      <p>${escapeHtml(appState.activeExercise.instruction)}</p>
      <div class="scale-preview">${(appState.activeExercise.sequence || []).map(note => `<span class="note-pill">${escapeHtml(note)}</span>`).join("")}</div>
    `;
  } else {
    dom.activeExerciseTitle.textContent = "Sin actividad";
    dom.activeExerciseBody.textContent = "Lanza un ejercicio desde la pestaña Ejercicio.";
  }
}

function renderStage() {
  if (!dom.stageArea) return;

  if (stageTimer) {
    clearInterval(stageTimer);
    stageTimer = null;
  }
  clearGameTimers();
  clearAnnotations();
  stopTuner();
  limpiarMusica();

  const stage = appState.stage;
  if (!stage) {
    setFocusMode(false);
    dom.stageArea.classList.add("hidden");
    dom.stageArea.innerHTML = "";
    return;
  }

  setFocusMode(stage.kind === "resource" || stage.kind === "board" || stage.kind === "music");
  dom.stageArea.classList.remove("hidden");
  const isTeacher = appState.role === "docente";
  const closeButton = isTeacher
    ? `<button class="stage-close ghost tiny" data-stage-close>✕ Cerrar</button>`
    : "";

  if (stage.kind === "bigNote") {
    dom.stageArea.innerHTML = `
      ${closeButton}
      <p class="label">Atención a esta nota</p>
      <div class="big-note">${escapeHtml(stage.note)}</div>
    `;
  }

  if (stage.kind === "sequence") {
    dom.stageArea.innerHTML = `
      ${closeButton}
      <p class="label">${escapeHtml(stage.title || "Secuencia")}</p>
      <div class="stage-sequence">
        ${(stage.sequence || []).map(note => `<span class="note-pill big">${escapeHtml(note)}</span>`).join("")}
      </div>
    `;
    const pills = Array.from(dom.stageArea.querySelectorAll(".note-pill"));
    let index = 0;
    const interval = 60000 / (stage.bpm || 80);
    const step = () => {
      pills.forEach((pill, i) => pill.classList.toggle("lit", i === index));
      index = (index + 1) % pills.length;
    };
    step();
    stageTimer = setInterval(step, interval);
  }

  if (stage.kind === "quiz") {
    const answered = answeredQuizIds.has(stage.id);
    dom.stageArea.innerHTML = `
      ${closeButton}
      <p class="label">Juego musical</p>
      <h2 class="stage-question">${escapeHtml(stage.question)}</h2>
      <div class="stage-options">
        ${(stage.options || []).map(note => `
          <button class="quiz-option" data-quiz-answer="${escapeHtml(note)}" ${answered ? "disabled" : ""}>${escapeHtml(note)}</button>
        `).join("")}
      </div>
      <p class="hint stage-hint">${isTeacher ? "Vista previa: el estudiante puede tocar las notas." : "Toca la nota correcta 👇"}</p>
    `;

    dom.stageArea.querySelectorAll("[data-quiz-answer]").forEach(button => {
      button.addEventListener("click", () => {
        const answer = button.dataset.quizAnswer;
        const correct = answer === stage.correct;
        answeredQuizIds.add(stage.id);

        dom.stageArea.querySelectorAll("[data-quiz-answer]").forEach(b => {
          b.disabled = true;
          if (b.dataset.quizAnswer === stage.correct) b.classList.add("correct");
        });
        button.classList.add(correct ? "correct" : "wrong");

        const hint = dom.stageArea.querySelector(".stage-hint");
        if (hint) hint.textContent = correct ? "¡Correcto! 🎉" : `Casi... la respuesta era ${stage.correct}.`;

        sendResponse(`${correct ? "✅" : "❌"} Respondió "${answer}" — ${stage.question}`, { quizId: stage.id });
      });
    });
  }

  if (stage.kind === "pulse") {
    renderPulseStage(stage, isTeacher);
  }

  if (stage.kind === "resource") renderResourceStage(stage, isTeacher, closeButton);
  if (stage.kind === "board") renderBoardStage(stage, isTeacher, closeButton);
  if (stage.kind === "music") renderMusicStage(stage, isTeacher, closeButton);

  if (stage.kind === "instrument") renderInstrumentStage(stage, isTeacher, closeButton);
  if (stage.kind === "tuner") renderTunerStage(stage, closeButton);
  if (stage.kind === "simon") renderSimonStage(stage, isTeacher, closeButton);
  if (stage.kind === "earQuiz") renderEarQuizStage(stage, isTeacher, closeButton);
  if (stage.kind === "match") renderMatchStage(stage, isTeacher, closeButton);
  if (stage.kind === "countdown") renderCountdownStage(stage, closeButton);

  if (stage.kind === "celebrate") {
    const pieces = Array.from({ length: 40 }, () => {
      const left = Math.random() * 100;
      const delay = Math.random() * 1.4;
      const duration = 2.2 + Math.random() * 1.8;
      const emoji = ["🎵", "🎶", "⭐", "🎉", "💜"][Math.floor(Math.random() * 5)];
      return `<span class="confetti" style="left:${left}%;animation-delay:${delay}s;animation-duration:${duration}s">${emoji}</span>`;
    }).join("");

    dom.stageArea.innerHTML = `
      ${closeButton}
      <div class="celebrate-wrap">${pieces}<h2 class="stage-question">¡Muy bien! 🎉</h2></div>
    `;
  }

  const close = dom.stageArea.querySelector("[data-stage-close]");
  if (close) close.addEventListener("click", clearStage);

  // Coordinación recibe exactamente el escenario del estudiante, pero en modo
  // lectura: puede comprobar cada proyección sin responder ni cambiar la clase.
  lockObserverStage();
}

function lockObserverStage() {
  if (!isObserver() || !dom.stageArea) return;
  dom.stageArea.querySelectorAll("button, input, select, textarea").forEach(control => {
    control.disabled = true;
    control.setAttribute("aria-disabled", "true");
  });
}

/* ===== Juego de pulso =====
   El estudiante toca el botón en cada clic del metrónomo. Cada toque se
   compara contra el pulso teórico usando el reloj del servidor y se publica
   en RTDB, así el docente ve en vivo qué tan exacto va. */

const PULSE_GOOD_MS = 70; // tolerancia para considerar el toque "en el pulso"

function classifyTap(deltaMs) {
  if (Math.abs(deltaMs) <= PULSE_GOOD_MS) return "good";
  return deltaMs < 0 ? "early" : "late";
}

function renderPulseStage(stage, isTeacher) {
  const closeButton = isTeacher
    ? `<button class="stage-close ghost tiny" data-stage-close>✕ Cerrar</button>`
    : "";
  const total = stage.taps || 16;

  dom.stageArea.innerHTML = `
    ${closeButton}
    <p class="label">${escapeHtml(stage.title || "Marca el pulso")}</p>
    ${isTeacher
      ? `<p class="hint">El estudiante está tocando al ritmo del metrónomo. Verde = en el pulso, amarillo = adelantado, rosa = atrasado.</p>`
      : `<button class="pulse-btn" data-pulse-tap>TOCA<br>al ritmo</button>`}
    <p class="pulse-feedback" data-pulse-feedback></p>
    <div class="pulse-taps" data-pulse-dots>
      ${Array.from({ length: total }, () => `<span class="pulse-dot"></span>`).join("")}
    </div>
    <p class="hint" data-pulse-summary></p>
  `;

  const dots = Array.from(dom.stageArea.querySelectorAll(".pulse-dot"));
  const feedback = dom.stageArea.querySelector("[data-pulse-feedback]");
  const summary = dom.stageArea.querySelector("[data-pulse-summary]");
  const taps = [];

  const FEEDBACK_TEXT = {
    good: "¡En el pulso! ✅",
    early: "Un poco adelantado ⏪",
    late: "Un poco atrasado ⏩"
  };

  const paintTap = tap => {
    if (taps.length >= total) return;
    taps.push(tap);
    const dot = dots[taps.length - 1];
    if (dot) dot.classList.add(tap.cls);
    feedback.className = `pulse-feedback ${tap.cls}`;
    feedback.textContent = `${FEEDBACK_TEXT[tap.cls]} (${tap.deltaMs > 0 ? "+" : ""}${Math.round(tap.deltaMs)} ms)`;

    if (taps.length === total) {
      const good = taps.filter(t => t.cls === "good").length;
      const avg = Math.round(taps.reduce((sum, t) => sum + t.deltaMs, 0) / taps.length);
      const text = `Resultado: ${good}/${total} en el pulso · desfase promedio ${avg > 0 ? "+" : ""}${avg} ms`;
      summary.textContent = text;
      if (!isTeacher) {
        sendResponse(`🥁 ${text}`, { pulseStageId: stage.id });
      }
    }
  };

  // Ambos lados escuchan los toques publicados para este juego
  if (pulseTapsUnsub) {
    try { pulseTapsUnsub(); } catch {}
  }
  if (firebaseReady && roomPath) {
    pulseTapsUnsub = onChildAdded(ref(db, `${roomPath}/pulseTaps/${stage.id}`), snap => {
      const tap = snap.val();
      if (tap) paintTap(tap);
    });
    unsubscribers.push(pulseTapsUnsub);
  }

  const tapButton = dom.stageArea.querySelector("[data-pulse-tap]");
  if (tapButton) {
    tapButton.addEventListener("pointerdown", () => {
      ensureAudio();
      const offset = beatOffset(serverNow());
      if (!offset) {
        feedback.className = "pulse-feedback late";
        feedback.textContent = "El metrónomo está apagado: pídele al profe que lo encienda.";
        return;
      }
      const tap = { deltaMs: Math.round(offset.deltaMs), cls: classifyTap(offset.deltaMs), at: new Date().toISOString() };
      if (firebaseReady && roomPath) {
        push(ref(db, `${roomPath}/pulseTaps/${stage.id}`), tap).catch(console.warn);
      } else {
        paintTap(tap);
      }
    });
  }
}

/* ===== Instrumentos interactivos y juegos =====
   Todos viven dentro del "escenario": el docente los lanza y el estudiante
   los ve, los escucha y juega. El sonido se sintetiza en el navegador. */

const PITCH_NAMES = ["Do", "Do#", "Re", "Re#", "Mi", "Fa", "Fa#", "Sol", "Sol#", "La", "La#", "Si"];

/* Nota gigante: el select puede traer una nota fija o pedir una al azar.
   Se resuelve en el momento de lanzarla, así cada clic saca una nota nueva
   y sirve para hacer ronda de reconocimiento sin volver a elegir. */
let lastRandomNote = null;

function resolveStageNote(value) {
  if (value !== "random-diatonic" && value !== "random-chromatic") return value;

  const pool = value === "random-chromatic" ? PITCH_NAMES : NOTES;
  // Evita repetir la nota anterior: sale una distinta y el ejercicio no se
  // estanca en la misma nota dos veces seguidas.
  const options = pool.length > 1 ? pool.filter(n => n !== lastRandomNote) : pool;
  lastRandomNote = options[Math.floor(Math.random() * options.length)];
  return lastRandomNote;
}
function noteNameFromMidi(midi) { return PITCH_NAMES[((midi % 12) + 12) % 12]; }

let gameTimers = [];
function gameTimeout(fn, ms) { const id = setTimeout(fn, ms); gameTimers.push(id); return id; }
function clearGameTimers() { gameTimers.forEach(clearTimeout); gameTimers = []; }

function renderInstrumentStage(stage, isTeacher, closeButton) {
  if (stage.instrument === "piano") return renderPiano(stage, closeButton);
  if (stage.instrument === "drums") return renderDrums(stage, closeButton);
  if (stage.instrument === "accButtons") return renderAccordionButtons(stage, closeButton);
  if (stage.instrument === "accKeys") return renderAccordionKeys(stage, closeButton);
  return renderFretboard(stage, closeButton); // guitarra, bajo y violín
}

function renderPiano(stage, closeButton) {
  const whites = [
    { n: "Do", m: 60 }, { n: "Re", m: 62 }, { n: "Mi", m: 64 }, { n: "Fa", m: 65 },
    { n: "Sol", m: 67 }, { n: "La", m: 69 }, { n: "Si", m: 71 }, { n: "Do", m: 72 }
  ];
  const blacks = { 0: 61, 1: 63, 3: 66, 4: 68, 5: 70 };

  dom.stageArea.innerHTML = `
    ${closeButton}
    <p class="label">${escapeHtml(stage.title || "Piano")}</p>
    <p class="hint">Toca las teclas: suenan en este dispositivo. 🎹</p>
    <div class="piano">
      ${whites.map((w, i) => `
        <div class="pkey-wrap">
          <button class="pkey white" data-midi="${w.m}" data-play-id="p${w.m}"><span>${w.n}</span></button>
          ${blacks[i] != null ? `<button class="pkey black" data-midi="${blacks[i]}" data-play-id="p${blacks[i]}"></button>` : ""}
        </div>
      `).join("")}
    </div>
  `;
  dom.stageArea.querySelectorAll(".pkey").forEach(key => {
    key.addEventListener("pointerdown", () => {
      playAndEmit(key.dataset.playId, { midi: Number(key.dataset.midi) }, key);
    });
  });
}

// Instrumentos de cuerda: mismo diapasón, distinta afinación y timbre.
// Las cuerdas van de la más aguda (arriba) a la más grave (abajo), como se
// ven en un diagrama real.
const FRETBOARDS = {
  guitar: {
    label: "Diagrama",
    colLabel: "Traste",
    strings: [
      { name: "Mi", midi: 64 }, { name: "Si", midi: 59 }, { name: "Sol", midi: 55 },
      { name: "Re", midi: 50 }, { name: "La", midi: 45 }, { name: "Mi", midi: 40 }
    ],
    // Timbre cálido y corto, como una cuerda pulsada.
    opts: { type: "triangle", dur: 0.8 }
  },
  bass: {
    label: "Bajo",
    colLabel: "Traste",
    // Afinación estándar de bajo de 4 cuerdas: Sol2 Re2 La1 Mi1.
    strings: [
      { name: "Sol", midi: 43 }, { name: "Re", midi: 38 },
      { name: "La", midi: 33 }, { name: "Mi", midi: 28 }
    ],
    // En este registro tan grave un triángulo casi no se oye en parlantes de
    // portátil o celular: la sierra y algo más de volumen y sustain lo rescatan.
    opts: { type: "sawtooth", dur: 1.4, gain: 0.24 }
  },
  violin: {
    label: "Diagrama",
    colLabel: "Posición",
    strings: [
      { name: "Mi", midi: 76 }, { name: "La", midi: 69 },
      { name: "Re", midi: 62 }, { name: "Sol", midi: 55 }
    ],
    opts: { type: "sawtooth", dur: 1.1 }
  }
};

function renderFretboard(stage, closeButton) {
  const config = FRETBOARDS[stage.instrument] || FRETBOARDS.guitar;
  const { strings, colLabel, opts } = config;
  const cols = 5; // trastes/posiciones 0..4

  dom.stageArea.innerHTML = `
    ${closeButton}
    <p class="label">${escapeHtml(stage.title || config.label)}</p>
    <p class="hint">Cada cuerda al aire (${colLabel.toLowerCase()} 0) y sus notas. Toca cualquier punto para escucharlo.</p>
    <div class="fretboard ${stage.instrument === "violin" ? "violin" : stage.instrument === "bass" ? "bass" : "guitar"}">
      <div class="fret-head"><span></span>${Array.from({ length: cols }, (_, c) => `<span class="fret-num">${c}</span>`).join("")}</div>
      ${strings.map((str, si) => `
        <div class="fret-row">
          <span class="string-name">${str.name}</span>
          ${Array.from({ length: cols }, (_, c) => {
            const midi = str.midi + c;
            return `<button class="fret-cell${c === 0 ? " open" : ""}" data-midi="${midi}" data-play-id="f${si}-${c}">${noteNameFromMidi(midi)}</button>`;
          }).join("")}
        </div>
      `).join("")}
    </div>
  `;
  dom.stageArea.querySelectorAll(".fret-cell").forEach(cell => {
    cell.addEventListener("pointerdown", () => {
      playAndEmit(cell.dataset.playId, { midi: Number(cell.dataset.midi), opts }, cell);
    });
  });
}

/* ===== Afinador cromático =====
   Cada dispositivo analiza SU propio micrófono: el estudiante afina su
   instrumento con el afinador de su celular, no con el del docente (mandar
   el audio por la llamada lo volvería inútil, la compresión de voz destruye
   justo la información de afinación que hace falta).

   Detección por autocorrelación: se busca el desfase con el que la onda se
   parece más a sí misma, y ese desfase es el periodo. Es lento comparado con
   una FFT pero mucho más fiable en notas graves, que es justo donde vive el
   bajo. */

const A4 = 440;
let tunerRAF = null;
let tunerSource = null;

function stopTuner() {
  if (tunerRAF) cancelAnimationFrame(tunerRAF);
  tunerRAF = null;
  try { tunerSource?.disconnect(); } catch {}
  tunerSource = null;
}

// Devuelve la frecuencia dominante en Hz, o null si no hay señal clara.
function detectPitch(buf, sampleRate) {
  const SIZE = buf.length;

  // Volumen: por debajo de este umbral es silencio o ruido de fondo.
  let rms = 0;
  for (let i = 0; i < SIZE; i++) rms += buf[i] * buf[i];
  rms = Math.sqrt(rms / SIZE);
  if (rms < 0.008) return null;

  // Rango útil: de 30 Hz (por debajo del Mi grave del bajo) a 1200 Hz.
  const maxLag = Math.floor(sampleRate / 30);
  const minLag = Math.floor(sampleRate / 1200);

  const corrAt = lag => {
    let corr = 0;
    for (let i = 0; i < SIZE - lag; i++) corr += buf[i] * buf[i + lag];
    return corr / (SIZE - lag);
  };

  let bestLag = -1;
  let bestCorr = 0;
  let lastCorr = 1;

  for (let lag = minLag; lag < maxLag; lag++) {
    const corr = corrAt(lag);

    // Nos quedamos con el primer pico claro, no con el más alto: así no
    // confunde la nota con su octava o su quinta.
    if (corr > 0.9 * rms * rms && corr > lastCorr && corr > bestCorr) {
      bestCorr = corr;
      bestLag = lag;
    } else if (bestLag > 0 && corr < lastCorr) {
      break;
    }
    lastCorr = corr;
  }

  if (bestLag <= 0) return null;

  // El desfase se mide en samples enteros, y en notas graves un solo sample
  // vale casi 10 cents (a 41 Hz el Mi del bajo marcaría desafinado estando
  // perfecto). Ajustamos una parábola entre el pico y sus vecinos para leer
  // el máximo real entre dos samples.
  const prev = corrAt(bestLag - 1);
  const next = corrAt(bestLag + 1);
  const denom = 2 * (2 * bestCorr - prev - next);
  const shift = denom !== 0 ? (next - prev) / denom : 0;

  return sampleRate / (bestLag + shift);
}

function freqToNote(freq) {
  // Semitonos de distancia respecto al La4, con decimales.
  const semis = 12 * Math.log2(freq / A4);
  const nearest = Math.round(semis);
  const midi = 69 + nearest;
  // Un semitono son 100 cents: la parte decimal es qué tan desafinado está.
  const cents = Math.round((semis - nearest) * 100);
  return { name: PITCH_NAMES[((midi % 12) + 12) % 12], octave: Math.floor(midi / 12) - 1, cents };
}

function renderTunerStage(stage, closeButton) {
  dom.stageArea.innerHTML = `
    ${closeButton}
    <p class="label">${escapeHtml(stage.title || "Afinador")}</p>
    <div class="tuner">
      <div class="tuner-note" data-tuner-note>--</div>
      <div class="tuner-meter">
        <div class="tuner-scale"><span>-50</span><span>♭</span><span class="center">0</span><span>♯</span><span>+50</span></div>
        <div class="tuner-track">
          <div class="tuner-zone"></div>
          <div class="tuner-needle" data-tuner-needle></div>
        </div>
      </div>
      <p class="tuner-cents" data-tuner-cents>Toca una nota sostenida</p>
      <p class="hint">Usa el micrófono de ESTE dispositivo. Acércalo al instrumento y toca una sola cuerda.</p>
    </div>
  `;

  const noteEl = dom.stageArea.querySelector("[data-tuner-note]");
  const needleEl = dom.stageArea.querySelector("[data-tuner-needle]");
  const centsEl = dom.stageArea.querySelector("[data-tuner-cents]");

  if (!localStream?.getAudioTracks().length) {
    centsEl.textContent = "Sin micrófono disponible en este dispositivo.";
    return;
  }

  let ctx;
  try {
    ctx = ensureAudio();
  } catch {
    centsEl.textContent = "Este navegador no dejó abrir el audio.";
    return;
  }

  stopTuner();
  const analyser = ctx.createAnalyser();
  // 8192 samples (~170 ms) son unos 7 ciclos de un Mi1 de bajo. Con 4096 el
  // pico de autocorrelación se desviaba y ese Mi marcaba -9 cents estando
  // afinado; con esta ventana el error queda en 3 cents o menos.
  analyser.fftSize = 8192;
  const buf = new Float32Array(analyser.fftSize);
  tunerSource = ctx.createMediaStreamSource(localStream);
  tunerSource.connect(analyser);
  // El analizador NO se conecta a la salida: solo escucha, no devuelve sonido
  // (si no, el instrumento se oiría por los parlantes y se acoplaría).

  let quietFrames = 0;

  const loop = () => {
    analyser.getFloatTimeDomainData(buf);
    const freq = detectPitch(buf, ctx.sampleRate);

    if (freq) {
      quietFrames = 0;
      const { name, octave, cents } = freqToNote(freq);
      noteEl.textContent = `${name}${octave}`;
      noteEl.classList.toggle("in-tune", Math.abs(cents) <= 5);
      needleEl.style.left = `${50 + Math.max(-50, Math.min(50, cents))}%`;
      centsEl.textContent = Math.abs(cents) <= 5
        ? `✅ Afinado · ${Math.round(freq)} Hz`
        : `${cents > 0 ? "Muy alto ♯" : "Muy bajo ♭"} ${Math.abs(cents)} cents · ${Math.round(freq)} Hz`;
    } else if (++quietFrames > 30) {
      // Un poco de inercia: sin esto el número parpadea entre nota y silencio.
      noteEl.textContent = "--";
      noteEl.classList.remove("in-tune");
      centsEl.textContent = "Toca una nota sostenida";
    }

    tunerRAF = requestAnimationFrame(loop);
  };
  loop();
}

function renderDrums(stage, closeButton) {
  const pads = [
    { drum: "crash", label: "Crash", cls: "crash" },
    { drum: "hat", label: "Hi-hat", cls: "hat" },
    { drum: "snare", label: "Redoblante", cls: "snare" },
    { drum: "tom1", label: "Tom 1", cls: "tom" },
    { drum: "tom2", label: "Tom 2", cls: "tom" },
    { drum: "kick", label: "Bombo", cls: "kick" }
  ];
  dom.stageArea.innerHTML = `
    ${closeButton}
    <p class="label">${escapeHtml(stage.title || "Batería")}</p>
    <p class="hint">Toca los tambores y platillos. 🥁</p>
    <div class="drumkit">
      ${pads.map(p => `<button class="drum-pad ${p.cls}" data-drum="${p.drum}" data-play-id="d${p.drum}">${p.label}</button>`).join("")}
    </div>
  `;
  dom.stageArea.querySelectorAll(".drum-pad").forEach(pad => {
    pad.addEventListener("pointerdown", () => {
      playAndEmit(pad.dataset.playId, { drum: pad.dataset.drum }, pad);
    });
  });
}

/* ===== Acordeones =====
   De botones: diatónico de tres hileras Sol-Do-Fa (el del vallenato). Cada
   botón da una nota al abrir el fuelle y otra al cerrarlo, como el real.
   De teclado: teclado vertical para la mano derecha y bajos Stradella
   (bajo + acorde mayor) para la izquierda. */
const SOLFEO = ["Do", "Do#", "Re", "Re#", "Mi", "Fa", "Fa#", "Sol", "Sol#", "La", "La#", "Si"];
const nombreMidi = m => SOLFEO[((m % 12) + 12) % 12];
const ACC_OPTS = { type: "sawtooth", dur: 0.9, gain: 0.12 };

// Hilera diatónica de 10 botones en Do; las demás se transponen.
const HILERA_DO = {
  cerrar: [55, 60, 64, 67, 72, 76, 79, 84, 88, 91],
  abrir:  [59, 62, 65, 69, 71, 74, 77, 81, 83, 86]
};
const HILERAS_ACORDEON = [
  { tono: "Fa", shift: -7 },  // hilera de adentro
  { tono: "Do", shift: 0 },   // hilera del medio
  { tono: "Sol", shift: -5 }  // hilera de afuera
];

let fuelleAbriendo = true;

function renderAccordionButtons(stage, closeButton) {
  const dir = fuelleAbriendo ? "abrir" : "cerrar";
  dom.stageArea.innerHTML = `
    ${closeButton}
    <p class="label">${escapeHtml(stage.title || "Acordeón de botones")}</p>
    <p class="hint">Acordeón Sol-Do-Fa. Cada botón cambia de nota según el fuelle. 🪗</p>
    <div class="fuelle">
      <button class="${fuelleAbriendo ? "primary" : "ghost"} tiny" data-fuelle="abrir">⟵ Abriendo ⟶</button>
      <button class="${fuelleAbriendo ? "ghost" : "primary"} tiny" data-fuelle="cerrar">⟶ Cerrando ⟵</button>
    </div>
    <div class="acc-botones">
      ${HILERAS_ACORDEON.map((h, r) => `
        <div class="acc-hilera">
          <span class="acc-tono">${h.tono}</span>
          ${HILERA_DO[dir].map((m, i) => {
            const midi = m + h.shift;
            return `<button class="acc-boton fila-${r}" data-midi="${midi}" data-play-id="ab${r}-${i}-${dir}">${nombreMidi(midi)}</button>`;
          }).join("")}
        </div>
      `).join("")}
    </div>
  `;
  dom.stageArea.querySelectorAll("[data-fuelle]").forEach(b => b.addEventListener("click", () => {
    fuelleAbriendo = b.dataset.fuelle === "abrir";
    renderAccordionButtons(stage, closeButton);
  }));
  dom.stageArea.querySelectorAll(".acc-boton").forEach(b => b.addEventListener("pointerdown", () => {
    playAndEmit(b.dataset.playId, { midi: Number(b.dataset.midi), opts: ACC_OPTS }, b);
  }));
}

function renderAccordionKeys(stage, closeButton) {
  // Dos octavas, de Fa3 a Mi5; las graves abajo, como se ve al tocarlo.
  const teclas = [];
  for (let m = 53; m <= 76; m++) teclas.push(m);
  const negras = new Set([1, 3, 6, 8, 10]);
  const bajos = ["Fa", "Do", "Sol", "Re", "La"].map(n => {
    const base = 36 + SOLFEO.indexOf(n) + (SOLFEO.indexOf(n) > 7 ? -12 : 0);
    return { n, bajo: base, acorde: [base + 12, base + 16, base + 19] };
  });
  dom.stageArea.innerHTML = `
    ${closeButton}
    <p class="label">${escapeHtml(stage.title || "Acordeón de teclado")}</p>
    <p class="hint">Mano derecha: el teclado. Mano izquierda: bajo y acorde mayor. 🪗</p>
    <div class="acc-teclado-wrap">
      <div class="acc-teclado">
        ${teclas.slice().reverse().map(m => negras.has(m % 12)
          ? `<button class="acc-tecla negra" data-midi="${m}" data-play-id="ak${m}"></button>`
          : `<button class="acc-tecla blanca" data-midi="${m}" data-play-id="ak${m}"><span>${nombreMidi(m)}</span></button>`).join("")}
      </div>
      <div class="acc-bajos">
        ${bajos.map(b => `
          <div class="acc-bajo-fila">
            <button class="acc-boton bajo" data-midi="${b.bajo}" data-play-id="kb${b.n}">${b.n}</button>
            <button class="acc-boton acorde" data-chord="${b.acorde.join(",")}" data-play-id="kc${b.n}">${b.n}M</button>
          </div>
        `).join("")}
      </div>
    </div>
  `;
  dom.stageArea.querySelectorAll(".acc-tecla, .acc-boton.bajo").forEach(t => t.addEventListener("pointerdown", () => {
    playAndEmit(t.dataset.playId, { midi: Number(t.dataset.midi), opts: ACC_OPTS }, t);
  }));
  dom.stageArea.querySelectorAll(".acc-boton.acorde").forEach(t => t.addEventListener("pointerdown", () => {
    playAndEmit(t.dataset.playId, { chord: t.dataset.chord.split(",").map(Number), opts: { ...ACC_OPTS, gain: 0.07 } }, t);
  }));
}

/* ===== Simón dice (memoria de secuencia) ===== */
function renderSimonStage(stage, isTeacher, closeButton) {
  const pads = [
    { note: "Do", midi: 60, cls: "green" },
    { note: "Mi", midi: 64, cls: "red" },
    { note: "Sol", midi: 67, cls: "blue" },
    { note: "Do8", midi: 72, cls: "yellow" }
  ];
  dom.stageArea.innerHTML = `
    ${closeButton}
    <p class="label">${escapeHtml(stage.title || "Simón dice")}</p>
    <p class="hint" data-simon-msg>Memoriza la secuencia y repítela. Cada ronda añade una nota.</p>
    <div class="simon">
      ${pads.map((p, i) => `<button class="simon-pad ${p.cls}" data-simon="${i}">${p.note}</button>`).join("")}
    </div>
    <button class="primary" data-simon-start>▶ Empezar</button>
  `;

  const padEls = Array.from(dom.stageArea.querySelectorAll(".simon-pad"));
  const msg = dom.stageArea.querySelector("[data-simon-msg]");
  const startBtn = dom.stageArea.querySelector("[data-simon-start]");
  let sequence = [];
  let input = [];
  let accepting = false;

  const blink = i => { playMidi(pads[i].midi, { dur: 0.4 }); flashEl(padEls[i]); };

  const playSequence = () => {
    accepting = false;
    sequence.forEach((idx, n) => gameTimeout(() => blink(idx), 600 * (n + 1)));
    gameTimeout(() => { accepting = true; msg.textContent = "¡Tu turno! Repite la secuencia."; }, 600 * (sequence.length + 1));
  };

  const nextRound = () => {
    input = [];
    sequence.push(Math.floor(Math.random() * pads.length));
    msg.textContent = `Ronda ${sequence.length}. Observa...`;
    gameTimeout(playSequence, 500);
  };

  padEls.forEach((pad, i) => {
    pad.addEventListener("pointerdown", () => {
      if (!accepting) return;
      blink(i);
      input.push(i);
      const pos = input.length - 1;
      if (input[pos] !== sequence[pos]) {
        accepting = false;
        msg.textContent = `¡Casi! Llegaste a la ronda ${sequence.length - 1}. Toca Empezar para reintentar.`;
        if (!isTeacher) sendResponse(`🎵 Simón dice: llegó a la ronda ${sequence.length - 1}`, { simon: true });
        sequence = [];
        return;
      }
      if (input.length === sequence.length) {
        accepting = false;
        msg.textContent = "¡Bien! Siguiente ronda...";
        gameTimeout(nextRound, 900);
      }
    });
  });

  startBtn.addEventListener("click", () => {
    clearGameTimers();
    sequence = [];
    nextRound();
  });
}

/* ===== Adivina la nota (entrenamiento auditivo) ===== */
function renderEarQuizStage(stage, isTeacher, closeButton) {
  const answered = answeredQuizIds.has(stage.id);
  dom.stageArea.innerHTML = `
    ${closeButton}
    <p class="label">Adivina la nota 👂</p>
    <h2 class="stage-question">¿Qué nota suena?</h2>
    <button class="primary" data-ear-play>🔊 Escuchar</button>
    <div class="stage-options">
      ${(stage.options || []).map(n => `<button class="quiz-option" data-ear-answer="${escapeHtml(n)}" ${answered ? "disabled" : ""}>${escapeHtml(n)}</button>`).join("")}
    </div>
    <p class="hint stage-hint">${isTeacher ? `Vista previa · la nota correcta es ${escapeHtml(stage.note)}.` : "Escucha y elige la nota correcta."}</p>
  `;

  dom.stageArea.querySelector("[data-ear-play]").addEventListener("click", () => playNote(stage.note, { dur: 1 }));

  dom.stageArea.querySelectorAll("[data-ear-answer]").forEach(btn => {
    btn.addEventListener("click", () => {
      const answer = btn.dataset.earAnswer;
      const correct = answer === stage.note;
      answeredQuizIds.add(stage.id);
      dom.stageArea.querySelectorAll("[data-ear-answer]").forEach(b => {
        b.disabled = true;
        if (b.dataset.earAnswer === stage.note) b.classList.add("correct");
      });
      btn.classList.add(correct ? "correct" : "wrong");
      const hint = dom.stageArea.querySelector(".stage-hint");
      if (hint) hint.textContent = correct ? "¡Correcto! 🎉" : `Era ${stage.note}.`;
      playNote(stage.note, { dur: 0.8 });
      if (!isTeacher) sendResponse(`${correct ? "✅" : "❌"} Adivina la nota: respondió "${answer}" (era ${stage.note})`, { earId: stage.id });
    });
  });
}

/* ===== Pares musicales (memoria de sonidos) ===== */
function renderMatchStage(stage, isTeacher, closeButton) {
  const base = ["Do", "Re", "Mi", "Sol"];
  if (!stage.deck) {
    stage.deck = [...base, ...base]
      .map(note => ({ note, key: cryptoId() }))
      .sort(() => Math.random() - 0.5);
  }
  dom.stageArea.innerHTML = `
    ${closeButton}
    <p class="label">${escapeHtml(stage.title || "Pares musicales")}</p>
    <p class="hint" data-match-msg>Encuentra las parejas de notas que suenan igual.</p>
    <div class="match-grid">
      ${stage.deck.map((card, i) => `<button class="match-card" data-match="${i}" data-note="${card.note}"><span class="match-face">?</span></button>`).join("")}
    </div>
  `;

  const cards = Array.from(dom.stageArea.querySelectorAll(".match-card"));
  const msg = dom.stageArea.querySelector("[data-match-msg]");
  let first = null;
  let lock = false;
  let matched = 0;

  cards.forEach(card => {
    card.addEventListener("click", () => {
      if (lock || card.classList.contains("revealed") || card.classList.contains("done")) return;
      card.classList.add("revealed");
      card.querySelector(".match-face").textContent = card.dataset.note;
      playNote(card.dataset.note, { dur: 0.6 });

      if (!first) { first = card; return; }

      if (first.dataset.note === card.dataset.note && first !== card) {
        first.classList.add("done"); card.classList.add("done");
        matched += 2; first = null;
        if (matched === cards.length) {
          msg.textContent = "¡Todas las parejas! 🎉";
          if (!isTeacher) sendResponse("🃏 Pares musicales: ¡completó el juego!", { matchId: stage.id });
        }
      } else {
        lock = true;
        const a = first, b = card; first = null;
        gameTimeout(() => {
          [a, b].forEach(c => { c.classList.remove("revealed"); c.querySelector(".match-face").textContent = "?"; });
          lock = false;
        }, 800);
      }
    });
  });
}

/* ===== Cuenta regresiva (capta la atención antes de empezar) ===== */
function renderCountdownStage(stage, closeButton) {
  let n = stage.from || 3;
  dom.stageArea.innerHTML = `${closeButton}<div class="countdown" data-count>${n}</div>`;
  const el = dom.stageArea.querySelector("[data-count]");
  playMidi(72, { dur: 0.25 });
  stageTimer = setInterval(() => {
    n--;
    if (n > 0) {
      el.textContent = n;
      el.classList.remove("go");
      void el.offsetWidth; // reinicia la animación
      el.classList.add("pop");
      playMidi(72, { dur: 0.25 });
    } else {
      el.textContent = "¡Ya! 🎉";
      el.classList.add("go");
      playMidi(84, { dur: 0.6 });
      clearInterval(stageTimer);
      stageTimer = null;
    }
  }, 1000);
}

function renderResources() {
  if (!appState.resources.length) {
    dom.resourceList.innerHTML = `<div class="log-list empty">No hay recursos todavía.</div>`;
    return;
  }

  dom.resourceList.innerHTML = appState.resources.map(resource => {
    const url = safeUrl((String(resource.desc || "").match(/https?:\/\/[^\s]+/) || [])[0]);
    return `
    <article class="resource-card">
      <h3>${escapeHtml(resource.title)}</h3>
      <p>${linkify(escapeHtml(resource.desc || "Sin descripción."))}</p>
      <div class="actions wrap">
        <button class="primary tiny" data-activate-resource="${resource.id}">Activar</button>
        ${url ? `<button class="secondary tiny" data-project-resource="${resource.id}">▶ Proyectar</button>` : ""}
        ${url ? `<button class="ghost tiny" data-project-beside="${resource.id}" title="Lo abre junto al material que ya está proyectado">⊞ Al lado</button>` : ""}
        <button class="ghost tiny" data-delete-resource="${resource.id}">Eliminar</button>
      </div>
    </article>
  `;
  }).join("");

  dom.resourceList.querySelectorAll("[data-project-beside]").forEach(button => {
    button.addEventListener("click", () => {
      const resource = appState.resources.find(item => item.id === button.dataset.projectBeside);
      // El enlace vive dentro de la descripción, no en un campo propio: se
      // extrae igual que en "Proyectar" para no divergir de aquel.
      const url = (String(resource?.desc || "").match(/https?:\/\/[^\s]+/) || [])[0];
      if (!resource || !url) return;
      projectResource(resource.title, url, { alLado: true });
    });
  });

  dom.resourceList.querySelectorAll("[data-project-resource]").forEach(button => {
    button.addEventListener("click", () => {
      const resource = appState.resources.find(item => item.id === button.dataset.projectResource);
      const url = (String(resource?.desc || "").match(/https?:\/\/[^\s]+/) || [])[0];
      if (!resource || !url) return;
      projectResource(resource.title, url);
    });
  });

  dom.resourceList.querySelectorAll("[data-activate-resource]").forEach(button => {
    button.addEventListener("click", () => {
      const resource = appState.resources.find(item => item.id === button.dataset.activateResource);
      if (!resource) return;
      appState.activeResource = resource;
      saveLocal();
      renderAula();
      syncPatch({ activeResource: resource });
      toast("Recurso activado.");
    });
  });

  dom.resourceList.querySelectorAll("[data-delete-resource]").forEach(button => {
    button.addEventListener("click", () => {
      appState.resources = appState.resources.filter(item => item.id !== button.dataset.deleteResource);
      if (appState.activeResource?.id === button.dataset.deleteResource) {
        appState.activeResource = null;
      }
      saveLocal();
      renderResources();
      renderAula();
      syncPatch({ resources: appState.resources, activeResource: appState.activeResource });
    });
  });
}

/* ===== Biblioteca Musicala =====
   Lee los recursos publicados de la biblioteca central (Firestore, solo
   lectura) para que el docente los busque, los proyecte en el escenario o
   se los envíe al estudiante como recurso activo. */

async function initBiblioteca({ force = false } = {}) {
  if (biblioLoading) return;
  biblioLoading = true;
  dom.biblioStatus.textContent = force
    ? "Actualizando la biblioteca..."
    : "Abriendo la biblioteca...";

  try {
    const { items, fromCache, at } = await loadBiblioteca({ force });
    biblioItems = items;
    biblioLoaded = true;
    biblioVisible = 30;
    buildBiblioFilters();
    renderBiblioteca();
    const when = formatDate(new Date(at).toISOString());
    dom.biblioStatus.textContent = `${items.length} recursos disponibles · ${fromCache ? "guardados el" : "actualizados el"} ${when}`;
  } catch (error) {
    console.error("No se pudo cargar la biblioteca", error);
    dom.biblioStatus.textContent = "No se pudo cargar la biblioteca. Revisa tu conexión y toca «Actualizar».";
  } finally {
    biblioLoading = false;
  }
}

// Llena los selectores de filtro con los valores que realmente existen.
function buildBiblioFilters() {
  const fill = (select, values, emptyLabel) => {
    const current = select.value;
    const options = [...new Set(values.filter(Boolean))].sort((a, b) => a.localeCompare(b, "es"));
    select.innerHTML = `<option value="">${emptyLabel}</option>` +
      options.map(value => `<option value="${escapeHtml(value)}">${escapeHtml(value)}</option>`).join("");
    if (options.includes(current)) select.value = current;
  };

  fill(dom.biblioArea, biblioItems.map(item => item.especialidad || item.area), "Todas las áreas");
  fill(dom.biblioCategoria, biblioItems.map(item => item.categoria), "Todas las categorías");
  fill(dom.biblioNivel, biblioItems.map(item => item.nivel), "Todos los niveles");
}

function normalizeText(value) {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase();
}

function filterBiblioteca() {
  const text = normalizeText(dom.biblioSearch.value.trim());
  const area = dom.biblioArea.value;
  const categoria = dom.biblioCategoria.value;
  const nivel = dom.biblioNivel.value;

  return biblioItems.filter(item => {
    if (area && (item.especialidad || item.area) !== area) return false;
    if (categoria && item.categoria !== categoria) return false;
    if (nivel && item.nivel !== nivel) return false;
    if (!text) return true;
    const haystack = normalizeText(
      [item.titulo, item.descripcion, item.tema, item.area, item.especialidad, ...(item.etiquetas || [])].join(" ")
    );
    return text.split(/\s+/).every(word => haystack.includes(word));
  });
}

function renderBiblioteca() {
  if (!biblioLoaded) return;

  const matches = filterBiblioteca();
  const shown = matches.slice(0, biblioVisible);

  if (!matches.length) {
    dom.biblioList.innerHTML = `<div class="log-list empty">Nada por aquí. Prueba con otra palabra o quita filtros.</div>`;
  } else {
    dom.biblioList.innerHTML = shown.map(item => {
      const chips = [item.especialidad || item.area, item.categoria || item.tema, item.nivel]
        .filter(Boolean)
        .map(chip => `<span class="biblio-chip">${escapeHtml(chip)}</span>`)
        .join("");

      const links = item.enlaces
        .map((enlace, index) => ({ enlace, index }))
        .filter(({ enlace }) => safeUrl(enlace.url))
        .map(({ enlace, index }) => `
          <div class="biblio-link">
            <span class="biblio-link-name" title="${escapeHtml(enlace.url)}">${escapeHtml(enlace.titulo || linkHost(enlace.url))}</span>
            <button class="primary tiny" data-biblio-project="${escapeHtml(item.id)}" data-link-index="${index}" title="Se abre en grande para los dos al mismo tiempo">📺 Ver juntos</button>
            <button class="ghost tiny" data-biblio-beside="${escapeHtml(item.id)}" data-link-index="${index}" title="Lo abre junto al material que ya está proyectado">⊞ Al lado</button>
          </div>
        `).join("");

      return `
        <article class="resource-card biblio-card">
          <h3>${escapeHtml(item.titulo)}</h3>
          ${chips ? `<p class="biblio-meta">${chips}</p>` : ""}
          ${item.descripcion ? `<p>${escapeHtml(shorten(item.descripcion, 180))}</p>` : ""}
          ${links}
        </article>
      `;
    }).join("");
  }

  dom.biblioMore.classList.toggle("hidden", matches.length <= biblioVisible);
  if (biblioLoaded && biblioItems.length) {
    dom.biblioStatus.textContent = `${matches.length} de ${biblioItems.length} recursos`;
  }

  dom.biblioList.querySelectorAll("[data-biblio-beside]").forEach(button => {
    button.addEventListener("click", () => {
      const item = biblioItems.find(x => String(x.id) === button.dataset.biblioBeside);
      const enlace = item?.enlaces?.[Number(button.dataset.linkIndex) || 0];
      if (item && enlace) projectResource(item.titulo, enlace.url, { alLado: true });
    });
  });

  dom.biblioList.querySelectorAll("[data-biblio-project]").forEach(button => {
    button.addEventListener("click", () => {
      const item = biblioItems.find(i => i.id === button.dataset.biblioProject);
      const enlace = item?.enlaces[Number(button.dataset.linkIndex)];
      if (!item || !enlace) return;
      projectResource(item.titulo, enlace.url);
    });
  });

}

// Lanza un recurso al escenario de ambos participantes.
function projectResource(title, url, { alLado = false } = {}) {
  const clean = safeUrl(url);
  if (!clean) {
    toast("Ese enlace no se puede proyectar.");
    return;
  }

  const material = { title, url: clean, embed: buildResourceEmbed(clean) };

  // "Al lado" solo tiene sentido si ya hay un recurso proyectado; si no, se
  // comporta como proyectar normal en vez de no hacer nada.
  const actual = appState.stage;
  if (alLado && actual?.kind === "resource") {
    launchStage({
      kind: "resource",
      // Se conserva el id para no perder los trazos ya dibujados encima.
      id: actual.id,
      title: actual.title,
      url: actual.url,
      embed: actual.embed,
      extra: material
    });
    toast("Los dos materiales quedan lado a lado.");
    return;
  }

  launchStage({ kind: "resource", ...material });
  toast("Recurso proyectado en el escenario de ambos.");
}

function shorten(value, max) {
  const text = String(value ?? "").trim();
  return text.length > max ? text.slice(0, max - 1).trimEnd() + "…" : text;
}

function linkHost(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "enlace";
  }
}

// Solo URLs http(s) reales: evita javascript: y similares en atributos.
function safeUrl(value) {
  try {
    const url = new URL(String(value ?? ""));
    return ["http:", "https:"].includes(url.protocol) ? url.toString() : null;
  } catch {
    return null;
  }
}

// Decide cómo incrustar un enlace en el escenario.
function buildResourceEmbed(url) {
  let match = url.match(/(?:youtube\.com\/(?:watch\?[^#]*v=|shorts\/|embed\/)|youtu\.be\/)([\w-]{6,20})/);
  if (match) return { type: "youtube", src: `https://www.youtube.com/embed/${match[1]}?rel=0` };

  match = url.match(/drive\.google\.com\/file\/d\/([\w-]+)/);
  if (match) return { type: "iframe", src: `https://drive.google.com/file/d/${match[1]}/preview` };

  match = url.match(/docs\.google\.com\/(document|presentation|spreadsheets)\/d\/([\w-]+)/);
  if (match) return { type: "iframe", src: `https://docs.google.com/${match[1]}/d/${match[2]}/preview` };

  match = url.match(/vimeo\.com\/(?:video\/)?(\d+)/);
  if (match) return { type: "iframe", src: `https://player.vimeo.com/video/${match[1]}` };

  match = url.match(/canva\.com\/design\/([\w-]+)/);
  if (match) return { type: "iframe", src: `https://www.canva.com/design/${match[1]}/view?embed` };

  if (/\.(png|jpe?g|gif|webp|svg)(\?|$)/i.test(url)) return { type: "image", src: url };

  // PDF: lo dibujamos nosotros con PDF.js para poder pasar de página a la vez
  // en las dos pantallas. "visor" es el plan B: si el archivo no se deja
  // descargar desde el navegador (CORS), se cae al visor de Google, que
  // incrusta bien pero va por su cuenta en cada lado.
  if (/\.pdf(\?|$)/i.test(url)) {
    return {
      type: "pdf",
      src: url,
      visor: `https://docs.google.com/viewer?embedded=true&url=${encodeURIComponent(url)}`
    };
  }

  // Resto de páginas: se intenta incrustar; si el sitio lo bloquea, queda
  // el botón de abrir en pestaña nueva.
  return { type: "iframe", src: url };
}

function renderResourceStage(stage, isTeacher, closeButton) {
  const focusToggle = `<button class="stage-focus-toggle secondary tiny" data-focus-toggle>${focusCollapsed ? "⛶ Pantalla completa" : "⤢ Ver cámaras"}</button>`;
  const dobles = !!stage.extra;

  const paneles = [
    { material: stage, canal: dobles ? `${stage.id}-a` : stage.id, lado: "a" },
    ...(dobles ? [{ material: stage.extra, canal: `${stage.id}-b`, lado: "b" }] : [])
  ];

  dom.stageArea.innerHTML = `
    ${closeButton}
    ${focusToggle}
    <p class="label">${dobles ? "Dos materiales" : "Recurso de la biblioteca"}</p>
    <div class="stage-split${dobles ? " dos" : ""}">
      ${paneles.map(p => panelDeRecurso(p, isTeacher, dobles)).join("")}
    </div>
  `;

  const focusBtn = dom.stageArea.querySelector("[data-focus-toggle]");
  focusBtn?.addEventListener("click", () => {
    focusCollapsed = !focusCollapsed;
    applyFocus();
    focusBtn.textContent = focusCollapsed ? "⛶ Pantalla completa" : "⤢ Ver cámaras";
  });

  // Cerrar un panel deja el otro solo, ocupando todo el ancho.
  dom.stageArea.querySelectorAll("[data-close-pane]").forEach(btn => {
    btn.addEventListener("click", () => {
      const queda = btn.dataset.closePane === "a" ? stage.extra : stage;
      launchStage({
        kind: "resource",
        title: queda.title,
        url: queda.url,
        embed: queda.embed
      });
    });
  });

  // Cada panel monta su propio lienzo y su propio canal de trazos.
  paneles.forEach(p => {
    const raiz = dom.stageArea.querySelector(`[data-pane="${p.lado}"]`);
    if (raiz && raiz.querySelector("[data-annot-media]")) {
      setupResourceAnnotations(stage, isTeacher, { raiz, annotId: p.canal });
    }
    if (raiz && raiz.querySelector("[data-pdf]")) {
      setupPdfSync(stage, isTeacher, { raiz, canal: p.canal });
    }
    if (raiz && raiz.querySelector("[data-guia-aviso]")) {
      setupGuia(isTeacher, { raiz, canal: p.canal });
    }
  });
}


function setupGuia(isTeacher, { raiz, canal }) {
  if (!firebaseReady || !roomPath) return;
  const guiaRef = ref(db, `${roomPath}/annot/${canal}/guia`);

  if (isTeacher) {
    const n = raiz.querySelector("[data-guia-n]");
    raiz.querySelectorAll("[data-guia-accion]").forEach(btn => {
      btn.addEventListener("click", () => {
        const accion = btn.dataset.guiaAccion;
        const pagina = Math.round(Number(n?.value) || 0);
        if (accion === "pagina" && pagina < 1) {
          toast("Escribe el número de página y toca Ir.");
          n?.focus();
          return;
        }
        set(guiaRef, { accion, n: pagina || null, at: Date.now(), by: CLIENT_ID }).catch(() => {});
        toast(accion === "pagina" ? `Le mostramos: 📄 ve a la página ${pagina}.`
          : accion === "bajar" ? "Le mostramos: ⬇ baja." : "Le mostramos: ⬆ sube.");
      });
    });
    n?.addEventListener("keydown", e => {
      if (e.key === "Enter") raiz.querySelector('[data-guia-accion="pagina"]')?.click();
    });
    return;
  }

  const aviso = raiz.querySelector("[data-guia-aviso]");
  let primera = true; // lo que ya estaba guardado de antes no se muestra
  let ocultar = null;
  annotUnsubs.push(onValue(guiaRef, snap => {
    const g = snap.val();
    if (primera) { primera = false; return; }
    if (!g || g.by === CLIENT_ID) return;
    aviso.textContent = g.accion === "pagina" ? `📄 Ve a la página ${g.n}`
      : g.accion === "bajar" ? "⬇ Tu profe bajó: baja tú también"
      : "⬆ Tu profe subió: sube tú también";
    aviso.dataset.dir = g.accion;
    aviso.classList.remove("hidden");
    // Reinicia la animación aunque llegue la misma instrucción dos veces.
    aviso.classList.remove("anima");
    void aviso.offsetWidth;
    aviso.classList.add("anima");
    clearTimeout(ocultar);
    ocultar = setTimeout(() => aviso.classList.add("hidden"), 6000);
  }));
  annotUnsubs.push(() => clearTimeout(ocultar));
}

/* Aviso honesto de qué ve el estudiante, según el tipo de material.
   No todos se comportan igual y un aviso genérico sería falso la mitad de
   las veces: una imagen sí se ve igual en ambos; un video lo controla cada
   quien; una web o un PDF van cada uno por su lado porque el navegador no
   deja leer ni mover el interior de una página de otro dominio. */
function notaDeSincronia(embed) {
  const tipo = embed?.type;

  if (tipo === "image") {
    return { clase: "ok", texto: "La imagen se ve completa en ambas pantallas: aquí sí están viendo lo mismo. Si haces zoom en tu navegador, eso solo lo ves tú." };
  }

  if (tipo === "youtube" || tipo === "vimeo") {
    return { clase: "aviso", texto: "Cada quien controla su reproducción: si adelantas o pausas, al estudiante no le pasa lo mismo. Acuerden en voz alta el minuto, o comparte pantalla 🖥️ para que vean lo mismo." };
  }

  if (tipo === "pdf") {
    return { clase: "ok", texto: "Van en la misma página: cuando pasas de página, al estudiante le pasa sola. Lo que dibujes o señales también lo ve al instante." };
  }

  if (!tipo) return null;

  // PDF, documentos y páginas web: todo lo que va dentro de un iframe ajeno.
  return { clase: "aviso", texto: "Lo que ves aquí es TU vista: si bajas o cambias de página, el estudiante sigue donde estaba (este sitio no deja moverlo desde aquí). Usa ⬆ Sube / ⬇ Baja / Página y le aparece una flecha grande encima del recurso. Para que vea exactamente lo tuyo, comparte pantalla 🖥️." };
}

// Un material dentro del escenario: su visor, sus herramientas y su enlace.
function panelDeRecurso({ material, lado }, isTeacher, dobles) {
  const url = safeUrl(material.url);
  const embed = material.embed;
  let media = "";

  if (embed?.type === "pdf" && safeUrl(embed.src)) {
    media = `
      <div class="stage-embed stage-pdf" data-pdf
           data-pdf-src="${escapeHtml(embed.src)}"
           data-pdf-visor="${escapeHtml(embed.visor || "")}">
        <canvas data-pdf-canvas></canvas>
        <p class="pdf-estado" data-pdf-estado>Abriendo el PDF…</p>
      </div>
    `;
  } else if (embed?.type === "image" && safeUrl(embed.src)) {
    media = `<img class="stage-img" src="${escapeHtml(embed.src)}" alt="${escapeHtml(material.title || "Recurso")}" />`;
  } else if (embed?.src && safeUrl(embed.src)) {
    media = `
      <div class="stage-embed">
        <iframe src="${escapeHtml(embed.src)}" allow="autoplay; encrypted-media; fullscreen" allowfullscreen loading="lazy" referrerpolicy="no-referrer"></iframe>
      </div>
    `;
  }

  const soundNote = embed?.type === "youtube" ? " · El video suena en cada dispositivo por separado." : "";
  const genericEmbed = embed?.type === "iframe" && embed.src === url;
  const blockNote = genericEmbed
    ? `<p class="stage-hint">¿Se ve en blanco? Este sitio no permite mostrarse aquí. Ábranlo los dos con el botón de abajo. 👇</p>`
    : "";

  const tools = isTeacher && media ? `
    <div class="annot-tools" data-annot-tools>
      <button class="secondary tiny" data-tool="pointer" title="El estudiante ve tu dedo moverse sobre el recurso">👆 Señalar</button>
      <button class="secondary tiny" data-tool="draw" title="Dibuja encima y el estudiante lo ve en vivo">✏️ Dibujar</button>
      <button class="secondary tiny" data-tool="texto" title="Escribe una nota encima del material">🔤 Texto</button>
      <button class="ghost tiny" data-annot-clear>🧽 Limpiar</button>
    </div>
  ` : "";

  const esPdf = embed?.type === "pdf" && safeUrl(embed.src);
  const pdfNav = esPdf && isTeacher ? `
    <div class="pdf-nav" data-pdf-nav hidden>
      <button class="secondary tiny" data-pdf-prev>◀ Anterior</button>
      <span class="pdf-pagina" data-pdf-pagina>—</span>
      <button class="secondary tiny" data-pdf-next>Siguiente ▶</button>
    </div>
  ` : "";
  const pdfNotaAlumno = esPdf && !isTeacher
    ? `<p class="sync-note ok" data-pdf-nota-alumno hidden>Vas en la misma página que tu profe: la pasa y aquí pasa sola.</p>`
    : "";

  const guiable = embed?.type === "iframe" || esPdf;
  const guia = isTeacher && media && guiable ? `
    <div class="guia-tools" data-guia ${esPdf ? "hidden" : ""}>
      <span class="guia-label">Guiar al estudiante:</span>
      <button type="button" class="secondary tiny" data-guia-accion="subir" title="Le aparece una flecha grande: sube">⬆ Sube</button>
      <button type="button" class="secondary tiny" data-guia-accion="bajar" title="Le aparece una flecha grande: baja">⬇ Baja</button>
      <label class="guia-pagina">Página <input type="number" min="1" max="999" inputmode="numeric" data-guia-n /></label>
      <button type="button" class="secondary tiny" data-guia-accion="pagina" title="Le aparece en grande a qué página ir">Ir</button>
    </div>
  ` : "";

  const sync = isTeacher && media ? notaDeSincronia(embed) : null;
  const notaSync = sync ? `<p class="sync-note ${sync.clase}">${escapeHtml(sync.texto)}</p>` : "";

  const cerrar = isTeacher && dobles
    ? `<button class="ghost tiny pane-close" data-close-pane="${lado}" title="Dejar solo el otro material">✕</button>`
    : "";

  return `
    <section class="stage-pane" data-pane="${lado}">
      <header class="pane-head">
        <h3 class="stage-resource-title">${escapeHtml(material.title || "Recurso")}</h3>
        ${cerrar}
      </header>
      ${media ? `
        <div class="stage-media" data-annot-media>
          ${media}
          <canvas class="annot-canvas" data-annot-canvas></canvas>
          <div class="annot-pointer hidden" data-annot-pointer>👆</div>
          <div class="guia-aviso hidden" data-guia-aviso aria-live="polite"></div>
        </div>
      ` : ""}
      ${pdfNav}
      ${tools}
      ${guia}
      ${notaSync}
      ${pdfNotaAlumno}
      ${blockNote}
      ${url ? `<p class="stage-hint"><a class="stage-link" href="${escapeHtml(url)}" target="_blank" rel="noreferrer">Abrir en pestaña nueva ↗</a>${soundNote}</p>` : ""}
      ${!media && !url ? `<p class="stage-hint">Este recurso no tiene enlace para mostrar.</p>` : ""}
    </section>
  `;
}




/* ===== "¿Qué puedo hacer?" =====
   Los docentes no exploran menús: usan lo que ya conocen. Este recordatorio
   está escrito por lo que la profe QUIERE lograr ("quiero poner música"), no
   por el nombre de la función, que es lo que nadie busca. Aparece una vez al
   día al entrar y queda un botón para reabrirlo. */

const TIPS = [
  {
    icono: "🎵",
    quiero: "Poner una canción para la clase",
    como: "Escenario → 🎵 Música. Pega el enlace de YouTube y suena en los dos dispositivos a la vez, sincronizada.",
    porque: "No tienes que compartir pantalla ni poner el celular al lado del micrófono."
  },
  {
    icono: "🎚️",
    quiero: "Bajarle la velocidad o cambiar el tono a una canción",
    como: "Escenario → Herramientas de siempre → 🎚️ Tono y velocidad.",
    porque: "Es Tono Musicala, ya integrado: no hay que buscarlo en la biblioteca."
  },
  {
    icono: "🖍️",
    quiero: "Explicar algo dibujando",
    como: "Escenario → 🖍️ Pizarrón. Cinco colores, y 🔤 Texto para escribir cuadros de texto.",
    porque: "El estudiante también puede dibujar, y ves lo suyo al instante."
  },
  {
    icono: "⊞",
    quiero: "Mostrar dos materiales al tiempo",
    como: "Proyecta el primero y en el segundo usa ⊞ Al lado.",
    porque: "Sirve para comparar una partitura con un diagrama, por ejemplo."
  },
  {
    icono: "👆",
    quiero: "Señalar algo dentro del material",
    como: "Con el material proyectado: 👆 Señalar mueve un dedo que el estudiante ve, y ✏️ Dibujar raya encima.",
    porque: "En los PDF van en la misma página: la pasas tú y al estudiante le pasa sola. Lo que señalas o dibujas también lo ve al instante."
  },
  {
    icono: "🎼",
    quiero: "Que se oiga bien mi instrumento",
    como: "Botón 🎤 Modo voz / 🎼 Instrumento en la barra de abajo, y sube 🎚️ Volumen de tu instrumento.",
    porque: "Modo instrumento manda el audio sin filtros. Necesita audífonos: sin ellos todos se oyen doble."
  },
  {
    icono: "🎯",
    quiero: "Saber si el estudiante va a tiempo",
    como: "Enciende el metrónomo y pídele que active 🎯 Medir mi precisión en su pantalla.",
    porque: "Por la latencia tú lo oyes tarde aunque vaya perfecto. El medidor te da el dato real."
  },
  {
    icono: "🎸",
    quiero: "Mostrar notas en un instrumento",
    como: "Escenario → Piano, Guitarra, Bajo, Violín o Batería. Suenan al tocarlos, en ambas pantallas.",
    porque: "También hay 🎯 Afinador, que usa el micrófono de cada quien."
  },
  {
    icono: "🚑",
    quiero: "Arreglar la clase cuando algo falla",
    como: "↻ Reconectar si alguien no se ve; 🚑 Rescate si todo se traba.",
    porque: "Rescate reinicia sin perder la sala ni tener que volver a entrar."
  }
];

const TIPS_KEY = "musiaula_tips_visto";
const TIPS_MUDO = "musiaula_tips_mudo";

function renderTips() {
  if (!dom.tipsList) return;
  dom.tipsList.innerHTML = TIPS.map(t => `
    <article class="tip">
      <span class="tip-icono">${t.icono}</span>
      <div>
        <h3>${escapeHtml(t.quiero)}</h3>
        <p class="tip-como">${escapeHtml(t.como)}</p>
        <p class="tip-porque">${escapeHtml(t.porque)}</p>
      </div>
    </article>
  `).join("");
}

function abrirTips() {
  renderTips();
  dom.tipsPanel?.classList.remove("hidden");
  dom.tipsPanel?.setAttribute("aria-hidden", "false");
}

function cerrarTips() {
  dom.tipsPanel?.classList.add("hidden");
  dom.tipsPanel?.setAttribute("aria-hidden", "true");
  if (dom.tipsMute?.checked) localStorage.setItem(TIPS_MUDO, "1");
  localStorage.setItem(TIPS_KEY, new Date().toISOString().slice(0, 10));
}

/* Se muestra una vez al día: al entrar todos los días recuerda lo que hay,
   sin volverse un estorbo dentro de la misma jornada. */
function quizasMostrarTips() {
  if (appState.role !== "docente") return;
  if (localStorage.getItem(TIPS_MUDO) === "1") return;
  if (localStorage.getItem(TIPS_KEY) === new Date().toISOString().slice(0, 10)) return;
  setTimeout(abrirTips, 1200); // deja que la clase cargue primero
}

/* ===== Herramientas fijas =====
   Recursos que se usan en casi todas las clases y que no tiene sentido
   buscar cada vez en una biblioteca de 878 elementos. Agregar otra es
   añadir una línea aquí. */
const HERRAMIENTAS_FIJAS = [
  {
    id: "tono",
    etiqueta: "🎚️ Tono y velocidad",
    titulo: "Tono Musicala (cambiar velocidad y tono)",
    url: "https://tono-musicala.musicala.chatgpt.site/"
  }
];

function renderHerramientasFijas() {
  if (!dom.fixedTools) return;
  dom.fixedTools.innerHTML = HERRAMIENTAS_FIJAS.map(h => `
    <button class="secondary tiny" data-fixed="${escapeHtml(h.id)}" title="${escapeHtml(h.titulo)}">${escapeHtml(h.etiqueta)}</button>
    <button class="ghost tiny" data-fixed-beside="${escapeHtml(h.id)}" title="Abrirla junto al material que ya está proyectado">⊞</button>
  `).join("");

  dom.fixedTools.querySelectorAll("[data-fixed]").forEach(btn => {
    btn.addEventListener("click", () => {
      const h = HERRAMIENTAS_FIJAS.find(x => x.id === btn.dataset.fixed);
      if (h) projectResource(h.titulo, h.url);
    });
  });

  dom.fixedTools.querySelectorAll("[data-fixed-beside]").forEach(btn => {
    btn.addEventListener("click", () => {
      const h = HERRAMIENTAS_FIJAS.find(x => x.id === btn.dataset.fixedBeside);
      if (h) projectResource(h.titulo, h.url, { alLado: true });
    });
  });
}

/* ===== Reproductor de música sincronizado =====
   Cada dispositivo reproduce la canción por su cuenta; por la base de datos
   solo viaja la posición. Así suena con calidad completa en ambos lados, no
   gasta internet extra y no hay que compartir pantalla ni poner el celular
   junto al micrófono. */

let ytPlayer = null;
let ytUnsub = null;
let ytDriftTimer = null;
let ytEstado = null;      // { videoId, playing, pos, startedAt }
let ytAplicando = false;  // evita reaccionar a los cambios que provoco yo

function limpiarMusica() {
  if (ytDriftTimer) clearInterval(ytDriftTimer);
  ytDriftTimer = null;
  try { ytUnsub?.(); } catch {}
  ytUnsub = null;
  try { ytPlayer?.destroy(); } catch {}
  ytPlayer = null;
  ytEstado = null;
}

function renderMusicStage(stage, isTeacher, closeButton) {
  dom.stageArea.innerHTML = `
    ${closeButton}
    <button class="stage-focus-toggle secondary tiny" data-focus-toggle>${focusCollapsed ? "⛶ Pantalla completa" : "⤢ Ver cámaras"}</button>
    <p class="label">${escapeHtml(stage.title || "Música")}</p>

    ${isTeacher ? `
      <form class="music-search" data-music-form>
        <input data-music-url type="text" placeholder="Pega aquí el enlace de YouTube" />
        <button type="submit" class="primary tiny">Poner</button>
      </form>
      <p class="hint">Busca la canción en YouTube, copia el enlace y pégalo aquí. Suena en los dos dispositivos a la vez y sincronizada, sin compartir pantalla.</p>
    ` : `<p class="hint">El profe controla la música. Suena en tu dispositivo directamente.</p>`}

    <div class="music-box">
      <div id="ytHost" class="music-player"></div>
      <div class="music-gate hidden" data-music-gate>
        <button class="primary" data-music-unlock>▶ Tocar para escuchar</button>
        <p class="hint">Tu navegador pide un toque antes de dejar sonar la música.</p>
      </div>
    </div>

    <div class="music-bar">
      ${isTeacher ? `
        <button class="secondary tiny" data-music-toggle>⏯️ Reproducir / Pausa</button>
        <button class="ghost tiny" data-music-back>⏪ 10 s</button>
        <button class="ghost tiny" data-music-restart>⟲ Desde el inicio</button>
      ` : ""}
      <label class="music-vol">🔉 Volumen (solo tuyo)
        <input data-music-vol type="range" min="0" max="100" step="5" value="80" />
      </label>
    </div>
    <p class="music-state" data-music-state>Sin canción todavía.</p>
  `;

  const focusBtn = dom.stageArea.querySelector("[data-focus-toggle]");
  focusBtn?.addEventListener("click", () => {
    focusCollapsed = !focusCollapsed;
    applyFocus();
    focusBtn.textContent = focusCollapsed ? "⛶ Pantalla completa" : "⤢ Ver cámaras";
  });

  montarReproductor(isTeacher);
}

async function montarReproductor(isTeacher) {
  const estadoEl = dom.stageArea.querySelector("[data-music-state]");
  const gate = dom.stageArea.querySelector("[data-music-gate]");
  const volEl = dom.stageArea.querySelector("[data-music-vol]");

  const aplicarVolumen = () => {
    try { ytPlayer?.setVolume(Number(volEl?.value ?? 80)); } catch {}
  };

  let YT;
  try {
    YT = await cargarApiYouTube();
  } catch {
    if (estadoEl) estadoEl.textContent = "No se pudo cargar YouTube en este dispositivo.";
    return;
  }
  // Puede que hayan cambiado de escenario mientras cargaba la API.
  if (!dom.stageArea.querySelector("#ytHost")) return;

  ytPlayer = new YT.Player("ytHost", {
    height: "100%",
    width: "100%",
    playerVars: { controls: isTeacher ? 1 : 0, rel: 0, modestbranding: 1, playsinline: 1 },
    events: {
      onReady: () => {
        aplicarVolumen();
        if (ytEstado) sincronizarConEstado(true);
      },
      onStateChange: e => {
        // Si el navegador bloqueó el arranque, se ofrece el toque.
        if (e.data === YT.PlayerState.UNSTARTED && ytEstado?.playing) {
          gate?.classList.remove("hidden");
        }
        if (e.data === YT.PlayerState.PLAYING) gate?.classList.add("hidden");
      }
    }
  });

  volEl?.addEventListener("input", aplicarVolumen);

  dom.stageArea.querySelector("[data-music-unlock]")?.addEventListener("click", () => {
    gate?.classList.add("hidden");
    sincronizarConEstado(true);
    try { ytPlayer?.playVideo(); } catch {}
  });

  // Todos escuchan el estado compartido.
  if (firebaseReady && roomPath) {
    ytUnsub = listen(ref(db, `${roomPath}/player`), snap => {
      ytEstado = snap.val();
      pintarEstadoMusica();
      if (!ytAplicando) sincronizarConEstado(true);
    });
  }

  // Corrección de deriva: los relojes y los búferes se separan solos.
  ytDriftTimer = setInterval(() => {
    sincronizarConEstado(false);
    pintarEstadoMusica();
  }, 3000);

  if (!isTeacher) return;

  /* --- Controles del docente --- */
  const form = dom.stageArea.querySelector("[data-music-form]");
  form?.addEventListener("submit", event => {
    event.preventDefault();
    const campo = form.querySelector("[data-music-url]");
    const id = idDeYouTube(campo.value);
    if (!id) {
      toast("Ese enlace no es de YouTube. Copia el enlace del video.");
      return;
    }
    publicarMusica({ videoId: id, playing: true, pos: 0 });
    campo.value = "";
  });

  dom.stageArea.querySelector("[data-music-toggle]")?.addEventListener("click", () => {
    if (!ytEstado?.videoId) return;
    publicarMusica({
      videoId: ytEstado.videoId,
      playing: !ytEstado.playing,
      pos: posicionEsperada(ytEstado, serverNow())
    });
  });

  dom.stageArea.querySelector("[data-music-back]")?.addEventListener("click", () => {
    if (!ytEstado?.videoId) return;
    publicarMusica({
      videoId: ytEstado.videoId,
      playing: ytEstado.playing,
      pos: Math.max(0, posicionEsperada(ytEstado, serverNow()) - 10)
    });
  });

  dom.stageArea.querySelector("[data-music-restart]")?.addEventListener("click", () => {
    if (!ytEstado?.videoId) return;
    publicarMusica({ videoId: ytEstado.videoId, playing: true, pos: 0 });
  });
}

function publicarMusica({ videoId, playing, pos }) {
  const estado = {
    videoId,
    playing: !!playing,
    pos: Math.max(0, pos || 0),
    startedAt: serverNow(),
    by: CLIENT_ID
  };
  ytEstado = estado;
  ytAplicando = true;
  sincronizarConEstado(true);
  pintarEstadoMusica();
  if (firebaseReady && roomPath) {
    set(ref(db, `${roomPath}/player`), estado).catch(() => {});
  }
  setTimeout(() => { ytAplicando = false; }, 400);
}

/* Pone el reproductor donde toca. `forzar` es para los cambios (cargar otra
   canción, play o pausa); sin forzar solo corrige si se ha ido lejos, para no
   dar saltos cada tres segundos. */
function sincronizarConEstado(forzar) {
  if (!ytPlayer || !ytEstado?.videoId) return;
  const esperada = posicionEsperada(ytEstado, serverNow());

  try {
    const cargado = ytPlayer.getVideoData?.().video_id;
    if (cargado !== ytEstado.videoId) {
      if (ytEstado.playing) ytPlayer.loadVideoById(ytEstado.videoId, esperada);
      else ytPlayer.cueVideoById(ytEstado.videoId, esperada);
      return;
    }

    const actual = ytPlayer.getCurrentTime?.() || 0;
    // Segundo y medio de diferencia ya se nota al tocar encima.
    if (forzar || Math.abs(actual - esperada) > 1.5) ytPlayer.seekTo(esperada, true);

    const estadoYT = ytPlayer.getPlayerState?.();
    if (ytEstado.playing && estadoYT !== 1) ytPlayer.playVideo();
    if (!ytEstado.playing && estadoYT === 1) ytPlayer.pauseVideo();
  } catch {
    /* El reproductor aún no está listo: el temporizador lo reintenta. */
  }
}

function pintarEstadoMusica() {
  const el = dom.stageArea.querySelector("[data-music-state]");
  if (!el) return;
  if (!ytEstado?.videoId) {
    el.textContent = "Sin canción todavía.";
    return;
  }
  const pos = Math.floor(posicionEsperada(ytEstado, serverNow()));
  const mm = String(Math.floor(pos / 60)).padStart(2, "0");
  const ss = String(pos % 60).padStart(2, "0");
  el.textContent = `${ytEstado.playing ? "▶ Sonando" : "⏸ En pausa"} · ${mm}:${ss} · suena en los dos dispositivos`;
}

/* ===== Pizarrón =====
   Reusa el mismo motor de trazos que las anotaciones sobre recursos: las
   coordenadas viajan normalizadas (0..1), así el dibujo se ve igual en el
   portátil del profe y en el celular del estudiante.

   A diferencia de las anotaciones, aquí dibujan LOS DOS: un pizarrón donde
   solo escribe el profe es una diapositiva, no un pizarrón. */

const TIZAS = [
  { color: "#1b1033", nombre: "Negro" },
  { color: "#e0218a", nombre: "Rosado" },
  { color: "#2f6bff", nombre: "Azul" },
  { color: "#12a150", nombre: "Verde" },
  { color: "#e2820b", nombre: "Naranja" }
];

function renderBoardStage(stage, isTeacher, closeButton) {
  annotColor = TIZAS[0].color;

  dom.stageArea.innerHTML = `
    ${closeButton}
    <button class="stage-focus-toggle secondary tiny" data-focus-toggle>${focusCollapsed ? "⛶ Pantalla completa" : "⤢ Ver cámaras"}</button>
    <p class="label">${escapeHtml(stage.title || "Pizarrón")}</p>
    <div class="annot-tools" data-annot-tools>
      ${TIZAS.map((t, i) => `
        <button class="ink-btn${i === 0 ? " on" : ""}" data-ink="${t.color}" title="${t.nombre}"
                style="--tinta:${t.color}"><span></span></button>
      `).join("")}
      <button class="secondary tiny" data-tool="draw">✏️ Dibujar</button>
      <button class="secondary tiny" data-tool="texto">🔤 Texto</button>
      <button class="ghost tiny" data-annot-clear>🧽 Borrar todo</button>
    </div>
    <p class="hint">Elige un color y dibuja. Lo que rayes aparece al instante en la pantalla del otro, y el otro también puede dibujar.</p>
    <div class="stage-media board-media" data-annot-media>
      <div class="board-sheet"></div>
      <canvas class="annot-canvas" data-annot-canvas></canvas>
      <div class="annot-pointer hidden" data-annot-pointer>👆</div>
    </div>
  `;

  const focusBtn = dom.stageArea.querySelector("[data-focus-toggle]");
  focusBtn?.addEventListener("click", () => {
    focusCollapsed = !focusCollapsed;
    applyFocus();
    focusBtn.textContent = focusCollapsed ? "⛶ Pantalla completa" : "⤢ Ver cámaras";
  });

  // El segundo argumento habilita las herramientas: en el pizarrón, para todos.
  setupResourceAnnotations(stage, true);
}

/* ===== Puntero compartido y anotaciones sobre el recurso =====
   El docente puede señalar (el estudiante ve su dedo moverse) o dibujar
   encima del recurso proyectado. Los trazos viajan por RTDB en coordenadas
   normalizadas (0..1), así se ven bien en pantallas de distinto tamaño. */

let annotUnsubs = [];
let annotColor = "#e0218a"; // color del trazo actual, se manda con cada segmento


/* ===== Medidor de precisión rítmica =====
   El problema que resuelve: por la latencia de la red, el docente oye al
   estudiante 100-250 ms tarde, así que no puede juzgar de oído si va a
   tiempo. El estudiante puede estar perfecto sobre SU clic y sonar atrasado
   al otro lado. Eso no se arregla sincronizando mejor: es el viaje del
   sonido.

   La salida es no juzgar de oído. Cada dispositivo escucha su PROPIO
   micrófono, detecta el ataque de cada nota, lo compara contra su propio
   metrónomo (que sí está sincronizado con el del otro) y publica solo el
   número. El número llega tarde, pero llega intacto: dice exactamente qué
   tan a tiempo tocó, sin contaminarse con el retraso. */

let timingOn = false;
let timingRAF = null;
let timingSource = null;
let timingUnsub = null;
let timingDeltas = [];      // últimos desfases medidos aquí
let timingLastOnset = 0;
let timingLastWrite = 0;

function stopTimingMeter(silent = false) {
  timingOn = false;
  if (timingRAF) cancelAnimationFrame(timingRAF);
  timingRAF = null;
  try { timingSource?.disconnect(); } catch {}
  timingSource = null;
  timingDeltas = [];
  renderTimingButton();
  if (firebaseReady && roomPath) {
    remove(ref(db, `${roomPath}/timing/${CLIENT_ID}`)).catch(() => {});
  }
  if (!silent) toast("Dejaste de medir tu precisión.");
}

function startTimingMeter() {
  if (isObserver()) return;
  if (!localStream?.getAudioTracks().length) {
    toast("No hay micrófono en este dispositivo para medir.");
    return;
  }

  let ctx;
  try {
    ctx = ensureAudio();
  } catch {
    toast("Este navegador no dejó abrir el audio.");
    return;
  }

  const analyser = ctx.createAnalyser();
  analyser.fftSize = 1024; // ventana corta: aquí importa CUÁNDO empieza la nota
  const buf = new Float32Array(analyser.fftSize);
  timingSource = ctx.createMediaStreamSource(new MediaStream([localStream.getAudioTracks()[0]]));
  timingSource.connect(analyser);

  timingOn = true;
  timingDeltas = [];
  timingLastOnset = 0;
  renderTimingButton();

  // Nivel de fondo que se adapta a la sala, para no confundir ruido con nota.
  let baseline = 0.01;

  const loop = () => {
    if (!timingOn) return;
    analyser.getFloatTimeDomainData(buf);

    let rms = 0;
    for (let i = 0; i < buf.length; i++) rms += buf[i] * buf[i];
    rms = Math.sqrt(rms / buf.length);

    const now = Date.now();
    // Un ataque es un salto brusco sobre el fondo. El margen de 140 ms evita
    // contar el mismo golpe dos veces mientras la nota suena.
    const isOnset = rms > Math.max(0.02, baseline * 3.5) && now - timingLastOnset > 140;

    if (isOnset) {
      timingLastOnset = now;
      registerOnset();
    }

    // El fondo sube despacio y baja rápido: se adapta sin tragarse los ataques.
    baseline = rms > baseline ? baseline * 0.98 + rms * 0.02 : baseline * 0.9 + rms * 0.1;

    timingRAF = requestAnimationFrame(loop);
  };
  loop();
  toast("🎯 Midiendo. Toca negras sobre el pulso y mira el resultado.");
}

function registerOnset() {
  const offset = beatOffset(serverNow());
  if (!offset) return;

  // Solo cuentan las notas que caen CERCA de un pulso. Si el estudiante toca
  // corcheas, las de contratiempo quedarían a medio pulso del clic y se
  // leerían como un error enorme: esas se ignoran en vez de mentir.
  const intervalMs = 60000 / metro.bpm;
  if (Math.abs(offset.deltaMs) > intervalMs * 0.35) return;

  timingDeltas.push(offset.deltaMs);
  if (timingDeltas.length > 16) timingDeltas.shift();

  // Se publica el resumen, no cada golpe: un solo nodo que se reescribe.
  const now = Date.now();
  if (now - timingLastWrite < 200) return;
  timingLastWrite = now;

  const avg = timingDeltas.reduce((sum, d) => sum + d, 0) / timingDeltas.length;
  if (firebaseReady && roomPath) {
    set(ref(db, `${roomPath}/timing/${CLIENT_ID}`), {
      name: appState.displayName || "Participante",
      last: Math.round(offset.deltaMs),
      avg: Math.round(avg),
      count: timingDeltas.length,
      at: now
    }).catch(() => {});
    onDisconnect(ref(db, `${roomPath}/timing/${CLIENT_ID}`)).remove();
  }
  renderTiming({ [CLIENT_ID]: { name: "Tú", last: offset.deltaMs, avg, count: timingDeltas.length } }, true);
}

function listenTiming() {
  if (!firebaseReady || !roomPath) return;
  timingUnsub = listen(ref(db, `${roomPath}/timing`), snap => renderTiming(snap.val() || {}));
}

function renderTimingButton() {
  if (!dom.timingToggle) return;
  dom.timingToggle.textContent = timingOn ? "⏹ Dejar de medir" : "🎯 Medir mi precisión";
  dom.timingToggle.classList.toggle("on", timingOn);
}

function renderTiming(entries, localOnly = false) {
  if (!dom.timingReadout) return;
  const list = Object.entries(entries || {});

  if (!list.length) {
    dom.timingReadout.innerHTML = "";
    return;
  }

  dom.timingReadout.innerHTML = list.map(([id, t]) => {
    if (!t || typeof t.avg !== "number") return "";
    const name = id === CLIENT_ID ? "Tú" : (t.name || "Participante");
    const avg = Math.round(t.avg);
    const cls = Math.abs(avg) <= PULSE_GOOD_MS ? "good" : avg < 0 ? "early" : "late";
    const tendencia = Math.abs(avg) <= PULSE_GOOD_MS
      ? "En el pulso"
      : avg < 0 ? `Se adelanta ${Math.abs(avg)} ms` : `Se atrasa ${avg} ms`;
    // La aguja se mueve dentro de ±150 ms; más allá se queda en el borde.
    const pos = 50 + Math.max(-50, Math.min(50, (avg / 150) * 50));
    return `
      <div class="timing-row">
        <div class="timing-head"><strong>${escapeHtml(name)}</strong><span class="timing-verdict ${cls}">${tendencia}</span></div>
        <div class="timing-track">
          <div class="timing-zone"></div>
          <div class="timing-needle ${cls}" style="left:${pos}%"></div>
        </div>
        <div class="timing-foot"><span>adelante</span><span>${t.count || 0} notas</span><span>atrás</span></div>
      </div>
    `;
  }).join("");
}

/* ===== Modo enfoque =====
   Al proyectar un recurso la sala se concentra en él: se oculta el panel de
   herramientas y las cámaras pasan a un recuadro flotante, así el recurso
   ocupa casi toda la pantalla en ambos participantes. Cada quien puede
   plegarlo localmente (ver las cámaras en grande) sin cerrar el recurso. */
let focusWanted = false;    // el escenario actual pide modo enfoque
let focusCollapsed = false; // este usuario decidió salir del enfoque localmente

function applyFocus() {
  const on = focusWanted && !focusCollapsed;
  document.body.classList.toggle("focus-mode", on);
  if (!on) document.body.classList.remove("tools-open");
}

function setFocusMode(on) {
  if (!on) focusCollapsed = false; // al cerrar el recurso se reinicia
  focusWanted = on;
  applyFocus();
}

/* ===== PDF sincronizado =====
   El visor de Google incrusta bien, pero va dentro de un iframe de otro
   dominio: el navegador no deja ver ni mover lo que pasa adentro, así que
   cada quien lo navegaba por su cuenta. Aquí dibujamos el PDF nosotros con
   PDF.js sobre un canvas propio, y entonces sí podemos mandar la página por
   la base de datos: el docente pasa de página y al estudiante le pasa sola.

   Se muestra una página completa a la vez (no scroll) a propósito: así el
   lienzo de anotaciones coincide exactamente con la página, y lo que el
   docente señala o dibuja cae en el mismo punto de la otra pantalla.

   Si el archivo no se deja descargar desde el navegador (el servidor no manda
   cabeceras CORS), se cae solo al visor de Google de siempre: se pierde la
   sincronía, no la clase. */

const PDFJS_VER = "4.7.76";
let pdfLibPromise = null;

function cargarPdfJs() {
  if (!pdfLibPromise) {
    pdfLibPromise = import(`https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VER}/build/pdf.min.mjs`)
      .then(lib => {
        lib.GlobalWorkerOptions.workerSrc =
          `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VER}/build/pdf.worker.min.mjs`;
        return lib;
      })
      .catch(error => {
        pdfLibPromise = null; // que el siguiente intento vuelva a probar
        throw error;
      });
  }
  return pdfLibPromise;
}

async function setupPdfSync(stage, isTeacher, { raiz, canal } = {}) {
  const zona = raiz || dom.stageArea;
  const caja = zona.querySelector("[data-pdf]");
  if (!caja) return;

  const canvas = caja.querySelector("[data-pdf-canvas]");
  const estado = caja.querySelector("[data-pdf-estado]");
  const nav = zona.querySelector("[data-pdf-nav]");
  const etiqueta = zona.querySelector("[data-pdf-pagina]");
  const notaAlumno = zona.querySelector("[data-pdf-nota-alumno]");
  const src = caja.dataset.pdfSrc;
  const vistaRef = (firebaseReady && roomPath) ? ref(db, `${roomPath}/pdfView/${canal || stage.id}`) : null;

  // Plan B: el visor de Google dentro de un iframe, como antes.
  const caerAlVisorDeGoogle = () => {
    const visor = caja.dataset.pdfVisor;
    if (!visor) {
      if (estado) estado.textContent = "No se pudo abrir este PDF.";
      return;
    }
    caja.classList.remove("stage-pdf");
    caja.innerHTML = `<iframe src="${escapeHtml(visor)}" allow="fullscreen" allowfullscreen referrerpolicy="no-referrer"></iframe>`;
    nav?.remove();
    notaAlumno?.remove();
    zona.querySelector("[data-guia]")?.removeAttribute("hidden");
    // El aviso de sincronía se vuelve mentira si caemos aquí: se corrige.
    const aviso = zona.querySelector(".sync-note");
    if (aviso) {
      aviso.className = "sync-note aviso";
      aviso.textContent = "Este PDF no se deja sincronizar, así que cada quien lo navega por su lado. Usa ⬆ Sube / ⬇ Baja / Página para guiar al estudiante, o comparte pantalla 🖥️ para que vea exactamente lo tuyo.";
    }
  };

  let doc = null;
  try {
    const lib = await cargarPdfJs();
    doc = await lib.getDocument({ url: src }).promise;
  } catch (error) {
    console.warn("No se pudo abrir el PDF con el visor propio", error);
    caerAlVisorDeGoogle();
    return;
  }

  // El escenario pudo cambiar mientras el PDF cargaba.
  if (!caja.isConnected) {
    try { doc.destroy(); } catch {}
    return;
  }

  estado?.remove();
  annotUnsubs.push(() => { try { doc.destroy(); } catch {} });

  let pagina = 1;
  let tarea = null;

  const pintar = async () => {
    if (!caja.isConnected) return;
    const p = await doc.getPage(pagina);
    const box = caja.getBoundingClientRect();
    const base = p.getViewport({ scale: 1 });
    // La página entera cabe en la caja: sin scroll, para que lo que se dibuja
    // encima caiga en el mismo punto en las dos pantallas.
    const escala = Math.min(box.width / base.width, box.height / base.height) || 1;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const vista = p.getViewport({ scale: escala * dpr });

    canvas.width = Math.round(vista.width);
    canvas.height = Math.round(vista.height);
    canvas.style.width = `${Math.round(vista.width / dpr)}px`;
    canvas.style.height = `${Math.round(vista.height / dpr)}px`;

    if (tarea) { try { tarea.cancel(); } catch {} }
    tarea = p.render({ canvasContext: canvas.getContext("2d"), viewport: vista });
    try { await tarea.promise; } catch {}
    tarea = null;
  };

  const ponerEtiqueta = () => {
    if (etiqueta) etiqueta.textContent = `Página ${pagina} de ${doc.numPages}`;
  };

  const irA = async (n, avisar) => {
    const destino = Math.min(Math.max(1, Math.round(n) || 1), doc.numPages);
    if (destino === pagina && avisar !== "forzar") return;
    pagina = destino;
    ponerEtiqueta();
    await pintar();
    if (avisar && vistaRef) {
      set(vistaRef, { page: pagina, by: CLIENT_ID, at: Date.now() }).catch(() => {});
    }
  };

  await pintar();
  ponerEtiqueta();

  // Al cambiar el tamaño (girar el celular, pantalla completa) se redibuja.
  let reTimer = null;
  const alRedimensionar = () => {
    clearTimeout(reTimer);
    reTimer = setTimeout(() => pintar(), 150);
  };
  window.addEventListener("resize", alRedimensionar);
  annotUnsubs.push(() => {
    window.removeEventListener("resize", alRedimensionar);
    clearTimeout(reTimer);
  });

  if (isTeacher) {
    nav?.removeAttribute("hidden");
    zona.querySelector("[data-pdf-prev]")?.addEventListener("click", () => irA(pagina - 1, true));
    zona.querySelector("[data-pdf-next]")?.addEventListener("click", () => irA(pagina + 1, true));
    // Deja escrita la página de arranque: quien llegue después entra donde va la clase.
    if (vistaRef) set(vistaRef, { page: pagina, by: CLIENT_ID, at: Date.now() }).catch(() => {});
    return;
  }

  notaAlumno?.removeAttribute("hidden");
  if (vistaRef) {
    annotUnsubs.push(onValue(vistaRef, snap => {
      const vista = snap.val();
      if (vista?.page) irA(vista.page);
    }));
  }
}

function clearAnnotations() {
  annotUnsubs.forEach(unsub => { try { unsub(); } catch {} });
  annotUnsubs = [];
}

/* raiz: el trozo de pantalla donde vive ESTE lienzo (con dos materiales hay
   dos, cada uno con sus herramientas). annotId: el canal de trazos en la base
   de datos, distinto por panel para que no se pisen. */
function setupResourceAnnotations(stage, isTeacher, { raiz, annotId } = {}) {
  const zona = raiz || dom.stageArea;
  const canal = annotId || stage.id;
  const media = zona.querySelector("[data-annot-media]");
  const canvas = zona.querySelector("[data-annot-canvas]");
  const pointerEl = zona.querySelector("[data-annot-pointer]");
  if (!media || !canvas) return;

  // Los trazos son de este lienzo, no de la aplicación entera: con dos
  // materiales abiertos, cada uno lleva los suyos.
  let annotStrokes = new Map();
  let annotTextos = [];  // { x, y, texto, color, tam }

  const ctx = canvas.getContext("2d");
  const INK = "#e0218a";
  const esPizarron = stage.kind === "board";

  const drawPts = (pts, color, grosor) => {
    if (!pts || pts.length < 2) return;
    ctx.strokeStyle = color || INK;
    ctx.lineWidth = grosor || (esPizarron ? 4 : 3);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.beginPath();
    ctx.moveTo(pts[0].x * canvas.width, pts[0].y * canvas.height);
    for (let i = 1; i < pts.length; i++) {
      ctx.lineTo(pts[i].x * canvas.width, pts[i].y * canvas.height);
    }
    ctx.stroke();
  };

  // El texto se ancla en coordenadas normalizadas igual que los trazos, y el
  // tamaño se calcula sobre el alto del lienzo para que se vea proporcional
  // en una tablet y en un celular.
  const drawTexto = t => {
    const tam = Math.max(12, (t.tam || 0.05) * canvas.height);
    ctx.font = `700 ${tam}px "Segoe UI", system-ui, sans-serif`;
    ctx.fillStyle = t.color || INK;
    ctx.textBaseline = "top";
    String(t.texto || "").split("\n").forEach((linea, i) => {
      ctx.fillText(linea, t.x * canvas.width, t.y * canvas.height + i * tam * 1.2);
    });
  };

  const redraw = () => {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    for (const s of annotStrokes.values()) drawPts(s.pts, s.color, s.grosor);
    annotTextos.forEach(drawTexto);
  };

  // El bitmap del canvas debe seguir el tamaño real del recurso. No basta con
  // ResizeObserver (no existe en todos los entornos): también se re-verifica
  // al redimensionar la ventana, al cargar la imagen y antes de cada uso.
  const syncSize = () => {
    const rect = media.getBoundingClientRect();
    const w = Math.max(1, Math.round(rect.width));
    const h = Math.max(1, Math.round(rect.height));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
      redraw();
    }
  };
  syncSize();
  if (typeof ResizeObserver !== "undefined") {
    const observer = new ResizeObserver(syncSize);
    observer.observe(media);
    annotUnsubs.push(() => observer.disconnect());
  }
  window.addEventListener("resize", syncSize);
  annotUnsubs.push(() => window.removeEventListener("resize", syncSize));
  media.querySelector("img")?.addEventListener("load", syncSize);

  // Todos escuchan los trazos y el puntero del otro lado.
  if (firebaseReady && roomPath) {
    const eventsRef = ref(db, `${roomPath}/annot/${canal}/events`);
    annotUnsubs.push(onChildAdded(eventsRef, snap => {
      const ev = snap.val();
      if (!ev) return;
      if (ev.kind === "clear") {
        annotStrokes = new Map();
        annotTextos = [];
        redraw();
        return;
      }
      if (ev.kind === "texto" && ev.texto) {
        syncSize();
        annotTextos.push({ x: ev.x, y: ev.y, texto: ev.texto, color: ev.color, tam: ev.tam });
        drawTexto(annotTextos[annotTextos.length - 1]);
        return;
      }
      if (ev.kind === "seg" && ev.by !== CLIENT_ID && Array.isArray(ev.pts)) {
        syncSize();
        const s = annotStrokes.get(ev.strokeId) || { pts: [], color: ev.color, grosor: ev.grosor };
        // Conecta con el último punto previo para que el trazo sea continuo.
        const joined = s.pts.length ? [s.pts[s.pts.length - 1], ...ev.pts] : ev.pts;
        s.pts = s.pts.concat(ev.pts);
        s.color = ev.color || s.color;
        s.grosor = ev.grosor || s.grosor;
        annotStrokes.set(ev.strokeId, s);
        drawPts(joined, s.color, s.grosor);
      }
    }));

    const pointerRef = ref(db, `${roomPath}/annot/${canal}/pointer`);
    annotUnsubs.push(onValue(pointerRef, snap => {
      const p = snap.val();
      if (!p || !p.on || p.by === CLIENT_ID) {
        pointerEl.classList.add("hidden");
        return;
      }
      pointerEl.classList.remove("hidden");
      pointerEl.style.left = (p.x * 100) + "%";
      pointerEl.style.top = (p.y * 100) + "%";
    }));
  }

  if (!isTeacher) return;

  /* --- Herramientas del docente --- */
  const tools = zona.querySelector("[data-annot-tools]");
  if (!tools) return;

  const sendPointer = pos => {
    if (!firebaseReady || !roomPath) return;
    set(ref(db, `${roomPath}/annot/${canal}/pointer`),
      pos ? { ...pos, on: true, by: CLIENT_ID } : { on: false, by: CLIENT_ID }
    ).catch(() => {});
  };

  let annotTool = null; // la herramienta es de este lienzo, no compartida
  const setTool = tool => {
    annotTool = annotTool === tool ? null : tool;
    syncSize();
    canvas.classList.toggle("active", !!annotTool);
    canvas.style.cursor = annotTool === "draw" ? "crosshair"
      : annotTool === "texto" ? "text"
      : annotTool === "pointer" ? "pointer" : "";
    tools.querySelectorAll("[data-tool]").forEach(b => b.classList.toggle("on", b.dataset.tool === annotTool));
    if (!annotTool) sendPointer(null);
  };
  tools.querySelectorAll("[data-ink]").forEach(btn => {
    btn.addEventListener("click", () => {
      annotColor = btn.dataset.ink;
      tools.querySelectorAll("[data-ink]").forEach(b => b.classList.toggle("on", b === btn));
      if (annotTool !== "draw") setTool("draw");
    });
  });

  tools.querySelector('[data-tool="pointer"]')?.addEventListener("click", () => setTool("pointer"));
  tools.querySelector('[data-tool="draw"]')?.addEventListener("click", () => setTool("draw"));
  tools.querySelector('[data-tool="texto"]')?.addEventListener("click", () => setTool("texto"));

  /* Cuadro de texto: se escribe encima del lienzo, en el sitio exacto donde
     se tocó, y al confirmar se pinta y se manda. Se usa un campo real y no
     un prompt() del navegador para no sacar al docente de la clase. */
  const abrirCuadroTexto = pos => {
    zona.querySelector(".board-input")?.remove();

    const caja = document.createElement("textarea");
    caja.className = "board-input";
    caja.rows = 1;
    caja.placeholder = "Escribe y presiona Enter";
    caja.style.left = (pos.x * 100) + "%";
    caja.style.top = (pos.y * 100) + "%";
    caja.style.color = annotColor;
    media.appendChild(caja);
    // El foco se da en el siguiente cuadro, cuando el toque ya terminó.
    const abiertoEn = Date.now();
    requestAnimationFrame(() => caja.focus());

    // Quitar el cuadro le quita el foco, y eso dispara "blur" otra vez: sin
    // esta marca se confirmaba dos veces, y Escape (cancelar) terminaba
    // pintando el texto en vez de descartarlo.
    let terminado = false;
    const cancelar = () => {
      if (terminado) return;
      terminado = true;
      caja.remove();
    };
    const confirmar = () => {
      if (terminado) return;
      terminado = true;
      const texto = caja.value.trim();
      caja.remove();
      if (!texto) return;

      const evento = { x: pos.x, y: pos.y, texto, color: annotColor, tam: 0.05 };
      annotTextos.push(evento);
      drawTexto(evento);
      if (firebaseReady && roomPath) {
        push(ref(db, `${roomPath}/annot/${canal}/events`), { kind: "texto", by: CLIENT_ID, ...evento }).catch(() => {});
      }
    };

    caja.addEventListener("keydown", e => {
      // Enter confirma; Shift+Enter hace salto de línea; Escape cancela.
      if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); confirmar(); }
      if (e.key === "Escape") cancelar();
    });
    caja.addEventListener("blur", () => {
      if (terminado) return;
      // Un blur en los primeros instantes es el mismo toque que lo abrió
      // (pasa en algunas pantallas táctiles): se recupera el foco.
      if (Date.now() - abiertoEn < 400) { requestAnimationFrame(() => caja.focus()); return; }
      confirmar();
    });
  };
  tools.querySelector("[data-annot-clear]")?.addEventListener("click", () => {
    annotStrokes = new Map();
    annotTextos = [];
    redraw();
    if (firebaseReady && roomPath) {
      push(ref(db, `${roomPath}/annot/${canal}/events`), { kind: "clear", by: CLIENT_ID }).catch(() => {});
    }
  });

  const norm = e => {
    const rect = canvas.getBoundingClientRect();
    return {
      x: Math.round(Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width)) * 1000) / 1000,
      y: Math.round(Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height)) * 1000) / 1000
    };
  };

  let stroke = null; // { id, pts, pending }
  let lastPointerSend = 0;

  const flushStroke = () => {
    if (!stroke || !stroke.pending.length) return;
    if (firebaseReady && roomPath) {
      push(ref(db, `${roomPath}/annot/${canal}/events`), {
        kind: "seg", strokeId: stroke.id, by: CLIENT_ID, pts: stroke.pending,
        color: stroke.color, grosor: stroke.grosor
      }).catch(() => {});
    }
    stroke.pending = [];
  };

  const endStroke = () => {
    if (!stroke) return;
    flushStroke();
    annotStrokes.set(stroke.id, { pts: stroke.pts, color: stroke.color, grosor: stroke.grosor });
    stroke = null;
  };

  canvas.addEventListener("pointerdown", e => {
    if (annotTool === "texto") {
      // Sin esto, el mismo toque le quita el foco al cuadro recién abierto
      // y se cierra vacío al instante.
      e.preventDefault();
      abrirCuadroTexto(norm(e));
      return;
    }
    if (annotTool !== "draw") return;
    syncSize();
    try { canvas.setPointerCapture(e.pointerId); } catch {}
    const p = norm(e);
    stroke = { id: cryptoId(), pts: [p], pending: [p], color: annotColor, grosor: esPizarron ? 4 : 3 };
  });

  canvas.addEventListener("pointermove", e => {
    if (annotTool === "pointer") {
      const now = Date.now();
      if (now - lastPointerSend > 60) {
        lastPointerSend = now;
        sendPointer(norm(e));
      }
      return;
    }
    if (annotTool !== "draw" || !stroke) return;
    const prev = stroke.pts[stroke.pts.length - 1];
    const p = norm(e);
    stroke.pts.push(p);
    stroke.pending.push(p);
    drawPts([prev, p], stroke.color, stroke.grosor);
    if (stroke.pending.length >= 10) flushStroke(); // el otro lado lo ve casi en vivo
  });

  canvas.addEventListener("pointerup", endStroke);
  canvas.addEventListener("pointercancel", endStroke);
  canvas.addEventListener("pointerleave", () => {
    if (annotTool === "pointer") sendPointer(null);
  });
}

function buildScaleExercise() {
  const root = dom.rootNote.value;
  const mode = dom.exerciseMode.value;
  let sequence = rotateNotes(root);

  if (mode === "desc") {
    sequence = [...sequence].reverse();
  }

  if (mode === "salteado") {
    sequence = buildSkipPattern(root);
  }

  const titleMap = {
    asc: `Secuencia ascendente desde ${root}`,
    desc: `Secuencia descendente desde ${root}`,
    salteado: `Secuencia salteada desde ${root}`
  };

  return {
    id: cryptoId(),
    type: "note-sequence",
    title: titleMap[mode],
    root,
    mode,
    sequence,
    instruction: `Lee, canta o toca esta secuencia iniciando desde ${root}.`
  };
}

function renderScalePreview() {
  if (!dom.scalePreview) return;

  const exercise = buildScaleExercise();
  dom.scalePreview.innerHTML = exercise.sequence
    .map(note => `<span class="note-pill">${escapeHtml(note)}</span>`)
    .join("");
}

function rotateNotes(root) {
  const index = NOTES.indexOf(root);
  const rotated = [...NOTES.slice(index), ...NOTES.slice(0, index)];
  return [...rotated, root];
}

function buildSkipPattern(root) {
  const sequence = rotateNotes(root).slice(0, 7);
  const result = [];

  for (let i = 0; i < sequence.length; i += 2) result.push(sequence[i]);
  for (let i = 1; i < sequence.length; i += 2) result.push(sequence[i]);

  result.push(root);
  return result;
}

function renderResponses() {
  if (!appState.responses.length) {
    dom.responsesList.className = "log-list empty";
    dom.responsesList.textContent = "Aún no hay mensajes. ¡Escribe el primero!";
    return;
  }

  // Como en cualquier chat: los mensajes más recientes abajo.
  dom.responsesList.className = "log-list chat-list";
  dom.responsesList.innerHTML = appState.responses.slice(0, 30).reverse().map(response => {
    const mine = response.name === appState.displayName;
    return `
    <div class="chat-msg ${mine ? "mine" : "theirs"}">
      ${mine ? "" : `<small class="chat-author">${escapeHtml(response.name)} · ${escapeHtml(labelRole(response.role))}</small>`}
      <p>${escapeHtml(response.text)}</p>
      <small class="chat-time">${formatTime(response.at)}</small>
    </div>
  `;
  }).join("");
  dom.responsesList.scrollTop = dom.responsesList.scrollHeight;
}

function formatTime(value) {
  try {
    return new Intl.DateTimeFormat("es-CO", { timeStyle: "short" }).format(new Date(value));
  } catch {
    return "";
  }
}


/* ===== Metrónomo sincronizado =====
   El docente publica { bpm, meter, startAt } con hora del servidor.
   Cada dispositivo agenda los clics localmente con Web Audio usando
   el offset de reloj de Firebase (.info/serverTimeOffset), así ambos
   lados escuchan el mismo pulso sin depender de la latencia de red. */

function serverNow() {
  return Date.now() + serverTimeOffset;
}

function ensureAudio() {
  audioContext = audioContext || new (window.AudioContext || window.webkitAudioContext)();
  if (audioContext.state === "suspended") audioContext.resume().catch(() => {});
  return audioContext;
}

function startSharedMetronome() {
  const bpm = Math.max(40, Math.min(240, Number(dom.bpm.value) || 80));
  const meter = Number(dom.meter.value) || 0;
  const state = {
    running: true,
    bpm,
    meter,
    startAt: serverNow() + 400 // pequeño margen para que la señal llegue al otro lado
  };
  applyMetronome(state);
  syncPatch({ metronome: state });
}

function stopSharedMetronome() {
  applyMetronome(null);
  syncPatch({ metronome: null });
}

function applyMetronome(state) {
  const changed = JSON.stringify(state) !== JSON.stringify(metro);
  metro = state;
  renderMetronomeUI();
  if (!changed) return;

  stopMetroScheduler();
  if (metro?.running) startMetroScheduler();
  else if (timingOn) stopTimingMeter(true);
}

function startMetroScheduler() {
  const ctx = ensureAudio();
  const intervalMs = 60000 / metro.bpm;

  // Próximo pulso que aún no ha sonado
  metroNextBeat = Math.max(0, Math.ceil((serverNow() - metro.startAt) / intervalMs));

  const LOOKAHEAD_S = 0.15;

  const schedule = () => {
    if (!metro?.running) return;
    const nowServer = serverNow();

    while (true) {
      const beatServerMs = metro.startAt + metroNextBeat * intervalMs;
      const inSeconds = (beatServerMs - nowServer) / 1000;
      if (inSeconds > LOOKAHEAD_S) break;

      const when = ctx.currentTime + Math.max(0, inSeconds);
      const accent = metro.meter > 1 && metroNextBeat % metro.meter === 0;
      clickAt(ctx, when, accent);

      const delayMs = Math.max(0, beatServerMs - nowServer);
      const beatIndex = metroNextBeat;
      setTimeout(() => flashBeat(accent, beatIndex), delayMs);

      metroNextBeat++;
    }
  };

  schedule();
  metroSchedulerTimer = setInterval(schedule, 50);
}

function stopMetroScheduler() {
  if (metroSchedulerTimer) clearInterval(metroSchedulerTimer);
  metroSchedulerTimer = null;
  dom.beatIndicator?.classList.remove("on");
  dom.beatIndicatorAula?.classList.remove("on");
}

function clickAt(ctx, when, accent) {
  try {
    const oscillator = ctx.createOscillator();
    const gain = ctx.createGain();
    oscillator.frequency.value = accent ? 1320 : 880;
    // El clic salía a 0.05 mientras las notas de los instrumentos salen a
    // 0.16: por eso se oía tan flojo. Ahora el tope es comparable y cada
    // quien ajusta su propio nivel.
    const peak = (accent ? 0.30 : 0.20) * metroVolume;
    gain.gain.setValueAtTime(Math.max(0.0001, peak), when);
    gain.gain.exponentialRampToValueAtTime(0.0001, when + 0.05);
    oscillator.connect(gain);
    gain.connect(ctx.destination);
    oscillator.start(when);
    oscillator.stop(when + 0.06);
  } catch {
    // Si el navegador bloquea audio, el indicador visual igual sirve.
  }
}

function flashBeat(accent, beatIndex = 0) {
  [dom.beatIndicator, dom.beatIndicatorAula].forEach(el => {
    if (!el) return;
    el.classList.add("on");
    el.style.background = accent ? "var(--blue)" : "";
    setTimeout(() => el.classList.remove("on"), 90);
  });

  // Fila de puntos: se enciende el que corresponde al pulso dentro del compás,
  // así se ve DÓNDE va el compás y no solo que algo late.
  const meter = metro?.meter > 1 ? metro.meter : 1;
  const position = ((beatIndex % meter) + meter) % meter;
  [dom.beatDots, dom.beatDotsAula].forEach(row => {
    if (!row) return;
    const dots = row.children;
    for (let i = 0; i < dots.length; i++) dots[i].classList.toggle("on", i === position);
  });
}

// Dibuja un punto por pulso del compás (o uno solo si no hay acento).
function renderBeatDots() {
  const running = !!metro?.running;
  const meter = metro?.meter > 1 ? metro.meter : 1;
  [dom.beatDots, dom.beatDotsAula].forEach(row => {
    if (!row) return;
    row.classList.toggle("hidden", !running);
    if (!running) { row.innerHTML = ""; return; }
    if (row.children.length !== meter) {
      row.innerHTML = Array.from({ length: meter },
        (_, i) => `<span class="beat-dot${i === 0 && meter > 1 ? " accent" : ""}"></span>`).join("");
    }
  });
}

function renderMetronomeUI() {
  const running = !!metro?.running;
  if (dom.toggleMetronome) dom.toggleMetronome.textContent = running ? "Detener" : "Iniciar";
  if (running && dom.bpm && Number(dom.bpm.value) !== metro.bpm) dom.bpm.value = metro.bpm;

  if (dom.metroChip) {
    dom.metroChip.classList.toggle("hidden", !running);
    dom.metroChip.classList.toggle("playing", running);
    if (running) dom.metroChip.textContent = `♩ ${metro.bpm} BPM`;
  }
  if (dom.metroStateText) {
    dom.metroStateText.textContent = running
      ? `Sonando · ${metro.bpm} BPM${metro.meter > 1 ? ` · ${metro.meter}/4` : ""}`
      : "Apagado";
  }
  renderBeatDots();
}

// Distancia de un instante (hora servidor) al pulso más cercano del metrónomo.
// Devuelve { deltaMs, beatIndex } — delta negativo = adelantado, positivo = atrasado.
function beatOffset(tServerMs) {
  if (!metro?.running) return null;
  const intervalMs = 60000 / metro.bpm;
  const beatIndex = Math.round((tServerMs - metro.startAt) / intervalMs);
  return { deltaMs: tServerMs - (metro.startAt + beatIndex * intervalMs), beatIndex };
}

/* ===== Modo música y diagnóstico ===== */

// Audio sin filtros de voz: el procesamiento (cancelación de eco, supresión
// de ruido, control de ganancia) recorta el sonido de los instrumentos.
async function toggleMusicMode() {
  // Este camino vuelve a pedir el micrófono: para el observador, ni empezar.
  if (isObserver()) return;

  // El navegador no expone un dato fiable que diga si hay audífonos conectados.
  // Sin ellos el modo instrumento (que conserva el sonido real) necesariamente
  // apaga la cancelación de eco y puede convertir los parlantes en feedback.
  // Pedimos la confirmación ANTES de cambiar el micrófono, no después de que
  // empiece el problema.
  if (!musicMode && participantsCount > 1) {
    const usaAudifonos = window.confirm(
      "Vas a activar Instrumento sin cancelación de eco. Para evitar feedback, confirma que usas audífonos.\n\nAceptar: sí uso audífonos, activar Instrumento.\nCancelar: quedarme en Modo voz."
    );
    if (!usaAudifonos) {
      toast("Se mantiene Modo voz para evitar feedback. Conecta audífonos antes de usar Instrumento.");
      return;
    }
  }
  musicMode = !musicMode;
  renderAudioMode();

  // IMPORTANTE: hay que soltar el micrófono ANTES de volver a pedirlo.
  // El navegador aplica el procesado de audio por dispositivo, no por track:
  // si el micro sigue abierto con los filtros anteriores, la segunda captura
  // del MISMO micro devuelve un track con los ajustes viejos y el cambio de
  // modo no surte efecto. Ese era el "a veces sí, a veces no".
  destroyMicChain();
  const oldTrack = localStream?.getAudioTracks()[0];
  if (oldTrack && localStream) {
    localStream.removeTrack(oldTrack);
    oldTrack.stop();
  }

  try {
    const newStream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints() });
    tagAudioAsMusic(newStream);
    const newTrack = newStream.getAudioTracks()[0];
    newTrack.enabled = micOn;
    localStream?.addTrack(newTrack);

    applyMicChain(); // arma la ganancia si hace falta y reenvía el track

    localStorage.setItem("musiaula-music-mode", musicMode ? "1" : "0");
    toast(musicMode
      ? "🎼 Modo instrumento: sin filtros. Sube 🎚️ si el instrumento entra flojo. Usa audífonos."
      : "🎤 Modo voz: cancelación de eco encendida. Mejor para hablar, aplasta el instrumento.");
  } catch (error) {
    console.error("No se pudo cambiar el modo de audio", error);
    // Nos quedamos sin micrófono: hay que recuperarlo como sea.
    musicMode = !musicMode;
    renderAudioMode();
    try {
      const fallback = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints() });
      tagAudioAsMusic(fallback);
      const track = fallback.getAudioTracks()[0];
      track.enabled = micOn;
      localStream?.addTrack(track);
      applyMicChain();
    } catch {}
    toast("No se pudo cambiar el modo de audio.");
  }
}

function startStats() {
  stopStats();
  statsTimer = setInterval(updateStats, 2000);
  updateStats();
}

function stopStats() {
  if (statsTimer) clearInterval(statsTimer);
  statsTimer = null;
}

let lastBytes = { sent: 0, received: 0, at: 0 };

async function updateStats() {
  if (!peers.size) {
    dom.statsPanel.innerHTML = "Sin conexión de video activa.";
    return;
  }

  try {
    // Con varias conexiones se muestra el peor caso (latencia/jitter más
    // altos) y la suma de tráfico: lo que importa para diagnosticar.
    let rtt = null, jitter = null, packetsLost = 0, packetsReceived = 0;
    let bytesSent = 0, bytesReceived = 0, audioLevel = null;

    for (const { pc } of peers.values()) {
      const stats = await pc.getStats();
      stats.forEach(report => {
        if (report.type === "candidate-pair" && report.nominated && report.currentRoundTripTime != null) {
          const value = report.currentRoundTripTime * 1000;
          rtt = rtt == null ? value : Math.max(rtt, value);
        }
        if (report.type === "inbound-rtp") {
          packetsLost += report.packetsLost || 0;
          packetsReceived += report.packetsReceived || 0;
          if (report.kind === "audio" && report.jitter != null) {
            const value = report.jitter * 1000;
            jitter = jitter == null ? value : Math.max(jitter, value);
          }
          bytesReceived += report.bytesReceived || 0;
        }
        if (report.type === "outbound-rtp") bytesSent += report.bytesSent || 0;
        if (report.type === "media-source" && report.kind === "audio" && report.audioLevel != null) {
          audioLevel = report.audioLevel;
        }
      });
    }

    const now = Date.now();
    let upKbps = 0, downKbps = 0;
    if (lastBytes.at) {
      const seconds = (now - lastBytes.at) / 1000;
      upKbps = Math.round((bytesSent - lastBytes.sent) * 8 / 1000 / seconds);
      downKbps = Math.round((bytesReceived - lastBytes.received) * 8 / 1000 / seconds);
    }
    lastBytes = { sent: bytesSent, received: bytesReceived, at: now };

    const lossPct = packetsReceived ? (packetsLost / (packetsLost + packetsReceived)) * 100 : 0;
    const grade = (value, good, warn) =>
      value == null ? "" : value <= good ? "ok" : value <= warn ? "warn" : "bad";

    dom.statsPanel.innerHTML = `
      <div><span class="${grade(rtt, 100, 250)}">Latencia (RTT): ${rtt == null ? "—" : Math.round(rtt) + " ms"}</span></div>
      <div><span class="${grade(jitter, 15, 40)}">Jitter audio: ${jitter == null ? "—" : jitter.toFixed(1) + " ms"}</span></div>
      <div><span class="${grade(lossPct, 1, 4)}">Paquetes perdidos: ${lossPct.toFixed(1)}%</span></div>
      <div>Subida: ${upKbps} kbps · Bajada: ${downKbps} kbps</div>
      <div>Mic nivel: ${audioLevel == null ? "—" : "▮".repeat(Math.max(1, Math.round(audioLevel * 12)))}</div>
      <div>Modo audio: ${musicMode ? "🎼 música" : "🎙️ voz"}</div>
      <div>Reloj vs servidor: ${Math.round(serverTimeOffset)} ms</div>
    `;
  } catch (error) {
    console.warn("No se pudieron leer las estadísticas", error);
  }
}

function saveLocal() {
  // El chat no se guarda en el equipo: es de la clase, no del navegador.
  const { responses, ...guardable } = appState;
  localStorage.setItem(STORAGE_KEY, JSON.stringify({
    ...guardable,
    savedAt: new Date().toISOString()
  }));
}

function loadLocal() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    appState = {
      ...appState,
      ...parsed,
      stage: null,
      resources: Array.isArray(parsed.resources) && parsed.resources.length ? parsed.resources : defaultResources,
      responses: []
    };
  } catch (error) {
    console.warn("No se pudo cargar localStorage", error);
  }
}

function activateTab(tabId) {
  dom.tabs.forEach(tab => tab.classList.toggle("active", tab.dataset.tab === tabId));
  document.querySelectorAll(".tab-content").forEach(content => {
    content.classList.toggle("active", content.id === tabId);
  });

  // La biblioteca se descarga solo cuando el docente abre Recursos.
  if (tabId === "tab-recursos" && appState.role === "docente" && !biblioLoaded) {
    initBiblioteca();
  }
}

function copyLink() {
  const link = buildInviteUrl();
  navigator.clipboard?.writeText(link).then(() => {
    toast("Enlace de estudiante copiado. Envíalo al otro dispositivo.");
  }).catch(() => {
    window.prompt("Copia este enlace:", link);
  });
}

// Enlace de invitación: el destinatario entra siempre como ESTUDIANTE.
// No lleva el nombre del docente; el invitado se conecta de una con sesión anónima.
function buildInviteUrl() {
  const url = new URL(location.href);
  url.searchParams.set("room", normalizeRoom(dom.roomName.value || appState.room || makeRoomName()));
  url.searchParams.set("role", "estudiante");
  url.searchParams.delete("name");
  return url.toString();
}

function buildClassUrl(includeName) {
  const url = new URL(location.href);
  url.searchParams.set("room", normalizeRoom(dom.roomName.value || appState.room || makeRoomName()));

  if (includeName) {
    url.searchParams.set("name", appState.displayName || dom.displayName.value.trim() || "Participante");
    url.searchParams.set("role", appState.role || dom.role.value || "docente");
  } else {
    url.searchParams.delete("name");
    url.searchParams.delete("role");
  }

  return url.toString();
}

function makeRoomName() {
  const date = new Date();
  const stamp = [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0")
  ].join("");
  return `musicala-aula-${stamp}-${Math.random().toString(36).slice(2, 7)}`;
}

function normalizeRoom(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9-_]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80) || makeRoomName();
}

function cryptoId() {
  if (window.crypto?.randomUUID) return window.crypto.randomUUID();
  return Math.random().toString(36).slice(2) + Date.now().toString(36);
}

function labelRole(role) {
  return {
    docente: "Docente",
    estudiante: "Estudiante",
    observador: "Observador"
  }[role] || role || "Participante";
}

function formatDate(value) {
  try {
    return new Intl.DateTimeFormat("es-CO", {
      dateStyle: "medium",
      timeStyle: "short"
    }).format(new Date(value));
  } catch {
    return value;
  }
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function linkify(value) {
  return value.replace(
    /(https?:\/\/[^\s]+)/g,
    '<a href="$1" target="_blank" rel="noreferrer">$1</a>'
  );
}

let toastTimer = null;
function toast(message, ms = 3500) {
  clearTimeout(toastTimer);
  dom.toast.textContent = message;
  dom.toast.classList.add("show");
  toastTimer = setTimeout(() => dom.toast.classList.remove("show"), ms);
}
