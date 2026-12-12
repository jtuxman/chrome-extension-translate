importScripts("drive.js", "enriquecer.js");

// Service worker: coordina la traducción (según el motor configurado) y
// persiste el vocabulario.

const STORAGE_KEY = "vocabulario";

const CONFIG_POR_DEFECTO = {
  motor: "mymemory",
  sourceLang: "en",
  targetLang: "es",
  libre: { url: "https://libretranslate.com/translate", apiKey: "" },
  deepl: { apiKey: "", plan: "free" },
  google: { apiKey: "" },
  gemini: { apiKey: "" },
  apariencia: { tamanoLetra: 14 },
};

// Canal con el documento offscreen que ejecuta el OCR.
let puertoOcr = null;
const pendientesOcr = new Map();

chrome.runtime.onConnect.addListener((puerto) => {
  if (!puerto || puerto.name !== "ocr") return;
  puertoOcr = puerto;

  puerto.onMessage.addListener((mensaje) => {
    if (!mensaje || !pendientesOcr.has(mensaje.id)) return;
    const pendiente = pendientesOcr.get(mensaje.id);
    pendientesOcr.delete(mensaje.id);
    pendiente.resolve(mensaje);
  });

  puerto.onDisconnect.addListener(() => {
    if (puertoOcr === puerto) puertoOcr = null;
    for (const [id, pendiente] of pendientesOcr) {
      if (pendiente.puerto !== puerto) continue;
      pendientesOcr.delete(id);
      pendiente.reject(new Error("Se interrumpió la lectura del recuadro"));
    }
  });
});

// El clic en el icono abre el panel (lo hace Chrome en ese mismo gesto).
// El panel solo está habilitado en la pestaña activa: al cambiar, se cierra.
let pestanaDelPanel = null;

function configurarPanelPorPestana() {
  if (!chrome.sidePanel) return;
  if (chrome.sidePanel.setPanelBehavior) {
    chrome.sidePanel
      .setPanelBehavior({ openPanelOnActionClick: true })
      .catch((err) => console.warn("No se pudo configurar el panel:", err));
  }
  chrome.sidePanel
    .setOptions({ enabled: false })
    .catch((err) => console.warn("No se pudo desactivar el panel global:", err));
  chrome.tabs.query({ active: true, lastFocusedWindow: true }, (tabs) => {
    if (tabs && tabs[0] && tabs[0].id != null) activarPanelEn(tabs[0].id);
  });
}

function activarPanelEn(tabId) {
  if (!chrome.sidePanel || tabId == null) return;
  const anterior = pestanaDelPanel;
  pestanaDelPanel = tabId;
  const dejarAtras =
    anterior != null && anterior !== tabId
      ? chrome.sidePanel.setOptions({ tabId: anterior, enabled: false })
      : Promise.resolve();
  dejarAtras
    .catch(() => {})
    .then(() =>
      chrome.sidePanel.setOptions({
        tabId,
        path: "sidepanel.html",
        enabled: true,
      })
    )
    .catch((err) => console.warn("No se pudo preparar el panel de esta pestaña:", err));
}

configurarPanelPorPestana();

chrome.tabs.onActivated.addListener((info) => {
  activarPanelEn(info.tabId);
});

chrome.runtime.onInstalled.addListener((detalle) => {
  configurarPanelPorPestana();
  configurarRedireccionPdf();
  sincronizarIcono();
  sincronizarDrive().catch((error) => console.warn("Drive:", error));
  if (detalle && (detalle.reason === "install" || detalle.reason === "update")) {
    recargarPestanaActual().catch((error) => console.warn("Recarga:", error));
  }
});

chrome.runtime.onStartup.addListener(() => {
  configurarPanelPorPestana();
  configurarRedireccionPdf();
  sincronizarIcono();
});

// El icono de la barra muestra el estado: verde cuando la traducción está
// activa y rojo cuando está inhabilitada (mismo interruptor del panel).
function actualizarIcono(activa) {
  if (!chrome.action || !chrome.action.setIcon) return;
  const sufijo = activa ? "" : "-rojo";
  chrome.action
    .setIcon({
      path: {
        16: "icons/icon16" + sufijo + ".png",
        48: "icons/icon48" + sufijo + ".png",
        128: "icons/icon128" + sufijo + ".png",
      },
    })
    .catch(() => {});
}

async function sincronizarIcono() {
  try {
    const { avocActiva } = await chrome.storage.local.get("avocActiva");
    actualizarIcono(avocActiva !== false);
  } catch (error) {
    actualizarIcono(true);
  }
}

sincronizarIcono();

chrome.storage.onChanged.addListener((cambios, area) => {
  if (area !== "local" || !cambios.avocActiva) return;
  actualizarIcono(cambios.avocActiva.newValue !== false);
});

// Abrir los PDF en nuestro visor (visor.html), donde el texto es seleccionable
// y el traductor funciona igual que en una página web. El visor de PDF nativo
// de Chrome no deja leer la selección desde la extensión.
const REGLA_PDF_HTTP = 1;
const REGLA_PDF_FILE = 2;
const REGLA_PDF_TIPO = 3;

async function configurarRedireccionPdf() {
  if (!chrome.declarativeNetRequest || !chrome.declarativeNetRequest.updateDynamicRules) {
    return;
  }
  const visor = chrome.runtime.getURL("visor.html");
  try {
    await chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: [REGLA_PDF_HTTP, REGLA_PDF_FILE, REGLA_PDF_TIPO],
      addRules: [
        // 1) URLs que terminan en .pdf (se redirigen antes de la petición).
        {
          id: REGLA_PDF_HTTP,
          priority: 1,
          action: {
            type: "redirect",
            redirect: { regexSubstitution: visor + "?archivo=\\1" },
          },
          condition: {
            regexFilter: "^(https?://[^#]*\\.[pP][dD][fF]([?#].*)?)$",
            resourceTypes: ["main_frame"],
          },
        },
        // 2) Archivos locales .pdf (requiere "Permitir acceso a URL de archivos").
        {
          id: REGLA_PDF_FILE,
          priority: 1,
          action: {
            type: "redirect",
            redirect: { regexSubstitution: visor + "?archivo=\\1" },
          },
          condition: {
            regexFilter: "^(file://[^#]*\\.[pP][dD][fF]([?#].*)?)$",
            resourceTypes: ["main_frame"],
          },
        },
        // 3) Cualquier página cuyo contenido sea un PDF (aunque la URL no
        // termine en .pdf). Se evalúa al recibir las cabeceras de respuesta.
        {
          id: REGLA_PDF_TIPO,
          priority: 1,
          action: {
            type: "redirect",
            redirect: { regexSubstitution: visor + "?archivo=\\1" },
          },
          condition: {
            regexFilter: "^(https?://[^#]*)$",
            resourceTypes: ["main_frame"],
            responseHeaders: [
              { header: "content-type", values: ["application/pdf*", "application/x-pdf*"] },
            ],
          },
        },
      ],
    });
  } catch (error) {
    console.warn("No se pudo configurar la redirección de PDF:", error);
  }
}

// Excepción de un solo uso: deja pasar la dirección exacta del PDF para que
// la abra el lector del navegador, y luego vuelve a redirigir los demás.
const REGLA_PDF_NATIVO = 100;

function filtroUrlExacta(url) {
  const sinFragmento = String(url).split("#")[0];
  return "|" + sinFragmento.replace(/[\\|^*]/g, "\\$&") + "|";
}

function esVisorPropio(url) {
  return typeof url === "string" && url.indexOf(chrome.runtime.getURL("visor.html")) === 0;
}

function abrioLectorNativo(url) {
  return !!url && url !== "about:blank" && !esVisorPropio(url);
}

function esperarCargaDePestana(tabId, ms) {
  return new Promise((resolve) => {
    let listo = false;
    const acabar = (url) => {
      if (listo) return;
      listo = true;
      clearTimeout(reloj);
      chrome.tabs.onUpdated.removeListener(alCambiar);
      chrome.tabs.onRemoved.removeListener(alCerrar);
      resolve(url || "");
    };
    const alCambiar = (id, info) => {
      if (id !== tabId || info.status !== "complete") return;
      chrome.tabs.get(tabId).then((tab) => acabar(tab && tab.url)).catch(() => acabar(""));
    };
    const alCerrar = (id) => {
      if (id === tabId) acabar("");
    };
    const reloj = setTimeout(() => {
      chrome.tabs.get(tabId).then((tab) => acabar(tab && tab.url)).catch(() => acabar(""));
    }, ms);
    chrome.tabs.onUpdated.addListener(alCambiar);
    chrome.tabs.onRemoved.addListener(alCerrar);
  });
}

async function permitirPdfNativo(url) {
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [REGLA_PDF_NATIVO],
    addRules: [
      {
        id: REGLA_PDF_NATIVO,
        priority: 2,
        action: { type: "allow" },
        condition: {
          urlFilter: filtroUrlExacta(url),
          resourceTypes: ["main_frame"],
        },
      },
    ],
  });
}

async function retirarPermisoPdfNativo() {
  if (!chrome.declarativeNetRequest) return;
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [REGLA_PDF_NATIVO],
  });
}

async function abrirPdfNativo(url) {
  if (!url) return { ok: false, error: "No hay un PDF para abrir." };
  if (!chrome.declarativeNetRequest || !chrome.declarativeNetRequest.updateSessionRules) {
    return { ok: false, error: "El navegador no permite saltar el visor propio." };
  }

  await permitirPdfNativo(url);
  let tab;
  let destino = "";
  try {
    tab = await chrome.tabs.create({ url, active: true });
    destino = await esperarCargaDePestana(tab.id, 12000);
    if (abrioLectorNativo(destino)) return { ok: true };
  } finally {
    await retirarPermisoPdfNativo().catch(() => {});
  }

  if (!tab || tab.id == null || !destino) {
    return { ok: false, error: "No se pudo abrir la pestaña." };
  }

  // La excepción no alcanzó (pasa con PDF cuya dirección no termina en .pdf).
  // Se quitan un momento las redirecciones y se vuelve a cargar esa pestaña.
  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: [REGLA_PDF_HTTP, REGLA_PDF_FILE, REGLA_PDF_TIPO],
  });
  try {
    await chrome.tabs.update(tab.id, { url });
    await esperarCargaDePestana(tab.id, 12000);
  } finally {
    await configurarRedireccionPdf();
  }
  return { ok: true };
}

function esPaginaNormal(url) {
  return /^https?:/i.test(url || "") || /^file:/i.test(url || "");
}

async function recargarPestanaActual() {
  const [activa] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  let pestana = activa && esPaginaNormal(activa.url) ? activa : null;
  if (!pestana && activa && activa.windowId != null) {
    const delVentana = await chrome.tabs.query({ windowId: activa.windowId });
    pestana = delVentana.filter((tab) => esPaginaNormal(tab.url)).pop() || null;
  }
  if (pestana && pestana.id != null) await chrome.tabs.reload(pestana.id);
}

function acotarApariencia(apariencia) {
  const letra = Number((apariencia || {}).tamanoLetra);
  return {
    tamanoLetra: Math.min(22, Math.max(12, Number.isFinite(letra) ? letra : 14)),
  };
}

// Escucha los mensajes del content script y de la página de opciones.
chrome.runtime.onMessage.addListener((mensaje, sender, sendResponse) => {
  if (mensaje && mensaje.tipo === "traducir") {
    manejarTraduccion(mensaje, sender)
      .then((resultado) => sendResponse(resultado))
      .catch((error) => {
        console.error("Error al traducir:", error);
        sendResponse({ ok: false, error: String(error) });
      });
    return true; // respuesta asíncrona
  }

  if (mensaje && mensaje.tipo === "descartar") {
    descartarDelVocabulario(mensaje.deshacer)
      .then((resultado) => sendResponse(resultado))
      .catch((error) => sendResponse({ ok: false, error: String(error) }));
    return true;
  }

  if (mensaje && mensaje.tipo === "probar") {
    manejarPrueba(mensaje)
      .then((resultado) => sendResponse(resultado))
      .catch((error) => sendResponse({ ok: false, error: String(error) }));
    return true; // respuesta asíncrona
  }

  if (mensaje && mensaje.tipo === "drive-estado") {
    estadoDrive()
      .then((resultado) => sendResponse(resultado))
      .catch((error) => responderErrorDrive(error, sendResponse));
    return true;
  }

  if (mensaje && mensaje.tipo === "drive-conectar") {
    conectarDrive()
      .then((resultado) => sendResponse(resultado))
      .catch((error) => responderErrorDrive(error, sendResponse));
    return true;
  }

  if (mensaje && mensaje.tipo === "drive-desconectar") {
    desconectarDrive()
      .then((resultado) => sendResponse(resultado))
      .catch((error) => responderErrorDrive(error, sendResponse));
    return true;
  }

  if (mensaje && mensaje.tipo === "drive-sincronizar") {
    sincronizarDrive()
      .then((resultado) => sendResponse(resultado))
      .catch((error) => responderErrorDrive(error, sendResponse));
    return true;
  }

  if (mensaje && mensaje.tipo === "detalle-reponer") {
    reponerColaDetalle()
      .then(() => sendResponse({ ok: true }))
      .catch((error) => sendResponse({ ok: false, error: String(error) }));
    return true;
  }

  if (mensaje && mensaje.tipo === "detalle-reintentar") {
    reintentarDetalle(mensaje.clave)
      .then((resultado) => sendResponse(resultado))
      .catch((error) => sendResponse({ ok: false, error: String(error) }));
    return true;
  }

  if (mensaje && mensaje.tipo === "abrir-pdf-nativo") {
    abrirPdfNativo(mensaje.url)
      .then((resultado) => sendResponse(resultado))
      .catch((error) => sendResponse({ ok: false, error: String(error.message || error) }));
    return true;
  }

  if (mensaje && mensaje.tipo === "reconocer") {
    manejarReconocimiento(mensaje, sender)
      .then((resultado) => sendResponse(resultado))
      .catch((error) => {
        console.error("Error al reconocer:", error);
        sendResponse({ ok: false, error: String(error.message || error) });
      });
    return true; // respuesta asíncrona
  }

  return false;
});

// --- Flujo principal de traducción -----------------------------------------

async function manejarTraduccion(mensaje, sender) {
  const texto = (mensaje.texto || "").trim();
  const contexto = (mensaje.contexto || "").trim();
  const url = (sender && sender.tab && sender.tab.url) || mensaje.url || "";

  if (!texto) {
    return { ok: false, error: "Texto vacío" };
  }

  const config = await obtenerConfig();
  const variantesP = variantesDe(texto, config);
  const traduccion = (await traducir(texto, config)).replace(/\s+[-–—]+\s*$/, "");
  const variantes = completarVariantes(traduccion, await variantesP);
  const deshacer = await guardarEnVocabulario({ texto, traduccion, contexto, url, variantes });

  // Qué copiar al portapapeles: si el texto original ya está en español, solo
  // el texto; si está en inglés (u otro idioma), la traducción y el original.
  const idioma = await detectarIdioma(texto);
  const esEspanol = !!idioma && idioma.toLowerCase().startsWith("es");
  const textoCopiar = esEspanol ? texto : traduccion + "\n" + texto;

  const ficha = await fichaDe(texto);
  const detalle = {
    acepciones: (ficha && ficha.acepciones) || [],
    ejemplos: (ficha && ficha.ejemplos) || [],
  };
  const detallePendiente = !esEspanol && sirveParaDetalle(texto) && necesitaDetalle(ficha || { palabra: texto });
  if (detallePendiente) programarEnriquecimiento(texto.toLowerCase());

  return {
    ok: true,
    traduccion,
    variantes,
    idioma,
    esEspanol,
    textoCopiar,
    deshacer,
    detalle,
    detallePendiente,
  };
}

async function fichaDe(texto) {
  const almacen = await chrome.storage.local.get(STORAGE_KEY);
  return (almacen[STORAGE_KEY] || {})[texto.toLowerCase()] || null;
}

// Detecta el idioma del texto para decidir qué se copia al portapapeles.
// Usa señales fuertes del español y, si no, la API chrome.i18n.detectLanguage.
async function detectarIdioma(texto) {
  const limpio = String(texto || "").trim();
  if (!limpio) return null;

  // Signos y letras exclusivos del español: señal muy fiable.
  if (/[¿¡ñ]/i.test(limpio)) return "es";

  if (chrome.i18n && typeof chrome.i18n.detectLanguage === "function") {
    try {
      const resultado = await chrome.i18n.detectLanguage(limpio);
      const lenguas = (resultado && resultado.languages) || [];
      if (lenguas.length && lenguas[0] && lenguas[0].language) {
        return lenguas[0].language;
      }
    } catch (error) {
      // Si la detección falla, se trata como "no español" (caso inglés).
    }
  }
  return null;
}

// Prueba desde la página de opciones: traduce un texto fijo y NO guarda nada.
// Usa la config que viene en el mensaje (todavía sin guardar) o la almacenada.
async function manejarPrueba(mensaje) {
  const config = mensaje.config
    ? fusionarConfig(CONFIG_POR_DEFECTO, mensaje.config)
    : await obtenerConfig();
  const traduccion = await traducir("hello", config);
  return { ok: true, traduccion };
}

// --- Configuración ----------------------------------------------------------

async function obtenerConfig() {
  const { config } = await chrome.storage.sync.get("config");
  return fusionarConfig(CONFIG_POR_DEFECTO, config || {});
}

function fusionarConfig(base, extra) {
  return {
    ...base,
    ...extra,
    libre: { ...base.libre, ...(extra.libre || {}) },
    deepl: { ...base.deepl, ...(extra.deepl || {}) },
    google: { ...base.google, ...(extra.google || {}) },
    gemini: { ...base.gemini, ...(extra.gemini || {}) },
    apariencia: acotarApariencia({ ...base.apariencia, ...(extra.apariencia || {}) }),
  };
}

// --- Despachador de motores -------------------------------------------------

// Se consultan a la vez los motores disponibles. Si el elegido tarda o falla,
// responde el primero de los demás que entregue una traducción real.
const TIEMPO_MOTOR_MS = 5000;
const ESPERA_PREFERIDO = { deepl: 700, google: 700, chrome: 500 };

async function traducir(texto, config) {
  const preferido = config.motor || "mymemory";
  const control = new AbortController();
  const motores = ["gtx", "mymemory"];
  if (config.libre && config.libre.url) motores.push("libretranslate");
  if (config.deepl && config.deepl.apiKey) motores.push("deepl");
  if (config.google && config.google.apiKey) motores.push("google");

  const tareas = motores.map((motor) => ({
    motor,
    promesa: conTiempo(traducirMotor(motor, texto, config, control.signal), TIEMPO_MOTOR_MS),
  }));
  // Chrome se suma a la carrera sin retrasar a los demás: primero se comprueba
  // si el modelo ya está descargado.
  tareas.push({
    motor: "chrome",
    promesa: conTiempo(
      chromePuedeTraducir(config).then((puede) => {
        if (!puede) throw new Error("Chrome no está listo para traducir");
        return traducirChrome(texto, config);
      }),
      TIEMPO_MOTOR_MS
    ),
  });
  try {
    return await primeraRespuesta(tareas, texto, preferido);
  } finally {
    control.abort();
  }
}

async function chromePuedeTraducir(config) {
  const TranslatorAPI =
    (typeof self !== "undefined" && self.Translator) ||
    (typeof Translator !== "undefined" ? Translator : null);
  if (!TranslatorAPI || typeof TranslatorAPI.availability !== "function") return false;
  try {
    const estado = await conTiempo(
      TranslatorAPI.availability({
        sourceLanguage: config.sourceLang,
        targetLanguage: config.targetLang,
      }),
      1500
    );
    return estado === "available";
  } catch (error) {
    return false;
  }
}

function traducirMotor(motor, texto, config, signal) {
  switch (motor) {
    case "gtx":
      return traducirGooglePublico(texto, config, signal);
    case "libretranslate":
      return traducirLibre(texto, config, signal);
    case "chrome":
      return traducirChrome(texto, config);
    case "deepl":
      return traducirDeepL(texto, config, signal);
    case "google":
      return traducirGoogle(texto, config, signal);
    case "mymemory":
    default:
      return traducirMyMemory(texto, config, signal);
  }
}

function conTiempo(promesa, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Tardó demasiado")), ms);
    Promise.resolve(promesa).then(
      (valor) => {
        clearTimeout(timer);
        resolve(valor);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

// Aviso de cupo agotado o el texto original devuelto sin traducir.
function esTraduccionUtil(origen, traduccion) {
  const texto = String(traduccion || "").trim();
  if (!texto) return false;
  if (/MYMEMORY WARNING|QUERY LENGTH LIMIT|INVALID LANGUAGE PAIR|EXAMPLE REQUEST/i.test(texto)) {
    return false;
  }
  return texto.toLowerCase() !== String(origen || "").trim().toLowerCase();
}

function primeraRespuesta(tareas, origen, preferido) {
  return new Promise((resolve, reject) => {
    let pendientes = tareas.length;
    let resuelto = false;
    let respaldo = "";
    let espera = null;
    const errores = [];
    const copias = [];

    if (!pendientes) {
      reject(new Error("No hay motores de traducción disponibles"));
      return;
    }

    function usar(texto) {
      if (resuelto) return;
      resuelto = true;
      clearTimeout(espera);
      resolve(texto);
    }

    function cerrar() {
      if (resuelto) return;
      if (respaldo) {
        usar(respaldo);
        return;
      }
      // Palabra igual en los dos idiomas ("hotel"): se acepta la copia.
      if (copias.length) {
        usar(copias[0]);
        return;
      }
      reject(errores[0] || new Error("No se pudo traducir"));
    }

    for (const tarea of tareas) {
      Promise.resolve(tarea.promesa)
        .then((traduccion) => {
          const limpia = String(traduccion || "").trim();
          if (esTraduccionUtil(origen, limpia)) {
            if (tarea.motor === preferido) {
              usar(limpia);
              return;
            }
            if (!respaldo) {
              respaldo = limpia;
              const pausa = ESPERA_PREFERIDO[preferido] || 0;
              if (pausa === 0) usar(limpia);
              else espera = setTimeout(() => usar(respaldo), pausa);
            }
            return;
          }
          if (limpia && !/MYMEMORY WARNING|QUERY LENGTH LIMIT|INVALID LANGUAGE PAIR/i.test(limpia)) {
            copias.push(limpia);
          } else if (limpia) {
            errores.push(new Error(limpia.slice(0, 180)));
          }
        })
        .catch((error) => errores.push(error))
        .finally(() => {
          pendientes--;
          if (pendientes === 0) cerrar();
        });
    }
  });
}

async function traducirGooglePublico(texto, config, signal) {
  const endpoint = new URL("https://translate.googleapis.com/translate_a/single");
  endpoint.searchParams.set("client", "gtx");
  endpoint.searchParams.set("sl", config.sourceLang || "en");
  endpoint.searchParams.set("tl", config.targetLang || "es");
  endpoint.searchParams.set("dt", "t");
  endpoint.searchParams.set("q", texto);

  const respuesta = await fetch(endpoint.toString(), { signal });
  if (!respuesta.ok) throw new Error("Google público HTTP " + respuesta.status);
  const datos = await respuesta.json();
  const traduccion = ((datos && datos[0]) || []).map((parte) => (parte && parte[0]) || "").join("");
  if (!traduccion.trim()) throw new Error("Google público: sin traducción");
  return traduccion;
}

async function traducirMyMemory(texto, config, signal) {
  const endpoint = new URL("https://api.mymemory.translated.net/get");
  endpoint.searchParams.set("q", texto);
  endpoint.searchParams.set(
    "langpair",
    config.sourceLang + "|" + config.targetLang
  );

  const respuesta = await fetch(endpoint.toString(), { signal });
  if (!respuesta.ok) throw new Error("MyMemory HTTP " + respuesta.status);

  const datos = await respuesta.json();
  const traduccion = datos?.responseData?.translatedText;
  if (!traduccion) throw new Error("MyMemory: respuesta sin traducción");
  return traduccion;
}

async function traducirLibre(texto, config, signal) {
  const url = config.libre.url || CONFIG_POR_DEFECTO.libre.url;
  const cuerpo = {
    q: texto,
    source: config.sourceLang,
    target: config.targetLang,
    format: "text",
  };
  if (config.libre.apiKey) cuerpo.api_key = config.libre.apiKey;

  const respuesta = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(cuerpo),
    signal,
  });
  if (!respuesta.ok) throw new Error("LibreTranslate HTTP " + respuesta.status);

  const datos = await respuesta.json();
  if (!datos.translatedText) {
    throw new Error("LibreTranslate: " + (datos.error || "sin traducción"));
  }
  return datos.translatedText;
}

async function traducirChrome(texto, config) {
  // API Translator integrada (experimental). Disponible en Chrome reciente.
  const TranslatorAPI =
    (typeof self !== "undefined" && self.Translator) ||
    (typeof Translator !== "undefined" ? Translator : null);

  if (!TranslatorAPI || typeof TranslatorAPI.create !== "function") {
    throw new Error(
      "La API Translator de Chrome no está disponible en este navegador."
    );
  }

  const opciones = {
    sourceLanguage: config.sourceLang,
    targetLanguage: config.targetLang,
  };

  if (typeof TranslatorAPI.availability === "function") {
    const estado = await TranslatorAPI.availability(opciones);
    if (estado === "unavailable") {
      throw new Error(
        "Chrome no puede traducir " +
          config.sourceLang +
          "→" +
          config.targetLang +
          " en este dispositivo."
      );
    }
  }

  const traductor = await TranslatorAPI.create(opciones);
  const traduccion = await traductor.translate(texto);
  if (!traduccion) throw new Error("Chrome: respuesta sin traducción");
  return traduccion;
}

async function traducirDeepL(texto, config, signal) {
  if (!config.deepl.apiKey) throw new Error("Falta la API key de DeepL");

  const base =
    config.deepl.plan === "pro"
      ? "https://api.deepl.com/v2/translate"
      : "https://api-free.deepl.com/v2/translate";

  const params = new URLSearchParams();
  params.set("text", texto);
  params.set("source_lang", config.sourceLang.toUpperCase());
  params.set("target_lang", config.targetLang.toUpperCase());

  const respuesta = await fetch(base, {
    method: "POST",
    headers: {
      Authorization: "DeepL-Auth-Key " + config.deepl.apiKey,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: params.toString(),
    signal,
  });
  if (!respuesta.ok) throw new Error("DeepL HTTP " + respuesta.status);

  const datos = await respuesta.json();
  const traduccion = datos?.translations?.[0]?.text;
  if (!traduccion) throw new Error("DeepL: respuesta sin traducción");
  return traduccion;
}

async function traducirGoogle(texto, config, signal) {
  if (!config.google.apiKey) throw new Error("Falta la API key de Google");

  const endpoint = new URL("https://translation.googleapis.com/language/translate/v2");
  endpoint.searchParams.set("key", config.google.apiKey);

  const respuesta = await fetch(endpoint.toString(), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal,
    body: JSON.stringify({
      q: texto,
      source: config.sourceLang,
      target: config.targetLang,
      format: "text",
    }),
  });
  if (!respuesta.ok) throw new Error("Google HTTP " + respuesta.status);

  const datos = await respuesta.json();
  const traduccion = datos?.data?.translations?.[0]?.translatedText;
  if (!traduccion) throw new Error("Google: respuesta sin traducción");
  return traduccion;
}

// --- Persistencia del vocabulario -------------------------------------------

async function variantesDe(texto, config) {
  const limpio = String(texto || "").replace(/\s+/g, " ").trim();
  if (!limpio || limpio.length > 40 || limpio.split(" ").length > 3 || /[.!?]/.test(limpio)) {
    return [];
  }
  try {
    return await conTiempo(pedirVariantes(limpio, config), 1500);
  } catch (error) {
    return [];
  }
}

async function pedirVariantes(texto, config) {
  const endpoint = new URL("https://translate.googleapis.com/translate_a/single");
  endpoint.searchParams.set("client", "gtx");
  endpoint.searchParams.set("sl", config.sourceLang || "en");
  endpoint.searchParams.set("tl", config.targetLang || "es");
  endpoint.searchParams.set("dt", "bd");
  endpoint.searchParams.append("dt", "t");
  endpoint.searchParams.set("q", texto);
  const respuesta = await fetch(endpoint.toString());
  if (!respuesta.ok) return [];
  const datos = await respuesta.json();
  return leerVariantes(datos, texto);
}

const TIPOS_VARIANTE = {
  noun: "sustantivo",
  verb: "verbo",
  adjective: "adjetivo",
  adverb: "adverbio",
  pronoun: "pronombre",
  preposition: "preposición",
  conjunction: "conjunción",
  interjection: "interjección",
};

function leerVariantes(datos, origen) {
  const bloque = datos && datos[1];
  if (!Array.isArray(bloque)) return [];
  const buscada = origen.toLowerCase();
  const lista = [];
  for (const grupo of bloque) {
    if (!Array.isArray(grupo)) continue;
    const tipo = TIPOS_VARIANTE[grupo[0]] || "";
    for (const fila of grupo[2] || []) {
      const es = String((fila && fila[0]) || "").replace(/\s+/g, " ").trim();
      const reverso = ((fila && fila[1]) || []).map((item) => String(item).toLowerCase());
      const peso = Number(fila && fila[3]) || 0;
      if (!es || peso < 0.004) continue;
      if (reverso.length && !reverso.some((item) => item === buscada || item.includes(buscada))) continue;
      lista.push({ tipo, es, peso });
    }
  }
  lista.sort((a, b) => b.peso - a.peso);
  const unicas = [];
  for (const item of lista) {
    const clave = item.es.toLowerCase();
    if (unicas.some((otra) => otra.es.toLowerCase() === clave)) continue;
    unicas.push({ tipo: item.tipo, es: item.es });
    if (unicas.length >= 5) break;
  }
  return unicas;
}

function completarVariantes(principal, variantes) {
  const lista = [];
  const vista = new Set();
  function agregar(texto, tipo) {
    const es = String(texto || "").replace(/\s+[-–—]+\s*$/, "").replace(/\s+/g, " ").trim();
    const clave = es.toLowerCase();
    if (!es || vista.has(clave) || lista.length >= 5) return;
    vista.add(clave);
    lista.push({ tipo: tipo || "", es });
  }
  agregar(principal, "");
  for (const variante of variantes || []) agregar(variante.es, variante.tipo);
  return lista.length >= 2 ? lista : [];
}

async function guardarEnVocabulario({ texto, traduccion, contexto, url, variantes }) {
  const clave = texto.toLowerCase();
  const almacen = await chrome.storage.local.get(STORAGE_KEY);
  const vocabulario = almacen[STORAGE_KEY] || {};

  const existente = vocabulario[clave];
  const deshacer = { clave, nueva: !existente };
  if (existente) {
    existente.vecesVista = (existente.vecesVista || 1) + 1;
    existente.ultimaVez = new Date().toISOString();
    if (contexto) existente.contexto = contexto;
    if (url) existente.url = url;
    if (variantes && variantes.length) existente.variantes = variantes;
  } else {
    vocabulario[clave] = {
      palabra: texto,
      traduccion,
      contexto,
      url,
      fecha: new Date().toISOString(),
      ultimaVez: new Date().toISOString(),
      vecesVista: 1,
      variantes: variantes && variantes.length ? variantes : [],
    };
  }

  await chrome.storage.local.set({ [STORAGE_KEY]: vocabulario });
  return deshacer;
}

// Escape sobre la traducción: la palabra no cuenta. Si era nueva se borra con
// marca de borrado (para que Drive no la devuelva); si ya existía, sólo se
// resta la vez que se acaba de sumar.
async function descartarDelVocabulario(deshacer) {
  if (!deshacer || !deshacer.clave) return { ok: false };
  const almacen = await chrome.storage.local.get([STORAGE_KEY, "eliminadas"]);
  const vocabulario = almacen[STORAGE_KEY] || {};
  const eliminadas = almacen.eliminadas || {};
  const item = vocabulario[deshacer.clave];
  if (!item) return { ok: true };

  if (deshacer.nueva) {
    delete vocabulario[deshacer.clave];
    eliminadas[deshacer.clave] = new Date().toISOString();
  } else {
    item.vecesVista = Math.max(1, (item.vecesVista || 1) - 1);
  }
  await chrome.storage.local.set({ [STORAGE_KEY]: vocabulario, eliminadas });
  return { ok: true };
}

// --- Texto dentro de un recorte de pantalla --------------------------------

async function manejarReconocimiento(mensaje, sender) {
  const rect = mensaje.rect;
  const viewport = mensaje.viewport;
  if (!rect || rect.width < 2 || rect.height < 2) {
    return { ok: false, error: "Recuadro demasiado pequeño" };
  }
  if (!viewport || !viewport.width || !viewport.height) {
    return { ok: false, error: "No se pudo medir la pantalla" };
  }
  if (!sender || !sender.tab) {
    return { ok: false, error: "No hay pestaña activa" };
  }

  let captura;
  try {
    captura = await chrome.tabs.captureVisibleTab(sender.tab.windowId, {
      format: "png",
    });
  } catch (error) {
    throw new Error("No se pudo capturar la pantalla: " + (error.message || error));
  }

  const recorte = await recortarCaptura(captura, rect, viewport);
  const texto = await reconocerEnOffscreen(recorte, rect.height);
  const limpio = limpiarTextoOcr(texto);
  if (!limpio) return { ok: false, error: "No se encontró texto en el recuadro" };
  return { ok: true, texto: limpio };
}

function limpiarTextoOcr(texto) {
  const limpio = String(texto || "")
    .replace(/[\u0000-\u001f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!limpio || !/[0-9A-Za-zÁÉÍÓÚÜÑáéíóúüñ]/.test(limpio)) return "";
  return limpio.slice(0, 500);
}

async function recortarCaptura(dataUrl, rect, viewport) {
  const respuesta = await fetch(dataUrl);
  if (!respuesta.ok) throw new Error("No se pudo leer la captura");
  const bitmap = await createImageBitmap(await respuesta.blob());
  try {
    if (!bitmap.width || !bitmap.height) {
      throw new Error("La captura llegó vacía");
    }
    const escalaX = bitmap.width / viewport.width;
    const escalaY = bitmap.height / viewport.height;
    const sx = acotar(Math.round(rect.x * escalaX), 0, bitmap.width - 1);
    const sy = acotar(Math.round(rect.y * escalaY), 0, bitmap.height - 1);
    const sw = acotar(Math.round(rect.width * escalaX), 1, bitmap.width - sx);
    const sh = acotar(Math.round(rect.height * escalaY), 1, bitmap.height - sy);

    let dw = sw;
    let dh = sh;
    const ladoLargo = Math.max(sw, sh);
    if (ladoLargo < 900) {
      const factor = Math.min(3, 900 / ladoLargo);
      dw = Math.max(1, Math.round(sw * factor));
      dh = Math.max(1, Math.round(sh * factor));
    }
    if (dw > 1600) {
      const factor = 1600 / dw;
      dw = 1600;
      dh = Math.max(1, Math.round(dh * factor));
    }

    const canvas = new OffscreenCanvas(dw, dh);
    const ctx = canvas.getContext("2d");
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, dw, dh);
    const blob = await canvas.convertToBlob({ type: "image/png" });
    if (!blob) throw new Error("No se pudo recortar la captura");
    return await blobADataUrl(blob);
  } finally {
    bitmap.close();
  }
}

function acotar(valor, min, max) {
  return Math.min(max, Math.max(min, valor));
}

async function blobADataUrl(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const partes = [];
  const bloque = 8192;
  for (let i = 0; i < bytes.length; i += bloque) {
    const trozo = bytes.subarray(i, i + bloque);
    let binario = "";
    for (let j = 0; j < trozo.length; j++) binario += String.fromCharCode(trozo[j]);
    partes.push(binario);
  }
  return "data:image/png;base64," + btoa(partes.join(""));
}

let asegurandoOffscreen = null;

async function asegurarOffscreen() {
  if (!chrome.offscreen) {
    throw new Error("Esta versión de Chrome no puede leer texto en imágenes.");
  }
  if (await chrome.offscreen.hasDocument()) return;
  if (!asegurandoOffscreen) {
    asegurandoOffscreen = chrome.offscreen
      .createDocument({
        url: "ocr.html",
        reasons: ["WORKERS"],
        justification:
          "Reconocer el texto dentro de una captura de pantalla para traducirlo.",
      })
      .finally(() => {
        asegurandoOffscreen = null;
      });
  }
  try {
    await asegurandoOffscreen;
  } catch (error) {
    if (!(await chrome.offscreen.hasDocument())) throw error;
  }
}

async function reconocerEnOffscreen(dataUrl, alto) {
  await asegurarOffscreen();
  const inicio = Date.now();
  while (!puertoOcr && Date.now() - inicio < 5000) {
    await esperar(50);
  }
  if (!puertoOcr) throw new Error("El lector de imágenes no respondió");

  const id = Math.random().toString(36).slice(2);
  const puerto = puertoOcr;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (!pendientesOcr.has(id)) return;
      pendientesOcr.delete(id);
      reject(new Error("Tiempo agotado al leer el recuadro"));
    }, 40000);

    pendientesOcr.set(id, {
      puerto,
      resolve: (mensaje) => {
        clearTimeout(timer);
        if (mensaje && mensaje.ok) resolve(mensaje.texto || "");
        else reject(new Error((mensaje && mensaje.error) || "No se pudo leer el texto"));
      },
      reject: (error) => {
        clearTimeout(timer);
        reject(error);
      },
    });

    try {
      puerto.postMessage({ tipo: "ocr-imagen", id, dataUrl, alto });
    } catch (error) {
      clearTimeout(timer);
      pendientesOcr.delete(id);
      reject(error);
    }
  });
}

function esperar(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
