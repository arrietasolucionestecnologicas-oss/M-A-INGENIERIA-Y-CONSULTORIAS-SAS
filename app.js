'use strict';

/* ============================================================
   M&A Gestión de Pruebas — app.js
   Lógica de UI + cliente HTTP contra el backend Apps Script
   (backend-apps-script/Código.gs).
   ============================================================ */

// ---------------------------------------------------------------
// Configuración de conexión
// ---------------------------------------------------------------

/** Backend propio de M&A (transformadores/pruebas). Termina en /exec. */
const API_WEBHOOK_URL = "https://script.google.com/macros/s/AKfycbwhVAjRgkfyxFjjLM2-6wlfDuurzhS2HLW2A3gS_NKziW6fyMlXuXrwcTrjmp7oZG1Ufg/exec";

/** Servicio de autenticación: login, cambio de contraseña, creación de usuarios. */
const CONTROL_ACCESO_URL = "https://script.google.com/macros/s/AKfycby4K-qxW87hfd9Fy1wKHeyF8bic_Qo8clKfJ-ZuPg9zElNuc7XOe8qTgW8sUmJ9mnKjDA/exec";

/** Identificador de esta app dentro de Control de Acceso (fila en la hoja Config). */
const APP_ID = "MYA_PRUEBAS";

const TOLERANCE_PERCENT = 0.5;
const UNBALANCE_THRESHOLD = 5.0;
const UNBALANCE_OBSERVE_THRESHOLD = 2.0;
/** H-007 (auditoría 2026-12-05): redondea a 9 decimales SOLO para comparar contra un límite (espejo de cmpPercent_ en Código.gs). */
function cmpPercent_(x) { return Math.round(x * 1e9) / 1e9; }

/** Debe reflejar exactamente VECTOR_GROUP_MULTIPLIERS en Código.gs (calculateTtr_) —
 *  es la vista previa local del mismo cálculo que hace el backend al guardar. Si
 *  cambias un factor o agregas un grupo, cámbialo en los dos lados. */
const VECTOR_GROUP_MULTIPLIERS = {
  Dyn11: Math.sqrt(3), Dyn5: Math.sqrt(3), Dyn1: Math.sqrt(3), Dyn7: Math.sqrt(3),
  Yyn0: 1, Yyn6: 1, Dd0: 1,
  Yd1: 1 / Math.sqrt(3), Yd11: 1 / Math.sqrt(3),
  Ynd1: 1 / Math.sqrt(3), Ynd11: 1 / Math.sqrt(3)
};

/** Debe reflejar exactamente los umbrales de calculateOilAnalysis_ en Código.gs. */
const OIL_ACIDEZ_MAX = 0.15;
const OIL_TENSION_INTERFACIAL_MIN = 24;
const OIL_RIGIDEZ_MIN = 30;
const OIL_HUMEDAD_MAX = 35;
const OIL_PCB_LIMITE_PPM = 50; // Res. 222 de 2011, MinAmbiente
/** Criterios de REFERENCIA de M&A (brief v4.2); réplica de OIL_DENSIDAD_RANGO_ y oilExamenVisualCumple_ en Código.gs.
 *  La densidad la confirma el ingeniero: CUMPLE si min <= valor < max. */
const OIL_DENSIDAD_RANGO = { min: 0.84, max: 0.91 };
function oilExamenVisualCumple_(text) {
  var t = String(text == null ? '' : text).trim().toLowerCase();
  if (!t) return false;
  return /^(claro|limpio|brillante)/.test(t) && !/(turbi|sediment|con part|con impur)/.test(t);
}

const OIL_DGA_GASES = [
  { key: 'h2', label: 'Hidrógeno (H₂)' },
  { key: 'o2', label: 'Oxígeno (O₂)' },
  { key: 'n2', label: 'Nitrógeno (N₂)' },
  { key: 'ch4', label: 'Metano (CH₄)' },
  { key: 'co', label: 'Monóxido de carbono (CO)' },
  { key: 'co2', label: 'Dióxido de carbono (CO₂)' },
  { key: 'c2h2', label: 'Acetileno (C₂H₂)' },
  { key: 'c2h4', label: 'Etileno (C₂H₄)' },
  { key: 'c2h6', label: 'Etano (C₂H₆)' }
];

const OIL_PCB_AROCLORES = ['aroclor_1016', 'aroclor_1221', 'aroclor_1232', 'aroclor_1242', 'aroclor_1248', 'aroclor_1254', 'aroclor_1260'];

// ---------------------------------------------------------------
// Estado global de la aplicación
// ---------------------------------------------------------------

var state = {
  token: null,
  username: null,
  role: null,
  allowedApps: [],
  pendingOldUsuario: null,
  pendingOldPassword: null,
  sites: [],
  currentSiteId: null,
  currentSite: null,
  transformers: [],
  currentTransformerId: null,
  currentTransformer: null,
  currentTests: [],
  editingDraftTestId: null,
  editingTestType: null,
  pendingContextTarget: null,
  ttr: { currentTap: null, readings: {} },
  matrix: { taps: [] },
  wr: { currentTap: null, readings: {}, secondary: null },
  oil: { rigidez: null, humedad: null, acidez: null, tension: null },
  insulation: { windingTemperatureC: 20, phases: {} },
  documents: [],
  ofertas: [],
  currentOfertaId: null,
  calibraciones: [],
  currentCalibracionId: null
};

/** "12,5" -> 12.5. parseFloat NUNCA debe usarse directo sobre un input de usuario: se detiene en la coma y trunca el valor sin avisar. */
/** Valor en pesos escrito a la colombiana: acepta «12500000», «12.500.000», «12,500,000», «$ 12.500.000» o «1.250.000,50».
 *  Devuelve NaN si no es un número válido (el llamador debe avisar; nunca se guarda un valor adivinado). */
function parseMoneyCOP_(value) {
  if (value === null || value === undefined) return NaN;
  var s = String(value).trim().replace(/[$\s]/g, '');
  if (s === '') return NaN;
  if (!/^[0-9.,]+$/.test(s)) return NaN;
  var lastDot = s.lastIndexOf('.'), lastComma = s.lastIndexOf(',');
  if (lastDot >= 0 && lastComma >= 0) {
    // el último separador es el decimal; el otro es de miles
    var dec = lastDot > lastComma ? '.' : ',';
    var thou = dec === '.' ? ',' : '.';
    s = s.split(thou).join('').replace(dec, '.');
  } else if (lastDot >= 0 || lastComma >= 0) {
    var sep = lastDot >= 0 ? '.' : ',';
    var parts = s.split(sep);
    var tail3 = parts.slice(1).every(function (p) { return /^\d{3}$/.test(p); });
    var grupos = /^\d{1,3}$/.test(parts[0]) && tail3; // «12.500.000» / «1.234»: separador de miles
    if (parts.length > 2 && !grupos) return NaN;       // «12..5», «1.234.56»: ambiguo, no se adivina
    s = grupos ? parts.join('') : parts.join('.');
  }
  return /^\d+(\.\d+)?$/.test(s) ? parseFloat(s) : NaN;
}

function parseDecimal_(value) {
  if (value === null || value === undefined) return NaN;
  return parseFloat(String(value).trim().replace(',', '.'));
}

// ---------------------------------------------------------------
// Cliente HTTP contra Apps Script
//
// Dos particularidades del Web App que este cliente absorbe:
//  1. El transporte SIEMPRE responde 200 (Apps Script no permite fijar un
//     código de estado real) — el estado real viaja en body.status.
//  2. El POST usa Content-Type: text/plain;charset=utf-8 para evitar el
//     preflight de CORS al llamar desde GitHub Pages hacia script.google.com;
//     Código.gs parsea el cuerpo como JSON sin depender del content-type.
// ---------------------------------------------------------------

function ApiError(status, message) {
  this.name = 'ApiError';
  this.status = status;
  this.message = message;
}
ApiError.prototype = Object.create(Error.prototype);
ApiError.prototype.constructor = ApiError;

/** Reintento automático (2026-10-01, caso real en campo: "no se pudo guardar
 *  el equipo" sin ningún rastro ni en la base de datos ni en el registro de
 *  Ejecuciones de Apps Script — la petición nunca llegó a ejecutarse,
 *  rechazada por la infraestructura de Google antes de invocar el script).
 *
 *  GET siempre es seguro reintentar (solo lee, nunca duplica nada).
 *
 *  POST es el caso delicado: esta misma sesión confirmó varias veces que una
 *  respuesta "inválida" (`res.json()` falla porque el cuerpo es HTML, no
 *  JSON) a veces en realidad SÍ llegó a ejecutar la acción en el servidor —
 *  reintentar a ciegas en ese caso duplicaría el registro (un equipo, una
 *  prueba, una certificación). Por eso un POST SOLO se reintenta cuando
 *  `fetch()` nunca llegó a recibir ninguna respuesta (falla real de red:
 *  "Failed to fetch", sin conexión) — ahí sí se puede asumir con confianza
 *  que el servidor nunca se enteró. Cuando SÍ hubo respuesta pero no se pudo
 *  interpretar como JSON, un POST no se reintenta solo — sigue cayendo en el
 *  flujo existente de "quedó pendiente de sincronizar" con reintento manual
 *  (ver handleCreateTransformerSubmit/retryPendingTransformer_), que si
 *  vuelve a fallar reintenta el MISMO payload, no uno nuevo. */
var API_MAX_AUTO_RETRIES_ = 2;

function callApi(action, method, payload, _retryCount, opts) {
  _retryCount = _retryCount || 0;
  if (!state.token) {
    return Promise.reject(new ApiError(0, 'No hay una sesión activa (token ausente)'));
  }

  var body = Object.assign({ action: action, token: state.token }, payload || {});
  var request;

  // `opts.timeoutMs` (opcional): corta la espera y falla con un error claro en vez de dejar la pantalla esperando
  // indefinidamente (brief v5.1). Sin `opts` el comportamiento es el de siempre (sin tiempo límite).
  // `opts.onAttempt` (opcional) se llama al empezar CADA intento de la petición (incluidos los reintentos automáticos): así un
  // aviso de «tarda» se cuenta por petición y no por la acción completa.
  if (opts && opts.onAttempt) opts.onAttempt(_retryCount);
  var ctrl = (opts && opts.timeoutMs && typeof AbortController !== 'undefined') ? new AbortController() : null;
  var timeoutTimer = ctrl ? setTimeout(function () { ctrl.abort(); }, opts.timeoutMs) : null;
  function clearTimeoutTimer_() { if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = null; } }

  if (method === 'GET') {
    var qs = Object.keys(body)
      .filter(function (k) { return body[k] !== undefined && body[k] !== null && typeof body[k] !== 'object'; })
      .map(function (k) { return encodeURIComponent(k) + '=' + encodeURIComponent(body[k]); })
      .join('&');
    request = fetch(API_WEBHOOK_URL + '?' + qs, { method: 'GET', signal: ctrl ? ctrl.signal : undefined });
  } else {
    request = fetch(API_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(body),
      signal: ctrl ? ctrl.signal : undefined
    });
  }

  return request
    .then(function (res) {
      return res.json().catch(function () {
        var parseErr = new ApiError(0, 'El servidor respondió algo que no se pudo interpretar');
        parseErr.responseReceived = true; // sí hubo respuesta — solo no era JSON
        throw parseErr;
      });
    })
    .then(function (json) {
      clearTimeoutTimer_();
      if (json.status === 402) {
        showView('suspended');
        throw new ApiError(402, json.message || 'Servicio suspendido');
      }
      if (json.status === 403) {
        // Token inválido/expirado: no es un problema de facturación, así que se
        // regresa al login (no a la pantalla de "suspendido") con un aviso genérico.
        state.token = null;
        showView('login');
        var loginErr = document.getElementById('loginError');
        if (loginErr) setStatus_(loginErr, 'Tu sesión no es válida o expiró. Vuelve a iniciar sesión.', false, true);
        throw new ApiError(403, json.message || 'Sesión inválida');
      }
      if (json.status >= 400) {
        var statusErr = new ApiError(json.status, json.message || ('Error ' + json.status));
        statusErr.data = json.data; // p. ej. el 409 de equipo duplicado trae el equipo existente
        throw statusErr;
      }
      return json.data;
    })
    .catch(function (err) {
      var timedOut = !!(ctrl && ctrl.signal.aborted);
      clearTimeoutTimer_();
      var apiErr = err instanceof ApiError ? err
        : (timedOut ? new ApiError(0, 'La respuesta tardó más de ' + Math.round(opts.timeoutMs / 1000) + ' s')
          : new ApiError(0, 'No se pudo contactar el backend: ' + err.message));
      var responseReceived = !!(err instanceof ApiError && err.responseReceived);
      var isGet = method === 'GET';
      // Un tiempo agotado NO se reintenta solo (triplicaría la espera): la pantalla ofrece «Reintentar».
      apiErr.timedOut = timedOut;
      var canRetry = !timedOut && !(opts && opts.noRetry) && apiErr.status === 0 && _retryCount < API_MAX_AUTO_RETRIES_ && (isGet || !responseReceived);
      if (canRetry) {
        return new Promise(function (resolve) { setTimeout(resolve, 1200 * (_retryCount + 1)); })
          .then(function () { return callApi(action, method, payload, _retryCount + 1, opts); });
      }
      throw apiErr;
    });
}

/** Cliente para Control de Acceso (login, changePassword, createUser). Contrato distinto: {ok, ...}, no {status, ...}. */
function callAuthApi(action, payload) {
  var body = Object.assign({ action: action }, payload || {});
  return fetch(CONTROL_ACCESO_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify(body)
  }).then(function (res) { return res.json(); });
}

function mapAuthError_(code) {
  var map = {
    credenciales_incompletas: 'Completa usuario y contraseña',
    credenciales_invalidas: 'Usuario o contraseña incorrectos',
    usuario_inactivo: 'Este usuario está inactivo',
    servicio_suspendido: 'Servicio suspendido',
    datos_incompletos: 'Faltan datos obligatorios',
    password_muy_corta: 'La contraseña debe tener al menos 8 caracteres',
    usuario_ya_existe: 'Ese nombre de usuario ya existe',
    no_autorizado: 'No tienes permiso para esta acción',
    token_invalido: 'Tu sesión expiró, vuelve a iniciar sesión',
    usuario_no_encontrado: 'Usuario no encontrado',
    body_invalido: 'Solicitud inválida',
    accion_no_soportada: 'Acción no soportada'
  };
  return map[code] || code || 'Error desconocido';
}

// ---------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------

function escapeHtml_(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Mismo cuidado que fmtDatePdf_ en Código.gs: una fecha pura "YYYY-MM-DD"
 *  (ej. sample_date de un <input type="date">, sin componente de hora) se
 *  construye con new Date(año, mes-1, día) — en el timezone local del
 *  navegador, no UTC — porque new Date("2026-08-20") interpreta esa cadena
 *  como medianoche UTC y se corre un día atrás al mostrarla en un huso
 *  detrás de UTC (Bogotá, UTC-5). Un ISO completo con hora (created_at) o
 *  un Date real siguen su camino normal, sin este caso especial. Bug real
 *  encontrado al construir el modal de detalle de prueba — hasta ahora
 *  fmtDate_ nunca había recibido una fecha pura, solo timestamps
 *  completos, así que nadie lo había notado. */
function fmtDate_(iso) {
  if (!iso) return '—';
  var d;
  if (typeof iso === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(iso)) {
    var parts = iso.split('-');
    d = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
  } else {
    d = new Date(iso);
  }
  return isNaN(d.getTime()) ? iso : d.toLocaleDateString('es-CO', { year: 'numeric', month: 'short', day: 'numeric' });
}

/** Réplica de numOrDash_ en Código.gs — mismo criterio para mostrar datos
 *  crudos de una prueba en el modal de detalle que en el PDF: un número
 *  real se muestra tal cual, cualquier otra cosa (null/undefined/NaN) es "—". */
function numOrDash_(v) {
  return (typeof v === 'number' && !isNaN(v)) ? v : '—';
}

/** Mismo mapeo de severidad que verdictPillClass_, pero como modificador de
 *  `.verdict-banner` en vez de `.pill` — reusado por el modal de detalle de
 *  prueba para los 4 tipos. */
function verdictBannerClass_(verdict) {
  var cls = verdictPillClass_(verdict);
  return 'verdict-banner' + (cls !== 'neutral' ? ' ' + cls : '');
}

function verdictPillClass_(verdict) {
  if ((verdict && verdict.indexOf('APROBADO') === 0) || verdict === 'No contaminado') return 'success';
  if (verdict === 'RECHAZADO' || verdict === 'NO APROBADO' || verdict === 'REQUIERE REGENERACIÓN / CAMBIO' || (verdict && verdict.indexOf('Contaminado') === 0)) return 'danger';
  if (verdict === 'OBSERVADO' || verdict === 'REQUIERE TERMOVACÍO') return 'warning';
  return 'neutral'; // incluye 'REGISTRADO' (solo DGA, sin veredicto propio) y 'Sin datos'
}

/** Flujo de certificación (2026-09-05) — Borrador/Certificada/Rechazada,
 *  ver certifyTest_/rejectTest_ en Código.gs. */
function estadoCertificacionPillClass_(estado) {
  if (estado === 'Certificada') return 'success';
  if (estado === 'Rechazada') return 'danger';
  if (estado === 'Histórico') return 'neutral';
  return 'warning'; // Borrador
}

function setStatus_(el, message, ok, isError) {
  if (!el) return;
  el.hidden = !message;
  el.textContent = message || '';
  if (message && el.getAttribute('data-extra-class') === 'op-status') { // el aviso fijo se queda justo debajo de la barra superior (su alto cambia en celular)
    var tbH = 0;
    document.querySelectorAll('.topbar').forEach(function (tb) { tbH = Math.max(tbH, tb.offsetHeight); }); // hay varias barras (una por vista); solo la visible mide > 0
    if (tbH) document.documentElement.style.setProperty('--topbar-h', (tbH + 6) + 'px');
  }
  el.className = 'status-line' + (el.getAttribute('data-extra-class') ? ' ' + el.getAttribute('data-extra-class') : '') + (isError ? ' error' : (ok ? ' ok' : ''));
}

/** Aviso no bloqueante (patrón local-first): informa el resultado de un guardado
 *  en segundo plano sin interrumpir al técnico. Se retira solo, sin botón de cerrar. */
/** H-003: texto del aviso cuando la serie ya existe en el mismo cliente/proyecto: dice que NO se creó otro equipo e identifica el existente. */
function duplicateSerialMessage_(existing) {
  var e = existing || {};
  var det = [e.phase_type === 'MONOFASICO' ? 'Monofásico' : (e.phase_type === 'TRIFASICO' ? 'Trifásico' : ''), e.rated_power_kva ? e.rated_power_kva + ' kVA' : '', e.vector_group || ''].filter(Boolean).join(' · ');
  return 'La serie "' + (e.serial_number || '') + '" ya estaba registrada en este cliente' + (det ? ' (' + det + ')' : '') + '. No se creó un equipo nuevo: te abrimos el equipo que ya existe.';
}

function showToast_(message, type, duration) {
  var stack = document.getElementById('toastStack');
  if (!stack) {
    stack = document.createElement('div');
    stack.id = 'toastStack';
    stack.className = 'toast-stack';
    document.body.appendChild(stack);
  }
  var toast = document.createElement('div');
  toast.className = 'toast ' + (type || 'success');
  toast.textContent = message;
  stack.appendChild(toast);
  requestAnimationFrame(function () { toast.classList.add('show'); });
  var ms = duration || (type === 'error' ? 5000 : 2800);
  setTimeout(function () {
    toast.classList.remove('show');
    setTimeout(function () { toast.remove(); }, 300);
  }, ms);
}

/** Distingue un fallo de red/conexión de un error de validación del servidor,
 *  y deja explícito que las lecturas ingresadas NO se perdieron (se puede reintentar). */
function formatNetworkAwareError_(err) {
  if (err && err.status === 0) {
    return '⚠ Sin conexión con el servidor. Tus datos NO se perdieron: revisa la señal y presiona el botón de nuevo para reintentar. (' + err.message + ')';
  }
  return err ? err.message : 'Error desconocido';
}

/** Persistencia de borrador en localStorage: protege las lecturas de campo ante
 *  pérdida de conexión, recarga accidental o cierre de pestaña durante una visita. */
function saveDraft_(key, data) {
  try { localStorage.setItem(key, JSON.stringify(data)); } catch (e) { /* almacenamiento no disponible; se ignora */ }
}
function loadDraft_(key) {
  try { var v = localStorage.getItem(key); return v ? JSON.parse(v) : null; } catch (e) { return null; }
}
function clearDraft_(key) {
  try { localStorage.removeItem(key); } catch (e) { /* almacenamiento no disponible; se ignora */ }
}

/** Persistencia de sesión en `sessionStorage` (NO `localStorage`): sobrevive a
 *  un refresh de página pero muere al cerrar el navegador/pestaña — a
 *  diferencia del caché de listas, esto SÍ debe tener vida corta. */
function saveSession_() {
  try {
    sessionStorage.setItem('mya_session', JSON.stringify({
      token: state.token, username: state.username, role: state.role, allowedApps: state.allowedApps
    }));
  } catch (e) { /* almacenamiento no disponible; se ignora */ }
}
function loadSession_() {
  try { var v = sessionStorage.getItem('mya_session'); return v ? JSON.parse(v) : null; } catch (e) { return null; }
}
function clearSession_() {
  try { sessionStorage.removeItem('mya_session'); } catch (e) { /* almacenamiento no disponible; se ignora */ }
}

// ---------------------------------------------------------------
// Navegación entre vistas
// ---------------------------------------------------------------

/** Confirmación DENTRO de la página (Promise<boolean>). Sustituye a confirm(): los diálogos nativos están bloqueados en algunos
 *  navegadores (panel de Claude, navegadores integrados de apps) y entonces confirm() devuelve false sin mostrar nada. */
function appConfirm_(message, okLabel) {
  return new Promise(function (resolve) {
    var backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop open';
    var box = document.createElement('div');
    box.className = 'modal open';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    box.innerHTML = '<div class="modal-body"><p style="margin:0; white-space:pre-line; line-height:1.45;"></p>' +
      '<div style="display:flex; gap:8px; justify-content:flex-end; flex-wrap:wrap;">' +
      '<button type="button" class="btn" data-act="no">Cancelar</button>' +
      '<button type="button" class="btn primary" data-act="yes"></button></div></div>';
    box.querySelector('p').textContent = message;
    box.querySelector('[data-act="yes"]').textContent = okLabel || 'Aceptar';
    function done(value) { backdrop.remove(); box.remove(); resolve(value); }
    box.addEventListener('click', function (ev) {
      var act = ev.target && ev.target.getAttribute && ev.target.getAttribute('data-act');
      if (act) done(act === 'yes');
    });
    backdrop.addEventListener('click', function () { done(false); });
    document.body.appendChild(backdrop);
    document.body.appendChild(box);
    box.querySelector('[data-act="yes"]').focus();
  });
}

/** Cuadro DENTRO de la página que pide un texto obligatorio (motivo). Promise<string|null>: null si cancela. Valida en el cliente solo
 *  como ayuda (≥10 letras/números); la validación que cuenta es la del backend. */
function appPrompt_(message, okLabel, placeholder) {
  return new Promise(function (resolve) {
    var backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop open';
    var box = document.createElement('div');
    box.className = 'modal open';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    box.innerHTML = '<div class="modal-body"><p style="margin:0; white-space:pre-line; line-height:1.45;"></p>' +
      '<textarea data-field="motivo" rows="3" maxlength="300" style="width:100%; box-sizing:border-box;" autocomplete="off"></textarea>' +
      '<span class="status-line" data-field="err" hidden></span>' +
      '<div style="display:flex; gap:8px; justify-content:flex-end; flex-wrap:wrap;">' +
      '<button type="button" class="btn" data-act="no">Cancelar</button>' +
      '<button type="button" class="btn primary" data-act="yes"></button></div></div>';
    box.querySelector('p').textContent = message;
    box.querySelector('textarea').placeholder = placeholder || 'Escriba el motivo';
    box.querySelector('[data-act="yes"]').textContent = okLabel || 'Aceptar';
    var err = box.querySelector('[data-field="err"]');
    function done(value) { backdrop.remove(); box.remove(); resolve(value); }
    box.addEventListener('click', function (ev) {
      var act = ev.target && ev.target.getAttribute && ev.target.getAttribute('data-act');
      if (!act) return;
      if (act === 'no') { done(null); return; }
      var text = box.querySelector('textarea').value.trim();
      if (text.replace(/[^A-Za-z0-9ÁÉÍÓÚÜÑáéíóúüñ]/g, '').length < 10) {
        setStatus_(err, 'El motivo debe tener al menos 10 letras o números.', false, true);
        return;
      }
      done(text);
    });
    backdrop.addEventListener('click', function () { done(null); });
    document.body.appendChild(backdrop);
    document.body.appendChild(box);
    box.querySelector('textarea').focus();
  });
}

/** Aviso DENTRO de la página (un solo botón). Sustituye a appAlert_(): los diálogos nativos están bloqueados en el panel de Claude y en muchos navegadores integrados. */
function appAlert_(message) {
  return new Promise(function (resolve) {
    var backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop open';
    var box = document.createElement('div');
    box.className = 'modal open';
    box.setAttribute('role', 'alertdialog');
    box.setAttribute('aria-modal', 'true');
    box.innerHTML = '<div class="modal-body"><p style="margin:0; white-space:pre-line; line-height:1.45;"></p>' +
      '<div style="display:flex; gap:8px; justify-content:flex-end;"><button type="button" class="btn primary" data-act="ok">Entendido</button></div></div>';
    box.querySelector('p').textContent = message;
    function done() { backdrop.remove(); box.remove(); resolve(); }
    box.addEventListener('click', function (ev) { if (ev.target && ev.target.getAttribute && ev.target.getAttribute('data-act')) done(); });
    backdrop.addEventListener('click', done);
    document.body.appendChild(backdrop);
    document.body.appendChild(box);
    box.querySelector('[data-act="ok"]').focus();
  });
}

function showView(name) {
  // Requisitos de datos: Equipos exige un Cliente/Proyecto activo; las pruebas
  // exigen un equipo activo. En vez de bloquear con un alert() y redirigir a
  // otra pantalla, se pide el dato que falta en un modal y se continúa aquí
  // mismo apenas se resuelve.
  if (viewNeedsSite_(name) && !state.currentSiteId) {
    openContextModal_('site', name);
    return;
  }
  if (viewNeedsTransformer_(name) && !state.currentTransformer) {
    openContextModal_(state.currentSiteId ? 'equipment' : 'site', name);
    return;
  }

  var isFullscreen = name === 'login' || name === 'suspended' || name === 'change-password';
  document.getElementById('app-shell').style.display = isFullscreen ? 'none' : 'grid';
  document.getElementById('screen-login').hidden = name !== 'login';
  document.getElementById('screen-suspended').hidden = name !== 'suspended';
  document.getElementById('screen-change-password').hidden = name !== 'change-password';

  if (name === 'login') {
    // Cerrar sesión de verdad: el servidor deja de aceptar este token de inmediato (no espera a que venza la caché de sesión).
    if (state.token) revokeSessionOnServer_(state.token);
    state.token = null;
    state.username = null;
    state.role = null;
    state.currentSiteId = null;
    state.currentSite = null;
    state.currentTransformer = null;
    clearSession_();
    removeAdminNavAndPanel();
    removeRestrictedModuleNav_();
  }

  // Salir del formulario del borrador que se estaba editando (por cualquier vía) termina esa edición: la próxima vez que se abra el formulario es una prueba NUEVA.
  var editFormByType_ = { TTR: 'ttr-form', RESISTENCIA_DEVANADOS: 'winding-form', ACEITE_DIELECTRICO: 'oil-form', AISLAMIENTO: 'insulation-form' };
  if (state.editingDraftTestId && editFormByType_[state.editingTestType] !== name) { finishEditingForm_(state.editingTestType); }

  ['sites', 'dashboard', 'detail', 'ttr-form', 'winding-form', 'oil-form', 'insulation-form', 'calibrations', 'documents', 'commercial', 'general-dashboard', 'admin'].forEach(function (v) {
    var el = document.getElementById('view-' + v);
    if (el) el.hidden = (name !== v);
  });

  document.querySelectorAll('.nav-item[data-view], .bottom-nav-item[data-view]').forEach(function (el) {
    el.classList.toggle('active', el.dataset.view === name);
  });
  closeActionSheet_('testActionSheet');
  closeActionSheet_('moreActionSheet');
  window.scrollTo(0, 0);

  if (name === 'ttr-form') { renderTtrFormContext(); renderMatrixRows(); renderTapChips(); renderPhaseEntries(); refreshTtr(); loadInstrumentCatalogForTestForms_(); }
  if (name === 'winding-form') { renderWindingFormContext(); refreshWinding(); loadInstrumentCatalogForTestForms_(); }
  if (name === 'oil-form') { renderOilFormContext(); refreshOil(); }
  if (name === 'insulation-form') { renderInsulationFormContext(); refreshInsulation(); loadInstrumentCatalogForTestForms_(); }
  if (name === 'documents') { renderDocumentsView_(); }
  if (name === 'commercial') { renderCommercialView_(); }
  if (name === 'general-dashboard') { renderGeneralDashboardView_(); }
  if (name === 'calibrations') { renderCalibrationsView_(); }
  if (name === 'admin') { loadAdminUsersAndRender_(); }
}

/** Avisa al backend que esta sesión se cerró (acción logout): borra su validación guardada y revoca el token. Fire-and-forget:
 *  si falla, la sesión igual se cierra localmente y la caché del servidor vence sola. */
function revokeSessionOnServer_(token) {
  try {
    fetch(API_WEBHOOK_URL, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ action: 'logout', token: token }), keepalive: true })
      .catch(function () { /* se ignora */ });
  } catch (e) { /* se ignora */ }
}

function viewNeedsSite_(name) {
  return name === 'dashboard';
}
function viewNeedsTransformer_(name) {
  return name === 'ttr-form' || name === 'winding-form' || name === 'oil-form' || name === 'insulation-form';
}

// ---------------------------------------------------------------
// Modal de contexto: pide Cliente/Proyecto y/o Equipo cuando faltan,
// sin sacar al técnico de donde estaba (reemplaza el redirect a una
// pantalla separada).
// ---------------------------------------------------------------

function openContextModal_(mode, targetView) {
  closeActionSheet_('testActionSheet');
  closeActionSheet_('moreActionSheet');
  state.pendingContextTarget = targetView;
  document.getElementById('contextModalTitle').textContent =
    mode === 'site' ? 'Selecciona Cliente / Proyecto' : 'Selecciona el equipo';
  var body = document.getElementById('contextModalBody');
  document.getElementById('contextModal').classList.add('open');
  document.getElementById('contextModalBackdrop').classList.add('open');

  var trfCacheKey = 'mya_cache_transformers_' + state.currentSiteId;
  var cached = mode === 'site' ? loadDraft_('mya_cache_sites') : loadDraft_(trfCacheKey);
  if (cached) {
    if (mode === 'site') { state.sites = cached; renderContextSiteBody_(); }
    else { state.transformers = cached; renderContextEquipmentBody_(); }
  } else {
    body.innerHTML = '<div class="empty-note">Cargando…</div>';
  }

  var loader = mode === 'site'
    ? callApi('listSites', 'GET', {}).then(function (sites) {
        state.sites = sites || [];
        saveDraft_('mya_cache_sites', state.sites);
        renderContextSiteBody_();
      })
    : callApi('listTransformers', 'GET', { site_id: state.currentSiteId }).then(function (transformers) {
        state.transformers = transformers || [];
        saveDraft_(trfCacheKey, state.transformers);
        renderContextEquipmentBody_();
      });

  loader.catch(function (err) {
    if (err.status !== 402 && err.status !== 403 && !cached) {
      body.innerHTML = '<div class="empty-note">' + formatNetworkAwareError_(err) + '</div>';
    }
  });
}

function closeContextModal_() {
  document.getElementById('contextModal').classList.remove('open');
  document.getElementById('contextModalBackdrop').classList.remove('open');
  state.pendingContextTarget = null;
}

function renderContextSiteBody_() {
  var body = document.getElementById('contextModalBody');
  var listHtml = state.sites.map(function (s) {
    return '<button type="button" class="modal-list-item" onclick="selectContextSite_(\'' + s.id + '\')">' +
      '<strong>' + escapeHtml_(s.client_name) + '</strong><span>' + escapeHtml_(s.project_name) + '</span></button>';
  }).join('');

  body.innerHTML =
    '<div class="field"><label>Cliente</label><input class="mono" id="ctxSiteClient" placeholder="Electrocosta"></div>' +
    '<div class="field"><label>Proyecto / Subestación</label><input class="mono" id="ctxSiteProject" placeholder="Subestación Norte"></div>' +
    '<button class="btn primary" style="width:100%; margin-top:6px;" id="ctxSiteCreateBtn">Crear y continuar</button>' +
    '<span class="status-line" id="ctxSiteStatus" hidden></span>' +
    (state.sites.length ? '<div class="modal-divider">o selecciona uno existente</div><div class="modal-list">' + listHtml + '</div>' : '');

  document.getElementById('ctxSiteCreateBtn').addEventListener('click', handleContextCreateSite_);
}

function handleContextCreateSite_() {
  var client = document.getElementById('ctxSiteClient').value.trim();
  var project = document.getElementById('ctxSiteProject').value.trim();
  var statusEl = document.getElementById('ctxSiteStatus');
  if (!client || !project) { setStatus_(statusEl, 'Cliente y proyecto son obligatorios', false, true); return; }
  setStatus_(statusEl, 'Creando…', false);
  callApi('createSite', 'POST', { client_name: client, project_name: project, address: '' })
    .then(function (data) {
      return callApi('listSites', 'GET', {}).then(function (sites) {
        state.sites = sites || [];
        saveDraft_('mya_cache_sites', state.sites);
        selectContextSite_(data.id);
      });
    })
    .catch(function (err) {
      if (err.status !== 402 && err.status !== 403) setStatus_(statusEl, formatNetworkAwareError_(err), false, true);
    });
}

function selectContextSite_(id) {
  var site = state.sites.filter(function (s) { return s.id === id; })[0];
  if (!site) return;
  state.currentSiteId = id;
  state.currentSite = site;
  var target = state.pendingContextTarget;
  if (viewNeedsTransformer_(target) && !state.currentTransformer) {
    openContextModal_('equipment', target);
  } else {
    closeContextModal_();
    showView(target || 'dashboard');
  }
}

function renderContextEquipmentBody_() {
  var body = document.getElementById('contextModalBody');
  var listHtml = state.transformers.map(function (t) {
    return '<button type="button" class="modal-list-item" onclick="selectContextTransformer_(\'' + t.id + '\')">' +
      '<strong>' + escapeHtml_(t.serial_number) + '</strong><span>' + escapeHtml_(t.manufacturer || '—') + '</span></button>';
  }).join('');

  body.innerHTML =
    '<div class="field"><label>Número de serie</label><input class="mono" id="ctxTrfSerial" placeholder="TRF-1187-B"></div>' +
    '<div class="field"><label>Fases</label><select id="ctxTrfPhase"><option value="TRIFASICO">Trifásico</option><option value="MONOFASICO">Monofásico</option></select></div>' +
    '<button class="btn primary" style="width:100%; margin-top:6px;" id="ctxTrfCreateBtn">Crear y continuar</button>' +
    '<span class="status-line" id="ctxTrfStatus" hidden></span>' +
    '<div class="field-note" style="margin-top:2px;">Puedes completar el resto de los datos de placa luego, desde Equipos.</div>' +
    (state.transformers.length ? '<div class="modal-divider">o selecciona uno existente</div><div class="modal-list">' + listHtml + '</div>' : '');

  document.getElementById('ctxTrfCreateBtn').addEventListener('click', handleContextCreateTransformer_);
}

function handleContextCreateTransformer_() {
  var serial = document.getElementById('ctxTrfSerial').value.trim();
  var phase = document.getElementById('ctxTrfPhase').value;
  var statusEl = document.getElementById('ctxTrfStatus');
  if (!serial) { setStatus_(statusEl, 'El número de serie es obligatorio', false, true); return; }
  setStatus_(statusEl, 'Verificando número de serie…', false);

  checkSerialExists_(serial)
    .then(function (existing) {
      if (existing && existing.site_id === state.currentSiteId) {
        setStatus_(statusEl, duplicateSerialMessage_(existing), false, true);
        showToast_(duplicateSerialMessage_(existing), 'warning', 9000);
        selectContextTransformer_(existing.id);
        return Promise.reject({ __handled: true });
      }
      if (existing) {
        return resolveSiteLabel_(existing.site_id).then(function (label) {
          setStatus_(statusEl, 'Ese número de serie ya está registrado en ' + label + '. No se puede duplicar.', false, true);
          return Promise.reject({ __handled: true });
        });
      }
      setStatus_(statusEl, 'Creando…', false);
      return callApi('createTransformer', 'POST', {
        site_id: state.currentSiteId,
        serial_number: serial,
        phase_type: phase,
        tap_config: { nominalVoltage: 0, stepPercentage: 2.5, numPositions: 5, neutralPosition: 3, positions: buildDefaultTapPositions_(0) }
      });
    })
    .then(function (data) {
      return callApi('listTransformers', 'GET', { site_id: state.currentSiteId }).then(function (transformers) {
        state.transformers = transformers || [];
        saveDraft_('mya_cache_transformers_' + state.currentSiteId, state.transformers);
        selectContextTransformer_(data.id);
      });
    })
    .catch(function (err) {
      if (err && err.__handled) return;
      if (!err || (err.status !== 402 && err.status !== 403)) setStatus_(statusEl, formatNetworkAwareError_(err || {}), false, true);
    });
}

function selectContextTransformer_(id) {
  var target = state.pendingContextTarget;
  closeContextModal_();
  openTransformer(id).then(function () {
    if (target && target !== 'detail' && target !== 'dashboard') showView(target);
  });
}

// ---------------------------------------------------------------
// Login real contra Control de Acceso + flujo DebeCambiar
// ---------------------------------------------------------------

// ---------------------------------------------------------------
// Nombre del operador — trazabilidad de quién digita cada prueba cuando
// varios técnicos comparten una misma cuenta de Control de Acceso. Vive en
// localStorage (por celular/navegador, no por sesión de login): una vez
// diligenciado, sobrevive a cerrar sesión y volver a entrar. Viaja con cada
// envío de prueba como operador_nombre, aparte de tested_by (que sigue
// siendo el usuario de la cuenta) — se muestran juntos, nunca uno reemplaza
// al otro (ver CLAUDE.md).
// ---------------------------------------------------------------

function getOperatorName_() {
  try { return localStorage.getItem('mya_operator_name') || ''; } catch (e) { return ''; }
}

function ensureOperatorName_() {
  if (getOperatorName_()) return;
  document.getElementById('operatorNameModal').classList.add('open');
  document.getElementById('operatorNameModalBackdrop').classList.add('open');
}

function handleOperatorNameSubmit_(e) {
  e.preventDefault();
  var name = document.getElementById('operatorNameInput').value.trim();
  if (!name) return;
  try { localStorage.setItem('mya_operator_name', name); } catch (err) { /* ignora si el navegador bloquea localStorage */ }
  document.getElementById('operatorNameModal').classList.remove('open');
  document.getElementById('operatorNameModalBackdrop').classList.remove('open');
}

function handleLoginSubmit(e) {
  e.preventDefault();
  var usuario = document.getElementById('loginUsuario').value.trim();
  var password = document.getElementById('loginPassword').value;
  if (!usuario || !password) return;

  var btn = document.getElementById('loginSubmitBtn');
  var errEl = document.getElementById('loginError');
  btn.disabled = true;
  setStatus_(errEl, '', false);

  callAuthApi('login', { usuario: usuario, password: password })
    .then(function (json) {
      if (!json.ok) {
        setStatus_(errEl, mapAuthError_(json.error), false, true);
        return;
      }

      state.token = json.token;
      state.username = usuario;
      state.role = json.role;
      state.allowedApps = json.allowedApps || [];

      document.getElementById('sidebarUserName').textContent = state.username;
      document.getElementById('sidebarRole').textContent = state.role;
      document.getElementById('dashboardTenantLabel').textContent = state.username + ' · ' + state.role;

      if (json.debeCambiar) {
        state.pendingOldUsuario = usuario;
        state.pendingOldPassword = password;
        showView('change-password');
        return;
      }

      saveSession_();
      renderAdminNavAndPanel();
      renderRestrictedModuleNav_();
      ensureOperatorName_();
      return loadSitesAndShow_();
    })
    .catch(function (err) {
      setStatus_(errEl, 'No se pudo contactar el servicio de autenticación: ' + err.message, false, true);
    })
    .then(function () { btn.disabled = false; });
}

// ---------------------------------------------------------------
// Cliente / Proyecto (Sitios)
// ---------------------------------------------------------------

/** Caché-luego-red: si hay datos guardados de una visita anterior los muestra
 *  de inmediato (sensación instantánea), y siempre refresca contra el backend
 *  en segundo plano para no quedarse con datos desactualizados. */
function loadSitesAndShow_() {
  var cached = loadDraft_('mya_cache_sites');
  if (cached) { state.sites = cached; renderSites(); }
  showView('sites');

  return callApi('listSites', 'GET', {})
    .then(function (sites) {
      state.sites = sites || [];
      saveDraft_('mya_cache_sites', state.sites);
      renderSites();
    })
    .catch(function (err) {
      if (err.status === 402 || err.status === 403) return; // ya se mostró la pantalla correspondiente
      if (!cached) appAlert_('No se pudieron cargar los clientes/proyectos: ' + err.message);
    });
}

function renderSites() {
  var tbody = document.getElementById('sitesRows');
  var chip = document.getElementById('sitesTenantChip');
  if (chip) chip.textContent = state.username + ' · ' + state.role;
  if (!tbody) return;

  if (state.sites.length === 0) {
    tbody.innerHTML = '<tr><td colspan="6" class="empty-note">No hay clientes/proyectos todavía. Crea el primero arriba para empezar.</td></tr>';
    return;
  }

  tbody.innerHTML = state.sites.map(function (s) {
    var isNew = String(s.id).indexOf('tmp_') === 0;
    var actionsCell;
    if (s._pending) {
      actionsCell = '<span class="pill neutral">Sincronizando&hellip;</span>';
    } else if (s._error) {
      actionsCell = '<button type="button" class="pill danger pill-btn" title="' + escapeHtml_(s._errorMessage || 'Reintentar') + '" onclick="event.stopPropagation(); retryPendingSite_(\'' + s.id + '\')">Pendiente &middot; reintentar</button>';
    } else {
      var editBtn = '<button type="button" class="btn" style="min-height:36px; padding:4px 10px;" title="Editar" onclick="event.stopPropagation(); openEditSiteModal_(\'' + s.id + '\')">Editar</button>';
      var deleteBtn = state.role === 'Administrador'
        ? '<button type="button" class="matrix-remove" title="Eliminar" onclick="event.stopPropagation(); handleDeleteSite_(\'' + s.id + '\')">&times;</button>'
        : '';
      actionsCell = editBtn + deleteBtn;
    }
    var rowOpen = (isNew || s._pending) ? '<tr>' : '<tr class="rowlink" onclick="selectSite(\'' + s.id + '\')">';
    return rowOpen +
      '<td>' + escapeHtml_(s.client_name) + '</td>' +
      '<td>' + escapeHtml_(s.project_name) + '</td>' +
      '<td>' + escapeHtml_(s.ciudad || '—') + '</td>' +
      '<td class="mono">' + escapeHtml_(s.nit || '—') + '</td>' +
      '<td>' + escapeHtml_(s.address || '—') + '</td>' +
      '<td style="display:flex; align-items:center; justify-content:flex-end; gap:8px;">' + actionsCell + '</td>' +
      '</tr>';
  }).join('');
}

/** Algoritmo estándar DIAN de dígito de verificación (módulo 11, pesos fijos por posición) —
 *  debe replicar EXACTAMENTE calcularDigitoVerificacionNit_ en Código.gs. */
function calcularDigitoVerificacionNit_(nitBase) {
  var pesos = [3, 7, 13, 17, 19, 23, 29, 37, 41, 43, 47, 53, 59, 67, 71];
  var digits = String(nitBase).split('').reverse();
  var suma = 0;
  for (var i = 0; i < digits.length; i++) {
    suma += Number(digits[i]) * (pesos[i] || 0);
  }
  var residuo = suma % 11;
  return (residuo === 0 || residuo === 1) ? residuo : (11 - residuo);
}

function normalizeNit_(raw) {
  if (!raw) return { ok: true, value: '' };
  var cleaned = String(raw).replace(/[.\s]/g, '');
  var match = cleaned.match(/^(\d+)(?:-(\d))?$/);
  if (!match) return { ok: false, message: 'NIT inválido: solo números (y opcionalmente "-" con el dígito de verificación)' };
  var base = match[1];
  var providedDv = match[2];
  var computedDv = calcularDigitoVerificacionNit_(base);
  if (providedDv !== undefined && Number(providedDv) !== computedDv) {
    // H-002: «-2» parecía un número negativo; ahora se nombra el dígito de verificación y se muestra el NIT completo.
    return { ok: false, message: 'El dígito de verificación no coincide: para el NIT ' + base + ' es ' + computedDv + ' (quedaría ' + base + '-' + computedDv + ')' };
  }
  return { ok: true, value: base + '-' + computedDv };
}

/** Vista previa en vivo del dígito de verificación mientras el técnico escribe el NIT. */
function updateNitPreview_(inputEl, hintElId) {
  var hint = document.getElementById(hintElId);
  if (!hint) return;
  var result = normalizeNit_(inputEl.value);
  if (!inputEl.value) { hint.textContent = ''; return; }
  hint.textContent = result.ok ? ('Se guardará como ' + result.value) : result.message;
  hint.style.color = result.ok ? 'var(--success-text)' : 'var(--danger)';
}

function openEditSiteModal_(id) {
  var site = state.sites.filter(function (s) { return s.id === id; })[0];
  if (!site) return;
  document.getElementById('editSiteForm').dataset.siteId = id;
  document.getElementById('editSiteClient').value = site.client_name || '';
  document.getElementById('editSiteProject').value = site.project_name || '';
  document.getElementById('editSiteAddress').value = site.address || '';
  document.getElementById('editSiteNit').value = site.nit || '';
  document.getElementById('editSiteCiudad').value = site.ciudad || '';
  setStatus_(document.getElementById('editSiteStatus'), '', false);
  document.getElementById('editSiteNitHint').textContent = '';
  document.getElementById('editSiteModal').classList.add('open');
  document.getElementById('editSiteModalBackdrop').classList.add('open');
}

function closeEditSiteModal_() {
  document.getElementById('editSiteModal').classList.remove('open');
  document.getElementById('editSiteModalBackdrop').classList.remove('open');
}

function handleEditSiteSubmit(e) {
  e.preventDefault();
  var id = document.getElementById('editSiteForm').dataset.siteId;
  var statusEl = document.getElementById('editSiteStatus');
  var nitResult = normalizeNit_(document.getElementById('editSiteNit').value.trim());
  if (!nitResult.ok) { setStatus_(statusEl, nitResult.message, false, true); return; }
  setStatus_(statusEl, '', false);

  var payload = {
    id: id,
    client_name: document.getElementById('editSiteClient').value.trim(),
    project_name: document.getElementById('editSiteProject').value.trim(),
    address: document.getElementById('editSiteAddress').value.trim(),
    nit: nitResult.value,
    ciudad: document.getElementById('editSiteCiudad').value.trim()
  };

  // Local-first: se aplica el cambio en la fila ya mismo; el POST real corre en segundo plano.
  var rec = state.sites.filter(function (s) { return s.id === id; })[0];
  if (rec) {
    Object.assign(rec, payload);
    rec._pending = true; rec._error = false; rec._errorMessage = '';
    saveDraft_('mya_cache_sites', state.sites);
    renderSites();
  }
  closeEditSiteModal_();

  callApi('updateSite', 'POST', payload)
    .then(function () { return callApi('listSites', 'GET', {}); })
    .then(function (sites) {
      state.sites = sites || [];
      saveDraft_('mya_cache_sites', state.sites);
      renderSites();
      showToast_('Cliente/Proyecto actualizado', 'success');
    })
    .catch(function (err) {
      if (err.status === 402 || err.status === 403) return;
      var r = state.sites.filter(function (s) { return s.id === id; })[0];
      if (r) { r._pending = false; r._error = true; r._errorMessage = formatNetworkAwareError_(err); r._retryAction = 'updateSite'; r._retryPayload = payload; }
      saveDraft_('mya_cache_sites', state.sites);
      renderSites();
      showToast_('No se pudo guardar el cambio. Quedó pendiente de sincronizar.', 'error');
    });
}

/** Solo Administrador (el backend también lo exige). Se rechaza si el sitio aún tiene equipos. */
function handleDeleteSite_(id) {
  var site = state.sites.filter(function (s) { return s.id === id; })[0];
  if (!site) return;
  appConfirm_('¿Eliminar "' + site.client_name + ' · ' + site.project_name + '"? Esta acción no se puede deshacer.', 'Eliminar').then(function (ok) {
    if (ok) runDeleteSite_(id);
  });
}

function runDeleteSite_(id) {
  callApi('deleteSite', 'POST', { id: id })
    .then(function () {
      clearDraft_('mya_cache_sites');
      return loadSitesAndShow_();
    })
    .catch(function (err) {
      if (err.status === 402 || err.status === 403) return;
      appAlert_('No se pudo eliminar: ' + err.message);
    });
}

function selectSite(id) {
  var site = state.sites.filter(function (s) { return s.id === id; })[0];
  if (!site) return;
  state.currentSiteId = id;
  state.currentSite = site;
  var subtitle = document.getElementById('dashboardSiteSubtitle');
  if (subtitle) subtitle.textContent = site.client_name + ' · ' + site.project_name;
  loadDashboardAndShow_();
}

function handleCreateSiteSubmit(e) {
  e.preventDefault();
  var clientName = document.getElementById('newSiteClient').value.trim();
  var projectName = document.getElementById('newSiteProject').value.trim();
  var address = document.getElementById('newSiteAddress').value.trim();
  var ciudad = document.getElementById('newSiteCiudad').value.trim();
  if (!clientName || !projectName) return;

  var status = document.getElementById('createSiteStatus');
  var nitResult = normalizeNit_(document.getElementById('newSiteNit').value.trim());
  if (!nitResult.ok) { setStatus_(status, nitResult.message, false, true); return; }
  setStatus_(status, '', false);

  // Local-first: la fila aparece de inmediato con un id temporal; el POST real
  // corre en segundo plano y un toast informa el resultado sin bloquear la UI.
  var payload = { client_name: clientName, project_name: projectName, address: address, nit: nitResult.value, ciudad: ciudad };
  var tempId = 'tmp_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
  state.sites.push(Object.assign({ id: tempId, created_at: new Date().toISOString(), _pending: true }, payload));
  saveDraft_('mya_cache_sites', state.sites);
  renderSites();
  document.getElementById('createSiteForm').reset();
  var nitHint = document.getElementById('newSiteNitHint'); // H-001: reset() no limpia este aviso y quedaba «Se guardará como…» tras guardar
  if (nitHint) nitHint.textContent = '';

  callApi('createSite', 'POST', payload)
    .then(function () { return callApi('listSites', 'GET', {}); })
    .then(function (sites) {
      state.sites = sites || [];
      saveDraft_('mya_cache_sites', state.sites);
      renderSites();
      showToast_('Cliente/Proyecto guardado correctamente', 'success');
    })
    .catch(function (err) {
      if (err.status === 402 || err.status === 403) {
        state.sites = state.sites.filter(function (s) { return s.id !== tempId; });
        saveDraft_('mya_cache_sites', state.sites);
        renderSites();
        return;
      }
      var rec = state.sites.filter(function (s) { return s.id === tempId; })[0];
      if (rec) { rec._pending = false; rec._error = true; rec._errorMessage = formatNetworkAwareError_(err); rec._retryAction = 'createSite'; rec._retryPayload = payload; }
      saveDraft_('mya_cache_sites', state.sites);
      renderSites();
      showToast_('No se pudo guardar "' + clientName + '". Quedó pendiente de sincronizar.', 'error');
    });
}

/** Reintenta el guardado en segundo plano de un Sitio marcado como pendiente/error
 *  (creación con id temporal, o edición sobre un id real) sin pedir datos de nuevo. */
function retryPendingSite_(id) {
  var rec = state.sites.filter(function (s) { return s.id === id; })[0];
  if (!rec || !rec._retryAction) return;
  rec._pending = true; rec._error = false; rec._errorMessage = '';
  renderSites();

  var action = rec._retryAction;
  var payload = rec._retryPayload;

  callApi(action, 'POST', payload)
    .then(function () { return callApi('listSites', 'GET', {}); })
    .then(function (sites) {
      state.sites = sites || [];
      saveDraft_('mya_cache_sites', state.sites);
      renderSites();
      showToast_('Cliente/Proyecto sincronizado', 'success');
    })
    .catch(function (err) {
      if (err.status === 402 || err.status === 403) return;
      var r = state.sites.filter(function (s) { return s.id === id; })[0];
      if (r) { r._pending = false; r._error = true; r._errorMessage = formatNetworkAwareError_(err); }
      saveDraft_('mya_cache_sites', state.sites);
      renderSites();
      showToast_('Sigue sin poder sincronizarse. ' + formatNetworkAwareError_(err), 'error');
    });
}

/** Brief v5.1 — la tabla «Transformadores» nunca debe quedar en «Cargando…» indefinido: pasados 15 s sin respuesta avisa que
 *  tarda y ofrece «Reintentar»; si la carga falla (o pasa de 45 s) muestra el error con el mismo botón. */
var DASHBOARD_SLOW_MS_ = 15000;
var DASHBOARD_TIMEOUT_MS_ = 45000;
function setDashboardMessage_(html, withRetry) {
  var tbody = document.getElementById('dashboardRows');
  if (!tbody) return;
  tbody.innerHTML = '<tr><td colspan="5" class="empty-note">' + html +
    (withRetry ? ' <button type="button" class="btn" style="margin-left:8px;" onclick="loadDashboardAndShow_()">Reintentar</button>' : '') + '</td></tr>';
}

function loadDashboardAndShow_() {
  if (!state.currentSiteId) return showView('sites');

  var siteId = state.currentSiteId;
  var cacheKey = 'mya_cache_transformers_' + siteId;
  var cached = loadDraft_(cacheKey);
  if (cached) { state.transformers = cached; renderDashboard(); }
  else setDashboardMessage_('Cargando…', false);
  showView('dashboard');

  // Sin lista a la vista (no hay caché): si la respuesta tarda, se dice claramente en vez de seguir en «Cargando…».
  // El aviso se cuenta POR PETICIÓN: el reloj arranca en cada intento de listTransformers (no incluye otras llamadas) y se
  // detiene cuando esa petición responde o falla.
  var slowTimer = null;
  function startSlowTimer_() {
    clearTimeout(slowTimer);
    if (cached) return;
    slowTimer = setTimeout(function () {
      if (state.currentSiteId === siteId) setDashboardMessage_('La carga está tardando. Puedes esperar o reintentar.', true);
    }, DASHBOARD_SLOW_MS_);
  }

  return callApi('listTransformers', 'GET', { site_id: siteId }, 0, { timeoutMs: DASHBOARD_TIMEOUT_MS_, onAttempt: startSlowTimer_ })
    .then(function (transformers) {
      clearTimeout(slowTimer);
      if (state.currentSiteId !== siteId) return;
      state.transformers = transformers || [];
      saveDraft_(cacheKey, state.transformers);
      renderDashboard();
    })
    .catch(function (err) {
      clearTimeout(slowTimer);
      if (err.status === 402 || err.status === 403) return; // ya se mostró la pantalla correspondiente
      if (state.currentSiteId !== siteId) return;
      if (!cached) setDashboardMessage_('No se pudieron cargar los transformadores: ' + escapeHtml_(err.message || 'error desconocido') + '.', true);
      else showToast_('No se pudo actualizar la lista de equipos: ' + (err.message || 'error desconocido'), 'error');
    });
}

/** Lee un <input type=file> como base64 (sin el prefijo data:...;base64,) para enviarlo al backend. */
function readFileAsBase64_(fileInput) {
  var file = fileInput.files && fileInput.files[0];
  if (!file) return Promise.resolve(null);
  // H-022: aviso inmediato (el servidor además revisa el contenido real del archivo).
  if (/\.(exe|msi|bat|cmd|com|scr|js|vbs|ps1|jar|apk|dll|sh|html?|svg)$/i.test(file.name || '')) {
    return Promise.reject(new Error('Tipo de archivo no permitido (' + file.name + '). Solo se aceptan PDF, imágenes, documentos de Word/Excel o texto/CSV.'));
  }
  return new Promise(function (resolve, reject) {
    var reader = new FileReader();
    reader.onload = function () {
      var result = reader.result;
      var base64 = result.substring(result.indexOf(',') + 1);
      resolve({ base64: base64, mimeType: file.type || 'application/octet-stream' });
    };
    reader.onerror = function () { reject(new Error('No se pudo leer el archivo')); };
    reader.readAsDataURL(file);
  });
}

/** Fecha de toma (YYYY-MM-DD) leída de los metadatos EXIF de un JPEG (DateTimeOriginal, o DateTime si falta); null si
 *  no hay EXIF. Se lee del archivo ORIGINAL: el re-dibujo en canvas quita los metadatos. */
function readExifDate_(file) {
  if (!file || file.type !== 'image/jpeg' || !file.slice) return Promise.resolve(null);
  return file.slice(0, 131072).arrayBuffer().then(function (buf) {
    try {
      var v = new DataView(buf);
      if (v.getUint16(0) !== 0xFFD8) return null;
      var off = 2;
      while (off + 4 < v.byteLength) {
        var marker = v.getUint16(off), len = v.getUint16(off + 2);
        if (marker === 0xFFE1 && v.getUint32(off + 4) === 0x45786966) {
          var tiff = off + 10, little = v.getUint16(tiff) === 0x4949;
          var u16 = function (o) { return v.getUint16(o, little); }, u32 = function (o) { return v.getUint32(o, little); };
          var findTag = function (ifd, tag) {
            var n = u16(tiff + ifd);
            for (var i = 0; i < n; i++) { var e = tiff + ifd + 2 + 12 * i; if (u16(e) === tag) return e; }
            return -1;
          };
          var readDate = function (e) {
            var p = tiff + u32(e + 8), s = '';
            for (var k = 0; k < 10; k++) s += String.fromCharCode(v.getUint8(p + k));
            return /^\d{4}:\d{2}:\d{2}$/.test(s) ? s.replace(/:/g, '-') : null;
          };
          var ifd0 = u32(tiff + 4);
          var exifPtr = findTag(ifd0, 0x8769);
          if (exifPtr !== -1) { var e1 = findTag(u32(exifPtr + 8), 0x9003); if (e1 !== -1) return readDate(e1); }
          var e2 = findTag(ifd0, 0x0132);
          return e2 !== -1 ? readDate(e2) : null;
        }
        off += 2 + len;
      }
    } catch (err) { /* sin EXIF legible: se usa la fecha de carga */ }
    return null;
  }).catch(function () { return null; });
}

/** Foto de placa (BRIEF 2026-10-26): se procesa en el navegador ANTES de subirla — respeta la orientación EXIF (las verticales
 *  de celular salen giradas si no), baja el lado largo a 1600 px y la guarda como JPEG de ≤ ≈330 KB (a 1200 px/140 KB la letra
 *  pequeña de una placa real se pierde); el re-dibujo en canvas quita el EXIF. Con archivos enormes (> 6 MB) se decodifica
 *  ya reducido (createImageBitmap con resizeWidth) para no cargar los 48 MP completos. `fecha` solo viene si el archivo trae
 *  fecha EXIF (marcada " exif"); si no, el servidor registra la fecha de carga. Nunca se usa la fecha de modificación. */
var PLATE_MAX_SIDE_PX_ = 1600;
var PLATE_MAX_BYTES_ = 330 * 1024;
var PLATE_BIG_FILE_BYTES_ = 6 * 1024 * 1024;

function plateUserError_(msg) { var e = new Error(msg); e.plateUserMessage = true; return e; }

function preparePlatePhoto_(file) {
  var known = /^image\/(jpeg|png|webp)$/i.test(file.type || '') || /\.(jpe?g|png|webp)$/i.test(file.name || '');
  function loadImageElement_(f) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(f);
      var img = new Image();
      img.onload = function () { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = function () { URL.revokeObjectURL(url); reject(new Error('decode')); };
      img.src = url;
    });
  }
  function decode_() {
    if (!window.createImageBitmap) return loadImageElement_(file);
    var opts = { imageOrientation: 'from-image' };
    if (file.size > PLATE_BIG_FILE_BYTES_) { opts.resizeWidth = PLATE_MAX_SIDE_PX_; opts.resizeQuality = 'high'; }
    return createImageBitmap(file, opts).catch(function () {
      // sin resizeWidth o sin soporte: último recurso, solo si el archivo no es gigante
      if (file.size > 30 * 1024 * 1024) throw new Error('decode');
      return createImageBitmap(file, { imageOrientation: 'from-image' }).catch(function () { return loadImageElement_(file); });
    });
  }
  return readExifDate_(file).then(function (exifDate) {
    return decode_().catch(function () {
      throw plateUserError_(known
        ? 'No se pudo procesar la foto (muy grande para este dispositivo o dañada). Use una foto más pequeña.'
        : 'Formato no compatible; use JPG o PNG.');
    }).then(function (img) {
      var w = img.width, h = img.height;
      var longSide = Math.min(PLATE_MAX_SIDE_PX_, Math.max(w, h));
      var dataUrl = null, cw = w, ch = h;
      // Calidad 0,85; si el JPEG pasa de ≈330 KB se baja la calidad y, al llegar a 0,55, el tamaño.
      for (var attempt = 0; attempt < 12; attempt++) {
        var scale = Math.min(1, longSide / Math.max(w, h));
        cw = Math.max(1, Math.round(w * scale)); ch = Math.max(1, Math.round(h * scale));
        var canvas = document.createElement('canvas');
        canvas.width = cw; canvas.height = ch;
        var ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, cw, ch);
        ctx.drawImage(img, 0, 0, cw, ch);
        var quality = Math.max(0.55, 0.85 - 0.05 * attempt);
        dataUrl = canvas.toDataURL('image/jpeg', quality);
        if (dataUrl.length * 0.75 <= PLATE_MAX_BYTES_) break;
        if (quality <= 0.55) longSide = Math.max(800, Math.round(longSide * 0.9));
      }
      var ratio = cw / ch;
      return {
        base64: dataUrl.substring(dataUrl.indexOf(',') + 1), mimeType: 'image/jpeg', dataUrl: dataUrl,
        fecha: exifDate ? exifDate + ' exif' : null, width: cw, height: ch,
        warning: (ratio < 0.5 || ratio > 2.0) ? 'Foto muy alargada; encuadre el transformador.'
          : (ratio < 0.9 ? 'Foto vertical: en el informe sale pequeña, con bandas grises a los lados. Mejor tómela con el celular acostado (horizontal).' : '')
      };
    });
  });
}

/** Foto lista para subir: la ya preparada por la vista previa, o (sin vista previa) la procesa ahora. null si no hay archivo. */
function readPlatePhoto_(fileInput) {
  var file = fileInput.files && fileInput.files[0];
  if (!file) return Promise.resolve(null);
  if (fileInput.__plateReady) return Promise.resolve(fileInput.__plateReady);
  return preparePlatePhoto_(file);
}

function clearPlatePreview_(inputId) {
  var input = document.getElementById(inputId), box = document.getElementById(inputId + 'Preview');
  if (input) { input.__plateReady = null; input.__plateToken = (input.__plateToken || 0) + 1; }
  if (box) { box.hidden = true; box.innerHTML = ''; }
}

/** Vista previa con el MISMO recuadro del informe (4:3, ≈ 173 × 129 pt, fondo gris claro) y la misma regla de ajuste. */
function handlePlatePhotoChange_(input) {
  var box = document.getElementById(input.id + 'Preview');
  input.__plateReady = null;
  if (!box) return;
  var file = input.files && input.files[0];
  if (!file) { box.hidden = true; box.innerHTML = ''; return; }
  box.hidden = false;
  box.innerHTML = '<div class="plate-preview-msg">Procesando la foto…</div>';
  var token = (input.__plateToken = (input.__plateToken || 0) + 1);
  preparePlatePhoto_(file).then(function (res) {
    if (input.__plateToken !== token) return;
    input.__plateReady = res;
    box.innerHTML = '<div class="plate-preview-box"><img alt="Vista previa de la foto del transformador" src="' + res.dataUrl + '"></div>' +
      '<div class="plate-preview-cap">Así saldrá en el informe</div>' +
      (res.warning ? '<div class="plate-preview-warn">' + escapeHtml_(res.warning) + '</div>' : '') +
      '<label class="plate-preview-confirm"><input type="checkbox" id="' + input.id + 'Confirm"> Confirmo que la foto corresponde a este transformador y se ve con claridad</label>';
  }).catch(function (err) {
    if (input.__plateToken !== token) return;
    input.value = '';
    input.__plateReady = null;
    box.innerHTML = '<div class="plate-preview-err">' + escapeHtml_((err && err.plateUserMessage) ? err.message : 'No se pudo leer la foto. Use JPG o PNG.') + '</div>';
  });
}

/** Mensaje si el formulario NO debe enviarse todavía por la foto (sin confirmar o sin procesar); '' si todo está bien. */
function platePhotoSubmitBlock_(inputId) {
  var input = document.getElementById(inputId);
  if (!input || !(input.files && input.files[0])) return '';
  if (!input.__plateReady) return 'La foto del transformador aún se está procesando o no es válida: espere la vista previa o quítela.';
  var chk = document.getElementById(inputId + 'Confirm');
  if (chk && !chk.checked) return 'Confirme la vista previa de la foto del transformador (marque la casilla) o quite la foto.';
  return '';
}

document.addEventListener('change', function (ev) {
  var t = ev.target;
  if (t && (t.id === 'newTrfPlatePhoto' || t.id === 'editTrfPlatePhoto')) handlePlatePhotoChange_(t);
});
document.addEventListener('reset', function () {
  setTimeout(function () { clearPlatePreview_('newTrfPlatePhoto'); clearPlatePreview_('editTrfPlatePhoto'); }, 0);
});

/** Certificar Pruebas Eléctricas: si el equipo no tiene foto (o no carga), el servidor responde 409 y se pide confirmación explícita. */
function certifyElectricalConfirmingPhoto_(payload, progress) {
  return callApi('certifyElectricalReport', 'POST', payload, 0, { timeoutMs: PDF_TIMEOUT_MS_, noRetry: true }).catch(function (err) {
    if (err && err.status === 409 && /foto del transformador/i.test(err.message || '')) {
      if (progress && progress.pause) progress.pause('Esperando su confirmación: el equipo no tiene foto…');
      return appConfirm_(err.message + '\n\n¿Generar el informe de todos modos, sin foto del transformador?', 'Generar sin foto').then(function (ok) {
        if (ok && progress && progress.restart) progress.restart();
        if (!ok) {
          var cancelled = new Error('Generación cancelada: falta la foto del transformador.');
          cancelled.status = 0;
          throw cancelled;
        }
        return callApi('certifyElectricalReport', 'POST', Object.assign({}, payload, { confirm_sin_foto: true }), 0, { timeoutMs: PDF_TIMEOUT_MS_, noRetry: true });
      });
    }
    throw err;
  });
}

/** Un transformador es un activo físico único: si el número de serie ya está
 *  registrado, nunca debe crearse un duplicado — hay que reabrir el existente. */
function checkSerialExists_(serial) {
  if (!serial) return Promise.resolve(null);
  return callApi('listTransformers', 'GET', { serial_number: serial })
    .then(function (matches) { return (matches && matches[0]) || null; });
}

function resolveSiteLabel_(siteId) {
  var cached = state.sites.filter(function (s) { return s.id === siteId; })[0];
  if (cached) return Promise.resolve(cached.client_name + ' · ' + cached.project_name);
  return callApi('listSites', 'GET', {}).then(function (sites) {
    state.sites = sites || [];
    var found = state.sites.filter(function (s) { return s.id === siteId; })[0];
    return found ? (found.client_name + ' · ' + found.project_name) : 'otro cliente/proyecto';
  });
}

/** Espejo en pantalla de validateTransformerFields_ del servidor: devuelve el aviso o null. Campos vacíos/NaN no se evalúan (son opcionales). */
function transformerIncoherentMessage_(d) {
  function has(n) { return typeof n === 'number' && !isNaN(n); }
  if (has(d.power) && (d.power <= 0 || d.power > 1000000)) return 'La potencia nominal debe ser mayor a 0 kVA (y razonable): revise el dato.';
  if (has(d.hv) && (d.hv <= 0 || d.hv > 1000000)) return 'La tensión primaria debe ser mayor a 0 V: revise el dato.';
  if (has(d.lv) && (d.lv <= 0 || d.lv > 1000000)) return 'La tensión secundaria debe ser mayor a 0 V: revise el dato.';
  if (d.year) {
    var maxYear = new Date().getFullYear() + 1, y = Number(d.year);
    if (!isFinite(y) || Math.floor(y) !== y || y < 1900 || y > maxYear) return 'El año de fabricación debe estar entre 1900 y ' + maxYear + '.';
  }
  if (d.taps) {
    var t = Number(d.taps);
    if (!isFinite(t) || Math.floor(t) !== t || t < 1 || t > 33) return 'El número de posiciones de TAP debe ser un entero entre 1 y 33.';
  }
  if (has(d.impedance) && (d.impedance <= 0 || d.impedance > 30)) return 'La impedancia debe ser un porcentaje mayor a 0 y hasta 30 %: revise el dato.';
  return null;
}

function handleCreateTransformerSubmit(e) {
  e.preventDefault();
  if (!state.currentSiteId) { appAlert_('Selecciona primero un Cliente/Proyecto.'); return; }
  var plateBlock = platePhotoSubmitBlock_('newTrfPlatePhoto');
  if (plateBlock) { appAlert_(plateBlock); return; }
  // Ninguna prueba ofertada marcada: se avisa y se deja continuar (sin ellas no se podrá generar el informe eléctrico).
  var algunaOfertada = ['newTrfTtrOfertado', 'newTrfDevanadosOfertado', 'newTrfAislamientoOfertado'].some(function (id) { return document.getElementById(id).checked; });
  if (!algunaOfertada && !state.noOfertadaConfirmada_) {
    appConfirm_('¿No se ofertó ninguna prueba? Sin ellas no se podrá generar el informe. Puedes marcarlas ahora, o después en «Editar equipo».', 'Continuar sin pruebas').then(function (ok) {
      if (!ok) return;
      state.noOfertadaConfirmada_ = true;
      handleCreateTransformerSubmit({ preventDefault: function () {} });
      state.noOfertadaConfirmada_ = false;
    });
    return;
  }

  var serial = document.getElementById('newTrfSerial').value.trim();
  var manufacturer = document.getElementById('newTrfManufacturer').value.trim();
  var phaseType = document.getElementById('newTrfPhaseType').value;
  var vectorGroup = document.getElementById('newTrfVectorGroup').value.trim() || null;
  var hv = parseDecimal_(document.getElementById('newTrfHv').value);
  var lv = parseDecimal_(document.getElementById('newTrfLv').value);
  var year = document.getElementById('newTrfYear').value.trim();
  var power = parseDecimal_(document.getElementById('newTrfPower').value);
  var cooling = document.getElementById('newTrfCooling').value || null;
  var impedance = parseDecimal_(document.getElementById('newTrfImpedance').value);
  var oilVolume = parseDecimal_(document.getElementById('newTrfOilVolume').value);
  var insulation = document.getElementById('newTrfInsulation').value.trim() || null;
  var atMaterial = document.getElementById('newTrfMaterialAt').value || null;
  var btMaterial = document.getElementById('newTrfMaterialBt').value || null;
  var tapPositionsRaw = document.getElementById('newTrfTapPositions').value.trim();
  var tapPositionsCount = tapPositionsRaw ? parseInt(tapPositionsRaw, 10) : null;
  if (tapPositionsCount !== null && (isNaN(tapPositionsCount) || tapPositionsCount < 1)) tapPositionsCount = null;
  var effectiveTapCount = tapPositionsCount || 5;
  var posTapNominalRaw = document.getElementById('newTrfPosTapNominal').value.trim();
  var posTapNominal = posTapNominalRaw ? parseInt(posTapNominalRaw, 10) : null;
  var posActualTapRaw = document.getElementById('newTrfPosActualTap').value.trim();
  var posActualTap = posActualTapRaw ? parseInt(posActualTapRaw, 10) : null;
  var status = document.getElementById('createTransformerStatus');
  if (posTapNominalRaw && (isNaN(posTapNominal) || posTapNominal < 1 || posTapNominal > effectiveTapCount)) {
    setStatus_(status, 'Posición del TAP nominal debe ser un número entre 1 y ' + effectiveTapCount, false, true);
    return;
  }
  if (posActualTapRaw && (isNaN(posActualTap) || posActualTap < 1 || posActualTap > effectiveTapCount)) {
    setStatus_(status, 'Posición actual del conmutador debe ser un número entre 1 y ' + effectiveTapCount, false, true);
    return;
  }
  // Datos incoherentes: mismas reglas de sentido físico que el servidor (auditoría QA), para avisar antes de crear el equipo.
  var incoherent = transformerIncoherentMessage_({ power: power, hv: hv, lv: lv, year: year, taps: tapPositionsRaw, impedance: impedance });
  if (incoherent) { setStatus_(status, incoherent, false, true); return; }
  // Brief v5.1: un solo envío a la vez — el botón queda deshabilitado con «Guardando…» hasta que el servidor responde,
  // para que una segunda pulsación no duplique el equipo.
  if (state.creatingTransformer) return;
  var btn = document.getElementById('createTransformerBtn');
  var btnLabel = btn.textContent;
  state.creatingTransformer = true;
  btn.disabled = true;
  btn.textContent = 'Guardando…';
  function finishCreate_() {
    state.creatingTransformer = false;
    btn.disabled = false;
    btn.textContent = btnLabel;
  }
  var siteId = state.currentSiteId;
  setStatus_(status, '', false);

  var nominalForTaps = isNaN(hv) ? 0 : hv;
  var payload = {
    site_id: siteId,
    serial_number: serial,
    manufacturer: manufacturer,
    phase_type: phaseType,
    vector_group: vectorGroup,
    hv_nominal_voltage: isNaN(hv) ? null : hv,
    lv_nominal_voltage: isNaN(lv) ? null : lv,
    manufacture_year: year || null,
    rated_power_kva: isNaN(power) ? null : power,
    cooling_type: cooling,
    impedance_percent: isNaN(impedance) ? null : impedance,
    volumen_aceite: isNaN(oilVolume) ? null : oilVolume,
    insulation_type: insulation,
    at_devanado_material: atMaterial,
    bt_devanado_material: btMaterial,
    numero_posiciones_tap: tapPositionsCount,
    posicion_tap_nominal: posTapNominal,
    posicion_actual_tap: posActualTap,
    is_special_design: false,
    ttr_ofertado: document.getElementById('newTrfTtrOfertado').checked,
    resistencia_devanados_ofertado: document.getElementById('newTrfDevanadosOfertado').checked,
    aislamiento_ofertado: document.getElementById('newTrfAislamientoOfertado').checked,
    tap_config: {
      nominalVoltage: nominalForTaps,
      stepPercentage: 2.5,
      numPositions: effectiveTapCount,
      neutralPosition: posTapNominal || Math.ceil(effectiveTapCount / 2),
      positions: buildDefaultTapPositions_(nominalForTaps, effectiveTapCount, posTapNominal)
    }
  };

  // Local-first INMEDIATO (2026-10-01, caso real en campo: "se demora mucho
  // en crear el equipo"). Antes, checkSerialExists_ (una llamada de red más,
  // con la MISMA latencia que cualquier otra esta sesión — nunca fue
  // realmente "rápida" pese al comentario original) bloqueaba la pantalla
  // ANTES de mostrar nada. Ahora el equipo aparece de una vez en la lista;
  // la verificación de duplicado y el POST real corren después, en segundo
  // plano — si de verdad hay un duplicado (caso raro), se revierte la fila
  // optimista y se avisa, en vez de hacer esperar a todo el mundo por eso.
  var tempId = 'tmp_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
  state.transformers.push(Object.assign({
    id: tempId, updated_at: new Date().toISOString(), estado_equipo: 'Activo', _pending: true
  }, payload));
  saveDraft_('mya_cache_transformers_' + siteId, state.transformers);
  renderDashboard();
  // La foto se lee ANTES del reset(): reset() vacía el <input type=file> y la
  // cadena asíncrona de abajo ya no encontraría el archivo (foto de placa perdida).
  var platePhotoPromise = readPlatePhoto_(document.getElementById('newTrfPlatePhoto'));
  platePhotoPromise.catch(function () { /* el error real se maneja cuando la cadena la consume */ });
  document.getElementById('createTransformerForm').reset();

  function revertOptimisticTrf_() {
    state.transformers = state.transformers.filter(function (t) { return t.id !== tempId; });
    saveDraft_('mya_cache_transformers_' + siteId, state.transformers);
    if (state.currentSiteId === siteId) renderDashboard();
  }

  // Brief v5.2: UNA sola llamada. La verificación de número de serie duplicado ya no es una llamada aparte: la hace el servidor
  // dentro de createTransformer (atómica) y responde 409 con el equipo existente.
  platePhotoPromise
    .then(function (photo) {
      if (photo) { payload.file_base64 = photo.base64; payload.file_mime_type = photo.mimeType; if (photo.fecha) payload.plate_photo_fecha = photo.fecha; }

      return callApi('createTransformer', 'POST', payload)
        .then(function (data) {
          // El equipo ya está en pantalla (fila optimista): se le pone su id real y se quita «Sincronizando…» sin esperar
          // una recarga completa de la lista; esa recarga sigue después, en segundo plano.
          var saved = state.transformers.filter(function (t) { return t.id === tempId; })[0];
          if (saved && data && data.id) {
            // La respuesta ya trae el equipo creado: sus datos reales reemplazan a los provisionales.
            Object.assign(saved, data.transformer || {}, { id: data.id, _pending: false, _error: false });
            delete saved._retryAction; delete saved._retryPayload; delete saved._errorMessage;
          }
          saveDraft_('mya_cache_transformers_' + siteId, state.transformers);
          if (state.currentSiteId === siteId) renderDashboard();
          showToast_('Equipo guardado correctamente', 'success');
          callApi('listTransformers', 'GET', { site_id: siteId }, 0, { timeoutMs: DASHBOARD_TIMEOUT_MS_ })
            .then(function (transformers) {
              if (state.currentSiteId !== siteId) return; // el técnico ya cambió de sitio
              state.transformers = transformers || [];
              saveDraft_('mya_cache_transformers_' + siteId, state.transformers);
              renderDashboard();
            })
            .catch(function () { /* la fila ya está en pantalla; la próxima carga la sincroniza */ });
        })
        .catch(function (err) {
          if (err.status === 402 || err.status === 403) {
            revertOptimisticTrf_();
            return;
          }
          if (err.status === 409 && err.data && err.data.existing) {
            // Serie ya registrada: se quita la fila provisional; si es de este mismo cliente/proyecto se abre el equipo existente.
            revertOptimisticTrf_();
            if (err.data.same_site) {
              // H-003 (auditoría 2026-12-05): aviso claro y duradero; antes era un «success» de 2,8 s que se perdía al abrir el detalle.
              showToast_(duplicateSerialMessage_(err.data.existing), 'warning', 9000);
              return openTransformer(err.data.existing.id);
            }
            showToast_(err.message, 'error');
            return;
          }
          var rec = state.transformers.filter(function (t) { return t.id === tempId; })[0];
          if (rec) { rec._pending = false; rec._error = true; rec._errorMessage = formatNetworkAwareError_(err); rec._retryAction = 'createTransformer'; rec._retryPayload = payload; }
          saveDraft_('mya_cache_transformers_' + siteId, state.transformers);
          if (state.currentSiteId === siteId) renderDashboard();
          showToast_('No se pudo guardar el equipo "' + serial + '". Quedó pendiente de sincronizar.', 'error');
        });
    })
    .catch(function (err) {
      if (err && err.__handled) return; // ya se mostró el mensaje de duplicado/reapertura, fila optimista ya revertida
      // checkSerialExists_ o la lectura de la foto fallaron ANTES de llegar al
      // POST real — la fila optimista ya está en pantalla (ver arriba) y acá
      // nunca se tocó, así que no puede quedar pegada en "pendiente" para
      // siempre: se marca con error y reintento, mismo criterio que si el
      // POST real hubiera fallado.
      if (err && (err.status === 402 || err.status === 403)) { revertOptimisticTrf_(); return; }
      var rec = state.transformers.filter(function (t) { return t.id === tempId; })[0];
      if (rec) { rec._pending = false; rec._error = true; rec._errorMessage = formatNetworkAwareError_(err || {}); rec._retryAction = 'createTransformer'; rec._retryPayload = payload; }
      saveDraft_('mya_cache_transformers_' + siteId, state.transformers);
      if (state.currentSiteId === siteId) renderDashboard();
      showToast_('No se pudo guardar el equipo "' + serial + '". Quedó pendiente de sincronizar.', 'error');
    })
    .then(finishCreate_, finishCreate_);
}

/** Reintenta el guardado en segundo plano de un Equipo marcado como pendiente/error
 *  (creación con id temporal, o edición sobre un id real) sin pedir datos de nuevo. */
function retryPendingTransformer_(id) {
  var siteId = state.currentSiteId;
  var rec = state.transformers.filter(function (t) { return t.id === id; })[0];
  if (!rec || !rec._retryAction) return;
  rec._pending = true; rec._error = false; rec._errorMessage = '';
  renderDashboard();

  var action = rec._retryAction;
  var payload = rec._retryPayload;

  // El número de serie pudo haberse registrado desde otro dispositivo mientras
  // este registro estaba pendiente — se revalida antes de reenviar a ciegas.
  // En un reintento de EDICIÓN, un match contra el propio id no es conflicto
  // (es el mismo equipo con su serie sin cambios).
  checkSerialExists_(payload.serial_number)
    .then(function (existing) {
      if (existing && existing.id !== id) {
        return Promise.reject({ __serialConflict: true, existing: existing });
      }
      return callApi(action, 'POST', payload);
    })
    .then(function () { return callApi('listTransformers', 'GET', { site_id: siteId }); })
    .then(function (transformers) {
      if (state.currentSiteId !== siteId) return;
      state.transformers = transformers || [];
      saveDraft_('mya_cache_transformers_' + siteId, state.transformers);
      renderDashboard();
      showToast_('Equipo sincronizado', 'success');
    })
    .catch(function (err) {
      if (err.status === 402 || err.status === 403) return;
      var r = state.transformers.filter(function (t) { return t.id === id; })[0];
      var isConflict = err && err.__serialConflict;
      var message = isConflict
        ? 'Conflicto: el número de serie "' + payload.serial_number + '" ya quedó registrado desde otro dispositivo mientras este registro estaba pendiente. No se reenvió — revísalo antes de reintentar.'
        : formatNetworkAwareError_(err);
      if (r) { r._pending = false; r._error = true; r._errorMessage = message; }
      saveDraft_('mya_cache_transformers_' + siteId, state.transformers);
      if (state.currentSiteId === siteId) renderDashboard();
      showToast_(isConflict ? message : ('Sigue sin poder sincronizarse. ' + message), 'error');
    });
}

function openEditTransformerModal_() {
  var t = state.currentTransformer;
  if (!t) return;
  document.getElementById('editTrfEstadoEquipo').value = t.estado_equipo || 'Activo';
  document.getElementById('editTrfSerial').value = t.serial_number || '';
  document.getElementById('editTrfPhaseType').value = t.phase_type || '';
  document.getElementById('editTrfManufacturer').value = t.manufacturer || '';
  document.getElementById('editTrfVectorGroup').value = t.vector_group || '';
  document.getElementById('editTrfPower').value = t.rated_power_kva || '';
  document.getElementById('editTrfHv').value = t.hv_nominal_voltage || '';
  document.getElementById('editTrfLv').value = t.lv_nominal_voltage || '';
  document.getElementById('editTrfCooling').value = t.cooling_type || '';
  document.getElementById('editTrfImpedance').value = t.impedance_percent || '';
  document.getElementById('editTrfOilVolume').value = t.volumen_aceite || '';
  document.getElementById('editTrfInsulation').value = t.insulation_type || '';
  document.getElementById('editTrfMaterialAt').value = t.at_devanado_material || '';
  document.getElementById('editTrfMaterialBt').value = t.bt_devanado_material || '';
  document.getElementById('editTrfYear').value = t.manufacture_year || '';
  document.getElementById('editTrfPlatePhoto').value = '';
  clearPlatePreview_('editTrfPlatePhoto');
  document.getElementById('editTrfPlatePhotoNote').innerHTML = t.plate_photo_url
    ? 'Ya tiene una foto' + (t.plate_photo_fecha ? ' (registrada el ' + fmtDate_(t.plate_photo_fecha) + ', ' + (t.plate_photo_fecha_origen === 'exif' ? 'fecha EXIF' : 'fecha de carga') + ')' : '') + ' — <a href="' + t.plate_photo_url + '" target="_blank" rel="noopener">verla</a>. Elegí un archivo para reemplazarla; los informes ya emitidos conservan su foto.'
    : 'Este equipo todavía no tiene foto del transformador.';
  document.getElementById('editTrfTapPositions').value = t.numero_posiciones_tap || '';
  document.getElementById('editTrfPosTapNominal').value = t.posicion_tap_nominal || '';
  document.getElementById('editTrfPosActualTap').value = t.posicion_actual_tap || '';
  document.getElementById('editTrfTtrOfertado').checked = t.ttr_ofertado !== false;
  document.getElementById('editTrfDevanadosOfertado').checked = t.resistencia_devanados_ofertado !== false;
  document.getElementById('editTrfAislamientoOfertado').checked = t.aislamiento_ofertado !== false;
  setStatus_(document.getElementById('editTransformerStatus'), '', false);
  document.getElementById('editTransformerModal').classList.add('open');
  document.getElementById('editTransformerModalBackdrop').classList.add('open');
}

function closeEditTransformerModal_() {
  document.getElementById('editTransformerModal').classList.remove('open');
  document.getElementById('editTransformerModalBackdrop').classList.remove('open');
}

function handleEditTransformerSubmit(e) {
  e.preventDefault();
  var statusEl = document.getElementById('editTransformerStatus');
  var plateBlockE = platePhotoSubmitBlock_('editTrfPlatePhoto');
  if (plateBlockE) { setStatus_(statusEl, plateBlockE, false, true); return; }
  var hv = parseDecimal_(document.getElementById('editTrfHv').value);
  var lv = parseDecimal_(document.getElementById('editTrfLv').value);
  var power = parseDecimal_(document.getElementById('editTrfPower').value);
  var impedance = parseDecimal_(document.getElementById('editTrfImpedance').value);
  var oilVolume = parseDecimal_(document.getElementById('editTrfOilVolume').value);
  var year = document.getElementById('editTrfYear').value.trim();
  var id = state.currentTransformerId;
  var siteId = state.currentSiteId;

  setStatus_(statusEl, '', false);
  var payload = {
    id: id,
    estado_equipo: document.getElementById('editTrfEstadoEquipo').value,
    serial_number: document.getElementById('editTrfSerial').value.trim(),
    manufacturer: document.getElementById('editTrfManufacturer').value.trim(),
    vector_group: document.getElementById('editTrfVectorGroup').value.trim() || null,
    rated_power_kva: isNaN(power) ? null : power,
    hv_nominal_voltage: isNaN(hv) ? null : hv,
    lv_nominal_voltage: isNaN(lv) ? null : lv,
    cooling_type: document.getElementById('editTrfCooling').value || null,
    impedance_percent: isNaN(impedance) ? null : impedance,
    volumen_aceite: isNaN(oilVolume) ? null : oilVolume,
    insulation_type: document.getElementById('editTrfInsulation').value.trim() || null,
    at_devanado_material: document.getElementById('editTrfMaterialAt').value || null,
    bt_devanado_material: document.getElementById('editTrfMaterialBt').value || null,
    manufacture_year: year || null,
    ttr_ofertado: document.getElementById('editTrfTtrOfertado').checked,
    resistencia_devanados_ofertado: document.getElementById('editTrfDevanadosOfertado').checked,
    aislamiento_ofertado: document.getElementById('editTrfAislamientoOfertado').checked
  };
  // Fases: mismos valores que la creación (TRIFASICO/MONOFASICO). Si el equipo
  // trae un valor desconocido y no se eligió ninguno, no se manda (no se pisa).
  var editPhaseType = document.getElementById('editTrfPhaseType').value;
  if (editPhaseType) payload.phase_type = editPhaseType;
  var editIncoherent = transformerIncoherentMessage_({ power: power, hv: hv, lv: lv, year: year, taps: document.getElementById('editTrfTapPositions').value.trim(), impedance: impedance });
  if (editIncoherent) { setStatus_(statusEl, editIncoherent, false, true); return; }

  // El número de posiciones de TAP y la posición del TAP nominal solo se
  // tocan si el técnico diligenció al menos uno de los dos; vacíos = se
  // mantiene el tap_config actual del equipo tal cual (no rompe equipos ya
  // creados ni sus TAPs ya registrados en pruebas anteriores). Si solo se
  // diligencia uno de los dos, el otro se toma del equipo actual.
  var tapPositionsRaw = document.getElementById('editTrfTapPositions').value.trim();
  var tapPositionsCount = tapPositionsRaw ? parseInt(tapPositionsRaw, 10) : null;
  if (tapPositionsCount !== null && (isNaN(tapPositionsCount) || tapPositionsCount < 1)) tapPositionsCount = null;
  var posTapNominalRaw = document.getElementById('editTrfPosTapNominal').value.trim();
  var posTapNominalInput = posTapNominalRaw ? parseInt(posTapNominalRaw, 10) : null;
  if (posTapNominalInput !== null && (isNaN(posTapNominalInput) || posTapNominalInput < 1)) posTapNominalInput = null;

  // Posición actual del conmutador (2026-10-01) — a diferencia del nominal y
  // del número de posiciones, NUNCA afecta tap_config (no es un dato de
  // fábrica, es dónde está el conmutador HOY) — se valida y se manda aparte,
  // fuera del bloque que regenera tap_config más abajo.
  var posActualTapRaw = document.getElementById('editTrfPosActualTap').value.trim();
  var posActualTapInput = posActualTapRaw ? parseInt(posActualTapRaw, 10) : null;
  if (posActualTapRaw) {
    var currentTapCountForActual = (state.currentTransformer && state.currentTransformer.tap_config && state.currentTransformer.tap_config.numPositions) || 5;
    if (isNaN(posActualTapInput) || posActualTapInput < 1 || posActualTapInput > currentTapCountForActual) {
      setStatus_(statusEl, 'Posición actual del conmutador debe ser un número entre 1 y ' + currentTapCountForActual, false, true);
      return;
    }
    payload.posicion_actual_tap = posActualTapInput;
  }

  if (tapPositionsCount || posTapNominalInput) {
    var currentCfg = (state.currentTransformer && state.currentTransformer.tap_config) || {};
    var effectiveCount = tapPositionsCount || currentCfg.numPositions || 5;
    var effectiveNominal = posTapNominalInput || (state.currentTransformer && state.currentTransformer.posicion_tap_nominal) || null;
    if (effectiveNominal && effectiveNominal > effectiveCount) {
      setStatus_(statusEl, 'Posición del TAP nominal debe ser un número entre 1 y ' + effectiveCount, false, true);
      return;
    }
    if (tapPositionsCount) payload.numero_posiciones_tap = tapPositionsCount;
    if (posTapNominalInput) payload.posicion_tap_nominal = posTapNominalInput;
    payload.tap_config = {
      nominalVoltage: currentCfg.nominalVoltage || 0,
      stepPercentage: currentCfg.stepPercentage || 2.5,
      numPositions: effectiveCount,
      neutralPosition: effectiveNominal || Math.ceil(effectiveCount / 2),
      positions: buildDefaultTapPositions_(currentCfg.nominalVoltage || 0, effectiveCount, effectiveNominal)
    };
  }

  // Local-first: se refleja el cambio de inmediato tanto en el detalle como en la
  // fila del panel; el POST real corre en segundo plano. La foto (si se eligió
  // un archivo nuevo) sí necesita leerse de forma asíncrona ANTES de armar el
  // payload real de la API — mismo patrón que handleCreateTransformerSubmit,
  // pero acá el resto del flujo ya era local-first/optimista, así que solo la
  // parte que sube al backend espera a `readFileAsBase64_`; el reflejo local
  // (Object.assign/renderDetail/cerrar el modal) no depende de la foto.
  Object.assign(state.currentTransformer, payload);
  renderDetail();
  var rec = state.transformers.filter(function (t) { return t.id === id; })[0];
  if (rec) {
    Object.assign(rec, payload);
    rec._pending = true; rec._error = false; rec._errorMessage = '';
    saveDraft_('mya_cache_transformers_' + siteId, state.transformers);
    renderDashboard();
  }
  saveDraft_('mya_cache_transformer_' + id, state.currentTransformer);
  closeEditTransformerModal_();

  readPlatePhoto_(document.getElementById('editTrfPlatePhoto'))
    .then(function (photo) {
      var apiPayload = payload;
      if (photo) apiPayload = Object.assign({}, payload, { file_base64: photo.base64, file_mime_type: photo.mimeType, plate_photo_fecha: photo.fecha || undefined });
      return callApi('updateTransformer', 'POST', apiPayload);
    })
    .then(function () { return callApi('listTransformers', 'GET', { site_id: siteId }); })
    .then(function (transformers) {
      if (state.currentSiteId === siteId) {
        state.transformers = transformers || [];
        saveDraft_('mya_cache_transformers_' + siteId, state.transformers);
        renderDashboard();
      }
      return callApi('getTransformer', 'GET', { id: id });
    })
    .then(function (transformer) {
      if (state.currentTransformerId === id) {
        state.currentTransformer = transformer;
        saveDraft_('mya_cache_transformer_' + id, transformer);
        renderDetail();
      }
      showToast_('Equipo actualizado', 'success');
    })
    .catch(function (err) {
      if (err.status === 402 || err.status === 403) return;
      var r = state.transformers.filter(function (t) { return t.id === id; })[0];
      if (r) { r._pending = false; r._error = true; r._errorMessage = formatNetworkAwareError_(err); r._retryAction = 'updateTransformer'; r._retryPayload = payload; }
      saveDraft_('mya_cache_transformers_' + siteId, state.transformers);
      if (state.currentSiteId === siteId) renderDashboard();
      showToast_('No se pudo guardar el cambio. Quedó pendiente de sincronizar.', 'error');
    });
}

/** Genera las posiciones del cambiador de tomas. `numPositions` viene del
 *  campo de placa `numero_posiciones_tap` cuando el técnico lo diligencia —
 *  si no, se mantiene el default histórico de 5. `nominalPosition` viene de
 *  `posicion_tap_nominal` (placa) — el fabricante puede marcar el TAP
 *  nominal en cualquier posición, no necesariamente la central; si no se
 *  diligencia, se asume la posición central (comportamiento histórico, no
 *  rompe equipos ya creados). Fórmula: voltaje(p) = nominal × (1 + (posición
 *  nominal − p) × 0.025) — equivalente algebraicamente a la fórmula vieja
 *  cuando `nominalPosition` es la central, solo reescrita para permitir que
 *  el nominal esté en cualquier posición. */
function buildDefaultTapPositions_(nominalVoltage, numPositions, nominalPosition) {
  var step = 2.5, n = numPositions > 0 ? numPositions : 5;
  var neutral = (nominalPosition >= 1 && nominalPosition <= n) ? nominalPosition : Math.ceil(n / 2);
  var positions = [];
  for (var p = 1; p <= n; p++) {
    positions.push({ position: p, voltage: Math.round(nominalVoltage * (1 + (neutral - p) * step / 100)) });
  }
  return positions;
}

function handleChangePasswordSubmit(e) {
  e.preventDefault();
  var newPassword = document.getElementById('newPassword').value;
  var confirmPassword = document.getElementById('confirmPassword').value;
  var errEl = document.getElementById('changePasswordError');
  var btn = document.getElementById('changePasswordBtn');

  if (newPassword !== confirmPassword) {
    setStatus_(errEl, 'Las contraseñas no coinciden', false, true);
    return;
  }

  btn.disabled = true;
  setStatus_(errEl, '', false);

  callAuthApi('changePassword', {
    usuario: state.pendingOldUsuario,
    oldPassword: state.pendingOldPassword,
    newPassword: newPassword
  })
    .then(function (json) {
      if (!json.ok) {
        setStatus_(errEl, mapAuthError_(json.error), false, true);
        return;
      }
      state.pendingOldPassword = null;
      state.pendingOldUsuario = null;
      saveSession_();
      renderAdminNavAndPanel();
      renderRestrictedModuleNav_();
      ensureOperatorName_();
      return loadSitesAndShow_();
    })
    .catch(function (err) {
      setStatus_(errEl, 'No se pudo cambiar la contraseña: ' + err.message, false, true);
    })
    .then(function () { btn.disabled = false; });
}

// ---------------------------------------------------------------
// Panel de administración (RBAC) — solo se agrega al DOM para rol Administrador
// ---------------------------------------------------------------

function renderAdminNavAndPanel() {
  if (state.role !== 'Administrador') return;

  // Hoja "Más" (móvil): el ítem solo se crea para rol Administrador — nunca existe
  // en el DOM para otros roles, ni siquiera oculto.
  if (!document.getElementById('moreSheetAdminItem')) {
    var moreItem = document.createElement('button');
    moreItem.type = 'button';
    moreItem.className = 'action-sheet-item';
    moreItem.id = 'moreSheetAdminItem';
    moreItem.dataset.view = 'admin';
    moreItem.innerHTML = '<svg width="18" height="18" viewBox="0 0 16 16" fill="none"><circle cx="8" cy="5.2" r="2.7" stroke="currentColor" stroke-width="1.4"/><path d="M2.5 14c0-3 2.5-4.8 5.5-4.8s5.5 1.8 5.5 4.8" stroke="currentColor" stroke-width="1.4"/></svg>Gestión de usuarios';
    moreItem.addEventListener('click', function () { showView('admin'); });
    var moreSheetUserP = document.getElementById('moreSheetUser').closest('p');
    moreSheetUserP.insertAdjacentElement('afterend', moreItem);
  }

  if (document.getElementById('view-admin')) return;

  var previewLabel = document.getElementById('navLabelPreview');

  var navLabel = document.createElement('div');
  navLabel.className = 'nav-label';
  navLabel.textContent = 'Administración';

  var navItem = document.createElement('div');
  navItem.className = 'nav-item';
  navItem.dataset.view = 'admin';
  navItem.innerHTML = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none"><circle cx="8" cy="5.2" r="2.7" stroke="currentColor" stroke-width="1.4"/><path d="M2.5 14c0-3 2.5-4.8 5.5-4.8s5.5 1.8 5.5 4.8" stroke="currentColor" stroke-width="1.4"/></svg>Gestión de usuarios';
  navItem.addEventListener('click', function () { showView('admin'); });

  previewLabel.parentNode.insertBefore(navLabel, previewLabel);
  previewLabel.parentNode.insertBefore(navItem, previewLabel);

  var section = document.createElement('section');
  section.id = 'view-admin';
  section.hidden = true;
  section.innerHTML =
    '<div class="topbar"><div><h1>Gestión de usuarios</h1><p>Crea técnicos y supervisores con acceso a Gestión de Pruebas</p></div>' +
    '<div class="tenant-chip">' + APP_ID + '</div></div>' +
    '<div class="view">' +
    '<div class="panel" style="max-width:480px;">' +
    '<div class="panel-head"><h2>Nuevo usuario</h2></div>' +
    '<p class="field-note" style="padding:0 18px;">El usuario es lo que la persona escribe para iniciar sesión (sin espacios, ej. <span class="mono">juan.perez</span>). Elige <strong>Técnico</strong> para quien registra pruebas en campo, o <strong>Supervisor</strong> para quien además puede certificar o rechazar esas pruebas.</p>' +
    '<form id="createUserForm" style="padding:16px 18px; display:flex; flex-direction:column; gap:13px;">' +
    '<div class="field"><label>Usuario</label><input class="mono" id="newUserUsuario" placeholder="tecnico.nombre" required></div>' +
    '<div class="field"><label>Contraseña temporal</label><input type="password" id="newUserPassword" required minlength="8"></div>' +
    '<div class="field"><label>Rol</label><select id="newUserRol"><option value="Tecnico">Técnico</option><option value="Supervisor">Supervisor</option></select></div>' +
    '<button class="btn primary" type="submit" id="createUserBtn">Crear usuario</button>' +
    '<span class="status-line" id="createUserStatus" hidden></span>' +
    '</form>' +
    '<div class="source-strip" style="display:flex; justify-content:space-between; padding:10px 18px; font-size:11.5px; color:var(--text-muted); background:var(--surface-alt);">' +
    '<span>El usuario nuevo deberá cambiar esta contraseña al entrar</span><span class="tag">Temporal</span></div>' +
    '</div>' +
    '<div class="panel" style="max-width:480px; margin-top:18px;">' +
    '<div class="panel-head"><h2>Usuarios existentes</h2></div>' +
    '<p class="field-note" style="padding:0 18px 12px;">Un usuario <strong>Inactivo</strong> no puede iniciar sesión, aunque su contraseña siga siendo correcta — usa "Desactivar" en vez de crear uno nuevo cuando alguien deje de trabajar contigo, y "Activar" para devolverle el acceso.</p>' +
    '<div style="overflow-x:auto;"><table>' +
    '<thead><tr><th>Usuario</th><th>Rol</th><th>Estado</th><th></th></tr></thead>' +
    '<tbody id="adminUsersRows"><tr><td colspan="4" class="empty-note">Cargando…</td></tr></tbody>' +
    '</table></div>' +
    '</div>' +
    '</div>';

  document.querySelector('main').appendChild(section);
  document.getElementById('createUserForm').addEventListener('submit', handleCreateUserSubmit);
  loadAdminUsersAndRender_();
}

/** Solo los usuarios de ESTA app (appId: APP_ID) — Control de Acceso es un
 *  IdP compartido con otros clientes del usuario (JL Bedoya Group, etc.),
 *  handleListUsers ya filtra server-side para que nunca aparezca nadie de
 *  otro cliente aquí. */
function loadAdminUsersAndRender_() {
  var tbody = document.getElementById('adminUsersRows');
  if (!tbody) return;
  callAuthApi('listUsers', { token: state.token, appId: APP_ID })
    .then(function (json) {
      if (!json.ok) {
        tbody.innerHTML = '<tr><td colspan="4" class="empty-note">' + escapeHtml_(mapAuthError_(json.error)) + '</td></tr>';
        return;
      }
      if (!json.users.length) {
        tbody.innerHTML = '<tr><td colspan="4" class="empty-note">Todavía no hay usuarios creados.</td></tr>';
        return;
      }
      tbody.innerHTML = json.users.map(function (u) {
        var pillClass = u.activo ? 'success' : 'danger';
        var estadoLabel = u.activo ? 'Activo' : 'Inactivo';
        var toggleLabel = u.activo ? 'Desactivar' : 'Activar';
        var isSelf = state.username && u.usuario.toLowerCase() === state.username.toLowerCase();
        var actions = '<button type="button" class="btn" onclick="handleToggleUserActive_(\'' + escapeHtml_(u.usuario) + '\', ' + !u.activo + ')">' + toggleLabel + '</button>';
        if (!isSelf) {
          actions += ' <button type="button" class="btn" style="color:var(--danger);" onclick="handleDeleteUserAccount_(\'' + escapeHtml_(u.usuario) + '\')">Eliminar</button>';
        }
        return '<tr>' +
          '<td class="mono">' + escapeHtml_(u.usuario) + '</td>' +
          '<td>' + escapeHtml_(u.rol) + '</td>' +
          '<td><span class="pill ' + pillClass + '">' + estadoLabel + '</span></td>' +
          '<td style="white-space:nowrap;">' + actions + '</td>' +
          '</tr>';
      }).join('');
    })
    .catch(function (err) {
      tbody.innerHTML = '<tr><td colspan="4" class="empty-note">No se pudo cargar: ' + escapeHtml_(err.message) + '</td></tr>';
    });
}

function handleToggleUserActive_(usuario, nextActivo) {
  if (!confirm((nextActivo ? 'Activar' : 'Desactivar') + ' a "' + usuario + '"?')) return;
  callAuthApi('setUserActive', { token: state.token, appId: APP_ID, usuario: usuario, activo: nextActivo })
    .then(function (json) {
      if (!json.ok) { appAlert_(mapAuthError_(json.error)); return; }
      loadAdminUsersAndRender_();
    })
    .catch(function (err) { appAlert_('No se pudo cambiar el estado: ' + err.message); });
}

/** Irreversible — a diferencia de desactivar, esto borra la fila del
 *  usuario por completo. No se puede deshacer. */
function handleDeleteUserAccount_(usuario) {
  if (!confirm('¿Eliminar el usuario "' + usuario + '" para siempre? Esta acción no se puede deshacer.')) return;
  callAuthApi('deleteUser', { token: state.token, appId: APP_ID, usuario: usuario })
    .then(function (json) {
      if (!json.ok) { appAlert_(mapAuthError_(json.error)); return; }
      loadAdminUsersAndRender_();
    })
    .catch(function (err) { appAlert_('No se pudo eliminar el usuario: ' + err.message); });
}

function removeAdminNavAndPanel() {
  var moreItem = document.getElementById('moreSheetAdminItem');
  if (moreItem) moreItem.remove();

  var navItem = document.querySelector('.nav-item[data-view="admin"]');
  if (navItem) {
    var label = navItem.previousElementSibling;
    if (label && label.classList.contains('nav-label')) label.remove();
    navItem.remove();
  }
  var section = document.getElementById('view-admin');
  if (section) section.remove();
}

// ---------------------------------------------------------------
// Módulos "Comercial" y "Panel General" (RBAC) — matriz completa en
// CLAUDE.md. "Sin acceso" para Técnico: igual que Administración, no se
// agregan al DOM en absoluto para ese rol (no solo display:none). Ambos
// son placeholders de navegación hoy — el contenido real se construye
// después, sin tener que reabrir la navegación ni la lógica de roles.
// ---------------------------------------------------------------

var RESTRICTED_MODULES_ = [
  { view: 'commercial', label: 'Comercial', icon: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M2 12.5 6 7l3 3 5-6.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>', title: 'Comercial', subtitle: 'Ofertas y licitaciones' },
  { view: 'general-dashboard', label: 'Panel General', icon: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none"><rect x="1.5" y="1.5" width="5" height="5" rx="1" stroke="currentColor" stroke-width="1.3"/><rect x="9.5" y="1.5" width="5" height="5" rx="1" stroke="currentColor" stroke-width="1.3"/><rect x="1.5" y="9.5" width="5" height="5" rx="1" stroke="currentColor" stroke-width="1.3"/><rect x="9.5" y="9.5" width="5" height="5" rx="1" stroke="currentColor" stroke-width="1.3"/></svg>', title: 'Panel General', subtitle: 'Dashboard consolidado de todas las operaciones' }
];

function renderRestrictedModuleNav_() {
  if (state.role === 'Tecnico') return;

  var moreAnchor = document.getElementById('moreSheetDocumentsItem');
  var sidebarAnchor = document.getElementById('navItemDocuments');

  RESTRICTED_MODULES_.forEach(function (mod) {
    // Hoja "Más" (móvil)
    if (moreAnchor && !document.getElementById('moreSheet_' + mod.view)) {
      var moreItem = document.createElement('button');
      moreItem.type = 'button';
      moreItem.className = 'action-sheet-item';
      moreItem.id = 'moreSheet_' + mod.view;
      moreItem.dataset.view = mod.view;
      moreItem.innerHTML = mod.icon + mod.label;
      moreItem.addEventListener('click', function () { showView(mod.view); });
      moreAnchor.insertAdjacentElement('afterend', moreItem);
      moreAnchor = moreItem; // el siguiente módulo se ancla justo después de este
    }

    // Barra lateral (escritorio)
    if (sidebarAnchor && !document.querySelector('.nav-item[data-view="' + mod.view + '"]')) {
      var navItem = document.createElement('div');
      navItem.className = 'nav-item';
      navItem.dataset.view = mod.view;
      navItem.innerHTML = mod.icon + mod.label;
      navItem.addEventListener('click', function () { showView(mod.view); });
      sidebarAnchor.insertAdjacentElement('afterend', navItem);
      sidebarAnchor = navItem; // el siguiente módulo se ancla justo después de este
    }

    // Vista real (Comercial) o placeholder (los demás módulos sin construir) —
    // solo se crea si no existe todavía.
    if (!document.getElementById('view-' + mod.view)) {
      var section = document.createElement('section');
      section.id = 'view-' + mod.view;
      section.hidden = true;
      if (mod.view === 'commercial') {
        section.innerHTML =
          '<div class="topbar"><div><h1>' + mod.title + '</h1><p>' + mod.subtitle + '</p></div></div>' +
          '<div class="view" id="commercialViewBody"></div>';
      } else if (mod.view === 'general-dashboard') {
        section.innerHTML =
          '<div class="topbar"><div><h1>' + mod.title + '</h1><p>' + mod.subtitle + '</p></div></div>' +
          '<div class="view" id="generalDashboardViewBody"></div>';
      } else {
        section.innerHTML =
          '<div class="topbar"><div><h1>' + mod.title + '</h1><p>' + mod.subtitle + '</p></div></div>' +
          '<div class="view"><div class="panel"><div class="panel-head"><h2>Próximamente</h2></div>' +
          '<div class="empty-note">Este módulo está en diseño — se construirá cuando se valide el alcance completo con el cliente.</div>' +
          '</div></div>';
      }
      document.querySelector('main').appendChild(section);
    }
  });
}

function removeRestrictedModuleNav_() {
  RESTRICTED_MODULES_.forEach(function (mod) {
    var moreItem = document.getElementById('moreSheet_' + mod.view);
    if (moreItem) moreItem.remove();
    var navItem = document.querySelector('.nav-item[data-view="' + mod.view + '"]');
    if (navItem) navItem.remove();
    var section = document.getElementById('view-' + mod.view);
    if (section) section.remove();
  });
}

function handleCreateUserSubmit(e) {
  e.preventDefault();
  var usuario = document.getElementById('newUserUsuario').value.trim();
  var password = document.getElementById('newUserPassword').value;
  var rol = document.getElementById('newUserRol').value;
  var btn = document.getElementById('createUserBtn');
  var status = document.getElementById('createUserStatus');

  btn.disabled = true;
  setStatus_(status, 'Creando…', false);

  callAuthApi('createUser', {
    token: state.token,
    usuario: usuario,
    password: password,
    rol: rol,
    appsPermitidas: APP_ID
  })
    .then(function (json) {
      if (!json.ok) {
        setStatus_(status, mapAuthError_(json.error), false, true);
        return;
      }
      setStatus_(status, 'Usuario "' + usuario + '" creado. Debe cambiar la contraseña al entrar.', true);
      document.getElementById('createUserForm').reset();
      loadAdminUsersAndRender_();
    })
    .catch(function (err) { setStatus_(status, 'No se pudo crear el usuario: ' + err.message, false, true); })
    .then(function () { btn.disabled = false; });
}

// ---------------------------------------------------------------
// Dashboard
// ---------------------------------------------------------------

function estadoEquipoPillClass_(estado) {
  if (estado === 'Fuera de servicio') return 'danger';
  if (estado === 'Dado de baja') return 'neutral';
  return 'success'; // Activo
}

function renderDashboard() {
  var tbody = document.getElementById('dashboardRows');
  document.getElementById('statTransformerCount').textContent = state.transformers.length;
  document.getElementById('statSpecialCount').textContent = state.transformers.filter(function (t) { return t.is_special_design; }).length;

  if (state.transformers.length === 0) {
    tbody.innerHTML = '<tr><td colspan="5" class="empty-note">No hay transformadores registrados todavía para este cliente. Créalos con la acción <span class="mono">createTransformer</span>.</td></tr>';
    return;
  }

  tbody.innerHTML = state.transformers.map(function (t) {
    var phaseLabel = (t.phase_type === 'MONOFASICO' ? 'Monofásico' : 'Trifásico') + (t.vector_group ? ' &middot; ' + escapeHtml_(t.vector_group) : '');
    var specialTag = t.is_special_design ? ' <span class="tag">Especial</span>' : '';
    var isNew = String(t.id).indexOf('tmp_') === 0;
    var statusCell;
    if (t._pending) {
      statusCell = '<span class="pill neutral">Sincronizando&hellip;</span>';
    } else if (t._error) {
      statusCell = '<button type="button" class="pill danger pill-btn" title="' + escapeHtml_(t._errorMessage || 'Reintentar') + '" onclick="event.stopPropagation(); retryPendingTransformer_(\'' + t.id + '\')">Pendiente &middot; reintentar</button>';
    } else {
      var deleteBtn = state.role === 'Administrador'
        ? '<button type="button" class="matrix-remove" title="Eliminar" onclick="event.stopPropagation(); handleDeleteTransformer_(\'' + t.id + '\')">&times;</button>'
        : '';
      statusCell = '<span class="pill ' + estadoEquipoPillClass_(t.estado_equipo) + '">' + escapeHtml_(t.estado_equipo || 'Activo') + '</span>' + deleteBtn;
    }
    var rowOpen = (isNew || t._pending) ? '<tr>' : '<tr class="rowlink" onclick="openTransformer(\'' + t.id + '\')">';
    return rowOpen +
      '<td class="mono">' + escapeHtml_(t.serial_number) + '</td>' +
      '<td>' + escapeHtml_(t.manufacturer || '—') + '</td>' +
      '<td>' + phaseLabel + specialTag + '</td>' +
      '<td>' + fmtDate_(t.updated_at) + '</td>' +
      '<td style="display:flex; align-items:center; justify-content:flex-end; gap:8px;">' + statusCell + '</td>' +
      '</tr>';
  }).join('');
}

/** Solo Administrador (el backend también lo exige). Elimina el equipo y sus pruebas en cascada. */
function handleDeleteTransformer_(id) {
  var t = state.transformers.filter(function (x) { return x.id === id; })[0];
  if (!t) return;
  appConfirm_('¿Eliminar el equipo "' + t.serial_number + '" y todas sus pruebas registradas? Esta acción no se puede deshacer.', 'Eliminar').then(function (ok) {
    if (ok) runDeleteTransformer_(id);
  });
}

function runDeleteTransformer_(id) {
  callApi('deleteTransformer', 'POST', { id: id })
    .then(function () {
      clearDraft_('mya_cache_transformers_' + state.currentSiteId);
      return loadDashboardAndShow_();
    })
    .catch(function (err) {
      if (err.status === 402 || err.status === 403) return;
      appAlert_('No se pudo eliminar: ' + err.message);
    });
}

function openTransformer(id) {
  document.getElementById('detailTopTitle').textContent = 'Cargando…';
  showView('detail');

  var cacheKey = 'mya_cache_transformer_' + id;
  var testsCacheKey = 'mya_cache_tests_' + id;
  var cached = loadDraft_(cacheKey);
  if (cached) {
    state.currentTransformerId = id;
    state.currentTransformer = cached;
    state.currentTests = loadDraft_(testsCacheKey) || [];
    renderDetail();
    resetTtrStateFromTransformer();
    resetMatrixStateFromTransformer();
    resetWindingStateFromTransformer();
    resetOilStateFromTransformer();
    resetInsulationStateFromTransformer();
  }

  return Promise.all([
    callApi('getTransformer', 'GET', { id: id }),
    callApi('listTests', 'GET', { transformer_id: id })
  ]).then(function (results) {
    state.currentTransformerId = id;
    state.currentTransformer = results[0];
    state.currentTests = results[1] || [];
    saveDraft_(cacheKey, state.currentTransformer);
    saveDraft_(testsCacheKey, state.currentTests);
    renderDetail();
    resetTtrStateFromTransformer();
    resetMatrixStateFromTransformer();
    resetWindingStateFromTransformer();
    resetOilStateFromTransformer();
    resetInsulationStateFromTransformer();
    refreshElectricalReportStatus_(); // P1: informe vigente del ciclo actual (sin bloquear)
  }).catch(function (err) {
    if (err.status === 402 || err.status === 403) return;
    if (!cached) {
      appAlert_('No se pudo cargar el transformador: ' + err.message);
      showView('dashboard');
    }
  });
}

// ---------------------------------------------------------------
// Detalle del transformador
// ---------------------------------------------------------------

function renderDetail() {
  var t = state.currentTransformer;
  if (!t) return;

  document.getElementById('detailTopTitle').textContent = t.serial_number;
  document.getElementById('detailTitle').textContent = 'Transformador ' + t.serial_number;
  document.getElementById('detailStatusChip').textContent = 'Estado: ' + (t.estado_equipo || 'Activo');

  var phaseLabel = t.phase_type === 'MONOFASICO' ? 'Monofásico' : 'Trifásico';
  var powerLabel = t.rated_power_kva ? (t.rated_power_kva + ' kVA') : null;
  var siteLabel = state.currentSite ? (state.currentSite.client_name + ' · ' + state.currentSite.project_name) : null;
  document.getElementById('detailMeta').textContent =
    [siteLabel, phaseLabel, powerLabel].filter(Boolean).join(' · ');

  var badges = [];
  if (t.is_special_design) badges.push('<span class="tag">Diseño especial</span>');
  badges.push('<span class="pill neutral">Grupo: ' + escapeHtml_(t.vector_group || 'N/A') + '</span>');
  if (t.electrical_report_url) {
    badges.push('<a class="pill success" href="' + t.electrical_report_url + '" target="_blank" rel="noopener">Informe eléctrico (PDF)</a>');
  }

  // Alcance de Pruebas Eléctricas ofertadas para este equipo (2026-09-12) —
  // mismo criterio que Aceite: se muestra qué está marcado y si ya tiene una
  // prueba Certificada de ese tipo, para que el Supervisor sepa de un
  // vistazo qué falta antes de poder usar "Certificar Pruebas Eléctricas".
  var electricalLabels_ = { TTR: 'TTR', RESISTENCIA_DEVANADOS: 'Devanados', AISLAMIENTO: 'Aislamiento' };
  var electricalScope = {
    TTR: t.ttr_ofertado !== false,
    RESISTENCIA_DEVANADOS: t.resistencia_devanados_ofertado !== false,
    AISLAMIENTO: t.aislamiento_ofertado !== false
  };
  var electricalCertified = { TTR: false, RESISTENCIA_DEVANADOS: false, AISLAMIENTO: false };
  state.currentTests.forEach(function (test) {
    if (test.test_type in electricalCertified && (test.estado_certificacion || 'Certificada') === 'Certificada') {
      electricalCertified[test.test_type] = true;
    }
  });
  var requiredElectricalTypes = Object.keys(electricalScope).filter(function (k) { return electricalScope[k]; });
  requiredElectricalTypes.forEach(function (type) {
    var done = electricalCertified[type];
    badges.push('<span class="pill ' + (done ? 'success' : 'neutral') + '">' + electricalLabels_[type] + (done ? ' ✓' : ' pendiente') + '</span>');
  });

  document.getElementById('detailBadges').innerHTML = badges.join('');
  renderReportsPanel_(electricalCertified);
  var certAllBtn = document.getElementById('certifyAllBtn');
  if (certAllBtn) {
    certAllBtn.hidden = state.role === 'Tecnico' || !state.currentTests.some(function (x) { return (x.estado_certificacion || 'Certificada') === 'Borrador'; });
    certAllBtn.disabled = false; // renderDetail no re-crea este botón: si quedó deshabilitado por otra operación, se rehabilita aquí
  }
  var loadHistBtn = document.getElementById('loadHistoricBtn');
  if (loadHistBtn) loadHistBtn.hidden = state.role !== 'Administrador';
  // Solo el Administrador ve que existen los registros Históricos (el panel anual los incluye con su fecha real).
  var annualHint = document.getElementById('annualHint'), annualNote = document.getElementById('annualNote');
  if (annualHint) annualHint.textContent = state.role === 'Administrador' ? 'Certificadas e históricas' : 'Solo pruebas certificadas';
  if (annualNote) annualNote.textContent = 'Muestra, año por año, cómo va cambiando el equipo según sus pruebas de Aislamiento y Aceite dieléctrico ' + (state.role === 'Administrador' ? 'certificadas (y los registros Históricos que cargaste de informes anteriores, con su fecha real)' : 'ya certificadas') + ' — útil para ver una tendencia (por ejemplo, si la rigidez del aceite va bajando o la resistencia de aislamiento va empeorando con el tiempo).';

  var certifyBtn = document.getElementById('certifyElectricalBtn');
  certifyBtn.textContent = electricalOfertadasCount_() > 1 ? 'Generar PDF combinado (todas las pruebas)' : 'Generar informe (PDF)';
  // 2026-10-01, caso real en campo: el motivo de por qué este botón está
  // deshabilitado solo vivía en el `title` (tooltip al pasar el mouse) —
  // invisible en celular (sin hover) y fácil de no notar. Ahora también se
  // muestra como texto fijo debajo del botón mientras falte algo, para que
  // no quede la duda de "le doy certificar y no pasa nada".
  var certifyHint = document.getElementById('reportsHint');
  var regenBtn = document.getElementById('regenerateElectricalBtn');
  if (state.role === 'Tecnico') {
    certifyBtn.hidden = true;
    regenBtn.hidden = true;
    if (certifyHint) certifyHint.hidden = true;
  } else {
    certifyBtn.hidden = false;
    var allElectricalDone = requiredElectricalTypes.length > 0 && requiredElectricalTypes.every(function (k) { return electricalCertified[k]; });
    var missingTypes = requiredElectricalTypes.filter(function (k) { return !electricalCertified[k]; });
    // P1: con un informe vigente conocido de estas mismas pruebas, "Certificar"
    // ya no aplica (no generaría nada) y se ofrece "Regenerar" como acción aparte.
    var knownVigente = allElectricalDone ? knownElectricalVigente_() : null;
    certifyBtn.disabled = !allElectricalDone || !!knownVigente;
    regenBtn.hidden = !knownVigente;
    regenBtn.disabled = false;
    certifyBtn.title = requiredElectricalTypes.length === 0
      ? 'Este equipo no tiene pruebas eléctricas marcadas como ofertadas — revisa "Editar equipo"'
      : (knownVigente ? 'Ya existe un informe vigente (' + electricalReportLabel_(knownVigente) + ') de estas pruebas — usa "Regenerar informe eléctrico" para generar uno nuevo'
        : (allElectricalDone ? 'Genera el informe eléctrico consolidado con las pruebas ofertadas' : 'Faltan pruebas ofertadas por certificar'));
    if (certifyHint) {
      if (requiredElectricalTypes.length === 0) {
        setStatus_(certifyHint, 'Este equipo no tiene pruebas eléctricas marcadas como ofertadas — revisa «Editar equipo».', false, true);
      } else if (!allElectricalDone) {
        var missingLabels = missingTypes.map(function (k) { return electricalLabels_[k]; }).join(', ');
        setStatus_(certifyHint, (electricalOfertadasCount_() > 1 ? 'PDF combinado' : 'Informe') + ': aún faltan por certificar (en «Historial de pruebas»): ' + missingLabels + '. Cuando estén todas certificadas, este botón se activa.', false);
      } else if (knownVigente) {
        setStatus_(certifyHint, 'Ya existe un ' + (electricalOfertadasCount_() > 1 ? 'PDF combinado' : 'informe') + ' vigente (' + electricalReportLabel_(knownVigente) + ') de estas pruebas. Para generar uno nuevo usa «Regenerar informe eléctrico» (pide un motivo).', true);
      } else {
        certifyHint.hidden = true;
      }
    }
  }

  var cfg = t.tap_config || {};
  document.getElementById('detailSpecGrid').innerHTML = [
    ['Tensión primaria', fmtVoltage_(t.hv_nominal_voltage)],
    ['Tensión secundaria', fmtVoltage_(t.lv_nominal_voltage)],
    ['Potencia nominal', t.rated_power_kva ? (t.rated_power_kva + ' kVA') : '—'],
    ['Año de fabricación', t.manufacture_year || '—'],
    ['Refrigeración', t.cooling_type || '—'],
    ['Impedancia', t.impedance_percent ? (t.impedance_percent + ' %') : '—'],
    ['Tipo de aislamiento', escapeHtml_(t.insulation_type || '—')],
    ['Material devanado AT', escapeHtml_(t.at_devanado_material || '—')],
    ['Material devanado BT', escapeHtml_(t.bt_devanado_material || '—')],
    ['TAPs configurados', (cfg.positions || []).length],
    ['Posición TAP nominal (fábrica)', t.posicion_tap_nominal || ('Central (' + (cfg.neutralPosition || '—') + ')')],
    ['Posición actual del conmutador', t.posicion_actual_tap || 'Igual al nominal'],
    ['Paso por TAP', cfg.stepPercentage != null ? (cfg.stepPercentage + ' %') : '—'],
    ['Foto del transformador', t.plate_photo_url ? ('<a href="' + t.plate_photo_url + '" target="_blank" rel="noopener">Ver foto</a>' + (t.plate_photo_fecha ? ' · ' + fmtDate_(t.plate_photo_fecha) : '')) : '—']
  ].map(function (pair) {
    return '<div class="cell"><div class="k">' + pair[0] + '</div><div class="v">' + pair[1] + '</div></div>';
  }).join('');

  document.getElementById('detailSpecialBanner').hidden = !usesCustomMatrix();

  renderYearlyBehaviorChart_();

  var histBody = document.getElementById('testHistoryRows');
  var testsForTable = visibleTests_().slice().sort(function (a, b) { return testDateMs_(b) - testDateMs_(a); }); // Brief v13.1: más reciente primero por la fecha REAL de la prueba
  if (testsForTable.length === 0) {
    histBody.innerHTML = '<tr><td colspan="7" class="empty-note">Aún no hay pruebas registradas para este transformador.</td></tr>';
  } else {
    histBody.innerHTML = testsForTable.map(function (test) {
      var links = [];
      if (test.report_url) links.push('<a href="' + test.report_url + '" target="_blank" rel="noopener" onclick="event.stopPropagation()">Informe</a>');
      else if (test.test_type === 'ACEITE_DIELECTRICO' && (test.estado_certificacion || 'Certificada') === 'Certificada' && state.role !== 'Tecnico') {
        links.push('<button type="button" class="pill success pill-btn gen-report-btn" title="Generar el PDF de esta prueba" onclick="event.stopPropagation(); handleGenerateOilReport_(\'' + test.id + '\')">Generar PDF</button>');
      }
      (test.electrical_reports || []).forEach(function (rep) {
        links.push('<a href="' + rep.url + '" target="_blank" rel="noopener" onclick="event.stopPropagation()">PDF ' + (rep.individual ? 'individual' : 'combinado') + (rep.consecutivo ? ' N.º ' + escapeHtml_(String(rep.consecutivo)) : '') + '</a>');
      });
      if (test.attachment_url) links.push('<a href="' + test.attachment_url + '" target="_blank" rel="noopener" onclick="event.stopPropagation()">Evidencia</a>');
      var estadoCert = test.estado_certificacion || 'Certificada';
      var certCell = '<span class="pill ' + estadoCertificacionPillClass_(estadoCert) + '">' + escapeHtml_(estadoCert) + '</span>';
      if (estadoCert === 'Histórico') {
        if (test.sin_documento_fuente) certCell += ' <span class="field-note" style="display:inline;">sin documento fuente</span>';
        if (state.role === 'Administrador') {
          certCell += ' <button type="button" class="pill neutral pill-btn" title="Editar registro histórico" onclick="event.stopPropagation(); handleEditHistoric_(\'' + test.id + '\')">Editar</button>' +
            ' <button type="button" class="pill danger pill-btn" title="Borrar registro histórico" onclick="event.stopPropagation(); handleDeleteHistoric_(\'' + test.id + '\')">Borrar</button>';
        }
      }
      if (estadoCert === 'Borrador') {
        certCell += ' <button type="button" class="pill neutral pill-btn" title="Editar borrador" onclick="event.stopPropagation(); handleEditTestDraft_(\'' + test.id + '\')">Editar</button>';
        if (state.role !== 'Tecnico') {
          certCell += ' <button type="button" class="pill success pill-btn" title="Certificar" onclick="event.stopPropagation(); handleCertifyTest_(\'' + test.id + '\')">Certificar</button>' +
            ' <button type="button" class="pill danger pill-btn" title="Rechazar" onclick="event.stopPropagation(); handleRejectTest_(\'' + test.id + '\')">Rechazar</button>';
        }
      }
      return '<tr class="rowlink" onclick="openTestDetail_(\'' + test.id + '\')">' +
        '<td>' + fmtDate_(testDateOf_(test)) + '</td>' +
        '<td>' + escapeHtml_(test.test_type) + '</td>' +
        '<td>' + escapeHtml_(test.instrument_used || '—') + '</td>' +
        '<td>' + (estadoCert === 'Histórico' ? 'Cargado por ' + escapeHtml_(test.cargado_por || '—') + (test.numero_informe_origen ? ' · informe origen N.º ' + escapeHtml_(test.numero_informe_origen) : '') : escapeHtml_(formatTestedBy_(test))) + '</td>' +
        '<td><span class="pill ' + verdictPillClass_(test.verdict) + '">' + escapeHtml_(test.test_type === 'ACEITE_DIELECTRICO' ? pcbVerdictDisplay_(test.verdict, test.calculated_results && test.calculated_results.sections && test.calculated_results.sections.pcb, true) : test.verdict) + '</span></td>' +
        '<td>' + certCell + '</td>' +
        '<td>' + (links.length ? links.join(' · ') : '—') + '</td>' +
        '</tr>';
    }).join('');
  }
}

// ---------------------------------------------------------------
// Comportamiento anual del equipo — gráficas simples en SVG propio (sin
// librería de gráficas, mismo criterio que el resto de la app, que hasta
// ahora solo usaba tablas para sus KPIs). Todo se calcula en el cliente a
// partir de state.currentTests, ya cargado completo (con calculated_results)
// por openTransformer — no hace falta ninguna llamada nueva al backend.
// Solo cuentan las pruebas Certificadas: una en Borrador o Rechazada todavía
// no es un resultado válido para la tendencia histórica del equipo.
// ---------------------------------------------------------------

function renderYearlyBehaviorChart_() {
  var container = document.getElementById('yearlyBehaviorBody');
  if (!container) return;

  // Brief v13.1: también entran los registros Históricos (con su fecha real; el Técnico nunca los ve).
  var relevant = visibleTests_().filter(function (t) {
    var est = t.estado_certificacion || 'Certificada';
    return (est === 'Certificada' || est === 'Histórico') &&
      (t.test_type === 'AISLAMIENTO' || t.test_type === 'ACEITE_DIELECTRICO');
  });
  if (relevant.length === 0) {
    container.innerHTML = '<p class="empty-note">Aún no hay pruebas certificadas de Resistencia de aislamiento o Aceite dieléctrico para mostrar una tendencia.</p>';
    return;
  }

  var byYear = {};
  relevant.forEach(function (t) {
    var year = new Date(testDateMs_(t)).getFullYear();
    if (!byYear[year]) byYear[year] = [];
    byYear[year].push(t);
  });
  var years = Object.keys(byYear).map(Number).sort(function (a, b) { return a - b; });

  var html = '';

  var insulationTrend = computeYearlyInsulationTrend_(byYear, years);
  if (insulationTrend) {
    var comboColors = { 'AT-BT': 'var(--accent)', 'AT-Tierra': 'var(--danger)', 'BT-Tierra': 'var(--warning)' };
    var comboKeys = ['AT-BT', 'AT-Tierra', 'BT-Tierra'];
    html += '<div class="yearly-chart-block">' +
      '<div class="yearly-chart-title">Resistencia de aislamiento — DAR por combinación de devanado</div>' +
      buildLineChartSvg_(years, comboKeys.map(function (c) { return { label: c, color: comboColors[c], values: insulationTrend.dar[c] }; })) +
      '</div>';
    html += '<div class="yearly-chart-block">' +
      '<div class="yearly-chart-title">Resistencia de aislamiento — IP por combinación de devanado</div>' +
      buildLineChartSvg_(years, comboKeys.map(function (c) { return { label: c, color: comboColors[c], values: insulationTrend.ip[c] }; })) +
      '</div>';
  }

  var oilTrend = computeYearlyOilTrend_(byYear, years);
  if (oilTrend) {
    html += '<div class="yearly-chart-block">' +
      '<div class="yearly-chart-title">Aceite dieléctrico — rigidez dieléctrica promedio por año (mínimo aceptado 30 kV)</div>' +
      buildLineChartSvg_(years, [{ label: 'Rigidez dieléctrica (kV)', color: 'var(--accent)', values: oilTrend.rigidez }]) +
      '</div>';
    html += '<div class="yearly-chart-block">' +
      '<div class="yearly-chart-title">Aceite dieléctrico — número de acidez promedio por año (máximo aceptado 0.15 mg KOH/g)</div>' +
      buildLineChartSvg_(years, [{ label: 'Número de acidez (mg KOH/g)', color: 'var(--danger)', values: oilTrend.acidez }]) +
      '</div>';
  }

  container.innerHTML = html || '<p class="empty-note">Aún no hay pruebas certificadas de Resistencia de aislamiento o Aceite dieléctrico para mostrar una tendencia.</p>';
}

function average_(values) {
  return values.reduce(function (a, b) { return a + b; }, 0) / values.length;
}

/** Series por combinación de devanado (AT-BT, AT-Tierra, BT-Tierra), NO
 *  promediadas entre sí — promediarlas escondería cuál combinación en
 *  particular se está degradando, que es justo el dato que interesa ver.
 *  Un punto por año y por combinación: el promedio del DAR (y por separado
 *  del IP) de esa combinación entre las pruebas de Aislamiento certificadas
 *  de ese año (normalmente una sola prueba por año, pero promedia igual si
 *  hubo más de una). */
function computeYearlyInsulationTrend_(byYear, years) {
  var combos = ['AT-BT', 'AT-Tierra', 'BT-Tierra'];
  var dar = {}, ip = {};
  combos.forEach(function (c) { dar[c] = {}; ip[c] = {}; });
  var any = false;
  years.forEach(function (y) {
    var darPerCombo = {}, ipPerCombo = {};
    combos.forEach(function (c) { darPerCombo[c] = []; ipPerCombo[c] = []; });
    byYear[y].forEach(function (t) {
      if (t.test_type !== 'AISLAMIENTO') return;
      var calc = t.calculated_results;
      if (!calc || !calc.measurements) return;
      combos.forEach(function (c) {
        var m = calc.measurements[c];
        if (!m) return;
        if (typeof m.dar === 'number' && !isNaN(m.dar)) darPerCombo[c].push(m.dar);
        if (typeof m.ip === 'number' && !isNaN(m.ip)) ipPerCombo[c].push(m.ip);
      });
    });
    combos.forEach(function (c) {
      if (darPerCombo[c].length) { dar[c][y] = average_(darPerCombo[c]); any = true; } else { dar[c][y] = null; }
      if (ipPerCombo[c].length) { ip[c][y] = average_(ipPerCombo[c]); any = true; } else { ip[c][y] = null; }
    });
  });
  return any ? { dar: dar, ip: ip } : null;
}

/** Dos series por año (rigidez dieléctrica y número de acidez): los dos
 *  indicadores clásicos de envejecimiento del aceite (la rigidez baja y la
 *  acidez sube con el tiempo). Se leen de raw_readings (no de
 *  calculated_results, que para Aceite solo guarda el veredicto de cada
 *  sección, no los valores crudos) y solo de pruebas con la sección
 *  Fisicoquímico activada — DGA/PCB no miden ninguno de los dos. */
function computeYearlyOilTrend_(byYear, years) {
  var rigidezValues = {}, acidezValues = {};
  var any = false;
  years.forEach(function (y) {
    var rigidezPerTest = [], acidezPerTest = [];
    byYear[y].forEach(function (t) {
      if (t.test_type !== 'ACEITE_DIELECTRICO') return;
      var raw = t.raw_readings;
      if (!raw || !raw.fisicoquimico_realizado) return;
      if (typeof raw.rigidez_dielectrica_kv === 'number' && !isNaN(raw.rigidez_dielectrica_kv)) rigidezPerTest.push(raw.rigidez_dielectrica_kv);
      if (typeof raw.numero_acido_mg_koh_g === 'number' && !isNaN(raw.numero_acido_mg_koh_g)) acidezPerTest.push(raw.numero_acido_mg_koh_g);
    });
    if (rigidezPerTest.length) { rigidezValues[y] = average_(rigidezPerTest); any = true; } else { rigidezValues[y] = null; }
    if (acidezPerTest.length) { acidezValues[y] = average_(acidezPerTest); any = true; } else { acidezValues[y] = null; }
  });
  return any ? { rigidez: rigidezValues, acidez: acidezValues } : null;
}

/** Línea(s) por año, con hasta un par de series (ej. DAR e IP de
 *  Aislamiento). Un año sin dato para una serie simplemente no dibuja punto
 *  ahí (no interpola, no fuerza 0). SVG dibujado a mano, sin librería. */
function buildLineChartSvg_(years, lines) {
  var W = Math.max(340, years.length * 80);
  var H = 200;
  // Margen izquierdo más ancho que antes: aquí van los números del eje Y —
  // antes el valor de cada punto solo vivía en un <title> (tooltip al pasar
  // el mouse), invisible en el celular de un técnico en campo (no hay hover
  // en pantalla táctil). Ahora el valor queda escrito siempre, en el eje y
  // junto a cada punto.
  var chartTop = 24, chartBottom = 34, chartLeft = 40, chartRight = 14;
  var chartH = H - chartTop - chartBottom;
  var chartW = W - chartLeft - chartRight;

  var allValues = [];
  lines.forEach(function (line) {
    years.forEach(function (y) { if (line.values[y] != null) allValues.push(line.values[y]); });
  });
  var maxVal = allValues.length ? Math.max.apply(null, allValues) : 1;
  var minVal = allValues.length ? Math.min(0, Math.min.apply(null, allValues)) : 0;
  if (maxVal === minVal) maxVal = minVal + 1;
  // Un poco de aire arriba/abajo del rango real para que un punto en el
  // máximo o el mínimo no quede pegado al borde ni tape su propia etiqueta.
  var pad = (maxVal - minVal) * 0.12;
  maxVal += pad;
  minVal -= pad;

  function xFor(i) { return years.length > 1 ? chartLeft + (i / (years.length - 1)) * chartW : chartLeft + chartW / 2; }
  function yFor(v) { return chartTop + chartH - ((v - minVal) / (maxVal - minVal)) * chartH; }

  var AXIS_TICKS = 4;
  var axisSvg = '';
  for (var tick = 0; tick <= AXIS_TICKS; tick++) {
    var tickVal = minVal + (maxVal - minVal) * (tick / AXIS_TICKS);
    var tickY = yFor(tickVal);
    axisSvg += '<line x1="' + chartLeft + '" y1="' + tickY + '" x2="' + (chartLeft + chartW) + '" y2="' + tickY + '" stroke="var(--border)" stroke-width="1" stroke-dasharray="' + (tick === 0 ? '0' : '2,3') + '"/>' +
      '<text x="' + (chartLeft - 6) + '" y="' + (tickY + 3.5) + '" text-anchor="end" font-size="10" fill="var(--text-faint)">' + tickVal.toFixed(2) + '</text>';
  }

  // Posición vertical de cada etiqueta de valor decidida por año, no por
  // línea sola: cuando varias series quedan cerca en un año dado (ej. las 3
  // combinaciones de Aislamiento convergiendo), se ordenan de arriba a abajo
  // tal como se ven dibujadas y cada una recibe la siguiente posición de la
  // secuencia — así nunca se superponen entre sí, sin importar el índice de
  // línea ni cuántas líneas traiga el gráfico.
  var LABEL_DY_SEQUENCE_ = [-9, 15, -26, 32, -43, 49];
  var labelDyByYearIndex = years.map(function () { return {}; });
  years.forEach(function (y, i) {
    var present = [];
    lines.forEach(function (line, lineIndex) {
      if (line.values[y] != null) present.push({ lineIndex: lineIndex, yy: yFor(line.values[y]) });
    });
    present.sort(function (a, b) { return a.yy - b.yy; });
    present.forEach(function (p, order) {
      labelDyByYearIndex[i][p.lineIndex] = LABEL_DY_SEQUENCE_[order] != null ? LABEL_DY_SEQUENCE_[order] : (order % 2 === 0 ? -9 : 15);
    });
  });

  var linesSvg = lines.map(function (line, lineIndex) {
    var points = [];
    var dots = '';
    var valueLabels = '';
    years.forEach(function (y, i) {
      var v = line.values[y];
      if (v == null) return;
      var x = xFor(i), yy = yFor(v);
      points.push(x + ',' + yy);
      dots += '<circle cx="' + x + '" cy="' + yy + '" r="3.5" fill="' + line.color + '"><title>' + y + ': ' + v.toFixed(2) + '</title></circle>';
      valueLabels += '<text x="' + x + '" y="' + (yy + labelDyByYearIndex[i][lineIndex]) + '" text-anchor="middle" font-size="11" font-weight="600" fill="' + line.color + '">' + v.toFixed(2) + '</text>';
    });
    var poly = points.length > 1 ? '<polyline points="' + points.join(' ') + '" fill="none" stroke="' + line.color + '" stroke-width="2"/>' : '';
    return poly + dots + valueLabels;
  }).join('');

  var yearLabels = years.map(function (y, i) {
    return '<text x="' + xFor(i) + '" y="' + (H - 12) + '" text-anchor="middle" font-size="12" fill="var(--text)">' + y + '</text>';
  }).join('');

  var legend = '<div class="yearly-chart-legend">' + lines.map(function (line) {
    return '<span><i style="background:' + line.color + '"></i>' + escapeHtml_(line.label) + '</span>';
  }).join('') + '</div>';

  return '<svg viewBox="0 0 ' + W + ' ' + H + '" style="width:100%; max-width:' + W + 'px; height:auto; display:block;">' + axisSvg + linesSvg + yearLabels + '</svg>' + legend;
}

/** Solo Supervisor/Administrador (el backend también lo exige). Genera el
 *  PDF/informe combinado solo ahora, al certificar. */
/** Guard lógico compartido por las 2 certificaciones: se toma ANTES del
 *  `confirm()` (un 2º clic rápido ya encuentra el flag puesto) y se libera en
 *  `.then` final, que corre tanto en éxito como en error. No depende del
 *  `disabled` visual, que se aplica aparte y solo como apoyo. */
var certifyInFlight_ = false;

/** Brief v5.3 — generar un PDF tarda 45–70 s: mientras tanto el botón/estado muestra un aviso con contador de segundos, la
 *  petición NO se reintenta sola (un reintento consumiría otro N.º de informe) y un fallo se explica con claridad. */
var PDF_TIMEOUT_MS_ = 180000;
var PDF_WAIT_MESSAGE_ = 'Generando el informe… puede tardar hasta 1–2 minutos. No cierre ni pulse otra vez';
/** Pone «mensaje · N s» en el elemento de estado y/o el texto de un botón cada segundo; devuelve stop(). */
function startPdfProgress_(statusEl, message, btn, btnLabel) {
  var started = Date.now();
  function tick() {
    var secs = Math.round((Date.now() - started) / 1000);
    if (statusEl) setStatus_(statusEl, message + ' · ' + secs + ' s', false);
    if (btn) btn.textContent = btnLabel + ' ' + secs + ' s';
  }
  tick();
  var timer = setInterval(tick, 1000);
  function stop() { clearInterval(timer); }
  // H-009: mientras el usuario debe confirmar algo (p. ej. «generar sin foto») el contador se detiene y vuelve a 0 al confirmar,
  // para que no cuente como «generando» el tiempo que el sistema solo está esperando una respuesta suya.
  stop.pause = function (msg) { clearInterval(timer); if (statusEl) setStatus_(statusEl, msg || 'Esperando su confirmación…', false); };
  stop.restart = function () { clearInterval(timer); started = Date.now(); tick(); timer = setInterval(tick, 1000); };
  return stop;
}
/** Mensaje claro cuando falla o se pasa del tiempo la generación de un PDF (sin reintento automático). */
function pdfFailureMessage_(err, what) {
  if (err && err.timedOut) {
    return 'La generación del ' + what + ' tardó más de ' + Math.round(PDF_TIMEOUT_MS_ / 60000) + ' minutos y se dejó de esperar. NO se reintentó sola: antes de volver a pulsar, revisa en el historial / Documentos si el informe ya se creó (pulsar otra vez crearía otro N.º).';
  }
  if (err && err.status === 0) {
    return 'No se pudo confirmar la generación del ' + what + ' (' + ((err && err.message) || 'sin conexión') + '). NO se reintentó sola: antes de volver a pulsar, revisa en el historial / Documentos si el informe ya se creó.';
  }
  return (err && err.message) || ('No se pudo generar el ' + what + '.');
}

function setCertifyButtonsDisabled_(disabled) {
  var btns = document.querySelectorAll('#certifyElectricalBtn, #regenerateElectricalBtn, #certifyAllBtn, .gen-report-btn, button[title="Certificar"], button[title="Rechazar"]');
  for (var i = 0; i < btns.length; i++) btns[i].disabled = disabled;
  // Al terminar, cada botón vuelve a SU estado correcto (p. ej. el PDF combinado sigue apagado si faltan pruebas), no a «habilitado» a ciegas.
  if (!disabled && state.currentTransformer && state.currentTransformerId && document.getElementById('detailBadges')) renderDetail();
}

/** P1 (2026-10-12) — informe eléctrico vigente CONOCIDO por esta sesión. El
 *  backend identifica la operación por la huella (IDs de pruebas
 *  Certificadas); `listDocuments_` aún no expone estado/huella, así que el
 *  frontend solo sabe que existe un informe vigente de estas pruebas cuando el
 *  propio backend se lo dijo: `already_exists` al certificar, o el informe que
 *  acaba de generar/regenerar. Se invalida solo si cambia el equipo o el
 *  conjunto de pruebas eléctricas Certificadas (otro ciclo = otra huella).
 *  "Regenerar" solo se ofrece con un vigente conocido; el backend valida igual. */
var electricalVigente_ = null;

/** Cuántas pruebas eléctricas están ofertadas en el equipo (lo no declarado cuenta como ofertado, igual que en renderDetail). */
function electricalOfertadasCount_() {
  var t = state.currentTransformer || {};
  return [t.ttr_ofertado, t.resistencia_devanados_ofertado, t.aislamiento_ofertado].filter(function (v) { return v !== false; }).length;
}
/** «PDF combinado» solo si hay más de una prueba ofertada; con una sola es «informe» (brief v8.0). */
function electricalReportWord_() { return electricalOfertadasCount_() > 1 ? 'PDF combinado' : 'informe'; }

/** Firma = pruebas Certificadas + ALCANCE (qué pruebas están ofertadas): si cambia el alcance con «Editar equipo», un informe recordado de otro alcance deja de contar como vigente. */
function electricalCertifiedSignature_() {
  var t = state.currentTransformer || {};
  var scope = [t.ttr_ofertado, t.resistencia_devanados_ofertado, t.aislamiento_ofertado].map(function (v) { return v !== false ? '1' : '0'; }).join('');
  return state.currentTests.filter(function (t2) {
    return (t2.test_type === 'TTR' || t2.test_type === 'RESISTENCIA_DEVANADOS' || t2.test_type === 'AISLAMIENTO') &&
      (t2.estado_certificacion || 'Certificada') === 'Certificada';
  }).map(function (t2) { return t2.id; }).sort().join(',') + '|' + scope;
}

function knownElectricalVigente_() {
  var v = electricalVigente_;
  if (!v || v.trfId !== state.currentTransformerId || v.sig !== electricalCertifiedSignature_()) return null;
  return v;
}

function rememberElectricalVigente_(data, trfId, sig) {
  electricalVigente_ = { trfId: trfId, sig: sig, report_id: data.report_id, consecutivo: data.consecutivo, report_url: data.report_url };
}

function electricalReportLabel_(v) {
  return v && v.consecutivo ? 'N° ' + v.consecutivo : 'vigente';
}

/** Pregunta al backend (`getElectricalReportStatus`, solo lectura) cuál es el
 *  informe Vigente del CICLO ACTUAL de pruebas — el backend lo resuelve con la
 *  misma huella que usa al certificar/regenerar; el frontend no la calcula.
 *  Solo Supervisor/Administrador: el backend responde 403 al Técnico y
 *  `callApi` trata cualquier 403 como sesión inválida, así que a un Técnico ni
 *  siquiera se le consulta. Si la consulta falla NO se inventa ningún estado:
 *  queda lo ya conocido (la guarda por firma de pruebas sigue aplicando) y la
 *  recuperación de siempre (Certificar → `already_exists`). Solo re-renderiza si
 *  el vigente conocido cambió, para no pisar el mensaje que acaba de mostrar
 *  un manejador de certificar/regenerar. */
var electricalStatusReq_ = 0;

function refreshElectricalReportStatus_() {
  if (state.role !== 'Supervisor' && state.role !== 'Administrador') return Promise.resolve();
  var trfId = state.currentTransformerId;
  if (!trfId) return Promise.resolve();
  var sig = electricalCertifiedSignature_();
  var reqId = ++electricalStatusReq_;
  return callApi('getElectricalReportStatus', 'GET', { transformer_id: trfId })
    .then(function (st) {
      // Respuesta vieja (otra consulta posterior, otro equipo o pruebas que
      // cambiaron mientras tanto): se descarta.
      if (reqId !== electricalStatusReq_ || state.currentTransformerId !== trfId || sig !== electricalCertifiedSignature_()) return;
      var prevId = electricalVigente_ ? electricalVigente_.report_id : null;
      if (st && st.vigente && st.vigente.report_id) {
        rememberElectricalVigente_(st.vigente, trfId, sig);
      } else {
        electricalVigente_ = null; // el backend confirma: no hay informe de este ciclo
      }
      var newId = electricalVigente_ ? electricalVigente_.report_id : null;
      if (prevId !== newId) renderDetail();
    })
    .catch(function () { /* sin estado inventado: se conserva lo conocido */ });
}

/** La certificación ya quedó confirmada por el backend, pero no se pudo
 *  refrescar la vista. Se conserva el estado de éxito y se avisa aparte. */
function showCertifiedRefreshFailed_(statusEl, certifiedLabel) {
  setStatus_(statusEl, certifiedLabel + '. No se pudo actualizar la pantalla: vuelve a abrir el equipo para ver el estado al día.', true);
  showToast_(certifiedLabel + ', pero no se pudo actualizar la pantalla', 'warning', 6000);
}

/** Panel «Generar informes»: PDF individual por tipo de prueba eléctrica (el combinado es el botón de arriba). */
function renderReportsPanel_(electricalCertified) {
  var panel = document.getElementById('reportsPanel');
  if (!panel) return;
  if (state.role === 'Tecnico') { panel.hidden = true; return; }
  panel.hidden = false;
  var labels = { TTR: 'TTR', RESISTENCIA_DEVANADOS: 'Devanados', AISLAMIENTO: 'Aislamiento' };
  var html = '<div style="display:flex; gap:8px; flex-wrap:wrap; margin-bottom:10px;">';
  ['TTR', 'RESISTENCIA_DEVANADOS', 'AISLAMIENTO'].forEach(function (type) {
    var ok = !!electricalCertified[type];
    html += '<button type="button" class="btn gen-report-btn"' + (ok ? '' : ' disabled title="Primero certifica una prueba de este tipo"') +
      ' onclick="handleGenerateIndividualElectrical_(\'' + type + '\')">PDF solo ' + labels[type] + '</button>';
  });
  html += '</div><p class="field-note" style="margin:0;">El PDF de aceite se genera desde la fila de la prueba en el Historial («Generar PDF»).</p>';
  document.getElementById('reportsPanelBody').innerHTML = html;
}

/** Refresca historial y equipo después de generar un PDF. */
function refreshAfterReport_(trfId) {
  return Promise.all([
    callApi('listTests', 'GET', { transformer_id: trfId }),
    callApi('getTransformer', 'GET', { id: trfId })
  ]).then(function (res) {
    if (state.currentTransformerId !== trfId) return;
    state.currentTests = res[0] || [];
    saveDraft_('mya_cache_tests_' + trfId, state.currentTests);
    state.currentTransformer = res[1];
    saveDraft_('mya_cache_transformer_' + trfId, state.currentTransformer);
    renderDetail();
  });
}

/** PDF individual de un tipo de prueba eléctrica (última prueba certificada de ese tipo). */
function handleGenerateIndividualElectrical_(type) {
  if (certifyInFlight_) return;
  certifyInFlight_ = true;
  var labels = { TTR: 'TTR', RESISTENCIA_DEVANADOS: 'Devanados', AISLAMIENTO: 'Aislamiento' };
  appConfirm_('¿Generar un PDF solo con la última prueba certificada de ' + labels[type] + '?', 'Generar PDF').then(function (ok) {
    if (!ok) { certifyInFlight_ = false; return; }
    var trfId = state.currentTransformerId;
    var status = document.getElementById('certifyElectricalStatus');
    setCertifyButtonsDisabled_(true);
    var stopProgress = startPdfProgress_(status, PDF_WAIT_MESSAGE_);
    certifyElectricalConfirmingPhoto_({ transformer_id: trfId, types: [type] }, stopProgress)
      .then(function (data) {
        stopProgress();
        setStatus_(status, (data && data.already_exists ? 'Ya existía un PDF de ' : 'PDF generado: ') + labels[type] + (data && data.consecutivo ? ' — N° ' + data.consecutivo : '') + '.', true);
        showToast_(data && data.already_exists ? 'Ya existía ese PDF — no se generó otro' : 'PDF generado', data && data.already_exists ? 'warning' : 'success');
        if (data && data.report_url) window.open(data.report_url, '_blank');
        return refreshAfterReport_(trfId);
      })
      .catch(function (err) {
        stopProgress();
        if (err && (err.status === 402 || err.status === 403)) { setStatus_(status, '', false); return; }
        setStatus_(status, 'No se pudo generar el PDF de ' + labels[type] + ': ' + pdfFailureMessage_(err, 'informe'), false, true);
        showToast_('No se pudo generar el PDF', 'error');
      })
      .then(function () { certifyInFlight_ = false; setCertifyButtonsDisabled_(false); });
  });
}

/** PDF de una prueba de aceite certificada. */
function handleGenerateOilReport_(testId) {
  if (certifyInFlight_) return;
  certifyInFlight_ = true;
  appConfirm_('¿Generar el PDF de esta prueba de aceite?', 'Generar PDF').then(function (ok) {
    if (!ok) { certifyInFlight_ = false; return; }
    var trfId = state.currentTransformerId;
    var status = document.getElementById('certifyElectricalStatus');
    setCertifyButtonsDisabled_(true);
    var stopProgress = startPdfProgress_(status, PDF_WAIT_MESSAGE_);
    callApi('generateOilReport', 'POST', { id: testId }, 0, { timeoutMs: PDF_TIMEOUT_MS_, noRetry: true })
      .then(function (data) {
        stopProgress();
        setStatus_(status, (data && data.already_exists ? 'Esa prueba ya tenía su PDF.' : 'PDF de aceite generado' + (data && data.consecutivo ? ' — N° ' + data.consecutivo : '') + '.'), true);
        showToast_('PDF de aceite listo', 'success');
        if (data && data.report_url) window.open(data.report_url, '_blank');
        return refreshAfterReport_(trfId);
      })
      .catch(function (err) {
        stopProgress();
        if (err && (err.status === 402 || err.status === 403)) { setStatus_(status, '', false); return; }
        setStatus_(status, 'No se pudo generar el PDF de aceite: ' + pdfFailureMessage_(err, 'informe'), false, true);
        showToast_('No se pudo generar el PDF', 'error');
      })
      .then(function () { certifyInFlight_ = false; setCertifyButtonsDisabled_(false); });
  });
}

/** Certifica TODAS las pruebas en Borrador una tras otra (sin PDF). Si una falla se sigue con las demás y se avisa cuál. */
function handleCertifyAllDrafts_() {
  if (certifyInFlight_) return;
  var drafts = (state.currentTests || []).filter(function (x) { return (x.estado_certificacion || 'Certificada') === 'Borrador'; });
  if (!drafts.length) { showToast_('No hay pruebas en Borrador', 'warning'); return; }
  certifyInFlight_ = true;
  appConfirm_('Se certificarán ' + drafts.length + ' pruebas en Borrador (rápido, sin generar PDF). Después eliges qué PDF generar.\n\nSi alguna falla se sigue con las demás y se te avisa cuál.', 'Certificar todas').then(function (ok) {
    if (!ok) { certifyInFlight_ = false; return; }
    var trfId = state.currentTransformerId;
    var status = document.getElementById('certifyElectricalStatus');
    setCertifyButtonsDisabled_(true);
    var done = 0, failed = [], warned = [], aborted = false;
    var labelsByType = { TTR: 'TTR', RESISTENCIA_DEVANADOS: 'Devanados', AISLAMIENTO: 'Aislamiento', ACEITE_DIELECTRICO: 'Aceite' };
    drafts.reduce(function (chain, test, i) {
      return chain.then(function () {
        if (aborted) return;
        setStatus_(status, 'Certificando ' + (i + 1) + ' de ' + drafts.length + '… No cierre ni pulse otra vez', false);
        return callApi('certifyTest', 'POST', { id: test.id }, 0, { timeoutMs: 60000, noRetry: true })
          .then(function (certData) {
            done++;
            if (certData && certData.advertencias && certData.advertencias.length) warned.push((labelsByType[test.test_type] || test.test_type) + ': ' + certData.advertencias.join(' '));
          })
          .catch(function (err) {
            if (err && (err.status === 402 || err.status === 403)) { aborted = true; return; }
            var why = (err && err.data && err.data.code === 'AUTOCERT_MOTIVO_REQUERIDO') ? 'la registró o editó usted: certifíquela individualmente con su motivo' : ((err && err.message) || 'error');
            failed.push((labelsByType[test.test_type] || test.test_type) + ' (' + fmtDate_(test.created_at) + '): ' + why);
          });
      });
    }, Promise.resolve())
      .then(function () {
        if (aborted) { setStatus_(status, '', false); return; }
        var msg = 'Certificadas ' + done + ' de ' + drafts.length + ' pruebas.' + (failed.length ? ' No se pudieron certificar: ' + failed.join(' · ') : '') +
          (warned.length ? ' Advertencias: ' + warned.join(' · ') : '');
        setStatus_(status, msg, failed.length === 0 && warned.length === 0, failed.length > 0 || warned.length > 0);
        showToast_(failed.length ? 'Algunas pruebas no se certificaron' : 'Todas las pruebas certificadas', failed.length ? 'warning' : 'success');
        return refreshAfterReport_(trfId);
      })
      .catch(function () { /* el estado ya quedó en pantalla; el refresco falló */ })
      .then(function () { certifyInFlight_ = false; setCertifyButtonsDisabled_(false); });
  });
}

function handleCertifyTest_(testId) {
  if (certifyInFlight_) return;
  certifyInFlight_ = true; // se toma ANTES de la confirmación: un 2º clic rápido ya lo encuentra puesto
  appConfirm_('¿Certificar esta prueba? Queda revisada y lista. No genera PDF: el PDF lo eliges después en «Generar informes».', 'Certificar').then(function (ok) {
    if (!ok) { certifyInFlight_ = false; return; }
    runCertifyTest_(testId);
  });
}

function runCertifyTest_(testId) {
  var status = document.getElementById('certifyElectricalStatus');
  setCertifyButtonsDisabled_(true);
  var stopProgress = startPdfProgress_(status, 'Certificando la prueba…');

  // `certified` se pone en true apenas el backend confirma la certificación:
  // un fallo POSTERIOR (refresco de la vista) no es un fallo de certificación.
  var certified = false;
  var certWarnings = [];
  var certifyCall_ = function (motivo) {
    return callApi('certifyTest', 'POST', motivo ? { id: testId, motivo: motivo } : { id: testId }, 0, { timeoutMs: 60000, noRetry: true });
  };
  Promise.resolve()
    .then(function () { return certifyCall_(null); })
    // H-015: si el backend dice que la prueba es propia y quien certifica es Administrador, se pide el motivo y se reintenta.
    .catch(function (err) {
      if (err && err.status === 409 && err.data && err.data.code === 'AUTOCERT_MOTIVO_REQUERIDO') {
        stopProgress();
        return appPrompt_('Usted registró o editó esta prueba. Certificarla usted mismo NO es una revisión independiente y quedará marcada como «Autocertificada».\n\nEscriba el motivo (mínimo 10 letras o números):', 'Autocertificar', 'Ej.: único ingeniero disponible; repetición urgente')
          .then(function (motivo) {
            if (!motivo) { var cancel = new Error('Certificación cancelada'); cancel.cancelled = true; throw cancel; }
            stopProgress = startPdfProgress_(status, 'Certificando la prueba…');
            return certifyCall_(motivo);
          });
      }
      throw err;
    })
    .then(function (certData) {
      stopProgress();
      certified = true;
      certWarnings = (certData && certData.advertencias) || [];
      return callApi('listTests', 'GET', { transformer_id: state.currentTransformerId });
    })
    .then(function (tests) {
      state.currentTests = tests || [];
      saveDraft_('mya_cache_tests_' + state.currentTransformerId, state.currentTests);
      renderDetail();
      setStatus_(status, '', false); // el aviso «Certificando…» no debe quedar pegado
      showToast_('Prueba certificada', 'success');
      // Calibración vencida o no verificable: se certificó, pero se deja el aviso a la vista.
      if (certWarnings.length) setStatus_(status, 'Prueba certificada con advertencia: ' + certWarnings.join(' '), false, true);
    })
    .catch(function (err) {
      if (certified) {
        // Los botones quedan deshabilitados: la vista sigue desactualizada y
        // no debe ofrecer certificar de nuevo algo que ya se certificó.
        showCertifiedRefreshFailed_(status, 'Prueba certificada');
        return;
      }
      stopProgress();
      setCertifyButtonsDisabled_(false);
      if (err && err.cancelled) { setStatus_(status, 'Certificación cancelada: la prueba sigue en Borrador.', false); return; }
      if (err && (err.status === 402 || err.status === 403)) { setStatus_(status, '', false); return; }
      setStatus_(status, 'No se pudo certificar la prueba: ' + ((err && err.message) || 'error desconocido'), false, true);
      showToast_('No se pudo certificar la prueba', 'error');
    })
    .then(function () { certifyInFlight_ = false; });
}

/** "Certificar Pruebas Eléctricas" — UNA sola certificación por trabajo, no
 *  una por cada tipo de prueba (2026-09-12). El backend valida que todas
 *  las pruebas ofertadas para este equipo (ttr_ofertado/
 *  resistencia_devanados_ofertado/aislamiento_ofertado) estén Certificada
 *  antes de generar el PDF consolidado; si falta alguna, devuelve 400 con
 *  el detalle — se muestra tal cual, no se reintenta ni se adivina. */
function handleCertifyElectricalReport_() {
  if (certifyInFlight_) return;
  certifyInFlight_ = true;
  appConfirm_(electricalOfertadasCount_() > 1 ? '¿Generar el PDF combinado de las pruebas eléctricas ofertadas? Todas deben estar certificadas.' : '¿Generar el informe PDF de la prueba eléctrica ofertada?', 'Generar PDF').then(function (ok) {
    if (!ok) { certifyInFlight_ = false; return; }
    runCertifyElectricalReport_();
  });
}

function runCertifyElectricalReport_() {
  var status = document.getElementById('certifyElectricalStatus');
  setCertifyButtonsDisabled_(true);
  var stopProgress = startPdfProgress_(status, PDF_WAIT_MESSAGE_);

  // Ver nota en handleCertifyTest_: separa fallo real de certificación de un
  // fallo posterior al refrescar el equipo (`getTransformer`).
  var certified = false;
  // P1: el backend responde `already_exists` (200) cuando ya hay un informe
  // vigente de esta misma operación — en ese caso NO se generó nada y no debe
  // mostrarse un "informe generado".
  var alreadyExists = false;
  var certifiedTrfId = state.currentTransformerId;
  var certifiedSig = electricalCertifiedSignature_();
  Promise.resolve()
    .then(function () { return certifyElectricalConfirmingPhoto_({ transformer_id: state.currentTransformerId }, stopProgress); })
    .then(function (data) {
      stopProgress();
      certified = true;
      alreadyExists = !!(data && data.already_exists);
      if (data && data.report_id) rememberElectricalVigente_(data, certifiedTrfId, certifiedSig);
      return callApi('getTransformer', 'GET', { id: state.currentTransformerId });
    })
    .then(function (transformer) {
      state.currentTransformer = transformer;
      saveDraft_('mya_cache_transformer_' + state.currentTransformerId, state.currentTransformer);
      renderDetail();
      if (alreadyExists) {
        setStatus_(status, 'Ya existe un informe vigente (' + electricalReportLabel_(knownElectricalVigente_()) + ') de estas pruebas — no se generó otro. Para uno nuevo usa "Regenerar informe eléctrico".', true);
        showToast_('Ya existe un informe vigente — no se generó otro', 'warning');
      } else {
        setStatus_(status, (electricalOfertadasCount_() > 1 ? 'PDF combinado generado.' : 'Informe generado.'), true);
        showToast_('Informe eléctrico consolidado generado', 'success');
      }
      refreshElectricalReportStatus_();
    })
    .catch(function (err) {
      if (certified) {
        showCertifiedRefreshFailed_(status, alreadyExists ? 'Ya existe un informe vigente de estas pruebas (no se generó otro)' : (electricalOfertadasCount_() > 1 ? 'PDF combinado generado' : 'Informe generado'));
        return;
      }
      stopProgress();
      setCertifyButtonsDisabled_(false);
      if (err && (err.status === 402 || err.status === 403)) { setStatus_(status, '', false); return; }
      setStatus_(status, 'No se pudo generar el ' + (electricalOfertadasCount_() > 1 ? 'PDF combinado' : 'informe') + ': ' + pdfFailureMessage_(err, 'informe eléctrico'), false, true);
      showToast_('No se pudo generar el informe', 'error');
    })
    .then(function () { certifyInFlight_ = false; });
}

/** Regeneración EXPLÍCITA del informe eléctrico (P1, 2026-10-12) — acción
 *  separada de Certificar: genera un informe nuevo (consecutivo nuevo) y el
 *  backend marca el anterior como Reemplazado. Solo se ofrece con un vigente
 *  conocido de estas pruebas (`knownElectricalVigente_`), a Supervisor/
 *  Administrador (el backend valida rol y motivo igual), y SIEMPRE con un
 *  motivo no vacío. El backend lee el motivo de `reason`; se envía también
 *  `regen_reason` (nombre de la columna en DOCUMENTOS). */
function openRegenerateReportModal_() {
  if (state.role === 'Tecnico') return;
  var v = knownElectricalVigente_();
  if (!v) {
    setStatus_(document.getElementById('certifyElectricalStatus'), 'No hay un informe vigente de estas pruebas para regenerar — usa Certificar Pruebas Eléctricas.', false, true);
    renderDetail();
    return;
  }
  document.getElementById('regenerateReportInfo').textContent =
    'Se generará un informe NUEVO (consecutivo nuevo) y el informe ' + electricalReportLabel_(v) + ' quedará como Reemplazado; no se borra. Indica por qué se regenera.';
  document.getElementById('regenerateReason').value = '';
  document.getElementById('regenerateReportSubmit').disabled = false;
  setStatus_(document.getElementById('regenerateReportStatus'), '', false);
  document.getElementById('regenerateReportModal').classList.add('open');
  document.getElementById('regenerateReportModalBackdrop').classList.add('open');
  document.getElementById('regenerateReason').focus();
}

function closeRegenerateReportModal_(force) {
  // Mientras se genera el informe el modal no se cierra (el resultado lo
  // muestra esta misma pantalla); `force` lo cierra al terminar o al perder sesión.
  if (certifyInFlight_ && !force) return;
  document.getElementById('regenerateReportModal').classList.remove('open');
  document.getElementById('regenerateReportModalBackdrop').classList.remove('open');
}

function handleRegenerateReportSubmit_(e) {
  e.preventDefault();
  if (certifyInFlight_) return;
  if (state.role === 'Tecnico') return;
  var modalStatus = document.getElementById('regenerateReportStatus');
  var pageStatus = document.getElementById('certifyElectricalStatus');
  var submitBtn = document.getElementById('regenerateReportSubmit');
  var reason = document.getElementById('regenerateReason').value.trim();
  if (!reason) {
    setStatus_(modalStatus, 'El motivo de la regeneración es obligatorio.', false, true);
    return;
  }
  if (!knownElectricalVigente_()) {
    closeRegenerateReportModal_(true);
    setStatus_(pageStatus, 'No hay un informe vigente de estas pruebas para regenerar — usa Certificar Pruebas Eléctricas.', false, true);
    renderDetail();
    return;
  }

  certifyInFlight_ = true;
  var trfId = state.currentTransformerId;
  var sig = electricalCertifiedSignature_();
  submitBtn.disabled = true;
  setCertifyButtonsDisabled_(true);
  var stopProgress = startPdfProgress_(modalStatus, PDF_WAIT_MESSAGE_);

  var regenerated = false;
  var regenData = null;
  callApi('certifyElectricalReport', 'POST', { transformer_id: trfId, regenerate: true, reason: reason, regen_reason: reason }, 0, { timeoutMs: PDF_TIMEOUT_MS_, noRetry: true })
    .then(function (data) {
      stopProgress();
      regenerated = true;
      regenData = data || {};
      if (regenData.report_id) rememberElectricalVigente_(regenData, trfId, sig);
      return callApi('getTransformer', 'GET', { id: trfId });
    })
    .then(function (transformer) {
      closeRegenerateReportModal_(true);
      if (state.currentTransformerId === trfId) {
        state.currentTransformer = transformer;
        saveDraft_('mya_cache_transformer_' + trfId, transformer);
        renderDetail();
      }
      setStatus_(pageStatus, 'Informe eléctrico regenerado' + (regenData.consecutivo ? ' — N° ' + regenData.consecutivo : '') + '. El anterior quedó como Reemplazado.', true);
      showToast_('Informe eléctrico regenerado', 'success');
      if (regenData.replace_warning) showToast_(regenData.replace_warning, 'warning', 7000);
      refreshElectricalReportStatus_();
    })
    .catch(function (err) {
      stopProgress();
      if (regenerated) {
        // El informe nuevo ya existe; falló solo el refresco de la pantalla.
        closeRegenerateReportModal_(true);
        showCertifiedRefreshFailed_(pageStatus, 'Informe eléctrico regenerado');
        if (regenData && regenData.replace_warning) showToast_(regenData.replace_warning, 'warning', 7000);
        return;
      }
      submitBtn.disabled = false;
      if (err && (err.status === 402 || err.status === 403)) {
        // callApi ya devolvió al login (sesión) o mostró suspensión.
        closeRegenerateReportModal_(true);
        setStatus_(modalStatus, '', false);
        return;
      }
      var msg = (err && err.message) || 'error desconocido';
      if (err && err.status === 400 && /No hay un informe vigente/i.test(msg)) {
        // El backend no reconoce un vigente de estas pruebas: se olvida el
        // conocido y se indica el camino correcto (Certificar), con su texto real.
        electricalVigente_ = null;
        closeRegenerateReportModal_(true);
        renderDetail();
        setStatus_(pageStatus, msg, false, true);
        showToast_('No hay un informe vigente para regenerar', 'error');
        return;
      }
      // Error real del backend: se muestra tal cual y el modal sigue abierto
      // para reintentar (el motivo escrito se conserva).
      renderDetail();
      setStatus_(modalStatus, 'No se pudo regenerar el informe: ' + pdfFailureMessage_(err, 'informe'), false, true);
      showToast_('No se pudo regenerar el informe', 'error');
    })
    .then(function () { certifyInFlight_ = false; });
}

/** Informe de Historial de Pruebas (2026-09-29) — a diferencia de
 *  "Certificar Pruebas Eléctricas", no certifica nada nuevo: solo agrega en
 *  un PDF las pruebas YA certificadas de este equipo a través de los años
 *  (mismas tendencias del panel "Comportamiento anual" de arriba, más TTR/
 *  Resistencia de Devanados en el TAP nominal, que no existían en pantalla
 *  todavía). Por eso no hay chequeo de rol acá ni en el backend — cualquier
 *  usuario que puede ver el detalle del equipo puede generarlo. */
var historyInFlight_ = false;
function handleGenerateYearlyHistoryReport_() {
  if (historyInFlight_) return; // una segunda pulsación no genera otro informe
  historyInFlight_ = true;
  appConfirm_('¿Generar el informe de historial de pruebas de este equipo? Incluye todas las pruebas certificadas a través de los años.', 'Generar').then(function (ok) {
    if (!ok) { historyInFlight_ = false; return; }
    runGenerateYearlyHistoryReport_();
  });
}

function runGenerateYearlyHistoryReport_() {
  var btn = document.getElementById('generateHistoryReportBtn');
  var status = document.getElementById('certifyElectricalStatus');
  if (btn) btn.disabled = true;
  var stopProgress = startPdfProgress_(status, PDF_WAIT_MESSAGE_, btn, 'Generando…');

  callApi('generateYearlyHistoryReport', 'POST', { transformer_id: state.currentTransformerId }, 0, { timeoutMs: PDF_TIMEOUT_MS_, noRetry: true })
    .then(function (data) {
      setStatus_(status, 'Informe de historial generado.', true);
      if (data && data.report_url) window.open(data.report_url, '_blank');
      showToast_('Informe de historial generado', 'success');
    })
    .catch(function (err) {
      if (err && (err.status === 402 || err.status === 403)) { setStatus_(status, '', false); return; }
      var msg = pdfFailureMessage_(err, 'informe de historial');
      setStatus_(status, msg, false, true);
      showToast_('No se pudo generar el informe de historial', 'error');
    })
    .finally(function () {
      stopProgress();
      historyInFlight_ = false;
      if (btn) { btn.disabled = false; btn.textContent = 'Generar informe de historial'; }
    });
}

/** Rechazo terminal: el registro permanece (nunca se borra), pero nunca
 *  genera PDF ni entra al informe combinado. */
function handleRejectTest_(testId) {
  appPrompt_('¿Rechazar esta prueba? Quedará registrada como rechazada de forma permanente, con su usuario, fecha y motivo.\n\nEscriba el motivo del rechazo (mínimo 10 letras o números):', 'Rechazar', 'Ej.: lecturas fuera de rango por mala conexión').then(function (motivo) {
    if (motivo) runRejectTest_(testId, motivo);
  });
}

function runRejectTest_(testId, motivo) {
  callApi('rejectTest', 'POST', { id: testId, motivo: motivo })
    .then(function () {
      return callApi('listTests', 'GET', { transformer_id: state.currentTransformerId });
    })
    .then(function (tests) {
      state.currentTests = tests || [];
      saveDraft_('mya_cache_tests_' + state.currentTransformerId, state.currentTests);
      renderDetail();
    })
    .catch(function (err) { appAlert_(err.message || 'No se pudo rechazar la prueba.'); });
}

/** Un Borrador no se descarta y se vuelve a digitar desde cero: se reabre el
 *  formulario del tipo correspondiente con sus lecturas ya cargadas, para
 *  seguir sumando datos (caso real: varios TAPs de TTR medidos a lo largo de
 *  varias sesiones) o corregir un dato antes de que un Supervisor/
 *  Administrador lo certifique o lo rechace. Al guardar, submitTtr/
 *  submitWinding/submitInsulation/submitOil detectan state.editingDraftTestId
 *  y llaman updateTestDraft en vez de crear una prueba nueva. */
function handleEditTestDraft_(testId) {
  var test = state.currentTests.filter(function (t) { return t.id === testId; })[0];
  if (!test) return;
  if ((test.estado_certificacion || 'Certificada') !== 'Borrador') return;

  var raw = test.raw_readings || {};
  state.editingDraftTestId = testId;
  state.editingTestType = test.test_type;

  if (test.test_type === 'TTR') {
    state.ttr.readings = JSON.parse(JSON.stringify(raw.measurements || {}));
    pruneEmptyTtrTaps_(); // TAP en 0 heredados de versiones anteriores no son datos
    var ttrPositions = tapPositions();
    state.ttr.currentTap = ttrPositions.length ? ttrPositions[0] : null;
    showView('ttr-form');
    document.getElementById('ttrVoltage').value = raw.testVoltageV != null ? raw.testVoltageV : '';
    document.getElementById('ttrInstrument').value = test.instrument_used || '';
  } else if (test.test_type === 'RESISTENCIA_DEVANADOS') {
    state.wr.readings = {};
    (raw.measurements || []).forEach(function (m) {
      state.wr.readings[m.tapPosition] = { windingTemperatureC: m.windingTemperatureC, phases: m.phases };
    });
    var wrTaps = Object.keys(state.wr.readings).map(Number).sort(function (a, b) { return a - b; });
    state.wr.currentTap = wrTaps.length ? wrTaps[0] : null;
    state.wr.secondary = raw.secondary ? { windingTemperatureC: raw.secondary.windingTemperatureC, phases: raw.secondary.phases } : defaultWrSecondary_();
    state.wr.primario_realizado = (raw.measurements || []).length > 0; // lo que el borrador realmente traía (no el estado de una sesión anterior)
    state.wr.secundario_realizado = !!raw.secondary;
    pruneEmptyWrTaps_();
    // Editando un borrador ya enviado: nunca restringir a un solo TAP aunque
    // tenga solo uno — el técnico podría querer agregar más al corregirlo.
    state.wr.scope = 'all';
    state.wr.resistanceUnitPrimary = 'ohm';
    state.wr.resistanceUnitSecondary = 'ohm';
    showView('winding-form');
    syncWrScopeUI_();
    document.getElementById('wrInstrument').value = test.instrument_used || '';
  } else if (test.test_type === 'AISLAMIENTO') {
    state.insulation = {
      windingTemperatureC: raw.windingTemperatureC != null ? raw.windingTemperatureC : 20,
      combinations: ensureInsulationCombinationsShape_(JSON.parse(JSON.stringify(raw.measurements || defaultInsulationCombinations_())))
    };
    if (raw.metodo) state.insulation.metodo = raw.metodo;
    if (raw.tension_prueba_v) state.insulation.tension_prueba_v = raw.tension_prueba_v;
    showView('insulation-form');
    document.getElementById('insulationInstrument').value = test.instrument_used || '';
  } else if (test.test_type === 'ACEITE_DIELECTRICO') {
    state.oil = {
      sampleBy: raw.sample_taken_by || '',
      sampleDate: raw.sample_date || '',
      temperatura_aceite_c: raw.temperatura_aceite_c != null ? raw.temperatura_aceite_c : null,
      humedad_relativa_pct: raw.humedad_relativa_pct != null ? raw.humedad_relativa_pct : null,
      temperatura_laboratorio_c: raw.temperatura_laboratorio_c != null ? raw.temperatura_laboratorio_c : null,
      fisicoquimico_realizado: !!raw.fisicoquimico_realizado,
      dga_realizado: !!raw.dga_realizado,
      pcb_realizado: !!raw.pcb_realizado,
      agua_ppm: raw.agua_ppm != null ? raw.agua_ppm : null,
      rigidez_dielectrica_kv: raw.rigidez_dielectrica_kv != null ? raw.rigidez_dielectrica_kv : null,
      tension_interfacial_dinas_cm: raw.tension_interfacial_dinas_cm != null ? raw.tension_interfacial_dinas_cm : null,
      numero_acido_mg_koh_g: raw.numero_acido_mg_koh_g != null ? raw.numero_acido_mg_koh_g : null,
      densidad_relativa: raw.densidad_relativa != null ? raw.densidad_relativa : null,
      color_astm: raw.color_astm || '',
      examen_visual: raw.examen_visual || '',
      rigidez_metodo: raw.rigidez_metodo || '',
      pcb_metodo: raw.pcb_metodo || '',
      pcb_incert_valor: raw.pcb_incertidumbre_valor != null ? raw.pcb_incertidumbre_valor : null,
      pcb_incert_unidad: raw.pcb_incertidumbre_unidad || '',
      pcb_menor_que: raw.pcb_menor_que === true,
      pcb_limite: raw.pcb_limite_cuantificacion != null ? raw.pcb_limite_cuantificacion : null,
      dga: {}, pcb: {}
    };
    OIL_DGA_GASES.forEach(function (g) { state.oil.dga[g.key] = raw[g.key] != null ? raw[g.key] : null; });
    OIL_PCB_AROCLORES.forEach(function (key) { state.oil.pcb[key] = raw[key] != null ? raw[key] : null; });
    showView('oil-form');
    document.getElementById('oilSampleBy').value = state.oil.sampleBy || '';
    document.getElementById('oilSampleDate').value = state.oil.sampleDate || '';
    document.getElementById('oilTempAceite').value = state.oil.temperatura_aceite_c != null ? state.oil.temperatura_aceite_c : '';
    document.getElementById('oilHumedadRelativa').value = state.oil.humedad_relativa_pct != null ? state.oil.humedad_relativa_pct : '';
    document.getElementById('oilTempLaboratorio').value = state.oil.temperatura_laboratorio_c != null ? state.oil.temperatura_laboratorio_c : '';
    document.getElementById('oilSectionFisicoquimico').checked = state.oil.fisicoquimico_realizado;
    document.getElementById('oilBodyFisicoquimico').hidden = !state.oil.fisicoquimico_realizado;
    document.getElementById('oilAgua').value = state.oil.agua_ppm != null ? state.oil.agua_ppm : '';
    document.getElementById('oilRigidez').value = state.oil.rigidez_dielectrica_kv != null ? state.oil.rigidez_dielectrica_kv : '';
    document.getElementById('oilTension').value = state.oil.tension_interfacial_dinas_cm != null ? state.oil.tension_interfacial_dinas_cm : '';
    document.getElementById('oilAcidez').value = state.oil.numero_acido_mg_koh_g != null ? state.oil.numero_acido_mg_koh_g : '';
    document.getElementById('oilDensidad').value = state.oil.densidad_relativa != null ? state.oil.densidad_relativa : '';
    document.getElementById('oilColorAstm').value = state.oil.color_astm || '';
    document.getElementById('oilExamenVisual').value = state.oil.examen_visual || '';
    document.getElementById('oilSectionDga').checked = state.oil.dga_realizado;
    document.getElementById('oilBodyDga').hidden = !state.oil.dga_realizado;
    OIL_DGA_GASES.forEach(function (g) {
      var el = document.getElementById('oilDga_' + g.key);
      if (el) el.value = state.oil.dga[g.key] != null ? state.oil.dga[g.key] : '';
    });
    document.getElementById('oilSectionPcb').checked = state.oil.pcb_realizado;
    document.getElementById('oilBodyPcb').hidden = !state.oil.pcb_realizado;
    OIL_PCB_AROCLORES.forEach(function (key) {
      var el = document.getElementById('oilPcb_' + key);
      if (el) el.value = state.oil.pcb[key] != null ? state.oil.pcb[key] : '';
    });
    applyOilMethodFieldsToForm_();
    refreshOil();
  }
}

/** Termina la edición de un borrador (o de la prueba recién enviada) y deja el formulario EN BLANCO para la próxima prueba: borra el borrador local, vuelve a leer el
 *  estado inicial y oculta el mensaje de la prueba anterior. Sin esto, al reabrir el formulario se veían los datos de la prueba anterior y se podían reenviar duplicados (brief v8.0, B3). */
var FORM_RESET_BY_TYPE_ = {
  TTR: { key: 'mya_draft_ttr_', reset: 'resetTtrStateFromTransformer', status: 'ttrSubmitStatus' },
  RESISTENCIA_DEVANADOS: { key: 'mya_draft_wr_', reset: 'resetWindingStateFromTransformer', status: 'wrSubmitStatus' },
  ACEITE_DIELECTRICO: { key: 'mya_draft_oil_', reset: 'resetOilStateFromTransformer', status: 'oilSubmitStatus' },
  AISLAMIENTO: { key: 'mya_draft_insulation_', reset: 'resetInsulationStateFromTransformer', status: 'insulationSubmitStatus' }
};
function finishEditingForm_(type) {
  state.editingDraftTestId = null;
  state.editingTestType = null;
  var cfg = FORM_RESET_BY_TYPE_[type];
  if (!cfg || !state.currentTransformerId || !state.currentTransformer) return;
  try {
    clearDraft_(cfg.key + state.currentTransformerId);
    window[cfg.reset]();
    setStatus_(document.getElementById(cfg.status), '', false);
  } catch (e) { /* si algo falla al limpiar, no se bloquea la navegación */ }
}

/** Tras ENVIAR (crear) una prueba el formulario sigue abierto con las lecturas puestas: si se vuelve a pulsar «Enviar» NO debe crearse
 *  otra prueba con lo mismo más un TAP nuevo (antes quedaban varias pruebas del mismo equipo). El formulario pasa a editar ese borrador:
 *  el siguiente envío lo ACTUALIZA (updateTestDraft). */
function adoptCreatedDraft_(type, data, renderContext, statusEl) {
  if (!data || !data.id) return;
  state.editingDraftTestId = data.id;
  state.editingTestType = type;
  renderContext();
  if (statusEl) statusEl.textContent += ' · Si agregas más datos y vuelves a enviar, se actualiza este mismo borrador (no se crea otra prueba).';
}

/** Sale del modo edición sin guardar — el borrador queda tal como estaba en
 *  el servidor (el borrador local del navegador sí quedó sobrescrito con
 *  las lecturas que se estaban editando, pero eso no afecta lo guardado). */
function cancelEditDraft_() {
  state.editingDraftTestId = null;
  state.editingTestType = null;
  renderDetail();
  showView('detail');
}

// ---------------------------------------------------------------
// Detalle de prueba (modal de solo lectura) — mismos datos crudos que
// van al PDF (raw_readings/calculated_results), ya cargados en
// state.currentTests desde openTransformer (listTests sin `light`) —
// no hace falta ninguna llamada nueva al backend para esto.
// ---------------------------------------------------------------

var TEST_TYPE_LABELS_FRONT_ = {
  TTR: 'TTR', RESISTENCIA_DEVANADOS: 'Resistencia de Devanados',
  AISLAMIENTO: 'Resistencia de Aislamiento', ACEITE_DIELECTRICO: 'Aceite Dieléctrico'
};

function openTestDetail_(testId) {
  var test = state.currentTests.filter(function (t) { return t.id === testId; })[0];
  if (!test) return;
  document.getElementById('testDetailModalTitle').textContent =
    (TEST_TYPE_LABELS_FRONT_[test.test_type] || test.test_type) + ' · ' + fmtDate_(testDateOf_(test));
  document.getElementById('testDetailModalBody').innerHTML = renderTestDetailBody_(test);
  document.getElementById('testDetailModal').classList.add('open');
  document.getElementById('testDetailModalBackdrop').classList.add('open');
}

function closeTestDetailModal_() {
  document.getElementById('testDetailModal').classList.remove('open');
  document.getElementById('testDetailModalBackdrop').classList.remove('open');
}

/** Combina la cuenta con la que se inició sesión (tested_by, siempre) con el
 *  nombre real que la persona escribió en el modal de "¿Cómo te llamas?"
 *  (operador_nombre, puede faltar en pruebas de antes de este campo) — nunca
 *  uno reemplaza al otro, ver CLAUDE.md. */
function formatTestedBy_(test) {
  var base = test.tested_by || '—';
  return test.operador_nombre ? base + ' (' + test.operador_nombre + ')' : base;
}

function renderTestDetailBody_(test) {
  // Se distingue al usuario que DIGITÓ los datos (cuenta con sesión) del operador que realizó la medición (nombre escrito por la persona).
  var meta = '<div class="field-note">Digitado por: ' + escapeHtml_(test.tested_by || '—') +
    (test.operador_nombre ? ' &middot; Operador que realizó la medición: ' + escapeHtml_(test.operador_nombre) : '') +
    ' &middot; Instrumento: ' + escapeHtml_(test.instrument_used || '—') + '</div>';
  var estadoCert = test.estado_certificacion || 'Certificada';
  meta += '<div class="field-note"><span class="pill ' + estadoCertificacionPillClass_(estadoCert) + '">' + escapeHtml_(estadoCert) + '</span>';
  if (estadoCert !== 'Borrador' && estadoCert !== 'Histórico' && test.revisado_por) {
    meta += ' &middot; ' + (estadoCert === 'Rechazada' ? 'Rechazada por: ' : 'Revisado por: ') + escapeHtml_(test.revisado_por) + (test.revisado_at ? ' (' + fmtDate_(test.revisado_at) + ')' : '');
  }
  meta += '</div>';
  // H-015: una autocertificación NO se presenta como revisión independiente.
  if (test.autocertificada === true) {
    meta += '<div class="field-note"><span class="pill warning">Autocertificada</span> Registrada/editada y certificada por la misma persona (' + escapeHtml_(test.revisado_por || '—') + '). No es una revisión independiente. Motivo: ' + escapeHtml_(test.autocert_motivo || '—') + '</div>';
  }
  if (estadoCert === 'Rechazada' && test.rechazo_motivo) {
    meta += '<div class="field-note">Motivo del rechazo: ' + escapeHtml_(test.rechazo_motivo) + '</div>';
  }
  if (test.bitacora && test.bitacora.length) {
    var evLabel = { registro: 'Registró', edicion: 'Editó', certificacion: 'Certificó', rechazo: 'Rechazó' };
    meta += '<details class="field-note"><summary>Bitácora de la prueba (' + test.bitacora.length + ')</summary>' +
      test.bitacora.map(function (e) {
        return '<div>' + escapeHtml_(fmtDate_(e.f)) + ' &middot; ' + escapeHtml_(e.u || '—') + ' &middot; ' + escapeHtml_(evLabel[e.a] || e.a || '') +
          (e.auto ? ' (autocertificación)' : '') + (e.m ? ' — ' + escapeHtml_(e.m) : '') + (e.cal ? ' — ' + escapeHtml_(e.cal) : '') + '</div>';
      }).join('') + '</details>';
  }
  var body;
  if (isHistoric_(test)) body = renderHistoricTestDetail_(test);
  else if (test.test_type === 'TTR') body = renderTtrTestDetail_(test);
  else if (test.test_type === 'RESISTENCIA_DEVANADOS') body = renderWindingTestDetail_(test);
  else if (test.test_type === 'AISLAMIENTO') body = renderInsulationTestDetail_(test);
  else if (test.test_type === 'ACEITE_DIELECTRICO') body = renderOilTestDetail_(test);
  else body = '<pre style="white-space:pre-wrap; font-size:11px;">' + escapeHtml_(JSON.stringify({ raw_readings: test.raw_readings, calculated_results: test.calculated_results }, null, 2)) + '</pre>';
  return meta + body;
}

function renderTtrTestDetail_(test) {
  var raw = test.raw_readings || {};
  var calc = test.calculated_results || {};
  var rows = [];
  Object.keys(calc.taps || {}).map(Number).sort(function (a, b) { return a - b; }).forEach(function (tapNum) {
    var tap = calc.taps[String(tapNum)];
    Object.keys(tap.phases).forEach(function (phaseKey) {
      var p = tap.phases[phaseKey];
      rows.push('<tr><td>' + tapNum + '</td><td class="mono">' + escapeHtml_(phaseKey) + '</td>' +
        '<td class="mono">' + (p.measuredRatio != null ? p.measuredRatio.toFixed(4) : '—') + '</td>' +
        '<td class="mono">' + (p.appliedTheoreticalRatio != null ? p.appliedTheoreticalRatio.toFixed(4) : '—') + '</td>' +
        '<td class="mono">' + (p.errorPercent != null ? p.errorPercent.toFixed(2) + ' %' : '—') + '</td>' +
        '<td><span class="pill ' + verdictPillClass_(p.status) + '">' + escapeHtml_(p.status) + '</span></td></tr>');
    });
  });
  var warn = '';
  if (calc.theoreticalAvailable === false) {
    warn = '<div class="field-note" style="color:var(--warning-text);">Teórico no disponible — falta voltaje nominal de placa.</div>';
  } else if (calc.theoreticalReliable === false) {
    warn = '<div class="field-note" style="color:var(--warning-text);">&#9888; Grupo de conexión no registrado en placa — teórico sin factor de relación trifásica, puede ser impreciso.</div>';
  }
  return '<div class="field-note">Tensión de prueba: ' + (raw.testVoltageV != null ? raw.testVoltageV + ' V' : '—') + '</div>' +
    warn +
    '<div style="overflow-x:auto;"><table><thead><tr><th>TAP</th><th>Fase</th><th>Medida</th><th>Teórica</th><th>Error %</th><th>Estado</th></tr></thead><tbody>' + rows.join('') + '</tbody></table></div>' +
    '<div class="' + verdictBannerClass_(calc.overallVerdict) + '">Veredicto: ' + escapeHtml_(calc.overallVerdict) + '</div>';
}

function renderWindingTestDetail_(test) {
  var calc = test.calculated_results || {};
  function phaseRows(phases) {
    return Object.keys(phases).map(function (k) {
      var p = phases[k];
      return '<tr><td class="mono">' + escapeHtml_(k) + '</td><td class="mono">' + p.resistanceOhm.toFixed(4) + '</td>' +
        '<td class="mono">' + (p.deviationFromAvgPercent != null ? (p.deviationFromAvgPercent >= 0 ? '+' : '') + p.deviationFromAvgPercent.toFixed(2) + ' %' : '—') + '</td>' +
        '<td><span class="pill ' + verdictPillClass_(p.status) + '">' + escapeHtml_(p.status) + '</span></td></tr>';
    }).join('');
  }
  var html = '';
  (calc.taps || []).forEach(function (tap) {
    html += '<div class="field-note" style="font-weight:600;">Primario — TAP ' + tap.tapPosition + ' &middot; ' + tap.windingTemperatureC + '°C &middot; promedio ' + tap.averageResistanceOhm.toFixed(4) + ' &Omega;</div>' +
      '<div style="overflow-x:auto;"><table><thead><tr><th>Fase</th><th>Resistencia (&Omega;)</th><th>Desviación</th><th>Estado</th></tr></thead><tbody>' + phaseRows(tap.phases) + '</tbody></table></div>';
  });
  if (calc.secondary) {
    html += '<div class="field-note" style="font-weight:600;">Secundario &middot; ' + calc.secondary.windingTemperatureC + '°C &middot; promedio ' + calc.secondary.averageResistanceOhm.toFixed(4) + ' &Omega;</div>' +
      '<div style="overflow-x:auto;"><table><thead><tr><th>Fase</th><th>Resistencia (&Omega;)</th><th>Desviación</th><th>Estado</th></tr></thead><tbody>' + phaseRows(calc.secondary.phases) + '</tbody></table></div>';
  }
  html += '<div class="' + verdictBannerClass_(calc.overallVerdict) + '">Veredicto: ' + escapeHtml_(calc.overallVerdict) + '</div>';
  return html;
}

function renderInsulationTestDetail_(test) {
  var raw = test.raw_readings || {};
  var calc = test.calculated_results || {};
  // Método «Simple» (una lectura al minuto): no hay R30 s / R10 min ni DAR / IP — antes esto rompía la ventana de detalle.
  if (calc.metodo === 'simple') {
    var simpleRows = Object.keys(calc.measurements || {}).map(function (key) {
      var sm = calc.measurements[key] || {};
      return '<tr><td>' + escapeHtml_(key) + '</td><td class="mono">' + numOrDash_(sm.resistenciaValor) + ' ' + escapeHtml_(sm.resistenciaUnidad || '') + '</td></tr>';
    }).join('');
    return '<div class="field-note">Medición puntual (lectura al minuto) · Temperatura de devanado: ' + (raw.windingTemperatureC != null ? raw.windingTemperatureC + '°C' : '—') + '</div>' +
      '<div style="overflow-x:auto;"><table><thead><tr><th>Combinación</th><th>Resistencia</th></tr></thead><tbody>' + simpleRows + '</tbody></table></div>' +
      '<div class="' + verdictBannerClass_(calc.overallVerdict) + '">Veredicto: ' + escapeHtml_(calc.overallVerdict) + '</div>';
  }
  var rows = Object.keys(calc.measurements || {}).map(function (key) {
    var m = calc.measurements[key];
    var r = (raw.measurements && raw.measurements[key]) || {};
    return '<tr><td>' + escapeHtml_(key) + '</td>' +
      '<td class="mono">' + numOrDash_(r.r30sMegaohm) + '</td>' +
      '<td class="mono">' + numOrDash_(r.r60sMegaohm) + '</td>' +
      '<td class="mono">' + numOrDash_(r.r10minMegaohm) + '</td>' +
      '<td class="mono">' + m.dar.toFixed(2) + ' (' + m.darRating + ')</td>' +
      '<td class="mono">' + m.ip.toFixed(2) + ' (' + m.ipRating + ')</td></tr>';
  }).join('');
  return '<div class="field-note">Temperatura de devanado: ' + (raw.windingTemperatureC != null ? raw.windingTemperatureC + '°C' : '—') + '</div>' +
    '<div style="overflow-x:auto;"><table><thead><tr><th>Combinación</th><th>R30s (M&Omega;)</th><th>R60s (M&Omega;)</th><th>R10min (M&Omega;)</th><th>DAR</th><th>IP</th></tr></thead><tbody>' + rows + '</tbody></table></div>' +
    '<div class="' + verdictBannerClass_(calc.overallVerdict) + '">Veredicto: ' + escapeHtml_(calc.overallVerdict) + '</div>';
}

function renderOilTestDetail_(test) {
  var raw = test.raw_readings || {};
  var calc = test.calculated_results || {};
  var html = '<div class="field-note">Muestra tomada por: ' + escapeHtml_(raw.sample_taken_by || '—') +
    ' &middot; Fecha de muestreo: ' + (raw.sample_date ? fmtDate_(raw.sample_date) : '—') + '</div>';
  var sections = calc.sections || {};
  if (sections.fisicoquimico) {
    html += '<div class="field-note" style="font-weight:600;">Fisicoquímico</div>' +
      '<div style="overflow-x:auto;"><table><tbody>' +
      '<tr><td>Agua (ppm)</td><td class="mono">' + numOrDash_(raw.agua_ppm) + '</td></tr>' +
      '<tr><td>Rigidez dieléctrica (kV)</td><td class="mono">' + numOrDash_(raw.rigidez_dielectrica_kv) + '</td></tr>' +
      '<tr><td>Rigidez · método y separación</td><td>' + escapeHtml_({ D877: 'ASTM D877', D1816_1MM: 'ASTM D1816 · 1 mm', D1816_2MM: 'ASTM D1816 · 2 mm' }[raw.rigidez_metodo] || 'NO REGISTRADO') + '</td></tr>' +
      '<tr><td>Tensión interfacial (dinas/cm)</td><td class="mono">' + numOrDash_(raw.tension_interfacial_dinas_cm) + '</td></tr>' +
      '<tr><td>Número ácido (mg KOH/g)</td><td class="mono">' + numOrDash_(raw.numero_acido_mg_koh_g) + '</td></tr>' +
      '<tr><td>Densidad relativa</td><td class="mono">' + numOrDash_(raw.densidad_relativa) + '</td></tr>' +
      '<tr><td>Color ASTM</td><td>' + escapeHtml_(raw.color_astm || '—') + '</td></tr>' +
      '<tr><td>Examen visual</td><td>' + escapeHtml_(raw.examen_visual || '—') + '</td></tr>' +
      '</tbody></table></div>' +
      '<div class="' + verdictBannerClass_(sections.fisicoquimico.verdict) + '">Fisicoquímico: ' + escapeHtml_(sections.fisicoquimico.verdict) + '</div>';
  }
  if (sections.dga) {
    html += '<div class="field-note" style="font-weight:600;">Cromatografía de Gases Disueltos (DGA)</div>' +
      '<div style="overflow-x:auto;"><table><tbody>' +
      OIL_DGA_GASES.map(function (g) { return '<tr><td>' + escapeHtml_(g.label) + '</td><td class="mono">' + numOrDash_(raw[g.key]) + ' ppm</td></tr>'; }).join('') +
      '</tbody></table></div>';
  }
  if (sections.pcb) {
    html += '<div class="field-note" style="font-weight:600;">Cromatografía de PCB</div>' +
      '<div style="overflow-x:auto;"><table><tbody>' +
      OIL_PCB_AROCLORES.map(function (k) { return '<tr><td>' + k.replace('aroclor_', 'Aroclor ') + '</td><td class="mono">' + numOrDash_(raw[k]) + ' ppm</td></tr>'; }).join('') +
      '<tr><td>Total PCB</td><td class="mono">' + (sections.pcb.menorQue ? 'Inferior al límite de cuantificación (&lt; ' + escapeHtml_(String(sections.pcb.limiteCuantificacion)) + ' mg/kg)' : sections.pcb.totalPcbPpm.toFixed(2) + ' ppm') + '</td></tr>' +
      '<tr><td>Método</td><td>' + escapeHtml_(sections.pcb.metodo || 'NO REGISTRADO') + '</td></tr>' +
      (typeof sections.pcb.incertidumbreValor === 'number' && sections.pcb.incertidumbreUnidad ? '<tr><td>Incertidumbre</td><td class="mono">' + escapeHtml_('± ' + sections.pcb.incertidumbreValor + ' ' + sections.pcb.incertidumbreUnidad) + '</td></tr>' : '') +
      '</tbody></table></div>' +
      '<div class="' + verdictBannerClass_(sections.pcb.verdict) + '">PCB: ' + escapeHtml_(pcbVerdictDisplay_(sections.pcb.verdict, sections.pcb)) + '</div>';
  }
  if (!sections.fisicoquimico && !sections.dga && !sections.pcb) {
    html += '<div class="empty-note">Sin secciones activas registradas.</div>';
  }
  return html;
}

function fmtVoltage_(v) {
  if (v === null || v === undefined || v === '') return '—';
  return Number(v).toLocaleString('es-CO') + ' V';
}

function usesCustomMatrix() {
  var t = state.currentTransformer;
  return !!(t && (t.is_special_design || t.vector_group === 'CUSTOM'));
}

function getTapConfig() {
  return (state.currentTransformer && state.currentTransformer.tap_config) ||
    { nominalVoltage: 0, stepPercentage: 0, numPositions: 0, neutralPosition: 1, positions: [] };
}

function getPhaseKeys() {
  var t = state.currentTransformer;
  if (t && t.phase_type === 'MONOFASICO') return ['H1H2-X1X2'];
  return ['H1H2-X1X2', 'H2H3-X2X3', 'H3H1-X3X1'];
}

/** 2026-10-01, a pedido explícito del cliente en vivo: las tarjetas de
 *  digitación (TTR y Resistencia de Devanados) mostraban el identificador
 *  interno crudo ("H1H2-X1X2", "H1-H2"...) como si fuera la etiqueta de
 *  fase — el cliente pidió que se vea simplemente "U"/"V"/"W" (bobina
 *  1/2/3), que es la nomenclatura que se usa en campo en Barranquilla.
 *  Esto SOLO cambia lo que se MUESTRA en pantalla — los identificadores
 *  internos (claves de `readings`/`phases`, lo que se guarda en
 *  raw_readings_json/calculated_results_json y lo que arma el PDF) quedan
 *  exactamente iguales, para no romper el cálculo ni los informes ya
 *  certificados. Cualquier clave no reconocida se muestra tal cual (nunca
 *  debe quedar en blanco). */
var PHASE_DISPLAY_LABELS_ = {
  'H1H2-X1X2': 'U', 'H2H3-X2X3': 'V', 'H3H1-X3X1': 'W',
  'H1-H2': 'U', 'H2-H3': 'V', 'H3-H1': 'W',
  'X1-X2': 'U', 'X2-X3': 'V', 'X3-X1': 'W'
};
function phaseDisplayLabel_(key) {
  return PHASE_DISPLAY_LABELS_[key] || key;
}

function tapPositions() {
  return getTapConfig().positions.map(function (p) { return p.position; }).sort(function (a, b) { return a - b; });
}

function tapVoltageFor(position) {
  var found = getTapConfig().positions.filter(function (p) { return p.position === position; })[0];
  return found ? found.voltage : null;
}

/** 2026-10-01, a pedido explícito del cliente en vivo: TTR y Resistencia de
 *  Devanados arrancaban siempre en el primer TAP configurado — pero lo que
 *  de verdad hay que probar en campo es la posición en la que está el
 *  conmutador HOY (`posicion_actual_tap`), que puede ser distinta del TAP de
 *  fábrica (`posicion_tap_nominal`, ese sí fijo, usado solo como referencia
 *  para el Informe de Historial). Orden de preferencia: posición actual →
 *  nominal → el primer TAP configurado (comportamiento de siempre si no se
 *  diligenció ninguno de los dos). Nunca sugiere una posición que no exista
 *  en el tap_config real del equipo. */
function suggestedStartingTap_() {
  var positions = tapPositions();
  if (!positions.length) return null;
  var t = state.currentTransformer;
  var candidate = (t && t.posicion_actual_tap) || (t && t.posicion_tap_nominal) || null;
  if (candidate && positions.indexOf(candidate) !== -1) return candidate;
  return positions[0];
}

// ---------------------------------------------------------------
// Formulario TTR
// ---------------------------------------------------------------

function renderTtrFormContext() {
  var t = state.currentTransformer;
  var editing = state.editingDraftTestId && state.editingTestType === 'TTR';
  document.getElementById('ttrFormSubtitle').innerHTML = escapeHtml_(t.serial_number + ' · Relación de Transformación') +
    (editing ? ' · <strong>Editando borrador existente</strong> · <a href="#" onclick="event.preventDefault(); cancelEditDraft_();">Cancelar edición</a>' : '');
  document.getElementById('ttrTenantChip').textContent = state.username + ' · ' + state.role;
  document.getElementById('ttrVectorGroupLabel').textContent = t.vector_group || 'N/A';
  document.getElementById('tapCountLabel').textContent = tapPositions().length;
  document.getElementById('sessionRolePill').textContent = state.role || '—';
  document.getElementById('submitTtrBtn').textContent = editing ? 'Guardar cambios en el borrador' : 'Enviar prueba TTR';
}

function resetTtrStateFromTransformer() {
  var draft = loadDraft_('mya_draft_ttr_' + state.currentTransformerId);
  if (draft) {
    state.ttr.readings = draft;
    pruneEmptyTtrTaps_();
    var draftTaps = Object.keys(state.ttr.readings).map(Number).sort(function (a, b) { return a - b; });
    state.ttr.currentTap = draftTaps.length ? draftTaps[0] : suggestedStartingTap_();
    return;
  }
  state.ttr.currentTap = suggestedStartingTap_();
  state.ttr.readings = {};
}

/** Lecturas en blanco de un TAP (NO se guardan en el estado hasta que el técnico escribe algo: tocar un TAP no crea datos). */
function blankTtrTap_() {
  var readings = {};
  getPhaseKeys().forEach(function (k) { readings[k] = { measuredRatio: 0, excitationCurrentMa: 0, phaseDeviationDeg: 0, repetida: false, nota: '', valorAnterior: null }; });
  return readings;
}

/** El TAP en edición: crea su entrada la primera vez que el técnico escribe o marca algo. */
function ensureTtrTap_(tap) {
  if (!state.ttr.readings[tap]) state.ttr.readings[tap] = blankTtrTap_();
  return state.ttr.readings[tap];
}

/** TAP sin ningún dato real: todo en 0, sin «repetí» ni nota. */
function ttrTapIsEmpty_(rd) {
  return getPhaseKeys().every(function (k) {
    var r = rd && rd[k];
    return !r || (!r.measuredRatio && !r.excitationCurrentMa && !r.phaseDeviationDeg && !r.repetida && !r.nota);
  });
}

/** TAP COMPLETO = relación medida > 0 en TODAS las fases (U, V y W; una sola en monofásico). La corriente de excitación y la
 *  desviación de fase son datos auxiliares opcionales y no cuentan. Solo un TAP completo se pone verde y se envía. */
function ttrTapIsComplete_(rd) {
  return !!rd && getPhaseKeys().every(function (k) {
    var r = rd[k];
    return r && typeof r.measuredRatio === 'number' && isFinite(r.measuredRatio) && r.measuredRatio > 0;
  });
}

/** Quita del estado los TAP sin datos (restos de borradores viejos, o de escribir y borrar). */
function pruneEmptyTtrTaps_() {
  Object.keys(state.ttr.readings).forEach(function (p) {
    if (ttrTapIsEmpty_(state.ttr.readings[p])) delete state.ttr.readings[p];
  });
}

/** TAP con datos a medias (algo escrito pero no completo): bloquean el envío. */
function incompleteTtrTaps_() {
  return Object.keys(state.ttr.readings).map(Number).sort(function (a, b) { return a - b; }).filter(function (p) {
    return !ttrTapIsComplete_(state.ttr.readings[p]);
  });
}

function selectTap(p) {
  state.ttr.currentTap = p;
  renderTapChips();
  renderPhaseEntries();
  refreshTtr();
}

function renderTapChips() {
  var row = document.getElementById('tapChipRow');
  if (!row) return;
  row.innerHTML = tapPositions().map(function (p) {
    var rd = state.ttr.readings[p];
    var cls = 'tap-chip' + (p === state.ttr.currentTap ? ' current' : '') + (ttrTapIsComplete_(rd) ? ' filled' : (rd && !ttrTapIsEmpty_(rd) ? ' partial' : ''));
    return '<div class="' + cls + '" onclick="selectTap(' + p + ')">TAP ' + p + '</div>';
  }).join('');
}

function renderPhaseEntries() {
  var wrap = document.getElementById('ttrPhaseEntries');
  if (!wrap || state.ttr.currentTap === null) return;
  var readings = state.ttr.readings[state.ttr.currentTap] || blankTtrTap_();
  wrap.innerHTML = getPhaseKeys().map(function (k) {
    var r = readings[k];
    return '<div class="phase-entry">' +
      '<div class="ph-name">' + phaseDisplayLabel_(k) + '</div>' +
      '<div class="field"><label>Relación medida</label><input class="mono" type="number" inputmode="decimal" step="0.001" value="' + r.measuredRatio + '" oninput="updateReading(\'' + k + '\',\'measuredRatio\',this.value)"></div>' +
      '<div class="field"><label>I. excitación (mA)</label><input class="mono" type="number" inputmode="decimal" step="1" value="' + r.excitationCurrentMa + '" oninput="updateReading(\'' + k + '\',\'excitationCurrentMa\',this.value)"></div>' +
      '<div class="field"><label>Desviación de fase (&deg;)</label><input class="mono" type="number" inputmode="decimal" step="0.01" value="' + r.phaseDeviationDeg + '" oninput="updateReading(\'' + k + '\',\'phaseDeviationDeg\',this.value)"></div>' +
      renderRepeatToggle_('toggleTtrRepeat_', 'updateTtrNote_', k, r) +
      '</div>';
  }).join('');
}

function updateReading(key, field, value) {
  var v = parseDecimal_(value); if (isNaN(v)) v = 0;
  ensureTtrTap_(state.ttr.currentTap)[key][field] = v;
  if (ttrTapIsEmpty_(state.ttr.readings[state.ttr.currentTap])) delete state.ttr.readings[state.ttr.currentTap];
  renderTapChips(); // el chip cambia de estado al instante (no reconstruye los campos: el teclado del celular no se cierra)
  refreshTtr();
}

/** Punto 6 (2026-09-13): marcador de "repetí esta lectura" reutilizable en
 *  los 3 módulos (TTR/Devanados/Aislamiento) — al marcarlo, guarda una
 *  copia (`valorAnterior`) de lo que había ANTES de repetir, para no
 *  perder la primera lectura aunque el PDF solo muestre la final. */
function renderRepeatToggle_(toggleFn, noteFn, key, r) {
  return '<div class="repeat-row">' +
    '<label class="repeat-toggle"><input type="checkbox" ' + (r.repetida ? 'checked' : '') +
    ' onchange="' + toggleFn + '(\'' + key + '\', this.checked)"> Repetí esta lectura</label>' +
    (r.repetida
      ? '<input class="mono repeat-note" type="text" maxlength="140" placeholder="Motivo breve (ej. cable flojo, se repite la lectura)" value="' + escapeHtml_(r.nota || '') + '" oninput="' + noteFn + '(\'' + key + '\', this.value)">'
      : '') +
    '</div>';
}

function toggleTtrRepeat_(phaseKey, checked) {
  var r = ensureTtrTap_(state.ttr.currentTap)[phaseKey];
  if (checked) {
    r.valorAnterior = { measuredRatio: r.measuredRatio, excitationCurrentMa: r.excitationCurrentMa, phaseDeviationDeg: r.phaseDeviationDeg };
    r.repetida = true;
  } else {
    r.repetida = false;
    r.valorAnterior = null;
    r.nota = '';
  }
  if (ttrTapIsEmpty_(state.ttr.readings[state.ttr.currentTap])) delete state.ttr.readings[state.ttr.currentTap];
  renderTapChips();
  renderPhaseEntries();
  refreshTtr();
}

function updateTtrNote_(phaseKey, value) {
  ensureTtrTap_(state.ttr.currentTap)[phaseKey].nota = value;
  renderTapChips();
  refreshTtr();
}

// ---- Matriz de derivaciones personalizada ----

function resetMatrixStateFromTransformer() {
  var t = state.currentTransformer;
  var existing = t && t.custom_tap_ratio_matrix && t.custom_tap_ratio_matrix.taps;
  if (existing && existing.length) {
    state.matrix.taps = JSON.parse(JSON.stringify(existing));
  } else {
    state.matrix.taps = tapPositions().map(function (p) {
      var phases = {};
      getPhaseKeys().forEach(function (k) { phases[k] = { theoreticalRatio: 0 }; });
      return { tapPosition: p, phases: phases };
    });
  }
}

function canEditMatrix_() {
  return state.role === 'Administrador' || state.role === 'Supervisor';
}

function renderMatrixRows() {
  var tbody = document.getElementById('matrixRows');
  if (!tbody) return;
  var disabled = !canEditMatrix_();
  tbody.innerHTML = state.matrix.taps.map(function (t) {
    var v = tapVoltageFor(t.tapPosition);
    var cells = getPhaseKeys().map(function (k) {
      var val = t.phases[k] ? t.phases[k].theoreticalRatio : 0;
      return '<td><input class="mono" type="number" step="0.001" value="' + val + '" ' + (disabled ? 'disabled' : '') +
        ' onchange="updateMatrixValue(' + t.tapPosition + ',\'' + k + '\',this.value)"></td>';
    }).join('');
    return '<tr>' +
      '<td class="mono">' + t.tapPosition + '</td>' +
      '<td class="mono">' + (v != null ? Math.round(v) : '—') + '</td>' +
      cells +
      '<td><button class="matrix-remove" ' + ((disabled || state.matrix.taps.length <= 1) ? 'disabled' : '') +
      ' onclick="removeTapRow(' + t.tapPosition + ')">&times;</button></td>' +
      '</tr>';
  }).join('');

  document.getElementById('matrixLock').hidden = !disabled;
  document.getElementById('addTapBtn').disabled = disabled;
  document.getElementById('saveMatrixBtn').disabled = disabled;
}

function updateMatrixValue(tapPosition, key, value) {
  var t = state.matrix.taps.filter(function (x) { return x.tapPosition === tapPosition; })[0];
  if (!t) return;
  var v = parseDecimal_(value); if (isNaN(v)) v = 0;
  t.phases[key] = { theoreticalRatio: v };
}

function addTapRow() {
  var existing = state.matrix.taps.map(function (t) { return t.tapPosition; });
  var nextPos = existing.length ? Math.max.apply(null, existing) + 1 : 1;
  var phases = {};
  getPhaseKeys().forEach(function (k) { phases[k] = { theoreticalRatio: 0 }; });
  state.matrix.taps.push({ tapPosition: nextPos, phases: phases });
  renderMatrixRows();
}

function removeTapRow(tapPosition) {
  if (state.matrix.taps.length <= 1) return;
  state.matrix.taps = state.matrix.taps.filter(function (t) { return t.tapPosition !== tapPosition; });
  renderMatrixRows();
}

function saveMatrix() {
  if (!canEditMatrix_()) return;
  var btn = document.getElementById('saveMatrixBtn');
  var status = document.getElementById('matrixSubmitStatus');
  btn.disabled = true;
  setStatus_(status, 'Guardando…', false);

  callApi('updateTransformer', 'POST', {
    id: state.currentTransformerId,
    custom_tap_ratio_matrix: { source: 'Cargada desde la interfaz · ' + (state.username || 'usuario'), taps: state.matrix.taps }
  }).then(function () {
    setStatus_(status, 'Matriz guardada', true);
    state.currentTransformer.custom_tap_ratio_matrix = { taps: JSON.parse(JSON.stringify(state.matrix.taps)) };
    refreshTtr();
  }).catch(function (err) {
    if (err.status !== 402 && err.status !== 403) setStatus_(status, formatNetworkAwareError_(err), false, true);
  }).then(function () { btn.disabled = false; });
}

// ---- Cálculo local (vista previa) y payloads ----

/**
 * Réplica EXACTA de la fórmula estándar (no-matriz-personalizada) de
 * calculateTtr_ en Código.gs: `multiplier * (tapVoltage / lvNominalVoltage)`,
 * con `multiplier` de VECTOR_GROUP_MULTIPLIERS si hay grupo de conexión, 1 si
 * no. Copiada aquí a propósito (mismo criterio de duplicación que el resto de
 * la app — NIT, umbrales de Aceite, etc., ver CLAUDE.md) porque no hay build
 * step que comparta código entre el frontend y Apps Script.
 *
 * A diferencia del backend (que lanza una excepción si falta un dato),
 * esta versión NUNCA lanza — el técnico sigue midiendo y enviando aunque
 * falte tensión de placa o grupo de conexión, así que la vista previa debe
 * degradarse a un estado explícito en vez de romperse. Devuelve:
 *   - { state: 'unavailable' } — falta tensión nominal (primaria y/o
 *     secundaria) o el TAP no tiene voltaje configurado (tap_config en 0,
 *     típicamente porque la tensión primaria estaba vacía al crear el
 *     equipo) → no hay ningún teórico que mostrar, ni siquiera impreciso.
 *   - { state: 'unreliable', value } — sí hay tensiones, pero el grupo de
 *     conexión está vacío: se calcula igual con multiplier=1 (mismo
 *     comportamiento que el backend), pero marcado como no confiable — el
 *     factor √3 puede faltar y no hay forma de saberlo sin el dato.
 *   - { state: 'ok', value } — grupo de conexión reconocido, cálculo normal.
 *
 * Verificación de alineación con el backend (caso conocido, documentado en
 * CLAUDE.md "TTR — vista previa..."): transformador Dyn5, TAP con
 * tapVoltage=13860, lv_nominal_voltage=440 → multiplier=√3≈1.7320508 →
 * theoretical≈54.548... Confirmado en vivo que este valor coincide, dígito
 * por dígito hasta el redondeo de UI, entre esta función y lo que guarda
 * calculateTtr_ para el mismo envío real.
 */
function computeStandardTtrTheoretical_(tapVoltage, lvNominalVoltage, vectorGroup) {
  if (!tapVoltage || !lvNominalVoltage) return { state: 'unavailable' };
  if (!vectorGroup) return { state: 'unreliable', value: 1 * (tapVoltage / lvNominalVoltage) };
  var multiplier = VECTOR_GROUP_MULTIPLIERS[vectorGroup];
  if (multiplier === undefined) return { state: 'unreliable', value: 1 * (tapVoltage / lvNominalVoltage) };
  return { state: 'ok', value: multiplier * (tapVoltage / lvNominalVoltage) };
}

function computeTtrPreview(p) {
  var t = state.currentTransformer;
  var useCustom = usesCustomMatrix();
  var mrow = useCustom ? state.matrix.taps.filter(function (tp) { return tp.tapPosition === p; })[0] : null;
  var tapVoltage = tapVoltageFor(p);
  var readings = state.ttr.readings[p] || {};

  var rows = getPhaseKeys().map(function (k) {
    var measured = readings[k] ? readings[k].measuredRatio : null;
    var theoretical = null;
    var theoState = 'ok';

    if (useCustom) {
      theoretical = mrow && mrow.phases[k] ? mrow.phases[k].theoreticalRatio : null;
      if (!theoretical) theoretical = null;
    } else {
      var calc = computeStandardTtrTheoretical_(tapVoltage, t && t.lv_nominal_voltage, t && t.vector_group);
      theoState = calc.state;
      theoretical = calc.state === 'unavailable' ? null : calc.value;
    }

    if (theoretical == null || measured == null || measured === 0) {
      return { key: k, measured: measured, theoretical: theoretical, theoState: theoState, errorPercent: null, status: 'pending' };
    }
    var err = ((measured - theoretical) / theoretical) * 100;
    return { key: k, measured: measured, theoretical: theoretical, theoState: theoState, errorPercent: err, status: cmpPercent_(Math.abs(err)) <= TOLERANCE_PERCENT ? 'APROBADO' : 'RECHAZADO' };
  });
  var verdict = rows.some(function (r) { return r.status === 'pending'; }) ? 'PENDIENTE'
    : (rows.every(function (r) { return r.status === 'APROBADO'; }) ? 'APROBADO' : 'RECHAZADO');
  return { rows: rows, verdict: verdict };
}

function renderTtrPreview() {
  var tap = state.ttr.currentTap;
  document.getElementById('previewTapLabel').textContent = tap == null ? '—' : tap;
  if (tap == null) return;

  var result = computeTtrPreview(tap);
  document.getElementById('ttrPreviewRows').innerHTML = result.rows.map(function (r) {
    var errText, errCls;
    if (r.status === 'pending') { errText = '&mdash;'; errCls = 'pending'; }
    else { errText = (r.errorPercent >= 0 ? '+' : '') + r.errorPercent.toFixed(2) + ' %'; errCls = r.status === 'APROBADO' ? 'ok' : 'bad'; }
    if (r.theoState === 'unreliable' && errCls !== 'pending') errCls = 'warn';
    var measuredTxt = r.measured != null ? r.measured.toFixed(3) : '&mdash;';
    var theoTxt;
    if (r.theoState === 'unavailable') {
      theoTxt = '<span class="theo-flag theo-unavailable">Teórico no disponible &mdash; falta voltaje nominal de placa</span>';
    } else if (r.theoState === 'unreliable') {
      theoTxt = '<span class="theo-flag theo-unreliable">&#9888;&#65039; ' + r.theoretical.toFixed(3) +
        ' &mdash; grupo de conexión no registrado en placa: teórico sin factor de relación trifásica, puede ser impreciso</span>';
    } else {
      theoTxt = r.theoretical != null ? r.theoretical.toFixed(3) : '&mdash;';
    }
    return '<div class="preview-row"><span class="phase-name">' + phaseDisplayLabel_(r.key) + '</span>' +
      '<span class="num">medido ' + measuredTxt + ' &middot; teórico ' + theoTxt + '</span>' +
      '<span class="err ' + errCls + '">' + errText + '</span></div>';
  }).join('');

  var banner = document.getElementById('ttrVerdictBanner');
  banner.className = 'verdict-banner' + (result.verdict === 'APROBADO' ? ' success' : result.verdict === 'RECHAZADO' ? ' danger' : '');
  banner.innerHTML = 'Veredicto del TAP ' + tap + ': ' + result.verdict + '<span class="tol">tolerancia &plusmn;0.5&nbsp;%</span>';
}

function buildTtrRequestBody() {
  var measurements = {};
  Object.keys(state.ttr.readings).forEach(function (tapStr) {
    var tap = state.ttr.readings[tapStr];
    var phaseObj = {};
    getPhaseKeys().forEach(function (k) {
      if (tap[k]) {
        phaseObj[k] = {
          measuredRatio: tap[k].measuredRatio, excitationCurrentMa: tap[k].excitationCurrentMa, phaseDeviationDeg: tap[k].phaseDeviationDeg,
          nota: tap[k].repetida ? (tap[k].nota || '') : null, valorAnterior: tap[k].repetida ? tap[k].valorAnterior : null
        };
      }
    });
    measurements[tapStr] = phaseObj;
  });
  return {
    transformer_id: state.currentTransformerId,
    instrument_used: document.getElementById('ttrInstrument').value,
    operador_nombre: getOperatorName_(),
    temperatura_ambiente: document.getElementById('ttrTempAmbiente').value,
    humedad_relativa: document.getElementById('ttrHumedad').value,
    readings: { testVoltageV: parseDecimal_(document.getElementById('ttrVoltage').value) || null, measurements: measurements }
  };
}

function buildMatrixRequestBody() {
  return {
    id: state.currentTransformerId,
    custom_tap_ratio_matrix: { source: 'Cargada desde la interfaz', taps: state.matrix.taps }
  };
}

function refreshTtr() {
  renderTtrPreview();
  saveDraft_('mya_draft_ttr_' + state.currentTransformerId, state.ttr.readings);
}

function submitTtr() {
  var btn = document.getElementById('submitTtrBtn');
  var status = document.getElementById('ttrSubmitStatus');
  // Nada de TAP a medias: un TAP sin la relación medida de TODAS las fases saldría con error de −100 % y «RECHAZADO» en el PDF.
  var incomplete = incompleteTtrTaps_();
  if (incomplete.length) {
    var faltan = incomplete.length === 1 ? 'El TAP ' + incomplete[0] + ' tiene lecturas incompletas' : 'Los TAP ' + incomplete.join(', ') + ' tienen lecturas incompletas';
    setStatus_(status, faltan + ': falta la relación medida de alguna fase (U, V y W son obligatorias). Complete ese TAP o borre lo escrito; un TAP sin datos no se envía.', false, true);
    return;
  }
  if (!Object.keys(state.ttr.readings).length) {
    setStatus_(status, 'Registre al menos un TAP con la relación medida de las tres fases antes de enviar.', false, true);
    return;
  }
  var editingId = state.editingDraftTestId && state.editingTestType === 'TTR' ? state.editingDraftTestId : null;
  btn.disabled = true;
  setStatus_(status, editingId ? 'Guardando cambios…' : 'Enviando…', false);

  readFileAsBase64_(document.getElementById('ttrEvidence'))
    .then(function (evidence) {
      var body = buildTtrRequestBody();
      warnIfInstrumentExpired_(body.instrument_used);
      if (evidence) { body.file_base64 = evidence.base64; body.file_mime_type = evidence.mimeType; }
      if (editingId) { body.id = editingId; return callApi('updateTestDraft', 'POST', body); }
      return callApi('submitTtrTest', 'POST', body);
    })
    .then(function (data) {
      setStatus_(status, (editingId ? 'Borrador actualizado · veredicto preliminar: ' : 'Guardada como borrador · veredicto preliminar: ') + data.calculated_results.overallVerdict + ' · pendiente de certificación', true);
      clearDraft_('mya_draft_ttr_' + state.currentTransformerId);
      if (editingId) { finishEditingForm_('TTR'); showToast_('Borrador actualizado', 'success'); } else { adoptCreatedDraft_('TTR', data, renderTtrFormContext, status); }
      return callApi('listTests', 'GET', { transformer_id: state.currentTransformerId });
    })
    .then(function (tests) {
      state.currentTests = tests || [];
      saveDraft_('mya_cache_tests_' + state.currentTransformerId, state.currentTests);
      renderDetail();
      if (editingId) showView('detail');
    })
    .catch(function (err) {
      // Las lecturas quedan intactas en state.ttr.readings y en el borrador local: el técnico puede reintentar sin volver a digitar.
      if (!err || (err.status !== 402 && err.status !== 403)) setStatus_(status, formatNetworkAwareError_(err || {}), false, true);
    })
    .then(function () { btn.disabled = false; });
}

// ---------------------------------------------------------------
// Formulario de Resistencia de Devanados (multi-TAP)
// ---------------------------------------------------------------

function renderWindingFormContext() {
  var t = state.currentTransformer;
  var editing = state.editingDraftTestId && state.editingTestType === 'RESISTENCIA_DEVANADOS';
  document.getElementById('wrFormSubtitle').innerHTML = escapeHtml_(t.serial_number + ' · Desbalance entre fases') +
    (editing ? ' · <strong>Editando borrador existente</strong> · <a href="#" onclick="event.preventDefault(); cancelEditDraft_();">Cancelar edición</a>' : '');
  document.getElementById('wrTenantChip').textContent = state.username + ' · ' + state.role;
  document.getElementById('submitWrBtn').textContent = editing ? 'Guardar cambios en el borrador' : 'Enviar prueba';

  ['primario', 'secundario'].forEach(function (section) {
    var checkboxIds = { primario: 'wrSectionPrimario', secundario: 'wrSectionSecundario' };
    var bodyIds = { primario: 'wrBodyPrimario', secundario: 'wrBodySecundario' };
    var previewIds = { primario: 'wrPreviewPrimario', secundario: 'wrPreviewSecundario' };
    var checked = state.wr[section + '_realizado'] !== false;
    document.getElementById(checkboxIds[section]).checked = checked;
    document.getElementById(bodyIds[section]).hidden = !checked;
    document.getElementById(previewIds[section]).hidden = !checked;
  });
}

/** Los identificadores de fase de TTR (H1H2-X1X2) y de resistencia de devanados (H1-H2) difieren; se mapean explícitamente. */
var TTR_TO_WR_PHASE_MAP = { 'H1H2-X1X2': 'H1-H2', 'H2H3-X2X3': 'H2-H3', 'H3H1-X3X1': 'H3-H1' };

function defaultWrPhases_() {
  var p = {};
  getPhaseKeys().forEach(function (k) { p[TTR_TO_WR_PHASE_MAP[k] || k] = { resistanceOhm: 0, repetida: false, nota: '', valorAnterior: null }; });
  return p;
}

/** El secundario usa sus propias claves (X1-X2/X2-X3/X3-X1) — nunca las del
 *  primario — y respeta monofásico/trifásico igual que el primario, pero sin
 *  concepto de TAP: normalmente no tiene cambiador de tomas. */
function getSecondaryPhaseKeys_() {
  var t = state.currentTransformer;
  if (t && t.phase_type === 'MONOFASICO') return ['X1-X2'];
  return ['X1-X2', 'X2-X3', 'X3-X1'];
}

function defaultWrSecondary_() {
  var phases = {};
  getSecondaryPhaseKeys_().forEach(function (k) { phases[k] = { resistanceOhm: 0, repetida: false, nota: '', valorAnterior: null }; });
  return { windingTemperatureC: 25, phases: phases };
}

/** 2026-10-01, a pedido explícito del cliente en vivo: algunos
 *  micro-ohmetros miden/muestran en mΩ o µΩ (resistencias de devanado bajas,
 *  típico en BT) — antes el campo solo aceptaba Ω, obligando al técnico a
 *  convertir a mano. El dato CANÓNICO guardado y enviado al backend sigue
 *  siendo siempre Ω (`resistanceOhm`, sin tocar `calculateWindingResistance_`
 *  ni el informe) — el selector solo cambia qué unidad ve/digita el técnico;
 *  la conversión pasa en `updateWrPhase_`/`updateWrSecondaryPhase_` (al
 *  guardar) y en los renders (al mostrar). El desbalance % es relativo entre
 *  fases, así que es matemáticamente indiferente a la unidad — ninguna
 *  fórmula de veredicto cambia. */
var WR_RESISTANCE_UNIT_FACTORS_ = { ohm: 1, milliohm: 0.001, microohm: 0.000001 };
var WR_RESISTANCE_UNIT_LABELS_ = { ohm: 'Ω', milliohm: 'mΩ', microohm: 'µΩ' };
/** Solo PRESENTACIÓN del valor ya convertido (Ω → unidad elegida): 12 cifras
 *  significativas, que elimina el ruido de coma flotante (p. ej.
 *  0.512 / 1e-6 = 512000.00000000006 → "512000") sin perder ninguna cifra real
 *  de una lectura de instrumento. No cambia el valor guardado (siempre Ω). */
function formatWrDisplayValue_(ohm, factor) {
  var v = ohm / factor;
  return isFinite(v) ? String(parseFloat(v.toPrecision(12))) : String(v);
}
/** `side` = 'Primary' | 'Secondary' — primario y secundario llevan su propia unidad. */
function wrResistanceUnit_(side) {
  var u = state.wr['resistanceUnit' + side];
  return WR_RESISTANCE_UNIT_FACTORS_[u] ? u : 'ohm';
}
function wrResistanceUnitFactor_(side) {
  return WR_RESISTANCE_UNIT_FACTORS_[wrResistanceUnit_(side)];
}
function updateWrResistanceUnit_(side, unit) {
  state.wr['resistanceUnit' + side] = WR_RESISTANCE_UNIT_FACTORS_[unit] ? unit : 'ohm';
  if (side === 'Primary') renderWrPhaseEntries(); else renderWrSecondaryPhaseEntries();
  refreshWindingLight_(); // guarda el borrador con la unidad elegida
}

/** DEVANADOS — «completo» (brief v6.2): la resistencia de TODAS las fases de ese devanado es un número > 0. AT: H1-H2, H2-H3 y H3-H1 (una sola fase en monofásico);
 *  BT: X1-X2, X2-X3 y X3-X1 (una en monofásico). La temperatura del devanado trae 25 °C por defecto y no cuenta. «Vacío» = todas en 0, sin «repetí» ni nota.
 *  Un valor 0 distorsiona el promedio (y con TODAS en 0 el servidor daba «APROBADO» con 0 Ω: división 0/0). */
function wrPhasesComplete_(phases, expectedKeys) {
  return !!phases && expectedKeys.every(function (k) {
    var r = phases[k];
    return r && typeof r.resistanceOhm === 'number' && isFinite(r.resistanceOhm) && r.resistanceOhm > 0;
  });
}
function wrPhasesEmpty_(phases) {
  return Object.keys(phases || {}).every(function (k) { var r = phases[k]; return !r || (!r.resistanceOhm && !r.repetida && !r.nota); });
}
function wrPrimaryKeys_() { return Object.keys(defaultWrPhases_()); }
/** 'complete' | 'partial' | 'empty' del TAP de AT `p`. */
function wrTapState_(p) {
  var tap = state.wr.readings[p];
  if (!tap) return 'empty';
  if (wrPhasesComplete_(tap.phases, wrPrimaryKeys_())) return 'complete';
  return wrPhasesEmpty_(tap.phases) ? 'empty' : 'partial';
}
function wrSecondaryState_() {
  var sec = state.wr.secondary;
  if (!sec) return 'empty';
  if (wrPhasesComplete_(sec.phases, getSecondaryPhaseKeys_())) return 'complete';
  return wrPhasesEmpty_(sec.phases) ? 'empty' : 'partial';
}
/** Quita los TAP en 0 heredados de borradores viejos (no son datos); siempre queda al menos un TAP en blanco para poder trabajar. */
function pruneEmptyWrTaps_() {
  Object.keys(state.wr.readings).forEach(function (p) {
    if (wrTapState_(Number(p)) === 'empty') delete state.wr.readings[p];
  });
  var left = Object.keys(state.wr.readings).map(Number).sort(function (a, b) { return a - b; });
  if (!left.length) {
    var first = suggestedStartingTap_() || 1;
    state.wr.readings[first] = { windingTemperatureC: 25, phases: defaultWrPhases_() };
    left = [first];
  }
  if (!state.wr.readings[state.wr.currentTap]) state.wr.currentTap = left[0];
}
/** Texto de lo que impide enviar (null = todo en orden). */
function windingSubmitProblem_() {
  var nFases = wrPrimaryKeys_().length;
  var que = nFases > 1 ? 'la resistencia de las ' + nFases + ' fases (mayor que 0)' : 'la resistencia (mayor que 0)';
  if (state.wr.primario_realizado !== false) {
    var taps = Object.keys(state.wr.readings).map(Number).sort(function (a, b) { return a - b; });
    var bad = taps.filter(function (p) { return wrTapState_(p) !== 'complete'; });
    if (bad.length) {
      return (bad.length === 1 ? 'El TAP ' + bad[0] + ' de AT está ' : 'Los TAP ' + bad.join(', ') + ' de AT están ') +
        (bad.every(function (p) { return wrTapState_(p) === 'empty'; }) ? 'vacío' + (bad.length === 1 ? '' : 's') : 'incompleto' + (bad.length === 1 ? '' : 's')) +
        ': falta ' + que + '. Complételo, quítelo con «Quitar TAP actual», o desmarque «Primario» si no lo probó; un TAP sin datos no se envía.';
    }
  }
  if (state.wr.secundario_realizado !== false && wrSecondaryState_() !== 'complete') {
    return 'El secundario (BT) está ' + (wrSecondaryState_() === 'empty' ? 'vacío' : 'incompleto') + ': falta ' + (getSecondaryPhaseKeys_().length > 1 ? 'la resistencia de las ' + getSecondaryPhaseKeys_().length + ' fases (mayor que 0)' : 'la resistencia (mayor que 0)') +
      '. Complételo o desmarque «Secundario» si no lo probó.';
  }
  return null;
}

/** Punto 4 (2026-09-13): primario y secundario ahora son cada uno opcional
 *  — el técnico marca solo lo que probó en esta visita. Ambos empiezan
 *  marcados por defecto (comportamiento histórico: siempre se pedían los
 *  dos), el técnico desmarca el que no aplique. */
function resetWindingStateFromTransformer() {
  var firstTap = suggestedStartingTap_() || 1;
  state.wr.resistanceUnitPrimary = 'ohm';
  state.wr.resistanceUnitSecondary = 'ohm';
  var draft = loadDraft_('mya_draft_wr_' + state.currentTransformerId);
  if (draft && draft.readings && Object.keys(draft.readings).length) {
    state.wr.readings = draft.readings;
    state.wr.currentTap = Object.keys(draft.readings).map(Number).sort(function (a, b) { return a - b; })[0];
    pruneEmptyWrTaps_();
    state.wr.secondary = draft.secondary || defaultWrSecondary_();
    state.wr.primario_realizado = draft.primario_realizado !== false;
    state.wr.secundario_realizado = draft.secundario_realizado !== false;
    // Unidades guardadas con el borrador; un borrador antiguo (sin esos
    // campos) o con un valor no reconocido cae en Ω, igual que antes.
    state.wr.resistanceUnitPrimary = WR_RESISTANCE_UNIT_FACTORS_[draft.resistanceUnitPrimary] ? draft.resistanceUnitPrimary : 'ohm';
    state.wr.resistanceUnitSecondary = WR_RESISTANCE_UNIT_FACTORS_[draft.resistanceUnitSecondary] ? draft.resistanceUnitSecondary : 'ohm';
    // Más de 1 TAP ya digitado en el borrador local = se venía trabajando en
    // modo "todas las posiciones" — se respeta para no esconder TAPs ya
    // hechos detrás del modo "solo la posición actual".
    state.wr.scope = Object.keys(draft.readings).length > 1 ? 'all' : 'current';
    syncWrScopeUI_();
    return;
  }
  state.wr.currentTap = firstTap;
  state.wr.readings = {};
  state.wr.readings[firstTap] = { windingTemperatureC: 25, phases: defaultWrPhases_() };
  state.wr.secondary = defaultWrSecondary_();
  state.wr.primario_realizado = true;
  state.wr.secundario_realizado = true;
  // 2026-10-01, a pedido explícito del cliente en vivo: por defecto se
  // asume que la visita es solo a la posición actual del conmutador (lo más
  // común en campo) — se oculta "+ Agregar TAP"/"Quitar TAP actual" para no
  // sugerir que faltan más TAPs por medir. El técnico cambia a "Todas las
  // posiciones" si de verdad va a hacer un levantamiento completo.
  state.wr.scope = 'current';
  syncWrScopeUI_();
}

/** Muestra/oculta "+ Agregar TAP"/"Quitar TAP actual" según el alcance
 *  declarado — ver resetWindingStateFromTransformer. */
function syncWrScopeUI_() {
  var select = document.getElementById('wrScopeSelect');
  if (select) select.value = state.wr.scope || 'current';
  var actionsRow = document.getElementById('wrTapActionsRow');
  if (actionsRow) actionsRow.style.display = (state.wr.scope === 'all') ? '' : 'none';
  var unitSelectP = document.getElementById('wrResistanceUnitSelectPrimary');
  if (unitSelectP) unitSelectP.value = wrResistanceUnit_('Primary');
  var unitSelectS = document.getElementById('wrResistanceUnitSelectSecondary');
  if (unitSelectS) unitSelectS.value = wrResistanceUnit_('Secondary');
}

/** Cambio manual de alcance desde el selector del formulario. Pasar a
 *  "current" cuando ya hay más de 1 TAP digitado exige confirmación — nunca
 *  descarta datos ya escritos sin que el técnico lo pida explícitamente. */
function updateWrScope_(value) {
  if (value === 'current') {
    var keys = Object.keys(state.wr.readings).map(Number);
    if (keys.length > 1) {
      var keep = suggestedStartingTap_() || keys[0];
      // Confirmación dentro de la página (el confirm() nativo está bloqueado en navegadores integrados). Hasta que se responda no se cambia nada.
      appConfirm_('Ya hay datos digitados en ' + keys.length + ' TAPs. ¿Dejar solo el TAP ' + keep + ' (posición actual) y descartar los demás de este formulario?', 'Dejar solo ese TAP').then(function (ok) {
        if (!ok) { syncWrScopeUI_(); return; } // revierte el <select> a "all", que es lo que sigue siendo cierto
        var keptReadings = state.wr.readings[keep];
        state.wr.readings = {};
        state.wr.readings[keep] = keptReadings;
        state.wr.currentTap = keep;
        renderWrTapChips();
        renderWrPhaseEntries();
        state.wr.scope = value;
        syncWrScopeUI_();
        refreshWindingLight_();
      });
      return;
    }
  }
  state.wr.scope = value;
  syncWrScopeUI_();
  refreshWindingLight_();
}

/** Marca/desmarca la sección Primario o Secundario — mismo patrón que
 *  toggleOilSection_ para las 3 secciones de Aceite. No borra los datos ya
 *  digitados, solo oculta la sección y evita que se envíe. */
function toggleWrSection_(section) {
  var checkboxIds = { primario: 'wrSectionPrimario', secundario: 'wrSectionSecundario' };
  var bodyIds = { primario: 'wrBodyPrimario', secundario: 'wrBodySecundario' };
  var previewIds = { primario: 'wrPreviewPrimario', secundario: 'wrPreviewSecundario' };
  var checked = document.getElementById(checkboxIds[section]).checked;
  document.getElementById(bodyIds[section]).hidden = !checked;
  document.getElementById(previewIds[section]).hidden = !checked;
  state.wr[section + '_realizado'] = checked;
  // H-008: el aviso de «falta el secundario/primario» ya no aplica al cambiar las casillas: se limpia hasta el próximo envío.
  setStatus_(document.getElementById('wrSubmitStatus'), '');
  refreshWinding();
}

function renderWrTapChips() {
  var row = document.getElementById('wrTapChipRow');
  if (!row) return;
  var taps = Object.keys(state.wr.readings).map(Number).sort(function (a, b) { return a - b; });
  row.innerHTML = taps.map(function (p) {
    var st = wrTapState_(p);
    var cls = 'tap-chip' + (st === 'complete' ? ' filled' : (st === 'partial' ? ' partial' : '')) + (p === state.wr.currentTap ? ' current' : '');
    return '<div class="' + cls + '" onclick="selectWrTap(' + p + ')">TAP ' + p + '</div>';
  }).join('');
  document.getElementById('wrTapCountLabel').textContent = taps.length;
  document.getElementById('removeWrTapBtn').disabled = taps.length <= 1;
}

function selectWrTap(p) {
  state.wr.currentTap = p;
  if (!state.wr.readings[p]) {
    state.wr.readings[p] = { windingTemperatureC: 25, phases: defaultWrPhases_() };
  }
  renderWrTapChips();
  renderWrPhaseEntries();
  refreshWinding();
}

function renderWrPhaseEntries() {
  var wrap = document.getElementById('wrPhaseEntries');
  if (!wrap) return;
  var tap = state.wr.readings[state.wr.currentTap];
  document.getElementById('wrTemp').value = tap.windingTemperatureC;
  document.getElementById('wrTempTapLabel').textContent = state.wr.currentTap;
  document.getElementById('wrPreviewTapLabel').textContent = state.wr.currentTap;
  var unitFactor = wrResistanceUnitFactor_('Primary');
  var unitLabel = WR_RESISTANCE_UNIT_LABELS_[wrResistanceUnit_('Primary')];
  wrap.innerHTML = Object.keys(tap.phases).map(function (k) {
    var r = tap.phases[k];
    return '<div class="phase-entry">' +
      '<div class="ph-name">' + phaseDisplayLabel_(k) + '</div>' +
      '<div class="field"><label>Resistencia (' + unitLabel + ')</label><input class="mono" type="text" inputmode="decimal" pattern="[0-9]*[.,]?[0-9]*" value="' + formatWrDisplayValue_(r.resistanceOhm, unitFactor) + '" oninput="updateWrPhase(\'' + k + '\',this.value)"></div>' +
      renderRepeatToggle_('toggleWrRepeat_', 'updateWrNote_', k, r) +
      '</div>';
  }).join('');
}

function updateWrPhase(key, value) {
  var v = parseDecimal_(value); if (isNaN(v)) v = 0;
  var phases = state.wr.readings[state.wr.currentTap].phases;
  if (!phases[key]) phases[key] = { resistanceOhm: 0, repetida: false, nota: '', valorAnterior: null };
  phases[key].resistanceOhm = v * wrResistanceUnitFactor_('Primary');
  renderWrTapChips();
  refreshWindingLight_();
}

function toggleWrRepeat_(phaseKey, checked) {
  var r = state.wr.readings[state.wr.currentTap].phases[phaseKey];
  if (checked) {
    r.valorAnterior = { resistanceOhm: r.resistanceOhm };
    r.repetida = true;
  } else {
    r.repetida = false;
    r.valorAnterior = null;
    r.nota = '';
  }
  renderWrPhaseEntries();
  refreshWinding();
}

function updateWrNote_(phaseKey, value) {
  state.wr.readings[state.wr.currentTap].phases[phaseKey].nota = value;
  renderWrTapChips();
  refreshWindingLight_();
}

function updateWrTemp(value) {
  var v = parseDecimal_(value); if (isNaN(v)) v = 0;
  state.wr.readings[state.wr.currentTap].windingTemperatureC = v;
  refreshWindingLight_();
}

function renderWrSecondaryPhaseEntries() {
  var wrap = document.getElementById('wrSecondaryPhaseEntries');
  if (!wrap) return;
  document.getElementById('wrSecondaryTemp').value = state.wr.secondary.windingTemperatureC;
  var unitFactor2 = wrResistanceUnitFactor_('Secondary');
  var unitLabel2 = WR_RESISTANCE_UNIT_LABELS_[wrResistanceUnit_('Secondary')];
  wrap.innerHTML = Object.keys(state.wr.secondary.phases).map(function (k) {
    var r = state.wr.secondary.phases[k];
    return '<div class="phase-entry">' +
      '<div class="ph-name">' + phaseDisplayLabel_(k) + '</div>' +
      '<div class="field"><label>Resistencia (' + unitLabel2 + ')</label><input class="mono" type="text" inputmode="decimal" pattern="[0-9]*[.,]?[0-9]*" value="' + formatWrDisplayValue_(r.resistanceOhm, unitFactor2) + '" oninput="updateWrSecondaryPhase_(\'' + k + '\',this.value)"></div>' +
      renderRepeatToggle_('toggleWrSecondaryRepeat_', 'updateWrSecondaryNote_', k, r) +
      '</div>';
  }).join('');
}

function updateWrSecondaryPhase_(key, value) {
  var v = parseDecimal_(value); if (isNaN(v)) v = 0;
  var phases = state.wr.secondary.phases;
  if (!phases[key]) phases[key] = { resistanceOhm: 0, repetida: false, nota: '', valorAnterior: null };
  phases[key].resistanceOhm = v * wrResistanceUnitFactor_('Secondary');
  refreshWindingLight_();
}

function toggleWrSecondaryRepeat_(phaseKey, checked) {
  var r = state.wr.secondary.phases[phaseKey];
  if (checked) {
    r.valorAnterior = { resistanceOhm: r.resistanceOhm };
    r.repetida = true;
  } else {
    r.repetida = false;
    r.valorAnterior = null;
    r.nota = '';
  }
  renderWrSecondaryPhaseEntries();
  refreshWinding();
}

function updateWrSecondaryNote_(phaseKey, value) {
  state.wr.secondary.phases[phaseKey].nota = value;
  refreshWindingLight_();
}

function updateWrSecondaryTemp(value) {
  var v = parseDecimal_(value); if (isNaN(v)) v = 0;
  state.wr.secondary.windingTemperatureC = v;
  refreshWindingLight_();
}

function addWrTap() {
  var existing = Object.keys(state.wr.readings).map(Number);
  var configured = tapPositions();
  var gaps = configured.filter(function (p) { return existing.indexOf(p) === -1; });
  var nextPos = gaps.length ? Math.min.apply(null, gaps) : (existing.length ? Math.max.apply(null, existing) + 1 : 1);
  state.wr.readings[nextPos] = { windingTemperatureC: state.wr.readings[state.wr.currentTap].windingTemperatureC, phases: defaultWrPhases_() };
  selectWrTap(nextPos);
}

function removeWrTap() {
  var keys = Object.keys(state.wr.readings).map(Number);
  if (keys.length <= 1) return;
  delete state.wr.readings[state.wr.currentTap];
  var remaining = Object.keys(state.wr.readings).map(Number).sort(function (a, b) { return a - b; });
  selectWrTap(remaining[0]);
}

/** Desbalance entre fases — misma fórmula para el primario (por TAP) y el
 *  secundario (una sola medición): reusada en vez de duplicada. */
/** 2026-10-01: espejo exacto de computePhaseUnbalance_ en Código.gs (cascada
 *  de 3 niveles: ≤2% APROBADO, 2-5% OBSERVADO, >5% RECHAZADO — ver
 *  UNBALANCE_OBSERVE_THRESHOLD/UNBALANCE_THRESHOLD) — esta es solo la vista
 *  previa LOCAL, el veredicto real/oficial sigue siendo el que calcula el
 *  servidor al enviar la prueba. */
function computePhaseUnbalancePreview_(phases) {
  var keys = Object.keys(phases);
  var values = keys.map(function (k) { return phases[k].resistanceOhm; });
  var avg = values.reduce(function (a, b) { return a + b; }, 0) / values.length;
  var rows = keys.map(function (k) {
    var dev = avg !== 0 ? ((phases[k].resistanceOhm - avg) / avg) * 100 : 0;
    var absDev = Math.abs(dev);
    var absDevCmp = cmpPercent_(absDev); // H-007: comparar sin el ruido de coma flotante (2,00 % exacto = APROBADO; 5,00 % exacto = OBSERVADO)
    var status = absDevCmp > UNBALANCE_THRESHOLD ? 'RECHAZADO' : (absDevCmp > UNBALANCE_OBSERVE_THRESHOLD ? 'OBSERVADO' : 'APROBADO');
    return { key: k, value: phases[k].resistanceOhm, deviation: dev, status: status };
  });
  var maxUnbalance = rows.length > 1 ? Math.max.apply(null, rows.map(function (r) { return Math.abs(r.deviation); })) : 0;
  var verdict = rows.some(function (r) { return r.status === 'RECHAZADO'; }) ? 'RECHAZADO'
    : rows.some(function (r) { return r.status === 'OBSERVADO'; }) ? 'OBSERVADO' : 'APROBADO';
  // H-023 (mismo defecto que H-018): con alguna fase sin resistencia (> 0) no hay desbalance que calificar; antes salía «APROBADO» en 0 Ω.
  var pending = values.some(function (v) { return !(v > 0); });
  return { rows: rows, average: avg, maxUnbalance: maxUnbalance, verdict: verdict, pending: pending };
}

function computeWindingPreview(p) {
  return computePhaseUnbalancePreview_(state.wr.readings[p].phases);
}

function computeWindingSecondaryPreview() {
  return computePhaseUnbalancePreview_(state.wr.secondary.phases);
}

/** 2026-10-01: clases compartidas entre primario/secundario para el 3er
 *  nivel OBSERVADO — evita duplicar el mismo ternario 2 veces. */
function unbalanceRowCls_(status) {
  return status === 'APROBADO' ? 'ok' : (status === 'OBSERVADO' ? 'warn' : 'bad');
}
function unbalanceBannerCls_(verdict) {
  return verdict === 'APROBADO' ? 'success' : (verdict === 'OBSERVADO' ? 'warning' : 'danger');
}

function renderWindingPreview() {
  var result = computeWindingPreview(state.wr.currentTap);
  document.getElementById('wrPreviewRows').innerHTML = result.rows.map(function (r) {
    return '<div class="preview-row"><span class="phase-name">' + phaseDisplayLabel_(r.key) + '</span>' +
      '<span class="num">' + r.value.toFixed(4) + ' &Omega; &middot; prom. ' + result.average.toFixed(4) + ' &Omega;</span>' +
      '<span class="err ' + unbalanceRowCls_(r.status) + '">' + (r.deviation >= 0 ? '+' : '') + r.deviation.toFixed(2) + ' %</span></div>';
  }).join('');
  var banner = document.getElementById('wrVerdictBanner');
  if (result.pending) {
    banner.className = 'verdict-banner';
    banner.innerHTML = 'Veredicto TAP ' + state.wr.currentTap + ': — <span class="tol">digite la resistencia de todas las fases</span>';
    return;
  }
  banner.className = 'verdict-banner ' + unbalanceBannerCls_(result.verdict);
  banner.innerHTML = 'Veredicto TAP ' + state.wr.currentTap + ': ' + result.verdict +
    '<span class="tol">desbalance máx. ' + result.maxUnbalance.toFixed(2) + ' % &middot; ≤2% aprobado · 2-5% observado · >5% rechazado</span>';
}

function renderWindingSecondaryPreview() {
  var result = computeWindingSecondaryPreview();
  var rowsEl = document.getElementById('wrSecondaryPreviewRows');
  if (!rowsEl) return;
  rowsEl.innerHTML = result.rows.map(function (r) {
    return '<div class="preview-row"><span class="phase-name">' + phaseDisplayLabel_(r.key) + '</span>' +
      '<span class="num">' + r.value.toFixed(4) + ' &Omega; &middot; prom. ' + result.average.toFixed(4) + ' &Omega;</span>' +
      '<span class="err ' + unbalanceRowCls_(r.status) + '">' + (r.deviation >= 0 ? '+' : '') + r.deviation.toFixed(2) + ' %</span></div>';
  }).join('');
  var banner = document.getElementById('wrSecondaryVerdictBanner');
  if (result.pending) {
    banner.className = 'verdict-banner';
    banner.innerHTML = 'Veredicto secundario: — <span class="tol">digite la resistencia de todas las fases</span>';
    return;
  }
  banner.className = 'verdict-banner ' + unbalanceBannerCls_(result.verdict);
  banner.innerHTML = 'Veredicto secundario: ' + result.verdict +
    '<span class="tol">desbalance máx. ' + result.maxUnbalance.toFixed(2) + ' % &middot; ≤2% aprobado · 2-5% observado · >5% rechazado</span>';
}

/** Punto 4 (2026-09-13): `measurements`/`secondary` solo se incluyen si su
 *  sección está marcada — un `[]`/`null` explícito, no un objeto en ceros,
 *  para que calculateWindingResistance_ en el backend sepa que de verdad
 *  no se probó, no que se probó y dio cero. */
function buildWindingRequestBody() {
  var taps = Object.keys(state.wr.readings).map(Number).sort(function (a, b) { return a - b; });
  return {
    transformer_id: state.currentTransformerId,
    instrument_used: document.getElementById('wrInstrument').value,
    operador_nombre: getOperatorName_(),
    temperatura_ambiente: document.getElementById('wrTempAmbiente').value,
    humedad_relativa: document.getElementById('wrHumedad').value,
    readings: {
      measurements: state.wr.primario_realizado !== false ? taps.map(function (p) {
        var tap = state.wr.readings[p];
        return { tapPosition: p, windingTemperatureC: tap.windingTemperatureC, phases: tap.phases };
      }) : [],
      secondary: state.wr.secundario_realizado !== false
        ? { windingTemperatureC: state.wr.secondary.windingTemperatureC, phases: state.wr.secondary.phases }
        : null
    }
  };
}

function refreshWinding() {
  renderWrTapChips();
  renderWrPhaseEntries();
  renderWrSecondaryPhaseEntries();
  refreshWindingLight_();
}

/** Bug real reportado por el usuario (2026-09-26, cliente probando desde
 *  celular): cada tecla escrita en un campo de valor llamaba a
 *  `refreshWinding()`, que reconstruye TODO el HTML de las filas
 *  (`renderWrPhaseEntries`/`renderWrSecondaryPhaseEntries`/
 *  `renderWrTapChips`) — eso reemplaza el `<input>` con foco por un
 *  nodo NUEVO, así que el teclado del celular se cerraba después de
 *  CADA carácter. Los manejadores de texto (`updateWrPhase`/
 *  `updateWrTemp`/`updateWrNote_`/etc.) ya no llaman a `refreshWinding()`
 *  completo — solo a esta versión liviana (actualiza la vista previa y
 *  guarda el borrador, nunca reconstruye los `<input>` ya en pantalla).
 *  `refreshWinding()` completo se reserva para cambios ESTRUCTURALES
 *  (cambiar de TAP, activar/desactivar Primario o Secundario) donde SÍ
 *  hace falta reconstruir. Mismo patrón que TTR (`refreshTtr()`), que
 *  nunca tuvo este bug porque ya separaba las 2 cosas. */
function refreshWindingLight_() {
  renderWindingPreview();
  renderWindingSecondaryPreview();
  saveDraft_('mya_draft_wr_' + state.currentTransformerId, {
    readings: state.wr.readings,
    secondary: state.wr.secondary,
    primario_realizado: state.wr.primario_realizado,
    secundario_realizado: state.wr.secundario_realizado,
    // Unidad de captura de cada lado (los valores van siempre en Ω).
    resistanceUnitPrimary: state.wr.resistanceUnitPrimary,
    resistanceUnitSecondary: state.wr.resistanceUnitSecondary
  });
}

function submitWinding() {
  var btn = document.getElementById('submitWrBtn');
  var status = document.getElementById('wrSubmitStatus');
  var editingId = state.editingDraftTestId && state.editingTestType === 'RESISTENCIA_DEVANADOS' ? state.editingDraftTestId : null;

  if (state.wr.primario_realizado === false && state.wr.secundario_realizado === false) {
    setStatus_(status, 'Marca al menos Primario o Secundario antes de enviar', false, true);
    return;
  }

  // Nada de TAP/secundario a medias o en 0: un 0 distorsiona el promedio y las desviaciones (y todo en 0 salía «APROBADO» con 0 Ω).
  var problem = windingSubmitProblem_();
  if (problem) {
    setStatus_(status, problem, false, true);
    return;
  }

  btn.disabled = true;
  setStatus_(status, editingId ? 'Guardando cambios…' : 'Enviando…', false);

  readFileAsBase64_(document.getElementById('wrEvidence'))
    .then(function (evidence) {
      var body = buildWindingRequestBody();
      warnIfInstrumentExpired_(body.instrument_used);
      if (evidence) { body.file_base64 = evidence.base64; body.file_mime_type = evidence.mimeType; }
      if (editingId) { body.id = editingId; return callApi('updateTestDraft', 'POST', body); }
      return callApi('submitWindingResistanceTest', 'POST', body);
    })
    .then(function (data) {
      setStatus_(status, (editingId ? 'Borrador actualizado · veredicto preliminar: ' : 'Guardada como borrador · veredicto preliminar: ') + data.calculated_results.overallVerdict + ' · pendiente de certificación', true);
      clearDraft_('mya_draft_wr_' + state.currentTransformerId);
      if (editingId) { finishEditingForm_('RESISTENCIA_DEVANADOS'); showToast_('Borrador actualizado', 'success'); } else { adoptCreatedDraft_('RESISTENCIA_DEVANADOS', data, renderWindingFormContext, status); }
      return callApi('listTests', 'GET', { transformer_id: state.currentTransformerId });
    })
    .then(function (tests) {
      state.currentTests = tests || [];
      saveDraft_('mya_cache_tests_' + state.currentTransformerId, state.currentTests);
      renderDetail();
      if (editingId) showView('detail');
    })
    .catch(function (err) {
      // Las lecturas quedan intactas en state.wr.readings y en el borrador local: el técnico puede reintentar sin volver a digitar.
      if (!err || (err.status !== 402 && err.status !== 403)) setStatus_(status, formatNetworkAwareError_(err || {}), false, true);
    })
    .then(function () { btn.disabled = false; });
}

// ---------------------------------------------------------------
// Formulario de Aceite Dieléctrico
// ---------------------------------------------------------------

function renderOilFormContext() {
  var t = state.currentTransformer;
  var editing = state.editingDraftTestId && state.editingTestType === 'ACEITE_DIELECTRICO';
  document.getElementById('oilFormSubtitle').innerHTML = escapeHtml_(t.serial_number + ' · marca solo las secciones que apliquen a esta visita') +
    (editing ? ' · <strong>Editando borrador existente</strong> · <a href="#" onclick="event.preventDefault(); cancelEditDraft_();">Cancelar edición</a>' : '');
  document.getElementById('oilTenantChip').textContent = state.username + ' · ' + state.role;
  document.getElementById('submitOilBtn').textContent = editing ? 'Guardar cambios en el borrador' : 'Enviar prueba de aceite';
}

/** Genera los campos repetitivos de DGA (9 gases) y PCB (7 Aroclores) una sola vez —
 *  se llama en DOMContentLoaded, no en cada apertura del formulario. */
function buildOilDgaGrid_() {
  var grid = document.getElementById('oilDgaGrid');
  if (!grid || grid.childElementCount) return;
  grid.innerHTML = OIL_DGA_GASES.map(function (g) {
    return '<div class="field"><label>' + g.label + ' (ppm)</label>' +
      '<input class="mono" id="oilDga_' + g.key + '" type="text" inputmode="decimal" pattern="[0-9]*[.,]?[0-9]*" oninput="refreshOil()"></div>';
  }).join('');
}
function buildOilPcbGrid_() {
  var grid = document.getElementById('oilPcbGrid');
  if (!grid || grid.childElementCount) return;
  grid.innerHTML = OIL_PCB_AROCLORES.map(function (key) {
    return '<div class="field"><label>Aroclor ' + key.split('_')[1] + ' (ppm)</label>' +
      '<input class="mono" id="oilPcb_' + key + '" type="text" inputmode="decimal" pattern="[0-9]*[.,]?[0-9]*" oninput="refreshOil()"></div>';
  }).join('');
}

function emptyOilState_() {
  return {
    sampleBy: '', sampleDate: '',
    temperatura_aceite_c: null, humedad_relativa_pct: null, temperatura_laboratorio_c: null,
    fisicoquimico_realizado: false, dga_realizado: false, pcb_realizado: false,
    agua_ppm: null, rigidez_dielectrica_kv: null, tension_interfacial_dinas_cm: null,
    numero_acido_mg_koh_g: null, densidad_relativa: null, color_astm: '', examen_visual: '',
    rigidez_metodo: '',
    pcb_metodo: '', pcb_incert_valor: null, pcb_incert_unidad: '', pcb_menor_que: false, pcb_limite: null,
    dga: {}, pcb: {}
  };
}

/** Métodos de PCB de la lista (texto exacto que se guarda y se imprime; sin años ni ediciones). «Otro» = texto libre. */
var OIL_PCB_METODOS_ = ['ASTM D4059', 'EPA 8082A', 'IEC 61619', 'EN 12766-1', 'ASTM D6160'];

/** El valor guardado manda: si coincide EXACTO con la lista se elige esa opción; si hay otro texto (p. ej. un borrador anterior) queda en «Otro» con ese texto. */
function syncPcbMetodoUI_(value) {
  var sel = document.getElementById('oilPcbMetodoSel'), input = document.getElementById('oilPcbMetodo');
  var v = String(value || '');
  if (OIL_PCB_METODOS_.indexOf(v) !== -1) { sel.value = v; input.hidden = true; }
  else if (v) { sel.value = '__otro'; input.hidden = false; }
  else { sel.value = ''; input.hidden = true; }
  input.value = v;
}

/** Cambio en la lista: una opción de la lista rellena el método tal cual; «Otro» abre el campo de texto (vacío si venía de la lista). */
function onPcbMetodoSelect_() {
  var sel = document.getElementById('oilPcbMetodoSel'), input = document.getElementById('oilPcbMetodo');
  if (sel.value === '__otro') {
    if (OIL_PCB_METODOS_.indexOf(input.value) !== -1) input.value = '';
    input.hidden = false;
    input.focus();
  } else {
    input.value = sel.value;
    input.hidden = true;
  }
  refreshOil();
}

/** Pone en pantalla los datos nuevos del aceite (método de rigidez y datos del método/incertidumbre de PCB). */
function applyOilMethodFieldsToForm_() {
  document.getElementById('oilRigidezMetodo').value = state.oil.rigidez_metodo || '';
  syncPcbMetodoUI_(state.oil.pcb_metodo);
  document.getElementById('oilPcbIncertValor').value = state.oil.pcb_incert_valor != null ? state.oil.pcb_incert_valor : '';
  document.getElementById('oilPcbIncertUnidad').value = state.oil.pcb_incert_unidad || '';
  document.getElementById('oilPcbMenorQue').value = state.oil.pcb_menor_que ? 'si' : 'no';
  document.getElementById('oilPcbLimite').value = state.oil.pcb_limite != null ? state.oil.pcb_limite : '';
  document.getElementById('oilPcbLimiteField').hidden = !state.oil.pcb_menor_que;
  document.getElementById('oilPcbGrid').hidden = !!state.oil.pcb_menor_que;
}

/** ¿Ya hay algún valor de Aroclor escrito en pantalla? */
function hasPcbAroclorValues_() {
  return OIL_PCB_AROCLORES.some(function (key) { var el = document.getElementById('oilPcb_' + key); return el && String(el.value).trim() !== ''; });
}

/** «Cuantificado» ↔ «No cuantificado (< límite)». Con «No cuantificado» se ocultan los 7 Aroclores; si ya había valores se avisa ANTES y no se borra nada
 *  (quedan en pantalla por si vuelve a «Cuantificado»; mientras tanto no se envían). */
function onPcbResultadoChange_() {
  var sel = document.getElementById('oilPcbMenorQue');
  if (sel.value === 'si' && hasPcbAroclorValues_()) {
    sel.value = 'no'; // se queda como estaba hasta que confirme
    appConfirm_('Ya escribió valores de Aroclor. Con «No cuantificado (< límite)» esos valores no se envían ni se imprimen (se conservan en pantalla por si vuelve a «Cuantificado»).\n\n¿Cambiar a «No cuantificado»?', 'Cambiar').then(function (ok) {
      if (ok) { sel.value = 'si'; refreshOil(); }
    });
    return;
  }
  refreshOil();
}

function resetOilStateFromTransformer() {
  var draft = loadDraft_('mya_draft_oil_' + state.currentTransformerId);
  state.oil = draft || emptyOilState_();
  var certificateInput = document.getElementById('oilCertificate');
  if (certificateInput) certificateInput.value = '';
  if (!state.oil.dga) state.oil.dga = {};
  if (!state.oil.pcb) state.oil.pcb = {};

  document.getElementById('oilSampleBy').value = state.oil.sampleBy || '';
  document.getElementById('oilSampleDate').value = state.oil.sampleDate || '';
  document.getElementById('oilTempAceite').value = state.oil.temperatura_aceite_c != null ? state.oil.temperatura_aceite_c : '';
  document.getElementById('oilHumedadRelativa').value = state.oil.humedad_relativa_pct != null ? state.oil.humedad_relativa_pct : '';
  document.getElementById('oilTempLaboratorio').value = state.oil.temperatura_laboratorio_c != null ? state.oil.temperatura_laboratorio_c : '';

  document.getElementById('oilSectionFisicoquimico').checked = !!state.oil.fisicoquimico_realizado;
  document.getElementById('oilBodyFisicoquimico').hidden = !state.oil.fisicoquimico_realizado;
  document.getElementById('oilAgua').value = state.oil.agua_ppm != null ? state.oil.agua_ppm : '';
  document.getElementById('oilRigidez').value = state.oil.rigidez_dielectrica_kv != null ? state.oil.rigidez_dielectrica_kv : '';
  document.getElementById('oilTension').value = state.oil.tension_interfacial_dinas_cm != null ? state.oil.tension_interfacial_dinas_cm : '';
  document.getElementById('oilAcidez').value = state.oil.numero_acido_mg_koh_g != null ? state.oil.numero_acido_mg_koh_g : '';
  document.getElementById('oilDensidad').value = state.oil.densidad_relativa != null ? state.oil.densidad_relativa : '';
  document.getElementById('oilColorAstm').value = state.oil.color_astm || '';
  document.getElementById('oilExamenVisual').value = state.oil.examen_visual || '';

  document.getElementById('oilSectionDga').checked = !!state.oil.dga_realizado;
  document.getElementById('oilBodyDga').hidden = !state.oil.dga_realizado;
  OIL_DGA_GASES.forEach(function (g) {
    var el = document.getElementById('oilDga_' + g.key);
    if (el) el.value = state.oil.dga[g.key] != null ? state.oil.dga[g.key] : '';
  });

  document.getElementById('oilSectionPcb').checked = !!state.oil.pcb_realizado;
  document.getElementById('oilBodyPcb').hidden = !state.oil.pcb_realizado;
  OIL_PCB_AROCLORES.forEach(function (key) {
    var el = document.getElementById('oilPcb_' + key);
    if (el) el.value = state.oil.pcb[key] != null ? state.oil.pcb[key] : '';
  });
  applyOilMethodFieldsToForm_();
}

function toggleOilSection_(section) {
  var checkboxIds = { fisicoquimico: 'oilSectionFisicoquimico', dga: 'oilSectionDga', pcb: 'oilSectionPcb' };
  var bodyIds = { fisicoquimico: 'oilBodyFisicoquimico', dga: 'oilBodyDga', pcb: 'oilBodyPcb' };
  var checked = document.getElementById(checkboxIds[section]).checked;
  document.getElementById(bodyIds[section]).hidden = !checked;
  state.oil[section + '_realizado'] = checked;
  setStatus_(document.getElementById('oilSubmitStatus'), ''); // H-008: mismo criterio que en Devanados
  refreshOil();
}

/** Debe replicar EXACTAMENTE calculateOilAnalysis_ en Código.gs: misma matriz de
 *  Fisicoquímico, mismo umbral de PCB, mismo criterio de "más severo gana" para
 *  combinar hasta dos veredictos (Fisicoquímico + PCB) en un solo overallVerdict.
 *  DGA nunca aporta veredicto — es solo captura de datos. */
function calculateOilPreview_(readings) {
  var sections = {};
  var overallVerdict = null;
  var overallSeverity = 0;
  function consider(verdict, severity) {
    if (severity > overallSeverity) { overallSeverity = severity; overallVerdict = verdict; }
  }

  if (readings.fisicoquimico_realizado) {
    var rigidez = readings.rigidez_dielectrica_kv, agua = readings.agua_ppm,
      acidez = readings.numero_acido_mg_koh_g, tension = readings.tension_interfacial_dinas_cm;
    var isNum = function (v) { return typeof v === 'number' && !isNaN(v); };
    var densidad = readings.densidad_relativa, examenVisual = String(readings.examen_visual == null ? '' : readings.examen_visual).trim();
    var anyFqValue = isNum(rigidez) || isNum(agua) || isNum(acidez) || isNum(tension) || isNum(densidad) || examenVisual !== '';
    if (anyFqValue) {
      // Cada umbral solo se evalúa si su parámetro fue capturado: un análisis
      // parcial (p. ej. solo rigidez + acidez) igual puede detectar un problema
      // real, y nunca bloquea el envío — refleja calculateOilAnalysis_ del backend.
      var complete = isNum(rigidez) && isNum(agua) && isNum(acidez) && isNum(tension);
      var fqVerdict, fqSeverity;
      // H-011: criterio inclusivo (igual al PDF y al backend): el valor exactamente igual al límite CUMPLE.
      if ((isNum(acidez) && acidez > OIL_ACIDEZ_MAX) || (isNum(tension) && tension < OIL_TENSION_INTERFACIAL_MIN)) { fqVerdict = 'REQUIERE REGENERACIÓN / CAMBIO'; fqSeverity = 3; }
      else if ((isNum(rigidez) && rigidez < OIL_RIGIDEZ_MIN) || (isNum(agua) && agua > OIL_HUMEDAD_MAX)) { fqVerdict = 'REQUIERE TERMOVACÍO'; fqSeverity = 2; }
      else if ((isNum(densidad) && !(densidad >= OIL_DENSIDAD_RANGO.min && densidad < OIL_DENSIDAD_RANGO.max)) || (examenVisual !== '' && !oilExamenVisualCumple_(examenVisual))) { fqVerdict = 'NO APROBADO'; fqSeverity = 2; }
      else { fqVerdict = complete ? 'APROBADO' : 'APROBADO (datos parciales)'; fqSeverity = 1; }
      sections.fisicoquimico = { verdict: fqVerdict, complete: complete };
      consider(fqVerdict, fqSeverity);
    } else {
      sections.fisicoquimico = { verdict: 'Sin datos', complete: false };
    }
  }

  if (readings.dga_realizado) {
    sections.dga = { registrado: true };
  }

  if (readings.pcb_realizado) {
    var total = 0;
    OIL_PCB_AROCLORES.forEach(function (key) {
      var v = readings[key];
      if (typeof v === 'number' && !isNaN(v)) total += v;
    });
    // Resultado «<»: sin total numérico; el límite de cuantificación debe ser > 0 y < 50 (igual que el backend).
    var menorQue = readings.pcb_menor_que === true;
    var loq = readings.pcb_limite_cuantificacion;
    var loqOk = typeof loq === 'number' && !isNaN(loq) && loq > 0 && loq < OIL_PCB_LIMITE_PPM;
    var contaminado = !menorQue && total >= OIL_PCB_LIMITE_PPM;
    var pcbVerdict = contaminado ? 'Contaminado — requiere manejo especial (Res. 222 de 2011, MinAmbiente)' : 'No contaminado';
    sections.pcb = { totalPcbPpm: menorQue ? null : total, menorQue: menorQue, limiteCuantificacion: menorQue ? loq : null, limiteInvalido: menorQue && !loqOk, verdict: pcbVerdict };
    consider(pcbVerdict, contaminado ? 3 : 1);
  }

  if (!overallVerdict && (readings.fisicoquimico_realizado || readings.dga_realizado || readings.pcb_realizado)) {
    overallVerdict = 'REGISTRADO';
  }

  return { sections: sections, overallVerdict: overallVerdict };
}

function renderOilPreview() {
  var readings = buildOilRequestBody().readings;
  var result = calculateOilPreview_(readings);
  var rows = [];

  if (state.oil.fisicoquimico_realizado) {
    var fq = result.sections.fisicoquimico;
    var fqCls = fq.verdict === 'Sin datos' ? 'pending' : (fq.verdict.indexOf('APROBADO') === 0 ? 'ok' : 'bad');
    rows.push(['Fisicoquímico', fq.verdict, fqCls]);
  }
  if (state.oil.dga_realizado) {
    rows.push(['DGA', 'Registrado (sin veredicto automático)', 'pending']);
  }
  if (state.oil.pcb_realizado) {
    var pcb = result.sections.pcb;
    var pcbTotalText = pcb.menorQue
      ? (pcb.limiteInvalido ? 'Indica un límite > 0 y < ' + OIL_PCB_LIMITE_PPM + ' mg/kg' : 'Inferior al límite de cuantificación (< ' + pcb.limiteCuantificacion + ' mg/kg)')
      : pcb.totalPcbPpm.toFixed(2) + ' ppm';
    rows.push(['PCB · Total', pcbTotalText, 'pending']);
    rows.push(['PCB · Veredicto', pcbVerdictDisplay_(pcb.verdict, pcb), pcb.verdict === 'No contaminado' ? 'ok' : 'bad']);
    document.getElementById('oilPcbTotal').textContent = pcbTotalText;
    document.getElementById('oilPcbVerdictLabel').textContent = pcbVerdictDisplay_(pcb.verdict, pcb);
  }

  document.getElementById('oilPreviewRows').innerHTML = rows.length
    ? rows.map(function (r) {
        return '<div class="preview-row"><span class="phase-name">' + r[0] + '</span><span class="num"></span>' +
          '<span class="err ' + r[2] + '">' + r[1] + '</span></div>';
      }).join('')
    : '<div class="empty-note">Activa al menos una sección para ver la vista previa.</div>';

  var banner = document.getElementById('oilVerdictBanner');
  if (!result.overallVerdict) {
    banner.className = 'verdict-banner';
    banner.innerHTML = 'Activa al menos una sección';
    return;
  }
  var bannerCls = 'verdict-banner';
  if (result.overallVerdict === 'APROBADO' || result.overallVerdict === 'No contaminado') bannerCls += ' success';
  else if (result.overallVerdict === 'REQUIERE TERMOVACÍO') bannerCls += ' warning';
  else if (result.overallVerdict === 'REQUIERE REGENERACIÓN / CAMBIO' || result.overallVerdict === 'NO APROBADO' || result.overallVerdict.indexOf('Contaminado') === 0) bannerCls += ' danger';
  banner.className = bannerCls;
  banner.innerHTML = 'Dictamen: ' + (result.overallVerdict === 'No contaminado' ? pcbVerdictDisplay_(result.overallVerdict, result.sections.pcb) : result.overallVerdict);
}

/** Texto a MOSTRAR del veredicto de PCB. «No contaminado» no se muestra: un resultado «<» solo dice que no se alcanzó a cuantificar, no que no haya PCB
 *  (brief v8.0, B9). Se usa la redacción del informe. `corto` = versión breve para una píldora. El valor interno no cambia. */
function pcbVerdictDisplay_(verdict, pcbSection, corto) {
  if (verdict !== 'No contaminado') return verdict;
  if (pcbSection && pcbSection.menorQue) {
    var l = pcbSection.limiteCuantificacion;
    return corto ? 'PCB inferior al límite de cuantificación' : 'Inferior al límite de cuantificación' + (l ? ' (< ' + l + ' mg/kg)' : '') + ' · NO PCB (Grupo 4; < ' + OIL_PCB_LIMITE_PPM + ' ppm)';
  }
  return corto ? 'NO PCB (Grupo 4)' : 'NO PCB (Grupo 4; < ' + OIL_PCB_LIMITE_PPM + ' ppm)';
}

function parseOilNum_(id) {
  var el = document.getElementById(id);
  if (!el) return null;
  var v = parseDecimal_(el.value);
  return isNaN(v) ? null : v;
}

/** Cada sección desactivada envía sus campos en null (nunca 0 por defecto) — un 0 en
 *  número ácido o en un Aroclor es un dato real, no debe confundirse con "no medido". */
function buildOilRequestBody() {
  var readings = {
    fisicoquimico_realizado: !!state.oil.fisicoquimico_realizado,
    dga_realizado: !!state.oil.dga_realizado,
    pcb_realizado: !!state.oil.pcb_realizado,
    sample_taken_by: state.oil.sampleBy || null,
    sample_date: state.oil.sampleDate || null,
    temperatura_aceite_c: state.oil.temperatura_aceite_c != null ? state.oil.temperatura_aceite_c : null,
    humedad_relativa_pct: state.oil.humedad_relativa_pct != null ? state.oil.humedad_relativa_pct : null,
    temperatura_laboratorio_c: state.oil.temperatura_laboratorio_c != null ? state.oil.temperatura_laboratorio_c : null
  };

  if (state.oil.fisicoquimico_realizado) {
    readings.agua_ppm = state.oil.agua_ppm;
    readings.rigidez_dielectrica_kv = state.oil.rigidez_dielectrica_kv;
    readings.tension_interfacial_dinas_cm = state.oil.tension_interfacial_dinas_cm;
    readings.numero_acido_mg_koh_g = state.oil.numero_acido_mg_koh_g;
    readings.densidad_relativa = state.oil.densidad_relativa;
    readings.color_astm = state.oil.color_astm || null;
    readings.examen_visual = state.oil.examen_visual || null;
    readings.rigidez_metodo = state.oil.rigidez_metodo || null;
  } else {
    readings.rigidez_metodo = null;
    readings.agua_ppm = null;
    readings.rigidez_dielectrica_kv = null;
    readings.tension_interfacial_dinas_cm = null;
    readings.numero_acido_mg_koh_g = null;
    readings.densidad_relativa = null;
    readings.color_astm = null;
    readings.examen_visual = null;
  }

  OIL_DGA_GASES.forEach(function (g) {
    readings[g.key] = state.oil.dga_realizado ? state.oil.dga[g.key] : null;
  });
  OIL_PCB_AROCLORES.forEach(function (key) {
    readings[key] = state.oil.pcb_realizado && !state.oil.pcb_menor_que ? state.oil.pcb[key] : null; // «No cuantificado»: los Aroclores no se envían
  });
  // Método e incertidumbre de PCB: datos del análisis, sin valor por defecto (brief v4.0).
  readings.pcb_metodo = state.oil.pcb_realizado ? (state.oil.pcb_metodo || null) : null;
  readings.pcb_incertidumbre_valor = state.oil.pcb_realizado ? state.oil.pcb_incert_valor : null;
  readings.pcb_incertidumbre_unidad = state.oil.pcb_realizado ? (state.oil.pcb_incert_unidad || null) : null;
  readings.pcb_menor_que = state.oil.pcb_realizado ? !!state.oil.pcb_menor_que : false;
  readings.pcb_limite_cuantificacion = state.oil.pcb_realizado && state.oil.pcb_menor_que ? state.oil.pcb_limite : null;

  return { transformer_id: state.currentTransformerId, operador_nombre: getOperatorName_(), readings: readings };
}

function refreshOil() {
  state.oil.sampleBy = document.getElementById('oilSampleBy').value.trim();
  state.oil.sampleDate = document.getElementById('oilSampleDate').value;
  state.oil.temperatura_aceite_c = parseOilNum_('oilTempAceite');
  state.oil.humedad_relativa_pct = parseOilNum_('oilHumedadRelativa');
  state.oil.temperatura_laboratorio_c = parseOilNum_('oilTempLaboratorio');

  state.oil.agua_ppm = parseOilNum_('oilAgua');
  state.oil.rigidez_dielectrica_kv = parseOilNum_('oilRigidez');
  state.oil.tension_interfacial_dinas_cm = parseOilNum_('oilTension');
  state.oil.numero_acido_mg_koh_g = parseOilNum_('oilAcidez');
  state.oil.densidad_relativa = parseOilNum_('oilDensidad');
  state.oil.color_astm = document.getElementById('oilColorAstm').value || '';
  state.oil.examen_visual = document.getElementById('oilExamenVisual').value || '';

  OIL_DGA_GASES.forEach(function (g) { state.oil.dga[g.key] = parseOilNum_('oilDga_' + g.key); });
  OIL_PCB_AROCLORES.forEach(function (key) { state.oil.pcb[key] = parseOilNum_('oilPcb_' + key); });

  state.oil.rigidez_metodo = document.getElementById('oilRigidezMetodo').value || '';
  state.oil.pcb_metodo = document.getElementById('oilPcbMetodo').value.trim();
  state.oil.pcb_incert_valor = parseOilNum_('oilPcbIncertValor');
  state.oil.pcb_incert_unidad = document.getElementById('oilPcbIncertUnidad').value || '';
  state.oil.pcb_menor_que = document.getElementById('oilPcbMenorQue').value === 'si';
  state.oil.pcb_limite = parseOilNum_('oilPcbLimite');
  document.getElementById('oilPcbLimiteField').hidden = !state.oil.pcb_menor_que;
  document.getElementById('oilPcbGrid').hidden = state.oil.pcb_menor_que;

  renderOilPreview();
  saveDraft_('mya_draft_oil_' + state.currentTransformerId, state.oil);
}

function submitOil() {
  var btn = document.getElementById('submitOilBtn');
  var status = document.getElementById('oilSubmitStatus');
  var editingId = state.editingDraftTestId && state.editingTestType === 'ACEITE_DIELECTRICO' ? state.editingDraftTestId : null;

  if (!state.oil.fisicoquimico_realizado && !state.oil.dga_realizado && !state.oil.pcb_realizado) {
    setStatus_(status, 'Activa al menos una sección (Fisicoquímico, DGA o PCB) antes de enviar', false, true);
    return;
  }

  // Con PCB activo el método de análisis es obligatorio (la incertidumbre es opcional).
  if (state.oil.pcb_realizado && !String(state.oil.pcb_metodo || '').trim()) {
    setStatus_(status, 'Elija el método de análisis de PCB de la lista (o «Otro» y escríbalo, tal como lo informa el laboratorio) antes de enviar', false, true);
    return;
  }

  // Fisicoquímico o DGA activados sin ningún dato se imprimirían vacíos («—»): se pide un dato o desactivar la sección (brief v7.0).
  var o = state.oil;
  var fqTiene = [o.agua_ppm, o.rigidez_dielectrica_kv, o.tension_interfacial_dinas_cm, o.numero_acido_mg_koh_g, o.densidad_relativa].some(function (v) { return typeof v === 'number' && !isNaN(v); }) ||
    String(o.color_astm || '').trim() !== '' || String(o.examen_visual || '').trim() !== '';
  if (o.fisicoquimico_realizado && !fqTiene) {
    setStatus_(status, 'La sección Fisicoquímico está activada pero no tiene ningún dato: digite al menos un ensayo o desactive la sección', false, true);
    return;
  }
  if (o.dga_realizado && !OIL_DGA_GASES.some(function (g) { return typeof o.dga[g.key] === 'number' && !isNaN(o.dga[g.key]); })) {
    setStatus_(status, 'La sección DGA está activada pero no tiene ningún valor de gas: digite al menos uno o desactive la sección', false, true);
    return;
  }
  // PCB «Cuantificado» sin ningún Aroclor digitado daría 0 ppm y «No contaminado» sin haberse medido: se pide un valor o «No cuantificado».
  if (state.oil.pcb_realizado && !state.oil.pcb_menor_que && !OIL_PCB_AROCLORES.some(function (k) { return typeof state.oil.pcb[k] === 'number' && !isNaN(state.oil.pcb[k]); })) {
    setStatus_(status, 'Digite al menos un valor de Aroclor, o elija «No cuantificado (< límite)» si el laboratorio reportó «<»', false, true);
    return;
  }

  btn.disabled = true;
  setStatus_(status, editingId ? 'Guardando cambios…' : 'Enviando…', false);

  readFileAsBase64_(document.getElementById('oilCertificate'))
    .then(function (evidence) {
      var body = buildOilRequestBody();
      if (evidence) { body.file_base64 = evidence.base64; body.file_mime_type = evidence.mimeType; }
      if (editingId) { body.id = editingId; return callApi('updateTestDraft', 'POST', body); }
      return callApi('submitOilAnalysisTest', 'POST', body);
    })
    .then(function (data) {
      setStatus_(status, (editingId ? 'Borrador actualizado · dictamen preliminar: ' : 'Guardada como borrador · dictamen preliminar: ') + data.calculated_results.overallVerdict + ' · pendiente de certificación', true);
      clearDraft_('mya_draft_oil_' + state.currentTransformerId);
      if (editingId) { finishEditingForm_('ACEITE_DIELECTRICO'); showToast_('Borrador actualizado', 'success'); } else { adoptCreatedDraft_('ACEITE_DIELECTRICO', data, renderOilFormContext, status); }
      return callApi('listTests', 'GET', { transformer_id: state.currentTransformerId });
    })
    .then(function (tests) {
      state.currentTests = tests || [];
      saveDraft_('mya_cache_tests_' + state.currentTransformerId, state.currentTests);
      renderDetail();
      if (editingId) showView('detail');
    })
    .catch(function (err) {
      // Las lecturas quedan intactas en state.oil y en el borrador local: se puede reintentar sin volver a digitar.
      if (!err || (err.status !== 402 && err.status !== 403)) setStatus_(status, formatNetworkAwareError_(err || {}), false, true);
    })
    .then(function () { btn.disabled = false; });
}

// ---------------------------------------------------------------
// Formulario de Resistencia de Aislamiento (Megger) — DAR / IP
//
// Réplica en frontend de darRating_/ipRating_ en Código.gs: DAR y umbrales
// de calculateInsulation_ (backend real). El backend solo necesita
// readings.measurements[fase] = { r30sMegaohm, r60sMegaohm, r10minMegaohm }
// — NO existe un campo "1 min" separado de "60 s" (60 s === 1 min), así que
// solo se captura una vez. La temperatura de devanado se guarda junto a las
// lecturas para el registro, pero calculateInsulation_ no la usa en el
// cálculo (documentado también en CLAUDE.md).
// ---------------------------------------------------------------

function darRating_(dar) {
  if (dar < 1.0) return 'MALO';
  if (dar < 1.25) return 'CUESTIONABLE';
  if (dar < 1.6) return 'BUENO';
  return 'EXCELENTE';
}
function ipRating_(ip) {
  if (ip < 1.0) return 'MALO';
  if (ip < 2.0) return 'CUESTIONABLE';
  if (ip < 4.0) return 'BUENO';
  return 'EXCELENTE';
}

/** Las 3 combinaciones de devanado que exige IEEE C57.12.90 para Resistencia
 *  de Aislamiento — NO son fases del transformador (eso es otro módulo).
 *  Fijas siempre, sin importar phase_type (monofásico o trifásico): las tres
 *  combinaciones existen igual en ambos casos. */
var INSULATION_COMBINATIONS = ['AT-BT', 'AT-Tierra', 'BT-Tierra'];

/** Punto 5 (2026-09-13): cada combinación guarda SIEMPRE los 2 juegos de
 *  campos (Completo: r30s/r60s/r10min; Simple: resistenciaValor/Unidad) —
 *  así cambiar de método no pierde lo ya digitado del otro. Cuál juego se
 *  ENVÍA depende de `state.insulation.metodo` (ver buildInsulationRequestBody). */
var INSULATION_UNIDADES = ['GΩ', 'MΩ', 'KΩ'];

function defaultInsulationCombinations_() {
  var p = {};
  INSULATION_COMBINATIONS.forEach(function (k) {
    p[k] = { r30sMegaohm: 0, r60sMegaohm: 0, r10minMegaohm: 0, resistenciaValor: 0, resistenciaUnidad: 'MΩ', repetida: false, nota: '', valorAnterior: null };
  });
  return p;
}

/** Bug real reportado por el usuario (2026-09-26): una combinación
 *  guardada ANTES de que existiera el método "Simple"
 *  (resistenciaValor/resistenciaUnidad) — sea un borrador local del
 *  navegador o una prueba en Borrador ya guardada en el servidor — no
 *  tiene esos 2 campos. El <select> de unidad la muestra igual con
 *  "GΩ" preseleccionado (por ser la primera opción, sin que nada tenga
 *  el atributo `selected`), pero el valor real en el estado sigue
 *  siendo `undefined` — el backend lo rechaza como unidad inválida
 *  aunque en pantalla se vea una ya elegida. Se completan los campos
 *  que falten con los mismos valores por defecto de
 *  `defaultInsulationCombinations_`, sin tocar nada de lo que ya
 *  traía. Compartida entre `resetInsulationStateFromTransformer`
 *  (borrador local) y `handleEditTestDraft_` (borrador del servidor) —
 *  el mismo bug se reprodujo por las 2 vías. */
function ensureInsulationCombinationsShape_(combinations) {
  INSULATION_COMBINATIONS.forEach(function (k) {
    if (!combinations[k]) {
      combinations[k] = defaultInsulationCombinations_()[k];
      return;
    }
    var r = combinations[k];
    if (typeof r.resistenciaValor !== 'number') r.resistenciaValor = 0;
    if (!r.resistenciaUnidad) r.resistenciaUnidad = 'MΩ';
  });
  return combinations;
}

function resetInsulationStateFromTransformer() {
  var draft = loadDraft_('mya_draft_insulation_' + state.currentTransformerId);
  state.insulation = draft || { windingTemperatureC: 20, combinations: defaultInsulationCombinations_() };
  if (!state.insulation.combinations) state.insulation.combinations = defaultInsulationCombinations_();
  if (!state.insulation.metodo) state.insulation.metodo = 'completo';
  if (!state.insulation.tension_prueba_v) state.insulation.tension_prueba_v = 1000;
  ensureInsulationCombinationsShape_(state.insulation.combinations);
  var evidenceInput = document.getElementById('insulationEvidence');
  if (evidenceInput) evidenceInput.value = '';
}

function renderInsulationFormContext() {
  var t = state.currentTransformer;
  var editing = state.editingDraftTestId && state.editingTestType === 'AISLAMIENTO';
  document.getElementById('insulationFormSubtitle').innerHTML = escapeHtml_(t.serial_number + ' · DAR e IP por combinación de devanado') +
    (editing ? ' · <strong>Editando borrador existente</strong> · <a href="#" onclick="event.preventDefault(); cancelEditDraft_();">Cancelar edición</a>' : '');
  document.getElementById('insulationTenantChip').textContent = state.username + ' · ' + state.role;
  document.getElementById('submitInsulationBtn').textContent = editing ? 'Guardar cambios en el borrador' : 'Enviar prueba';
  document.getElementById('insulationMetodo').value = state.insulation.metodo;
  document.getElementById('insulationTensionPrueba').value = String(state.insulation.tension_prueba_v);
}

function updateInsulationMetodo_(value) {
  state.insulation.metodo = value;
  refreshInsulation();
}

function updateInsulationTensionPrueba_(value) {
  state.insulation.tension_prueba_v = parseInt(value, 10);
  refreshInsulation();
}

function renderInsulationCombinationEntries() {
  var wrap = document.getElementById('insulationCombinationEntries');
  if (!wrap) return;
  document.getElementById('insulationTemp').value = state.insulation.windingTemperatureC;
  var esSimple = state.insulation.metodo === 'simple';
  wrap.innerHTML = Object.keys(state.insulation.combinations).map(function (k) {
    var r = state.insulation.combinations[k];
    if (esSimple) {
      var unitOptions = INSULATION_UNIDADES.map(function (u) {
        return '<option value="' + u + '"' + (r.resistenciaUnidad === u ? ' selected' : '') + '>' + u + '</option>';
      }).join('');
      return '<div class="phase-entry">' +
        '<div class="ph-name">' + k + '</div>' +
        '<div class="field"><label>Resistencia</label><input class="mono" type="text" inputmode="decimal" pattern="[0-9]*[.,]?[0-9]*" value="' + r.resistenciaValor + '" oninput="updateInsulationSimpleValue_(\'' + k + '\', this.value)"></div>' +
        '<div class="field"><label>Unidad</label><select onchange="updateInsulationSimpleUnidad_(\'' + k + '\', this.value)">' + unitOptions + '</select></div>' +
        renderRepeatToggle_('toggleInsulationRepeat_', 'updateInsulationNote_', k, r) +
        '</div>';
    }
    return '<div class="phase-entry">' +
      '<div class="ph-name">' + k + '</div>' +
      '<div class="field"><label>R 30 s (M&Omega;)</label><input class="mono" type="text" inputmode="decimal" pattern="[0-9]*[.,]?[0-9]*" value="' + r.r30sMegaohm + '" oninput="updateInsulationCombination_(\'' + k + '\', \'r30sMegaohm\', this.value)"></div>' +
      '<div class="field"><label>R 60 s / 1 min (M&Omega;)</label><input class="mono" type="text" inputmode="decimal" pattern="[0-9]*[.,]?[0-9]*" value="' + r.r60sMegaohm + '" oninput="updateInsulationCombination_(\'' + k + '\', \'r60sMegaohm\', this.value)"></div>' +
      '<div class="field"><label>R 10 min (M&Omega;)</label><input class="mono" type="text" inputmode="decimal" pattern="[0-9]*[.,]?[0-9]*" value="' + r.r10minMegaohm + '" oninput="updateInsulationCombination_(\'' + k + '\', \'r10minMegaohm\', this.value)"></div>' +
      renderRepeatToggle_('toggleInsulationRepeat_', 'updateInsulationNote_', k, r) +
      '</div>';
  }).join('');
}

function updateInsulationCombination_(key, field, value) {
  var v = parseDecimal_(value); if (isNaN(v)) v = 0;
  state.insulation.combinations[key][field] = v;
  refreshInsulationLight_();
}

function updateInsulationSimpleValue_(key, value) {
  var v = parseDecimal_(value); if (isNaN(v)) v = 0;
  state.insulation.combinations[key].resistenciaValor = v;
  refreshInsulationLight_();
}

function updateInsulationSimpleUnidad_(key, value) {
  state.insulation.combinations[key].resistenciaUnidad = value;
  refreshInsulationLight_();
}

function toggleInsulationRepeat_(key, checked) {
  var r = state.insulation.combinations[key];
  if (checked) {
    r.valorAnterior = {
      r30sMegaohm: r.r30sMegaohm, r60sMegaohm: r.r60sMegaohm, r10minMegaohm: r.r10minMegaohm,
      resistenciaValor: r.resistenciaValor, resistenciaUnidad: r.resistenciaUnidad
    };
    r.repetida = true;
  } else {
    r.repetida = false;
    r.valorAnterior = null;
    r.nota = '';
  }
  renderInsulationCombinationEntries();
  refreshInsulation();
}

function updateInsulationNote_(key, value) {
  state.insulation.combinations[key].nota = value;
  refreshInsulationLight_();
}

function updateInsulationTemp(value) {
  var v = parseDecimal_(value); if (isNaN(v)) v = 0;
  state.insulation.windingTemperatureC = v;
  refreshInsulationLight_();
}

function computeInsulationPreview() {
  var keys = Object.keys(state.insulation.combinations);
  if (state.insulation.metodo === 'simple') {
    var simpleRows = keys.map(function (k) {
      var r = state.insulation.combinations[k];
      return { key: k, resistenciaValor: r.resistenciaValor, resistenciaUnidad: r.resistenciaUnidad };
    });
    return { rows: simpleRows, verdict: 'REGISTRADO' };
  }
  var hasMalo = false, hasCuestionable = false, hasIncompleta = false;
  var rows = keys.map(function (k) {
    var r = state.insulation.combinations[k];
    // H-018: una combinación sin sus 3 lecturas (> 0) NO se califica: antes un formulario vacío mostraba «MALO» y «RECHAZADO».
    var completa = r.r30sMegaohm > 0 && r.r60sMegaohm > 0 && r.r10minMegaohm > 0;
    if (!completa) {
      hasIncompleta = true;
      return { key: k, dar: null, darRating: null, ip: null, ipRating: null };
    }
    var dar = r.r60sMegaohm / r.r30sMegaohm;
    var ip = r.r10minMegaohm / r.r60sMegaohm;
    var dRating = darRating_(dar);
    var iRating = ipRating_(ip);
    if (dRating === 'MALO' || iRating === 'MALO') hasMalo = true;
    if (dRating === 'CUESTIONABLE' || iRating === 'CUESTIONABLE') hasCuestionable = true;
    return { key: k, dar: dar, darRating: dRating, ip: ip, ipRating: iRating };
  });
  // Un «MALO» ya es definitivo aunque falten otras combinaciones; lo demás queda PENDIENTE hasta tener todas las lecturas.
  var verdict = hasMalo ? 'RECHAZADO' : (hasIncompleta ? 'PENDIENTE' : (hasCuestionable ? 'OBSERVADO' : 'APROBADO'));
  return { rows: rows, verdict: verdict };
}

function ratingClass_(rating) {
  if (rating === 'MALO') return 'bad';
  if (rating === 'CUESTIONABLE') return 'warn';
  return 'ok';
}

function renderInsulationPreview() {
  var result = computeInsulationPreview();
  var esSimple = state.insulation.metodo === 'simple';
  document.getElementById('insulationPreviewRows').innerHTML = result.rows.map(function (r) {
    if (esSimple) {
      return '<div class="preview-row"><span class="phase-name">' + phaseDisplayLabel_(r.key) + '</span>' +
        '<span class="num">' + r.resistenciaValor + ' ' + r.resistenciaUnidad + '</span></div>';
    }
    if (r.dar === null) {
      return '<div class="preview-row"><span class="phase-name">' + phaseDisplayLabel_(r.key) + '</span>' +
        '<span class="num">DAR / IP = —</span><span class="err">faltan lecturas</span></div>';
    }
    return '<div class="preview-row"><span class="phase-name">' + phaseDisplayLabel_(r.key) + '</span>' +
      '<span class="num">DAR = ' + r.dar.toFixed(2) + '</span>' +
      '<span class="err ' + ratingClass_(r.darRating) + '">' + r.darRating + '</span></div>' +
      '<div class="preview-row"><span class="phase-name">' + r.key + '</span>' +
      '<span class="num">IP = ' + r.ip.toFixed(2) + '</span>' +
      '<span class="err ' + ratingClass_(r.ipRating) + '">' + r.ipRating + '</span></div>';
  }).join('');
  var banner = document.getElementById('insulationVerdictBanner');
  if (esSimple) {
    banner.className = 'verdict-banner';
    banner.innerHTML = 'Lecturas registradas (medición puntual, sin DAR/IP)';
  } else {
    banner.className = 'verdict-banner ' + (result.verdict === 'APROBADO' ? 'success' : result.verdict === 'OBSERVADO' ? 'warning' : result.verdict === 'PENDIENTE' ? '' : 'danger');
    banner.innerHTML = result.verdict === 'PENDIENTE' ? 'Veredicto: — (digite las 3 lecturas de cada combinación)' : 'Veredicto: ' + result.verdict;
  }
}

function buildInsulationRequestBody() {
  var esSimple = state.insulation.metodo === 'simple';
  var measurements = {};
  Object.keys(state.insulation.combinations).forEach(function (k) {
    var r = state.insulation.combinations[k];
    var nota = r.repetida ? (r.nota || '') : null;
    var valorAnterior = r.repetida ? r.valorAnterior : null;
    measurements[k] = esSimple
      ? { resistenciaValor: r.resistenciaValor, resistenciaUnidad: r.resistenciaUnidad, nota: nota, valorAnterior: valorAnterior }
      : { r30sMegaohm: r.r30sMegaohm, r60sMegaohm: r.r60sMegaohm, r10minMegaohm: r.r10minMegaohm, nota: nota, valorAnterior: valorAnterior };
  });
  return {
    transformer_id: state.currentTransformerId,
    instrument_used: document.getElementById('insulationInstrument').value,
    operador_nombre: getOperatorName_(),
    temperatura_ambiente: document.getElementById('insulationTempAmbiente').value,
    humedad_relativa: document.getElementById('insulationHumedad').value,
    readings: {
      metodo: state.insulation.metodo,
      tension_prueba_v: state.insulation.tension_prueba_v,
      windingTemperatureC: state.insulation.windingTemperatureC,
      measurements: measurements
    }
  };
}

function refreshInsulation() {
  renderInsulationCombinationEntries();
  refreshInsulationLight_();
}

/** Mismo bug y mismo arreglo que refreshWindingLight_ (ver ese comentario)
 *  — cada tecla escrita llamaba a refreshInsulation() completo, que
 *  reconstruye el HTML de las filas y le cierra el teclado del celular
 *  al cliente. Los manejadores de texto usan esta versión liviana. */
function refreshInsulationLight_() {
  renderInsulationPreview();
  saveDraft_('mya_draft_insulation_' + state.currentTransformerId, state.insulation);
}

/** Texto de lo que impide enviar el aislamiento (null = en orden). Completo: R 30 s, R 60 s y R 10 min > 0 en cada combinación; Simple: resistencia > 0. */
function insulationSubmitProblem_() {
  var esSimple = state.insulation.metodo === 'simple';
  var faltan = [];
  Object.keys(state.insulation.combinations).forEach(function (k) {
    var r = state.insulation.combinations[k], f = [];
    if (esSimple) {
      if (!(r.resistenciaValor > 0)) f.push('la resistencia');
    } else {
      if (!(r.r30sMegaohm > 0)) f.push('R 30 s');
      if (!(r.r60sMegaohm > 0)) f.push('R 60 s');
      if (!(r.r10minMegaohm > 0)) f.push('R 10 min');
    }
    if (f.length) faltan.push(k + ': ' + f.join(', '));
  });
  return faltan.length ? 'Faltan lecturas (deben ser mayores que 0) — ' + faltan.join(' · ') + '.' : null;
}

function submitInsulation() {
  var btn = document.getElementById('submitInsulationBtn');
  var status = document.getElementById('insulationSubmitStatus');
  var editingId = state.editingDraftTestId && state.editingTestType === 'AISLAMIENTO' ? state.editingDraftTestId : null;
  // Lecturas obligatorias > 0 en las 3 combinaciones (el servidor ya las exige): el mensaje dice cuál falta en vez de un error genérico.
  var insProblem = insulationSubmitProblem_();
  if (insProblem) {
    setStatus_(status, insProblem, false, true);
    return;
  }
  btn.disabled = true;
  setStatus_(status, editingId ? 'Guardando cambios…' : 'Enviando…', false);

  readFileAsBase64_(document.getElementById('insulationEvidence'))
    .then(function (evidence) {
      var body = buildInsulationRequestBody();
      warnIfInstrumentExpired_(body.instrument_used);
      if (evidence) { body.file_base64 = evidence.base64; body.file_mime_type = evidence.mimeType; }
      if (editingId) { body.id = editingId; return callApi('updateTestDraft', 'POST', body); }
      return callApi('submitInsulationTest', 'POST', body);
    })
    .then(function (data) {
      setStatus_(status, (editingId ? 'Borrador actualizado · veredicto preliminar: ' : 'Guardada como borrador · veredicto preliminar: ') + data.calculated_results.overallVerdict + ' · pendiente de certificación', true);
      clearDraft_('mya_draft_insulation_' + state.currentTransformerId);
      if (editingId) { finishEditingForm_('AISLAMIENTO'); showToast_('Borrador actualizado', 'success'); } else { adoptCreatedDraft_('AISLAMIENTO', data, renderInsulationFormContext, status); }
      return callApi('listTests', 'GET', { transformer_id: state.currentTransformerId });
    })
    .then(function (tests) {
      state.currentTests = tests || [];
      saveDraft_('mya_cache_tests_' + state.currentTransformerId, state.currentTests);
      renderDetail();
      if (editingId) showView('detail');
    })
    .catch(function (err) {
      // Las lecturas quedan intactas en state.insulation y en el borrador local: se puede reintentar sin volver a digitar.
      if (!err || (err.status !== 402 && err.status !== 403)) setStatus_(status, formatNetworkAwareError_(err || {}), false, true);
    })
    .then(function () { btn.disabled = false; });
}

// ---------------------------------------------------------------
// Documentos e Informes
//
// RBAC: Técnico puede subir (formulario siempre visible), pero NUNCA se le
// arma la sección de lista/filtro/descarga — ni siquiera se agrega al DOM
// (mismo criterio que "Sin acceso" en otros módulos). El backend además
// rechaza listDocuments con 403 si auth.role === 'Tecnico', así que aunque
// alguien fuerce la llamada desde la consola no obtiene nada.
// ---------------------------------------------------------------

var DOCUMENT_CATEGORY_LABELS = {
  CERTIFICADOS: 'Certificados de Pruebas',
  OFERTAS_CONTRATOS: 'Ofertas y Contratos',
  GENERALES: 'Documentos Generales'
};

function renderDocumentsView_() {
  var body = document.getElementById('documentsViewBody');
  if (!body) return;
  var canList = state.role !== 'Tecnico';

  body.innerHTML =
    '<div class="panel" style="max-width:560px;">' +
    '<div class="panel-head"><h2>Subir documento</h2><span class="hint">Ofertas/Contratos o Documentos Generales</span></div>' +
    '<form id="uploadDocumentForm" class="form-field-block" style="align-items:flex-end;">' +
    '<div class="field" style="flex:1; min-width:200px;"><label>Cliente</label><select id="uploadDocSite" required><option value="">Cargando…</option></select></div>' +
    '<div class="field" style="min-width:200px;"><label>Categoría</label>' +
    '<select id="uploadDocCategory" required>' +
    '<option value="OFERTAS_CONTRATOS">' + DOCUMENT_CATEGORY_LABELS.OFERTAS_CONTRATOS + '</option>' +
    '<option value="GENERALES">' + DOCUMENT_CATEGORY_LABELS.GENERALES + '</option>' +
    '</select></div>' +
    '<div class="field" style="flex:1; min-width:200px;"><label>Archivo</label><input id="uploadDocFile" type="file" required></div>' +
    '<button class="btn primary" type="submit" id="uploadDocBtn">Subir</button>' +
    '</form>' +
    '<div class="status-line" id="uploadDocStatus" hidden style="padding:0 18px 14px;"></div>' +
    '</div>' +
    (canList ?
      '<div class="panel">' +
      '<div class="panel-head"><h2>Documentos</h2></div>' +
      '<div class="form-field-block">' +
      '<div class="field" style="min-width:200px;"><label>Cliente</label><select id="filterDocSite" onchange="applyDocumentFilters_()"><option value="">Todos</option></select></div>' +
      '<div class="field" style="min-width:200px;"><label>Tipo</label>' +
      '<select id="filterDocCategory" onchange="applyDocumentFilters_()">' +
      '<option value="">Todos</option>' +
      '<option value="CERTIFICADOS">' + DOCUMENT_CATEGORY_LABELS.CERTIFICADOS + '</option>' +
      '<option value="OFERTAS_CONTRATOS">' + DOCUMENT_CATEGORY_LABELS.OFERTAS_CONTRATOS + '</option>' +
      '<option value="GENERALES">' + DOCUMENT_CATEGORY_LABELS.GENERALES + '</option>' +
      '</select></div>' +
      '<div class="field"><label>Desde</label><input type="date" id="filterDocDateFrom" onchange="applyDocumentFilters_()"></div>' +
      '<div class="field"><label>Hasta</label><input type="date" id="filterDocDateTo" onchange="applyDocumentFilters_()"></div>' +
      '</div>' +
      '<div style="overflow-x:auto;"><table>' +
      '<thead><tr><th>Nombre</th><th>Tipo</th><th>Cliente</th><th>Fecha</th><th>Subido por</th><th></th></tr></thead>' +
      '<tbody id="documentsRows"><tr><td colspan="6" class="empty-note">Cargando…</td></tr></tbody>' +
      '</table></div>' +
      '</div>'
      : '');

  document.getElementById('uploadDocumentForm').addEventListener('submit', handleUploadDocumentSubmit);

  callApi('listSites', 'GET', {}).then(function (sites) {
    state.sites = sites || [];
    var options = '<option value="">Selecciona…</option>' + state.sites.map(function (s) {
      return '<option value="' + s.id + '">' + escapeHtml_(s.client_name + ' · ' + s.project_name) + '</option>';
    }).join('');
    document.getElementById('uploadDocSite').innerHTML = options;
    var filterSite = document.getElementById('filterDocSite');
    if (filterSite) filterSite.innerHTML = '<option value="">Todos</option>' + options.replace('<option value="">Selecciona…</option>', '');
  });

  if (canList) loadDocumentsAndRender_();
}

function handleUploadDocumentSubmit(e) {
  e.preventDefault();
  var siteId = document.getElementById('uploadDocSite').value;
  var category = document.getElementById('uploadDocCategory').value;
  var fileInput = document.getElementById('uploadDocFile');
  var status = document.getElementById('uploadDocStatus');
  var btn = document.getElementById('uploadDocBtn');
  if (!siteId || !fileInput.files[0]) { setStatus_(status, 'Selecciona un cliente y un archivo', false, true); return; }

  btn.disabled = true;
  setStatus_(status, 'Subiendo…', false);

  readFileAsBase64_(fileInput)
    .then(function (file) {
      return callApi('uploadDocument', 'POST', {
        site_id: siteId,
        category: category,
        file_name: fileInput.files[0].name,
        file_base64: file.base64,
        file_mime_type: file.mimeType
      });
    })
    .then(function () {
      setStatus_(status, 'Documento subido correctamente', true);
      document.getElementById('uploadDocumentForm').reset();
      if (state.role !== 'Tecnico') loadDocumentsAndRender_();
    })
    .catch(function (err) {
      if (err.status !== 402 && err.status !== 403) setStatus_(status, formatNetworkAwareError_(err), false, true);
    })
    .then(function () { btn.disabled = false; });
}

function loadDocumentsAndRender_() {
  var tbody = document.getElementById('documentsRows');
  if (!tbody) return;

  var cached = loadDraft_('mya_cache_documents');
  if (cached) { state.documents = cached; applyDocumentFilters_(); }

  callApi('listDocuments', 'GET', {})
    .then(function (docs) {
      state.documents = docs || [];
      saveDraft_('mya_cache_documents', state.documents);
      applyDocumentFilters_();
    })
    .catch(function (err) {
      if (err.status === 402 || err.status === 403) return;
      if (!cached) tbody.innerHTML = '<tr><td colspan="6" class="empty-note">' + escapeHtml_(formatNetworkAwareError_(err)) + '</td></tr>';
    });
}

function applyDocumentFilters_() {
  var tbody = document.getElementById('documentsRows');
  if (!tbody) return;
  var siteFilter = document.getElementById('filterDocSite');
  var categoryFilter = document.getElementById('filterDocCategory');
  var dateFromEl = document.getElementById('filterDocDateFrom');
  var dateToEl = document.getElementById('filterDocDateTo');
  var siteId = siteFilter ? siteFilter.value : '';
  var category = categoryFilter ? categoryFilter.value : '';
  var dateFrom = dateFromEl && dateFromEl.value ? new Date(dateFromEl.value) : null;
  var dateTo = dateToEl && dateToEl.value ? new Date(dateToEl.value + 'T23:59:59') : null;

  var rows = state.documents.filter(function (d) {
    if (siteId && d.site_id !== siteId) return false;
    if (category && d.category !== category) return false;
    var created = new Date(d.created_at);
    if (dateFrom && created < dateFrom) return false;
    if (dateTo && created > dateTo) return false;
    return true;
  });

  if (rows.length === 0) {
    tbody.innerHTML = '<tr><td colspan="6" class="empty-note">No hay documentos que coincidan con el filtro.</td></tr>';
    return;
  }

  tbody.innerHTML = rows.slice().reverse().map(function (d) {
    var site = state.sites.filter(function (s) { return s.id === d.site_id; })[0];
    var siteLabel = site ? (site.client_name + ' · ' + site.project_name) : '—';
    return '<tr>' +
      '<td>' + escapeHtml_(d.file_name) + '</td>' +
      '<td><span class="pill neutral">' + escapeHtml_(DOCUMENT_CATEGORY_LABELS[d.category] || d.category) + '</span></td>' +
      '<td>' + escapeHtml_(siteLabel) + '</td>' +
      '<td>' + fmtDate_(d.created_at) + '</td>' +
      '<td>' + escapeHtml_(d.uploaded_by || '—') + '</td>' +
      '<td><a href="' + d.url + '" target="_blank" rel="noopener">Ver / descargar</a></td>' +
      '</tr>';
  }).join('');
}

// ---------------------------------------------------------------
// Calibraciones — catálogo de instrumentos propios de M&A
//
// RBAC: Técnico tiene SOLO LECTURA — ve el catálogo y el semáforo, pero
// renderCalibrationsView_() no arma el formulario de alta/edición ni los
// botones de eliminar cuando state.role === 'Tecnico' (mismo criterio de
// "no agregar al DOM" que el resto de "RBAC" en CLAUDE.md). El backend
// además rechaza con 403 cualquier create/update/delete para Técnico
// (checkCalibracionesWriteAccess_), así que forzar la llamada desde la
// consola tampoco funciona. listCalibraciones sí es Full para los 3 roles.
// ---------------------------------------------------------------

function calibracionEstadoPillClass_(estado) {
  if (estado === 'Vencido') return 'danger';
  if (estado === 'Por vencer') return 'warning';
  return 'success'; // Vigente
}

function renderCalibrationsView_() {
  var body = document.getElementById('calibrationsViewBody');
  if (!body) return;
  var canWrite = state.role !== 'Tecnico';

  body.innerHTML =
    (canWrite ?
      '<div class="panel" style="max-width:720px;">' +
      '<div class="panel-head"><h2>Nuevo instrumento</h2></div>' +
      '<form id="createCalibracionForm" class="form-field-block" style="align-items:flex-end;">' +
      '<div class="field" style="flex:1; min-width:180px;"><label>Modelo</label><input id="newCalModelo" placeholder="Micro-ohmmeter DLRO-10" required></div>' +
      '<div class="field" style="min-width:160px;"><label>N&uacute;mero de serie</label><input class="mono" id="newCalSerie" required></div>' +
      '<div class="field" style="min-width:160px;"><label>Fabricante</label><input id="newCalFabricante"></div>' +
      '<div class="field" style="min-width:180px;"><label>Ente acreditado</label><input id="newCalEnte"></div>' +
      '<div class="field" style="min-width:160px;"><label>Fecha &uacute;ltima calibraci&oacute;n</label><input type="date" id="newCalFechaUltima"></div>' +
      '<div class="field" style="min-width:160px;"><label>Fecha pr&oacute;xima calibraci&oacute;n</label><input type="date" id="newCalFechaProxima" required></div>' +
      '<div class="field" style="min-width:200px;"><label>Certificado (opcional)</label><input id="newCalFile" type="file" accept="application/pdf,image/*"></div>' +
      '<button class="btn primary" type="submit" id="createCalibracionBtn">Registrar</button>' +
      '</form>' +
      '<div class="status-line" id="createCalibracionStatus" hidden style="padding:0 18px 14px;"></div>' +
      '</div>'
      : '') +
    '<div class="panel">' +
    '<div class="panel-head"><h2>Cat&aacute;logo</h2></div>' +
    '<div style="overflow-x:auto;"><table>' +
    '<thead><tr><th>Modelo</th><th>Serie</th><th>Fabricante</th><th>Ente acreditado</th><th>Pr&oacute;xima calibraci&oacute;n</th><th>Estado</th><th></th></tr></thead>' +
    '<tbody id="calibracionesRows"><tr><td colspan="7" class="empty-note">Cargando&hellip;</td></tr></tbody>' +
    '</table></div>' +
    '</div>';

  if (canWrite) document.getElementById('createCalibracionForm').addEventListener('submit', handleCreateCalibracionSubmit);
  ensureEditCalibracionModalWired_();
  loadCalibracionesAndRender_();
}

function loadCalibracionesAndRender_() {
  var tbody = document.getElementById('calibracionesRows');

  var cached = loadDraft_('mya_cache_calibraciones');
  if (cached) { state.calibraciones = cached; renderCalibracionesTable_(); }

  callApi('listCalibraciones', 'GET', {})
    .then(function (calibraciones) {
      state.calibraciones = calibraciones || [];
      saveDraft_('mya_cache_calibraciones', state.calibraciones);
      renderCalibracionesTable_();
    })
    .catch(function (err) {
      if (err.status === 402 || err.status === 403) return;
      if (!cached && tbody) tbody.innerHTML = '<tr><td colspan="7" class="empty-note">' + escapeHtml_(formatNetworkAwareError_(err)) + '</td></tr>';
    });
}

function renderCalibracionesTable_() {
  var tbody = document.getElementById('calibracionesRows');
  if (!tbody) return;
  var canWrite = state.role !== 'Tecnico';

  if (state.calibraciones.length === 0) {
    tbody.innerHTML = '<tr><td colspan="7" class="empty-note">No hay instrumentos registrados todav&iacute;a.</td></tr>';
    return;
  }

  tbody.innerHTML = state.calibraciones.slice().sort(function (a, b) {
    return String(a.fecha_proxima_calibracion).localeCompare(String(b.fecha_proxima_calibracion));
  }).map(function (c) {
    var actions = '<a href="#" onclick="event.preventDefault(); openEditCalibracionModal_(\'' + c.id + '\')">Editar</a>';
    if (c.certificado_url) actions += ' &middot; <a href="' + c.certificado_url + '" target="_blank" rel="noopener">Certificado</a>';
    if (canWrite) actions += ' &middot; <a href="#" onclick="event.preventDefault(); handleDeleteCalibracion_(\'' + c.id + '\')">Eliminar</a>';
    return '<tr>' +
      '<td>' + escapeHtml_(c.modelo) + '</td>' +
      '<td class="mono">' + escapeHtml_(c.numero_serie) + '</td>' +
      '<td>' + escapeHtml_(c.fabricante || '—') + '</td>' +
      '<td>' + escapeHtml_(c.ente_acreditado || '—') + '</td>' +
      '<td class="mono">' + fmtDate_(c.fecha_proxima_calibracion) + '</td>' +
      '<td><span class="pill ' + calibracionEstadoPillClass_(c.estado) + '">' + escapeHtml_(c.estado) + '</span></td>' +
      '<td>' + (canWrite || c.certificado_url ? actions : '') + '</td>' +
      '</tr>';
  }).join('');
}

function handleCreateCalibracionSubmit(e) {
  e.preventDefault();
  var status = document.getElementById('createCalibracionStatus');
  var btn = document.getElementById('createCalibracionBtn');
  var payload = {
    modelo: document.getElementById('newCalModelo').value.trim(),
    numero_serie: document.getElementById('newCalSerie').value.trim(),
    fabricante: document.getElementById('newCalFabricante').value.trim(),
    ente_acreditado: document.getElementById('newCalEnte').value.trim(),
    fecha_ultima_calibracion: document.getElementById('newCalFechaUltima').value || null,
    fecha_proxima_calibracion: document.getElementById('newCalFechaProxima').value
  };

  btn.disabled = true;
  setStatus_(status, 'Guardando…', false);

  var fileInput = document.getElementById('newCalFile');
  (fileInput.files[0] ? readFileAsBase64_(fileInput) : Promise.resolve(null))
    .then(function (file) {
      if (file) { payload.file_base64 = file.base64; payload.file_mime_type = file.mimeType; }
      return callApi('createCalibracion', 'POST', payload);
    })
    .then(function () {
      setStatus_(status, 'Instrumento registrado', true);
      document.getElementById('createCalibracionForm').reset();
      loadCalibracionesAndRender_();
    })
    .catch(function (err) {
      if (err.status !== 402 && err.status !== 403) setStatus_(status, formatNetworkAwareError_(err), false, true);
    })
    .then(function () { btn.disabled = false; });
}

function openEditCalibracionModal_(id) {
  var c = state.calibraciones.filter(function (x) { return x.id === id; })[0];
  if (!c) return;
  state.currentCalibracionId = id;
  document.getElementById('editCalModelo').value = c.modelo || '';
  document.getElementById('editCalSerie').value = c.numero_serie || '';
  document.getElementById('editCalFabricante').value = c.fabricante || '';
  document.getElementById('editCalEnte').value = c.ente_acreditado || '';
  document.getElementById('editCalFechaUltima').value = c.fecha_ultima_calibracion ? String(c.fecha_ultima_calibracion).slice(0, 10) : '';
  document.getElementById('editCalFechaProxima').value = c.fecha_proxima_calibracion ? String(c.fecha_proxima_calibracion).slice(0, 10) : '';
  setStatus_(document.getElementById('editCalibracionStatus'), '', false);
  document.getElementById('editCalibracionModal').classList.add('open');
  document.getElementById('editCalibracionModalBackdrop').classList.add('open');
}

function closeEditCalibracionModal_() {
  document.getElementById('editCalibracionModal').classList.remove('open');
  document.getElementById('editCalibracionModalBackdrop').classList.remove('open');
}

function ensureEditCalibracionModalWired_() {
  var form = document.getElementById('editCalibracionForm');
  if (form && !form.dataset.wired) {
    form.dataset.wired = '1';
    form.addEventListener('submit', handleEditCalibracionSubmit);
  }
}

function handleEditCalibracionSubmit(e) {
  e.preventDefault();
  var id = state.currentCalibracionId;
  var status = document.getElementById('editCalibracionStatus');
  var payload = {
    id: id,
    modelo: document.getElementById('editCalModelo').value.trim(),
    numero_serie: document.getElementById('editCalSerie').value.trim(),
    fabricante: document.getElementById('editCalFabricante').value.trim(),
    ente_acreditado: document.getElementById('editCalEnte').value.trim(),
    fecha_ultima_calibracion: document.getElementById('editCalFechaUltima').value || null,
    fecha_proxima_calibracion: document.getElementById('editCalFechaProxima').value
  };

  setStatus_(status, 'Guardando…', false);
  var fileInput = document.getElementById('editCalFile');
  (fileInput.files[0] ? readFileAsBase64_(fileInput) : Promise.resolve(null))
    .then(function (file) {
      if (file) { payload.file_base64 = file.base64; payload.file_mime_type = file.mimeType; }
      return callApi('updateCalibracion', 'POST', payload);
    })
    .then(function () {
      closeEditCalibracionModal_();
      showToast_('Instrumento actualizado', 'success');
      loadCalibracionesAndRender_();
    })
    .catch(function (err) {
      if (err.status !== 402 && err.status !== 403) setStatus_(status, formatNetworkAwareError_(err), false, true);
    });
}

function handleDeleteCalibracion_(id) {
  var c = state.calibraciones.filter(function (x) { return x.id === id; })[0];
  if (!c) return;
  appConfirm_('¿Eliminar el instrumento "' + c.modelo + ' · ' + c.numero_serie + '"? Esta acción no se puede deshacer.\n\nSi figura en pruebas certificadas, el sistema no lo elimina para conservar la trazabilidad.', 'Eliminar').then(function (ok) {
    if (!ok) return;
    callApi('deleteCalibracion', 'POST', { id: id })
      .then(function () { loadCalibracionesAndRender_(); showToast_('Instrumento eliminado', 'success'); })
      .catch(function (err) {
        if (err.status === 402 || err.status === 403) return;
        appAlert_('No se pudo eliminar: ' + err.message);
      });
  });
}

// ---------------------------------------------------------------
// instrument_used (TTR/Resistencia de devanados/Resistencia de
// aislamiento) — cruce NO bloqueante contra el catálogo de Calibraciones.
// Decisión explícita: el campo sigue siendo texto libre (ver CLAUDE.md,
// sección "instrument_used" dentro de Calibraciones) — un <datalist>
// sugiere instrumentos reales mientras se escribe, y una comparación
// difusa al enviar avisa si el texto coincide con un instrumento Vencido o
// Por vencer, sin impedir el envío. Aceite dieléctrico no tiene este campo
// a propósito (no usa un instrumento propio de M&A).
// ---------------------------------------------------------------

/** Carga el catálogo (para la comparación difusa) y llena el <datalist>
 *  compartido por los 3 formularios. Falla en silencio a propósito: es una
 *  ayuda opcional, un fallo de red aquí nunca debe interrumpir ni ensuciar
 *  un formulario de prueba real. */
function loadInstrumentCatalogForTestForms_() {
  callApi('listCalibraciones', 'GET', {})
    .then(function (calibraciones) {
      state.calibraciones = calibraciones || [];
      var datalist = document.getElementById('instrumentCatalogList');
      if (!datalist) return;
      datalist.innerHTML = state.calibraciones.map(function (c) {
        var label = c.modelo + (c.numero_serie ? ' · ' + c.numero_serie : '');
        return '<option value="' + escapeHtml_(label) + '"></option>';
      }).join('');
    })
    .catch(function () { /* silencioso, ver comentario arriba */ });
}

/** Minúsculas, sin acentos, solo alfanumérico — para que "TTR-2000" y
 *  "ttr 2000" comparen igual. */
function normalizeInstrumentText_(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** Coincidencia difusa por contención de substring (en cualquier
 *  dirección) contra `modelo` o `numero_serie` normalizados. Exige al
 *  menos 3 caracteres normalizados a ambos lados de la comparación para no
 *  disparar falsos positivos con textos cortos. */
function findMatchingCalibracion_(text) {
  var normalized = normalizeInstrumentText_(text);
  if (normalized.length < 3) return null;
  var match = null;
  state.calibraciones.forEach(function (c) {
    if (match) return;
    var modelo = normalizeInstrumentText_(c.modelo);
    var serie = normalizeInstrumentText_(c.numero_serie);
    if (modelo.length >= 3 && (normalized.indexOf(modelo) !== -1 || modelo.indexOf(normalized) !== -1)) { match = c; return; }
    if (serie.length >= 3 && (normalized.indexOf(serie) !== -1 || serie.indexOf(normalized) !== -1)) { match = c; }
  });
  return match;
}

/** Advertencia NO bloqueante — se llama justo antes de enviar la prueba,
 *  nunca detiene ni retrasa el envío real. Sin coincidencia o instrumento
 *  Vigente: no hace nada. */
function warnIfInstrumentExpired_(instrumentText) {
  var match = findMatchingCalibracion_(instrumentText);
  if (!match || (match.estado !== 'Vencido' && match.estado !== 'Por vencer')) return;
  showToast_(
    'Instrumento "' + match.modelo + ' · ' + match.numero_serie + '" está ' + match.estado.toLowerCase() + ' en Calibraciones — la prueba se envía igual, revisa su certificado cuando puedas.',
    'warning',
    6000
  );
}

// ---------------------------------------------------------------
// Comercial — Ofertas y Licitaciones
//
// RBAC: "Sin acceso" para Técnico — igual que Administración, ni el nav ni
// la vista se agregan al DOM para ese rol (ver RESTRICTED_MODULES_ /
// renderRestrictedModuleNav_). El backend además rechaza con 403 en TODAS
// las acciones de este módulo (no solo listar, a diferencia de Documentos),
// así que aunque alguien fuerce la llamada desde la consola no logra nada.
// ---------------------------------------------------------------

var OFERTA_TIPO_LABELS = { OFERTA_DIRECTA: 'Oferta directa', LICITACION_PUBLICA: 'Licitación pública' };
var OFERTA_ESTADOS = ['Pendiente', 'Aprobada', 'Rechazada', 'Cierre'];

function ofertaEstadoPillClass_(estado) {
  if (estado === 'Aprobada') return 'success';
  if (estado === 'Rechazada' || estado === 'Cierre') return 'danger';
  return 'neutral'; // Pendiente
}

function renderCommercialView_() {
  var body = document.getElementById('commercialViewBody');
  if (!body) return;

  body.innerHTML =
    '<div class="stat-row" id="comercialStatRow"></div>' +
    '<div class="panel">' +
    '<div class="panel-head"><h2>Por mes</h2><span class="hint">Cantidad y valor cotizado por estado, agrupado por mes de envío</span></div>' +
    '<div style="overflow-x:auto;"><table><thead><tr><th>Mes</th><th>Pendiente</th><th>Aprobada</th><th>Rechazada</th><th>Cierre</th></tr></thead>' +
    '<tbody id="comercialMonthlyRows"><tr><td colspan="5" class="empty-note">Cargando…</td></tr></tbody></table></div>' +
    '</div>' +
    '<div class="panel" style="max-width:720px;">' +
    '<div class="panel-head"><h2>Nueva oferta</h2></div>' +
    '<form id="createOfertaForm" class="form-field-block" style="align-items:flex-end;">' +
    '<div class="field" style="flex:1; min-width:200px;"><label>Cliente / prospecto</label><input id="newOfertaCliente" required></div>' +
    '<div class="field" style="min-width:200px;"><label>Vincular a Sitio (opcional)</label><select id="newOfertaSite"><option value="">— sin vincular —</option></select></div>' +
    '<div class="field" style="min-width:180px;"><label>Tipo</label><select id="newOfertaTipo"><option value="OFERTA_DIRECTA">Oferta directa</option><option value="LICITACION_PUBLICA">Licitación pública</option></select></div>' +
    '<div class="field" style="flex:1; min-width:220px;"><label>Descripción / alcance</label><input id="newOfertaDescripcion"></div>' +
    '<div class="field" style="min-width:150px;"><label>Valor cotizado (COP)</label><input class="mono" id="newOfertaValor" type="text" inputmode="decimal" placeholder="12.500.000" title="Pesos colombianos. Puede escribir 12500000 o 12.500.000"></div>' +
    '<div class="field" style="min-width:150px;"><label>Fecha de envío</label><input type="date" id="newOfertaFechaEnvio"></div>' +
    '<div class="field" style="min-width:150px;"><label>Fecha de cierre</label><input type="date" id="newOfertaFechaCierre"></div>' +
    '<div class="field" style="min-width:180px;"><label>Responsable</label><input id="newOfertaResponsable"></div>' +
    '<div class="field" style="min-width:200px;"><label>Propuesta enviada (opcional)</label><input id="newOfertaFile" type="file" accept="application/pdf,image/*"></div>' +
    '<button class="btn primary" type="submit" id="createOfertaBtn">Crear</button>' +
    '</form>' +
    '<div class="status-line" id="createOfertaStatus" hidden style="padding:0 18px 14px;"></div>' +
    '</div>' +
    '<div class="panel">' +
    '<div class="panel-head"><h2>Ofertas</h2></div>' +
    '<div class="form-field-block">' +
    '<div class="field" style="min-width:170px;"><label>Estado</label><select id="filterOfertaEstado" onchange="applyComercialFilters_()"><option value="">Todos</option><option>Pendiente</option><option>Aprobada</option><option>Rechazada</option><option>Cierre</option></select></div>' +
    '<div class="field" style="min-width:200px;"><label>Cliente / Sitio</label><select id="filterOfertaSite" onchange="applyComercialFilters_()"><option value="">Todos</option></select></div>' +
    '<div class="field" style="min-width:180px;"><label>Tipo</label><select id="filterOfertaTipo" onchange="applyComercialFilters_()"><option value="">Todos</option><option value="OFERTA_DIRECTA">Oferta directa</option><option value="LICITACION_PUBLICA">Licitación pública</option></select></div>' +
    '<div class="field"><label>Desde</label><input type="date" id="filterOfertaDateFrom" onchange="applyComercialFilters_()"></div>' +
    '<div class="field"><label>Hasta</label><input type="date" id="filterOfertaDateTo" onchange="applyComercialFilters_()"></div>' +
    '</div>' +
    '<div style="overflow-x:auto;"><table>' +
    '<thead><tr><th>Cliente</th><th>Tipo</th><th>Valor</th><th>Envío</th><th>Cierre</th><th>Estado</th><th></th></tr></thead>' +
    '<tbody id="ofertasRows"><tr><td colspan="7" class="empty-note">Cargando…</td></tr></tbody>' +
    '</table></div>' +
    '</div>';

  document.getElementById('createOfertaForm').addEventListener('submit', handleCreateOfertaSubmit);
  ensureOfertaDetailModal_();

  callApi('listSites', 'GET', {}).then(function (sites) {
    state.sites = sites || [];
    var options = state.sites.map(function (s) {
      return '<option value="' + s.id + '">' + escapeHtml_(s.client_name + ' · ' + s.project_name) + '</option>';
    }).join('');
    document.getElementById('newOfertaSite').innerHTML = '<option value="">— sin vincular —</option>' + options;
    document.getElementById('filterOfertaSite').innerHTML = '<option value="">Todos</option>' + options;
  });

  loadOfertasAndRender_();
}

function loadOfertasAndRender_() {
  var cached = loadDraft_('mya_cache_ofertas');
  if (cached) {
    state.ofertas = cached;
    renderComercialDashboard_();
    applyComercialFilters_();
  }

  callApi('listOfertas', 'GET', {})
    .then(function (ofertas) {
      state.ofertas = ofertas || [];
      saveDraft_('mya_cache_ofertas', state.ofertas);
      renderComercialDashboard_();
      applyComercialFilters_();
    })
    .catch(function (err) {
      if (err.status === 402 || err.status === 403) return;
      if (!cached) {
        var tbody = document.getElementById('ofertasRows');
        if (tbody) tbody.innerHTML = '<tr><td colspan="7" class="empty-note">' + escapeHtml_(formatNetworkAwareError_(err)) + '</td></tr>';
      }
    });
}

function computeComercialStats_(ofertas) {
  var valueByEstado = { Pendiente: 0, Aprobada: 0, Rechazada: 0, Cierre: 0 };
  var resolved = 0, approved = 0, cierres = 0, responseDaysSum = 0, responseCount = 0;

  ofertas.forEach(function (o) {
    var v = parseFloat(o.valor_cotizado) || 0;
    valueByEstado[o.estado] = (valueByEstado[o.estado] || 0) + v;
    // «Cierre» (vencimiento por fecha) NO es una respuesta del cliente ni un rechazo: va a su propio indicador y no entra a la
    // conversión (decisiones = Aprobada + Rechazada) ni al tiempo promedio de respuesta.
    if (o.estado === 'Cierre') cierres++;
    if (o.estado === 'Aprobada' || o.estado === 'Rechazada') {
      resolved++;
      if (o.estado === 'Aprobada') approved++;
      var endIso = o.estado_changed_at;
      if (endIso && o.fecha_envio) {
        var days = (new Date(endIso) - new Date(o.fecha_envio)) / 86400000;
        if (!isNaN(days) && days >= 0) { responseDaysSum += days; responseCount++; }
      }
    }
  });

  return {
    valueByEstado: valueByEstado,
    pipelineValue: valueByEstado.Pendiente,
    wonValue: valueByEstado.Aprobada,
    cierresSinRespuesta: cierres,
    cierresValue: valueByEstado.Cierre,
    conversionRatePercent: resolved > 0 ? (approved / resolved * 100) : null,
    avgResponseDays: responseCount > 0 ? (responseDaysSum / responseCount) : null
  };
}

function fmtCOP_(v) {
  return '$ ' + Math.round(v || 0).toLocaleString('es-CO');
}

function renderComercialDashboard_() {
  var row = document.getElementById('comercialStatRow');
  if (!row) return;
  var stats = computeComercialStats_(state.ofertas);
  var counts = { Pendiente: 0, Aprobada: 0, Rechazada: 0, Cierre: 0 };
  state.ofertas.forEach(function (o) { counts[o.estado] = (counts[o.estado] || 0) + 1; });

  row.innerHTML =
    '<div class="stat-card"><div class="label">Funnel</div><div class="value" style="font-size:14px;">' +
    'Pendiente ' + counts.Pendiente + ' &middot; Aprobada ' + counts.Aprobada + ' &middot; Rechazada ' + counts.Rechazada + ' &middot; Cierre ' + counts.Cierre +
    '</div></div>' +
    '<div class="stat-card"><div class="label">Valor en pipeline</div><div class="value num">' + fmtCOP_(stats.pipelineValue) + '</div><div class="delta">Suma de ofertas Pendiente</div></div>' +
    '<div class="stat-card"><div class="label">Valor ganado</div><div class="value num">' + fmtCOP_(stats.wonValue) + '</div><div class="delta">Suma de ofertas Aprobada</div></div>' +
    '<div class="stat-card"><div class="label">Tasa de conversión</div><div class="value num">' + (stats.conversionRatePercent === null ? '—' : stats.conversionRatePercent.toFixed(1) + ' %') + '</div><div class="delta">Aprobadas / (aprobadas + rechazadas); no cuenta los cierres por vencimiento</div></div>' +
    '<div class="stat-card"><div class="label">Cierres sin respuesta</div><div class="value num">' + stats.cierresSinRespuesta + '</div><div class="delta">Vencieron por fecha, sin decisión del cliente (' + fmtCOP_(stats.cierresValue) + ')</div></div>' +
    '<div class="stat-card"><div class="label">Tiempo prom. de respuesta</div><div class="value num">' + (stats.avgResponseDays === null ? '—' : stats.avgResponseDays.toFixed(1) + ' d') + '</div><div class="delta">Envío &rarr; cambio de estado</div></div>';

  renderComercialMonthlyTable_();
}

function renderComercialMonthlyTable_() {
  var tbody = document.getElementById('comercialMonthlyRows');
  if (!tbody) return;
  var byMonth = {};
  state.ofertas.forEach(function (o) {
    if (!o.fecha_envio) return;
    var month = String(o.fecha_envio).slice(0, 7); // YYYY-MM
    if (!byMonth[month]) byMonth[month] = { Pendiente: { n: 0, v: 0 }, Aprobada: { n: 0, v: 0 }, Rechazada: { n: 0, v: 0 }, Cierre: { n: 0, v: 0 } };
    var v = parseFloat(o.valor_cotizado) || 0;
    byMonth[month][o.estado].n++;
    byMonth[month][o.estado].v += v;
  });
  var months = Object.keys(byMonth).sort().reverse();
  if (months.length === 0) {
    tbody.innerHTML = '<tr><td colspan="5" class="empty-note">Sin ofertas registradas todavía.</td></tr>';
    return;
  }
  tbody.innerHTML = months.map(function (m) {
    var row = byMonth[m];
    return '<tr><td class="mono">' + m + '</td>' + OFERTA_ESTADOS.map(function (e) {
      return '<td>' + row[e].n + ' &middot; ' + fmtCOP_(row[e].v) + '</td>';
    }).join('') + '</tr>';
  }).join('');
}

// ---------------------------------------------------------------
// Panel General — dashboard consolidado
//
// RBAC: "Sin acceso" para Técnico, mismo patrón frontend que Comercial (ver
// RESTRICTED_MODULES_ / renderRestrictedModuleNav_). No agrega ningún action
// de backend nuevo: solo consume listTransformers/listTests/listOfertas/
// listDocuments, que ya existen. listOfertas_/listDocuments_ ya rechazan a
// Técnico con 403 por su cuenta; listTransformers_/listTests_ se dejan
// abiertos a propósito (Técnico tiene Full en Equipos/Pruebas por su cuenta,
// según la matriz RBAC) — la protección de Panel General en sí sigue siendo
// 100% frontend, como Comercial.
//
// No duplica ningún cálculo: computeComercialStats_() es la MISMA función
// que usa el dashboard propio de Comercial, llamada tal cual aquí.
// Calibraciones no tiene todavía ningún semáforo ni acción de backend
// construida (sigue siendo placeholder puro), así que esa tarjeta muestra
// "Módulo pendiente" en vez de inventar un número.
// ---------------------------------------------------------------

function renderGeneralDashboardView_() {
  var body = document.getElementById('generalDashboardViewBody');
  if (!body) return;

  body.innerHTML =
    '<div class="stat-row" id="generalKpiRow"><div class="stat-card"><div class="label">Cargando&hellip;</div></div></div>' +
    '<div class="panel">' +
    '<div class="panel-head"><h2>Comercial</h2><span class="hint">Mismos números que el dashboard propio de Comercial</span></div>' +
    '<div class="stat-row" id="generalComercialRow"></div>' +
    '</div>' +
    '<div class="panel">' +
    '<div class="panel-head"><h2>Pruebas por mes</h2></div>' +
    '<div style="overflow-x:auto;"><table><thead><tr><th>Mes</th><th>TTR</th><th>Devanados</th><th>Aceite</th><th>Aislamiento</th><th>Total</th></tr></thead>' +
    '<tbody id="generalTestsMonthlyRows"><tr><td colspan="6" class="empty-note">Cargando&hellip;</td></tr></tbody></table></div>' +
    '</div>' +
    '<div class="panel">' +
    '<div class="panel-head"><h2>Documentos recientes</h2></div>' +
    '<div style="overflow-x:auto;"><table><thead><tr><th>Fecha</th><th>Cliente</th><th>Tipo</th><th>Nombre</th></tr></thead>' +
    '<tbody id="generalRecentDocsRows"><tr><td colspan="4" class="empty-note">Cargando&hellip;</td></tr></tbody></table></div>' +
    '</div>';

  loadGeneralDashboardAndRender_();
}

function renderGeneralDashboardFromData_(data) {
  renderGeneralKpis_(data.transformers, data.tests, data.calibraciones);
  renderGeneralComercialStats_(data.ofertas);
  renderGeneralTestsMonthlyTable_(data.tests);
  renderGeneralRecentDocuments_(data.documents, data.sites);
}

function loadGeneralDashboardAndRender_() {
  var cached = loadDraft_('mya_cache_general_dashboard');
  if (cached) renderGeneralDashboardFromData_(cached);

  Promise.all([
    callApi('listSites', 'GET', {}),
    callApi('listTransformers', 'GET', {}),
    callApi('listTests', 'GET', { light: 1 }),
    callApi('listOfertas', 'GET', {}),
    callApi('listDocuments', 'GET', {}),
    callApi('listCalibraciones', 'GET', {})
  ]).then(function (results) {
    var data = {
      sites: results[0] || [],
      transformers: results[1] || [],
      tests: results[2] || [],
      ofertas: results[3] || [],
      documents: results[4] || [],
      calibraciones: results[5] || []
    };
    saveDraft_('mya_cache_general_dashboard', data);
    renderGeneralDashboardFromData_(data);
  }).catch(function (err) {
    if (err.status === 402 || err.status === 403) return;
    if (!cached) {
      var row = document.getElementById('generalKpiRow');
      if (row) row.innerHTML = '<div class="stat-card"><div class="label">' + escapeHtml_(formatNetworkAwareError_(err)) + '</div></div>';
    }
  });
}

/** «AAAA-MM» de una fecha ISO según la hora de Colombia (UTC-5): a las 8 p. m. del último día del mes UTC ya marca el mes siguiente. */
function bogotaMonth_(iso) {
  var ms = Date.parse(iso);
  if (isNaN(ms)) return '';
  return new Date(ms - 5 * 3600 * 1000).toISOString().slice(0, 7);
}

function renderGeneralKpis_(transformers, tests, calibraciones) {
  var row = document.getElementById('generalKpiRow');
  if (!row) return;
  var activeCount = transformers.filter(function (t) { return (t.estado_equipo || 'Activo') === 'Activo'; }).length;
  var monthPrefix = bogotaMonth_(new Date().toISOString());
  // H-020: cuenta las pruebas ENVIADAS este mes (incluye borradores y rechazadas); un registro Histórico no es una prueba de este mes aunque se cargue hoy.
  var testsThisMonth = tests.filter(function (t) { return !isHistoric_(t) && bogotaMonth_(t.created_at) === monthPrefix; }).length;
  var porVencer = calibraciones.filter(function (c) { return c.estado === 'Por vencer'; }).length;
  var vencidos = calibraciones.filter(function (c) { return c.estado === 'Vencido'; }).length;

  // H-015: el propietario ve cuántas pruebas se certificaron por quien las registró/editó (no son revisión independiente).
  var autocertMes = tests.filter(function (t) { return t.autocertificada === true && t.revisado_at && bogotaMonth_(t.revisado_at) === monthPrefix; }).length;
  var autocertCard = state.role === 'Tecnico' ? '' :
    '<div class="stat-card"><div class="label">Autocertificadas este mes</div><div class="value num">' + autocertMes + '</div><div class="delta">Certificadas por quien las registró; revisar su motivo en el detalle</div></div>';

  row.innerHTML =
    '<div class="stat-card"><div class="label">Transformadores activos</div><div class="value num">' + activeCount + '</div><div class="delta">De ' + transformers.length + ' registrados en total</div></div>' +
    '<div class="stat-card"><div class="label">Pruebas del mes</div><div class="value num">' + testsThisMonth + '</div><div class="delta">Enviadas este mes (incluye borradores y rechazadas; sin históricos)</div></div>' +
    '<div class="stat-card"><div class="label">Calibraciones</div><div class="value" style="font-size:15px;">' + porVencer + ' por vencer &middot; ' + vencidos + ' vencidos</div><div class="delta">De ' + calibraciones.length + ' instrumentos en el catálogo</div></div>' + autocertCard;
}

function renderGeneralComercialStats_(ofertas) {
  var row = document.getElementById('generalComercialRow');
  if (!row) return;
  var stats = computeComercialStats_(ofertas);
  row.innerHTML =
    '<div class="stat-card"><div class="label">Valor en pipeline</div><div class="value num">' + fmtCOP_(stats.pipelineValue) + '</div><div class="delta">Suma de ofertas Pendiente</div></div>' +
    '<div class="stat-card"><div class="label">Valor ganado</div><div class="value num">' + fmtCOP_(stats.wonValue) + '</div><div class="delta">Suma de ofertas Aprobada</div></div>' +
    '<div class="stat-card"><div class="label">Tasa de conversión</div><div class="value num">' + (stats.conversionRatePercent === null ? '—' : stats.conversionRatePercent.toFixed(1) + ' %') + '</div><div class="delta">Aprobadas / (aprobadas + rechazadas)</div></div>';
}

function renderGeneralTestsMonthlyTable_(tests) {
  var tbody = document.getElementById('generalTestsMonthlyRows');
  if (!tbody) return;
  var byMonth = {};
  tests.forEach(function (t) {
    if (!t.created_at || isHistoric_(t)) return;
    var month = bogotaMonth_(t.created_at);
    if (!byMonth[month]) byMonth[month] = { TTR: 0, RESISTENCIA_DEVANADOS: 0, ACEITE_DIELECTRICO: 0, AISLAMIENTO: 0 };
    if (byMonth[month][t.test_type] !== undefined) byMonth[month][t.test_type]++;
  });
  var months = Object.keys(byMonth).sort().reverse();
  if (months.length === 0) {
    tbody.innerHTML = '<tr><td colspan="6" class="empty-note">Sin pruebas registradas todavía.</td></tr>';
    return;
  }
  tbody.innerHTML = months.map(function (m) {
    var row = byMonth[m];
    var total = row.TTR + row.RESISTENCIA_DEVANADOS + row.ACEITE_DIELECTRICO + row.AISLAMIENTO;
    return '<tr><td class="mono">' + m + '</td><td>' + row.TTR + '</td><td>' + row.RESISTENCIA_DEVANADOS + '</td><td>' + row.ACEITE_DIELECTRICO + '</td><td>' + row.AISLAMIENTO + '</td><td class="mono">' + total + '</td></tr>';
  }).join('');
}

function renderGeneralRecentDocuments_(documents, sites) {
  var tbody = document.getElementById('generalRecentDocsRows');
  if (!tbody) return;
  var recent = documents.slice().sort(function (a, b) { return new Date(b.created_at) - new Date(a.created_at); }).slice(0, 8);
  if (recent.length === 0) {
    tbody.innerHTML = '<tr><td colspan="4" class="empty-note">Sin documentos subidos todavía.</td></tr>';
    return;
  }
  tbody.innerHTML = recent.map(function (d) {
    var site = sites.filter(function (s) { return s.id === d.site_id; })[0];
    var siteLabel = site ? (site.client_name + ' · ' + site.project_name) : '—';
    return '<tr>' +
      '<td>' + fmtDate_(d.created_at) + '</td>' +
      '<td>' + escapeHtml_(siteLabel) + '</td>' +
      '<td><span class="pill neutral">' + escapeHtml_(DOCUMENT_CATEGORY_LABELS[d.category] || d.category) + '</span></td>' +
      '<td>' + escapeHtml_(d.file_name) + '</td>' +
      '</tr>';
  }).join('');
}

function applyComercialFilters_() {
  var tbody = document.getElementById('ofertasRows');
  if (!tbody) return;
  var estado = document.getElementById('filterOfertaEstado').value;
  var siteId = document.getElementById('filterOfertaSite').value;
  var tipo = document.getElementById('filterOfertaTipo').value;
  var dateFromEl = document.getElementById('filterOfertaDateFrom');
  var dateToEl = document.getElementById('filterOfertaDateTo');
  var dateFrom = dateFromEl.value ? new Date(dateFromEl.value) : null;
  var dateTo = dateToEl.value ? new Date(dateToEl.value + 'T23:59:59') : null;

  var rows = state.ofertas.filter(function (o) {
    if (estado && o.estado !== estado) return false;
    if (siteId && o.site_id !== siteId) return false;
    if (tipo && o.tipo !== tipo) return false;
    if (dateFrom || dateTo) {
      var envio = o.fecha_envio ? new Date(o.fecha_envio) : null;
      if (!envio) return false;
      if (dateFrom && envio < dateFrom) return false;
      if (dateTo && envio > dateTo) return false;
    }
    return true;
  });

  if (rows.length === 0) {
    tbody.innerHTML = '<tr><td colspan="7" class="empty-note">No hay ofertas que coincidan con el filtro.</td></tr>';
    return;
  }

  tbody.innerHTML = rows.slice().reverse().map(function (o) {
    return '<tr class="rowlink" onclick="openOfertaDetail_(\'' + o.id + '\')">' +
      '<td>' + escapeHtml_(o.cliente_nombre) + '</td>' +
      '<td>' + escapeHtml_(OFERTA_TIPO_LABELS[o.tipo] || o.tipo) + '</td>' +
      '<td class="mono">' + fmtCOP_(o.valor_cotizado) + '</td>' +
      '<td>' + fmtDate_(o.fecha_envio) + '</td>' +
      '<td>' + fmtDate_(o.fecha_cierre) + '</td>' +
      '<td><span class="pill ' + ofertaEstadoPillClass_(o.estado) + '">' + escapeHtml_(o.estado) + '</span></td>' +
      '<td>' + (o.site_id ? '' : '<span class="pill neutral" title="Sin vincular a un Sitio">Prospecto</span>') + '</td>' +
      '</tr>';
  }).join('');
}

function handleCreateOfertaSubmit(e) {
  e.preventDefault();
  var status = document.getElementById('createOfertaStatus');
  var btn = document.getElementById('createOfertaBtn');
  var cliente = document.getElementById('newOfertaCliente').value.trim();
  if (!cliente) { setStatus_(status, 'El cliente/prospecto es obligatorio', false, true); return; }
  var valorTxt = document.getElementById('newOfertaValor').value.trim();
  var valorNum = valorTxt === '' ? null : parseMoneyCOP_(valorTxt);
  if (valorTxt !== '' && isNaN(valorNum)) { setStatus_(status, 'El valor cotizado no es válido: use solo números, por ejemplo 12500000 o 12.500.000', false, true); return; }
  if (valorNum !== null && valorNum < 0) { setStatus_(status, 'El valor cotizado no puede ser negativo', false, true); return; }

  btn.disabled = true;
  setStatus_(status, 'Creando…', false);

  readFileAsBase64_(document.getElementById('newOfertaFile'))
    .then(function (file) {
      var body = {
        cliente_nombre: cliente,
        site_id: document.getElementById('newOfertaSite').value || null,
        tipo: document.getElementById('newOfertaTipo').value,
        descripcion: document.getElementById('newOfertaDescripcion').value.trim(),
        valor_cotizado: valorNum || null,
        fecha_envio: document.getElementById('newOfertaFechaEnvio').value || null,
        fecha_cierre: document.getElementById('newOfertaFechaCierre').value || null,
        responsable: document.getElementById('newOfertaResponsable').value.trim()
      };
      if (file) { body.file_base64 = file.base64; body.file_mime_type = file.mimeType; body.file_name = document.getElementById('newOfertaFile').files[0].name; }
      return callApi('createOferta', 'POST', body);
    })
    .then(function () {
      setStatus_(status, 'Oferta creada', true);
      document.getElementById('createOfertaForm').reset();
      loadOfertasAndRender_();
    })
    .catch(function (err) {
      if (err.status !== 402 && err.status !== 403) setStatus_(status, formatNetworkAwareError_(err), false, true);
    })
    .then(function () { btn.disabled = false; });
}

function ensureOfertaDetailModal_() {
  if (document.getElementById('ofertaDetailModal')) return;
  var backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';
  backdrop.id = 'ofertaDetailModalBackdrop';
  backdrop.addEventListener('click', closeOfertaDetailModal_);

  var modal = document.createElement('div');
  modal.className = 'modal';
  modal.id = 'ofertaDetailModal';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.innerHTML =
    '<div class="modal-head"><h3>Detalle de la oferta</h3><button type="button" class="modal-close" onclick="closeOfertaDetailModal_()" aria-label="Cerrar">&times;</button></div>' +
    '<div class="modal-body" id="ofertaDetailBody"></div>';

  document.body.appendChild(backdrop);
  document.body.appendChild(modal);
}

function openOfertaDetail_(id) {
  var oferta = state.ofertas.filter(function (o) { return o.id === id; })[0];
  if (!oferta) return;
  state.currentOfertaId = id;

  var siteLabel = '—';
  if (oferta.site_id) {
    var site = state.sites.filter(function (s) { return s.id === oferta.site_id; })[0];
    siteLabel = site ? (site.client_name + ' · ' + site.project_name) : oferta.site_id;
  }

  var siteLinkBlock = oferta.site_id
    ? '<div class="field"><label>Sitio vinculado</label><div>' + escapeHtml_(siteLabel) + '</div></div>'
    : '<div class="field"><label>Vincular a un Sitio</label>' +
      '<select id="linkOfertaSite"><option value="">Selecciona…</option>' +
      state.sites.map(function (s) { return '<option value="' + s.id + '">' + escapeHtml_(s.client_name + ' · ' + s.project_name) + '</option>'; }).join('') +
      '</select>' +
      '<button type="button" class="btn" style="margin-top:8px;" onclick="handleLinkOfertaToSite_()">Vincular (mueve los adjuntos a la carpeta del cliente)</button></div>';

  // Primera decisión: sin motivo. Una decisión ya tomada (Aprobada/Rechazada) solo se reabre o se cambia CON motivo (queda en la bitácora).
  var estadoActionsBlock = oferta.estado_real === 'Pendiente'
    ? '<button type="button" class="btn primary" onclick="handleOfertaEstadoChange_(\'Aprobada\')">Aprobar</button>' +
      '<button type="button" class="btn" onclick="handleOfertaEstadoChange_(\'Rechazada\')">Rechazar</button>'
    : ((oferta.estado_real === 'Aprobada' || oferta.estado_real === 'Rechazada')
      ? '<button type="button" class="btn" onclick="handleOfertaEstadoChange_(\'Pendiente\')">Reabrir (volver a Pendiente)</button>' +
        '<button type="button" class="btn" onclick="handleOfertaEstadoChange_(\'' + (oferta.estado_real === 'Aprobada' ? 'Rechazada' : 'Aprobada') + '\')">Cambiar a ' + (oferta.estado_real === 'Aprobada' ? 'Rechazada' : 'Aprobada') + '</button>' +
        '<div class="field-note">Cambiar una decisión ya tomada pide un motivo y queda registrado.</div>'
      : (oferta.estado === 'Cierre' ? '<div class="field-note">Cierre por vencimiento de la fecha: no es una respuesta del cliente. Para reabrirla corrija la fecha de cierre.</div>' : ''));

  var tipoOptions = Object.keys(OFERTA_TIPO_LABELS).map(function (k) { return '<option value="' + escapeHtml_(k) + '"' + (k === oferta.tipo ? ' selected' : '') + '>' + escapeHtml_(OFERTA_TIPO_LABELS[k]) + '</option>'; }).join('');
  var editBlock = '<details class="field"><summary>Corregir datos de la oferta</summary>' +
    '<div class="field"><label>Cliente / prospecto</label><input id="editOfertaCliente" value="' + escapeHtml_(oferta.cliente_nombre || '') + '"></div>' +
    '<div class="field"><label>Tipo</label><select id="editOfertaTipo">' + tipoOptions + '</select></div>' +
    '<div class="field"><label>Descripción</label><input id="editOfertaDescripcion" value="' + escapeHtml_(oferta.descripcion || '') + '"></div>' +
    '<div class="field"><label>Valor cotizado (COP)</label><input id="editOfertaValor" inputmode="numeric" value="' + escapeHtml_(oferta.valor_cotizado == null ? '' : String(oferta.valor_cotizado)) + '"></div>' +
    '<div class="field"><label>Fecha de envío</label><input type="date" id="editOfertaEnvio" value="' + escapeHtml_(String(oferta.fecha_envio || '').slice(0, 10)) + '"></div>' +
    '<div class="field"><label>Fecha de cierre</label><input type="date" id="editOfertaCierre" value="' + escapeHtml_(String(oferta.fecha_cierre || '').slice(0, 10)) + '"></div>' +
    '<div class="field"><label>Responsable</label><input id="editOfertaResponsable" value="' + escapeHtml_(oferta.responsable || '') + '"></div>' +
    '<button type="button" class="btn" onclick="handleSaveOfertaFields_()">Guardar corrección</button>' +
    '<div class="field-note">Cada cambio queda en la bitácora con el valor anterior, el nuevo, el usuario y la fecha.</div></details>';

  var contratoBlock = oferta.estado_real === 'Aprobada'
    ? '<div class="field"><label>Contrato / orden de compra' + (oferta.adjunto_contrato_url ? ' (ya subido, <a href="' + oferta.adjunto_contrato_url + '" target="_blank" rel="noopener">verlo</a>)' : '') + '</label>' +
      '<input id="ofertaContratoFile" type="file" accept="application/pdf,image/*">' +
      '<button type="button" class="btn" style="margin-top:8px;" onclick="handleUploadOfertaContrato_()">Subir contrato</button></div>'
    : '';

  var bitacoraHtml = oferta.bitacora.length === 0
    ? '<div class="empty-note">Sin notas de seguimiento todavía.</div>'
    : oferta.bitacora.slice().reverse().map(function (n) {
        return '<div style="padding:8px 0; border-bottom:1px solid var(--border);">' +
          '<div style="font-size:11px; color:var(--text-muted);">' + fmtDate_(n.fecha) + ' &middot; ' + escapeHtml_(n.autor) + '</div>' +
          '<div>' + escapeHtml_(n.nota) + '</div></div>';
      }).join('');

  document.getElementById('ofertaDetailBody').innerHTML =
    '<div class="field"><label>Cliente / prospecto</label><div>' + escapeHtml_(oferta.cliente_nombre) + '</div></div>' +
    siteLinkBlock +
    '<div class="field"><label>Tipo</label><div>' + escapeHtml_(OFERTA_TIPO_LABELS[oferta.tipo] || oferta.tipo) + '</div></div>' +
    '<div class="field"><label>Descripción</label><div>' + escapeHtml_(oferta.descripcion || '—') + '</div></div>' +
    '<div class="field"><label>Valor cotizado</label><div>' + fmtCOP_(oferta.valor_cotizado) + '</div></div>' +
    '<div class="field"><label>Envío / Cierre</label><div>' + fmtDate_(oferta.fecha_envio) + ' &rarr; ' + fmtDate_(oferta.fecha_cierre) + '</div></div>' +
    '<div class="field"><label>Responsable</label><div>' + escapeHtml_(oferta.responsable || '—') + '</div></div>' +
    '<div class="field"><label>Propuesta enviada</label><div>' + (oferta.adjunto_propuesta_url ? '<a href="' + oferta.adjunto_propuesta_url + '" target="_blank" rel="noopener">Ver / descargar</a>' : '—') + '</div></div>' +
    '<div class="field"><label>Estado</label><div><span class="pill ' + ofertaEstadoPillClass_(oferta.estado) + '">' + escapeHtml_(oferta.estado) + '</span></div></div>' +
    (estadoActionsBlock ? '<div class="field">' + estadoActionsBlock + '</div>' : '') +
    contratoBlock +
    editBlock +
    '<div class="field"><label>Bitácora de seguimiento</label>' + bitacoraHtml + '</div>' +
    '<div class="field"><label>Agregar nota</label><input id="ofertaNuevaNota">' +
    '<button type="button" class="btn" style="margin-top:8px;" onclick="handleAddOfertaNota_()">Agregar</button></div>' +
    (state.role === 'Administrador'
      ? '<button type="button" class="btn" style="margin-top:4px; color:var(--danger); border-color:var(--danger-border);" onclick="handleDeleteOferta_()">Eliminar oferta</button>'
      : '') +
    '<span class="status-line" id="ofertaDetailStatus" hidden></span>';

  document.getElementById('ofertaDetailModal').classList.add('open');
  document.getElementById('ofertaDetailModalBackdrop').classList.add('open');
}

function closeOfertaDetailModal_() {
  document.getElementById('ofertaDetailModal').classList.remove('open');
  document.getElementById('ofertaDetailModalBackdrop').classList.remove('open');
  state.currentOfertaId = null;
}

function refreshOfertaDetailAfterChange_() {
  loadOfertasAndRender_();
  var id = state.currentOfertaId;
  callApi('listOfertas', 'GET', {}).then(function (ofertas) {
    state.ofertas = ofertas || [];
    renderComercialDashboard_();
    applyComercialFilters_();
    if (id) openOfertaDetail_(id);
  });
}

function handleOfertaEstadoChange_(estado) {
  var id = state.currentOfertaId;
  if (!id) return;
  var oferta = state.ofertas.filter(function (o) { return o.id === id; })[0];
  var statusEl = document.getElementById('ofertaDetailStatus');
  var decidida = oferta && (oferta.estado_real === 'Aprobada' || oferta.estado_real === 'Rechazada');
  // Decisión ya tomada: se pide el motivo antes de enviar (el backend también lo exige).
  var getMotivo = decidida
    ? appPrompt_((estado === 'Pendiente' ? 'Reabrir la oferta' : 'Cambiar la decisión a ' + estado) + ' (hoy: ' + oferta.estado_real + ').\n\nEscriba el motivo (mínimo 10 letras o números):', 'Confirmar', 'Ej.: el cliente retiró su rechazo por correo')
    : Promise.resolve('');
  getMotivo.then(function (motivo) {
    if (decidida && !motivo) return;
    setStatus_(statusEl, 'Guardando…', false);
    var payload = { id: id, estado: estado };
    if (motivo) payload.motivo = motivo;
    return callApi('updateOferta', 'POST', payload)
      .then(function () { refreshOfertaDetailAfterChange_(); })
      .catch(function (err) {
        if (err.status !== 402 && err.status !== 403) setStatus_(statusEl, formatNetworkAwareError_(err), false, true);
      });
  });
}

/** Corrección de campos de una oferta: se envían todos y el backend solo registra y escribe los que cambiaron de verdad. */
function handleSaveOfertaFields_() {
  var id = state.currentOfertaId;
  if (!id) return;
  var statusEl = document.getElementById('ofertaDetailStatus');
  var cliente = document.getElementById('editOfertaCliente').value.trim();
  if (!cliente) { setStatus_(statusEl, 'El cliente / prospecto no puede quedar vacío.', false, true); return; }
  var valorTxt = document.getElementById('editOfertaValor').value.trim();
  var valor = valorTxt === '' ? '' : parseMoneyCOP_(valorTxt);
  if (valorTxt !== '' && (isNaN(valor) || valor < 0)) { setStatus_(statusEl, 'El valor cotizado no es un número válido.', false, true); return; }
  setStatus_(statusEl, 'Guardando…', false);
  callApi('updateOferta', 'POST', {
    id: id,
    cliente_nombre: cliente,
    tipo: document.getElementById('editOfertaTipo').value,
    descripcion: document.getElementById('editOfertaDescripcion').value.trim(),
    valor_cotizado: valor,
    fecha_envio: document.getElementById('editOfertaEnvio').value || '',
    fecha_cierre: document.getElementById('editOfertaCierre').value || '',
    responsable: document.getElementById('editOfertaResponsable').value.trim()
  })
    .then(function () { refreshOfertaDetailAfterChange_(); })
    .catch(function (err) {
      if (err.status !== 402 && err.status !== 403) setStatus_(statusEl, formatNetworkAwareError_(err), false, true);
    });
}

function handleLinkOfertaToSite_() {
  var id = state.currentOfertaId;
  var siteId = document.getElementById('linkOfertaSite').value;
  if (!id || !siteId) return;
  var statusEl = document.getElementById('ofertaDetailStatus');
  setStatus_(statusEl, 'Vinculando…', false);
  callApi('updateOferta', 'POST', { id: id, site_id: siteId })
    .then(function () { refreshOfertaDetailAfterChange_(); })
    .catch(function (err) {
      if (err.status !== 402 && err.status !== 403) setStatus_(statusEl, formatNetworkAwareError_(err), false, true);
    });
}

function handleUploadOfertaContrato_() {
  var id = state.currentOfertaId;
  var fileInput = document.getElementById('ofertaContratoFile');
  if (!id || !fileInput.files[0]) return;
  var statusEl = document.getElementById('ofertaDetailStatus');
  setStatus_(statusEl, 'Subiendo…', false);
  readFileAsBase64_(fileInput)
    .then(function (file) {
      return callApi('updateOferta', 'POST', { id: id, file_base64: file.base64, file_mime_type: file.mimeType, file_name: fileInput.files[0].name, file_slot: 'contrato' });
    })
    .then(function () { refreshOfertaDetailAfterChange_(); })
    .catch(function (err) {
      if (err.status !== 402 && err.status !== 403) setStatus_(statusEl, formatNetworkAwareError_(err), false, true);
    });
}

/** Solo Administrador — el botón ni se pinta para otros roles (ver
 *  openOfertaDetail_), y el backend lo vuelve a exigir. */
function handleDeleteOferta_() {
  var id = state.currentOfertaId;
  if (!id) return;
  var oferta = state.ofertas.filter(function (o) { return o.id === id; })[0];
  if (!oferta) return;
  appConfirm_('¿Eliminar la oferta de "' + oferta.cliente_nombre + '"? Esta acción no se puede deshacer.', 'Eliminar').then(function (ok) {
    if (!ok) return;
    callApi('deleteOferta', 'POST', { id: id })
      .then(function () {
        closeOfertaDetailModal_();
        loadOfertasAndRender_();
      })
      .catch(function (err) {
        if (err.status === 402 || err.status === 403) return;
        appAlert_('No se pudo eliminar: ' + err.message);
      });
  });
}

function handleAddOfertaNota_() {
  var id = state.currentOfertaId;
  var notaInput = document.getElementById('ofertaNuevaNota');
  var nota = notaInput.value.trim();
  if (!id || !nota) return;
  var statusEl = document.getElementById('ofertaDetailStatus');
  setStatus_(statusEl, 'Guardando…', false);
  callApi('addOfertaNota', 'POST', { id: id, nota: nota })
    .then(function () { refreshOfertaDetailAfterChange_(); })
    .catch(function (err) {
      if (err.status !== 402 && err.status !== 403) setStatus_(statusEl, formatNetworkAwareError_(err), false, true);
    });
}

// ---------------------------------------------------------------
// Inicialización
// ---------------------------------------------------------------

document.addEventListener('DOMContentLoaded', function () {
  document.getElementById('loginForm').addEventListener('submit', handleLoginSubmit);
  document.getElementById('changePasswordForm').addEventListener('submit', handleChangePasswordSubmit);
  document.getElementById('createSiteForm').addEventListener('submit', handleCreateSiteSubmit);
  document.getElementById('createTransformerForm').addEventListener('submit', handleCreateTransformerSubmit);
  document.getElementById('editSiteForm').addEventListener('submit', handleEditSiteSubmit);
  document.getElementById('editTransformerForm').addEventListener('submit', handleEditTransformerSubmit);
  document.getElementById('regenerateReportForm').addEventListener('submit', handleRegenerateReportSubmit_);
  document.getElementById('operatorNameForm').addEventListener('submit', handleOperatorNameSubmit_);

  document.querySelectorAll('.nav-item[data-view], .bottom-nav-item[data-view], .action-sheet-item[data-view]').forEach(function (el) {
    el.addEventListener('click', function () {
      // H-014: «Detalle» sin un equipo abierto (p. ej. tras recargar) mostraba una pantalla vacía con botones activos: se lleva a elegir equipo.
      if (el.dataset.view === 'detail' && !state.currentTransformer) {
        showToast_('Primero elige un equipo para ver su detalle', 'error');
        showView(state.currentSiteId ? 'dashboard' : 'sites');
        return;
      }
      showView(el.dataset.view);
    });
  });

  document.getElementById('bottomNavFab').addEventListener('click', function () { openTestActionSheet_(); });
  document.getElementById('bottomNavMoreBtn').addEventListener('click', function () { openMoreActionSheet_(); });
  document.getElementById('testSheetBackdrop').addEventListener('click', function () { closeActionSheet_('testActionSheet'); });
  document.getElementById('moreSheetBackdrop').addEventListener('click', function () { closeActionSheet_('moreActionSheet'); });
  document.getElementById('contextModalBackdrop').addEventListener('click', function () { closeContextModal_(); });
  document.getElementById('editSiteModalBackdrop').addEventListener('click', function () { closeEditSiteModal_(); });
  document.getElementById('editTransformerModalBackdrop').addEventListener('click', function () { closeEditTransformerModal_(); });
  document.getElementById('regenerateReportModalBackdrop').addEventListener('click', function () { closeRegenerateReportModal_(); });

  buildOilDgaGrid_();
  buildOilPcbGrid_();

  attachRippleDelegation_();

  // Sesión persistente: si sessionStorage trae un token de esta misma pestaña
  // (sobrevive a un refresh, muere al cerrar el navegador), se usa directo sin
  // pedir credenciales de nuevo. Si el token ya no es válido, la primera
  // llamada a callApi() lo detecta (403) y fuerza logout igual que siempre.
  var session = loadSession_();
  if (session && session.token) {
    state.token = session.token;
    state.username = session.username;
    state.role = session.role;
    state.allowedApps = session.allowedApps || [];
    document.getElementById('sidebarUserName').textContent = state.username;
    document.getElementById('sidebarRole').textContent = state.role;
    document.getElementById('dashboardTenantLabel').textContent = state.username + ' · ' + state.role;
    renderAdminNavAndPanel();
    renderRestrictedModuleNav_();
    ensureOperatorName_();
    loadSitesAndShow_();
  } else {
    showView('login');
  }
});

// ---------------------------------------------------------------
// Hojas de acciones (bottom sheets): "Nueva prueba" y "Más"
// ---------------------------------------------------------------

function backdropIdFor_(sheetId) {
  return sheetId === 'testActionSheet' ? 'testSheetBackdrop' : 'moreSheetBackdrop';
}

function openActionSheet_(sheetId) {
  document.getElementById(sheetId).classList.add('open');
  document.getElementById(backdropIdFor_(sheetId)).classList.add('open');
}

function closeActionSheet_(sheetId) {
  var sheet = document.getElementById(sheetId);
  if (sheet) sheet.classList.remove('open');
  var backdrop = document.getElementById(backdropIdFor_(sheetId));
  if (backdrop) backdrop.classList.remove('open');
}

function openTestActionSheet_() {
  var hasEquipment = !!state.currentTransformer;
  var subtitle = document.getElementById('testSheetSubtitle');
  subtitle.textContent = hasEquipment
    ? state.currentTransformer.serial_number + ' · elige el tipo de prueba'
    : 'Elige un tipo de prueba — te pedirá cliente y equipo si aún no los has seleccionado';
  openActionSheet_('testActionSheet');
}

function openMoreActionSheet_() {
  document.getElementById('moreSheetUser').textContent = (state.username || '—') + ' · ' + (state.role || '—');
  openActionSheet_('moreActionSheet');
}

// ---------------------------------------------------------------
// Microinteracción: ripple táctil (delegado, cubre elementos re-renderizados)
// ---------------------------------------------------------------

function attachRippleDelegation_() {
  var selector = '.btn, .nav-item, .tap-chip, .bottom-nav-item, .bottom-nav-fab, .action-sheet-item, .modal-list-item';
  document.addEventListener('pointerdown', function (e) {
    var el = e.target.closest(selector);
    if (!el || el.disabled) return;
    var rect = el.getBoundingClientRect();
    var size = Math.max(rect.width, rect.height);
    var ripple = document.createElement('span');
    ripple.className = 'ripple';
    ripple.style.width = ripple.style.height = size + 'px';
    ripple.style.left = (e.clientX - rect.left - size / 2) + 'px';
    ripple.style.top = (e.clientY - rect.top - size / 2) + 'px';
    el.appendChild(ripple);
    ripple.addEventListener('animationend', function () { ripple.remove(); });
  });
}

// ---------------------------------------------------------------
// Brief v13.1 — «Cargar prueba anterior» (estado «Histórico»).
// Solo el Administrador la ve y la usa (el servidor también lo exige). Un Histórico NUNCA pasa por certificar, no genera PDF ni consume N.º de
// informe: son datos de pruebas que la propia empresa hizo en años anteriores, cargados a mano con su FECHA REAL (`fecha_prueba`). Se validan con los
// mismos motores que los formularios (el servidor calcula error %, desbalance %, DAR, IP) pero sin veredicto: el resultado que se muestra es «Histórico».
// ---------------------------------------------------------------
var HIST_TYPES_ = [['TTR', 'TTR'], ['RESISTENCIA_DEVANADOS', 'Resistencia de devanados'], ['AISLAMIENTO', 'Resistencia de aislamiento'], ['ACEITE_DIELECTRICO', 'Aceite dieléctrico']];
var HIST_COMBOS_ = ['AT-BT', 'AT-Tierra', 'BT-Tierra'];
var HIST_OIL_COLORS_ = ['0.5', '1.0', '1.5', '2.0', '2.5', '3.0', '3.5', '4.0', '4.5', '5.0', '5.5', '6.0', '6.5', '7.0', '7.5', '8.0'];
var HIST_AROCLORES_ = ['aroclor_1016', 'aroclor_1221', 'aroclor_1232', 'aroclor_1242', 'aroclor_1248', 'aroclor_1254', 'aroclor_1260'];
var histEditingId_ = null;
var histSaving_ = false;

function isHistoric_(t) { return !!t && (t.estado_certificacion || '') === 'Histórico'; }
/** Fecha con la que se muestra y se agrupa una prueba: la fecha REAL de un Histórico; para las demás, la de registro. */
function testDateOf_(t) { return (t && t.fecha_prueba) ? t.fecha_prueba : (t && t.created_at); }
function testDateMs_(t) {
  var d = testDateOf_(t);
  if (typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d)) return new Date(d + 'T12:00:00').getTime();
  var ms = new Date(d).getTime();
  return isNaN(ms) ? 0 : ms;
}
/** Pruebas que el usuario actual puede ver: el Técnico nunca ve los Históricos (el servidor tampoco los manda; esto cubre la caché del navegador). */
function visibleTests_() {
  return (state.currentTests || []).filter(function (t) { return !(state.role === 'Tecnico' && isHistoric_(t)); });
}

function hfEsc_(v) { return escapeHtml_(v == null ? '' : String(v)); }
function hfField_(id, label, value, extra) {
  return '<div class="field"><label for="' + id + '">' + label + '</label><input id="' + id + '" class="mono" type="text" inputmode="decimal" autocomplete="off" value="' + hfEsc_(value) + '"' + (extra || '') + '></div>';
}
function hfSelect_(id, label, options, value) {
  return '<div class="field"><label for="' + id + '">' + label + '</label><select id="' + id + '">' + options.map(function (o) {
    var v = Array.isArray(o) ? o[0] : o, l = Array.isArray(o) ? o[1] : o;
    return '<option value="' + hfEsc_(v) + '"' + (String(v) === String(value == null ? '' : value) ? ' selected' : '') + '>' + hfEsc_(l) + '</option>';
  }).join('') + '</select></div>';
}
function hfRow_(cols) { return '<div style="display:grid; grid-template-columns:repeat(' + cols.length + ', minmax(0, 1fr)); gap:10px;">' + cols.join('') + '</div>'; }
function hfNum_(id) { var el = document.getElementById(id); return el && String(el.value).trim() !== '' ? parseDecimal_(el.value) : null; }
function hfVal_(id) { var el = document.getElementById(id); return el ? el.value : ''; }
function hfTapOptions_() {
  var t = state.currentTransformer || {}, cfg = t.tap_config || {};
  var positions = (cfg.positions || []).map(function (p) { return p.position; });
  if (!positions.length) positions = [1];
  var nominal = Number(t.posicion_tap_nominal) || cfg.neutralPosition || positions[0];
  return { positions: positions, nominal: nominal };
}
function hfPhaseLabels_(keys) { return keys.length === 1 ? ['Valor'] : ['U', 'V', 'W']; }

function openHistoricModal_(editId) {
  if (state.role !== 'Administrador') return;
  var test = editId ? (state.currentTests || []).filter(function (t) { return t.id === editId; })[0] : null;
  histEditingId_ = test ? test.id : null;
  var t = state.currentTransformer || {};
  document.getElementById('histModalTitle').textContent = test ? 'Editar prueba anterior (Histórico)' : 'Cargar prueba anterior';
  var minYear = Number(t.manufacture_year) || 1950;
  var today = new Date(); var todayIso = today.getFullYear() + '-' + String(today.getMonth() + 1).padStart(2, '0') + '-' + String(today.getDate()).padStart(2, '0');
  var typeOptions = HIST_TYPES_.map(function (o) { return '<option value="' + o[0] + '"' + (test && test.test_type === o[0] ? ' selected' : '') + '>' + o[1] + '</option>'; }).join('');
  document.getElementById('histCommon').innerHTML =
    '<div class="field"><label for="hfType">Tipo de prueba</label><select id="hfType"' + (test ? ' disabled' : '') + ' onchange="renderHistoricFields_(this.value, null)">' + typeOptions + '</select></div>' +
    hfRow_([
      '<div class="field"><label for="hfDate">Fecha real de la prueba (obligatoria)</label><input id="hfDate" type="date" min="' + minYear + '-01-01" max="' + todayIso + '" value="' + hfEsc_(test ? test.fecha_prueba : '') + '"></div>',
      '<div class="field"><label for="hfNumero">N.º del informe original (opcional)</label><input id="hfNumero" maxlength="60" autocomplete="off" value="' + hfEsc_(test ? test.numero_informe_origen : '') + '"></div>'
    ]) +
    '<div class="field"><label for="hfInstrument">Instrumento (opcional)</label><input id="hfInstrument" maxlength="120" autocomplete="off" value="' + hfEsc_(test ? test.instrument_used : '') + '"></div>';
  document.getElementById('histFileNote').textContent = test && test.attachment_url ? 'Ya tiene documento fuente. Si adjuntas otro, lo reemplaza.' : 'Documento fuente (PDF o foto, opcional). Sin él, el registro queda marcado «sin documento fuente».';
  document.getElementById('hfFile').value = '';
  renderHistoricFields_(test ? test.test_type : 'TTR', test ? test.raw_readings : null);
  setStatus_(document.getElementById('histStatus'), '', false);
  document.getElementById('histModal').classList.add('open');
  document.getElementById('histModalBackdrop').classList.add('open');
}

function closeHistoricModal_() {
  document.getElementById('histModal').classList.remove('open');
  document.getElementById('histModalBackdrop').classList.remove('open');
  histEditingId_ = null;
}

function renderHistoricFields_(type, raw) {
  var box = document.getElementById('histFields');
  var html = '';
  var tapInfo = hfTapOptions_();
  function tapSelect_(id, selected) {
    return hfSelect_(id, 'TAP (por defecto el nominal)', tapInfo.positions.map(function (p) { return [p, 'TAP ' + p + (p === tapInfo.nominal ? ' (nominal)' : '')]; }), selected != null ? selected : tapInfo.nominal);
  }
  if (type === 'TTR') {
    var keys = getPhaseKeys(), labels = hfPhaseLabels_(keys);
    var tap = tapInfo.nominal, vals = {};
    if (raw && raw.measurements) { tap = Number(Object.keys(raw.measurements)[0]); vals = raw.measurements[String(tap)] || {}; }
    html += tapSelect_('hf_ttr_tap', tap) + '<div class="field-note">Relación medida en ese TAP (adimensional). El error % lo calcula la aplicación.</div>' +
      hfRow_(keys.map(function (k, i) { return hfField_('hf_ttr_' + i, 'Relación medida ' + labels[i], vals[k] ? vals[k].measuredRatio : ''); }));
  } else if (type === 'RESISTENCIA_DEVANADOS') {
    var atKeys = getPhaseKeys().map(function (k) { return TTR_TO_WR_PHASE_MAP[k] || k; }), btKeys = getSecondaryPhaseKeys_();
    var atL = hfPhaseLabels_(atKeys), btL = hfPhaseLabels_(btKeys);
    var m0 = raw && raw.measurements && raw.measurements[0] ? raw.measurements[0] : null, sec = raw && raw.secondary ? raw.secondary : null;
    html += '<div class="field-note">Resistencias en ohmios (Ω). Digita el lado AT, el BT o ambos; cada lado con su temperatura de devanado.</div>' +
      tapSelect_('hf_wr_tap', m0 ? m0.tapPosition : null) +
      '<strong>Alta tensión (AT)</strong>' +
      hfRow_([hfField_('hf_wr_at_temp', 'Temp. devanado (°C)', m0 ? m0.windingTemperatureC : '')].concat(atKeys.map(function (k, i) { return hfField_('hf_wr_at_' + i, atL[i] + ' (Ω)', m0 && m0.phases[k] ? m0.phases[k].resistanceOhm : ''); }))) +
      '<strong>Baja tensión (BT)</strong>' +
      hfRow_([hfField_('hf_wr_bt_temp', 'Temp. devanado (°C)', sec ? sec.windingTemperatureC : '')].concat(btKeys.map(function (k, i) { return hfField_('hf_wr_bt_' + i, btL[i] + ' (Ω)', sec && sec.phases[k] ? sec.phases[k].resistanceOhm : ''); })));
  } else if (type === 'AISLAMIENTO') {
    var ms = raw && raw.measurements ? raw.measurements : {};
    html += '<div class="field-note">Método completo: R a 30 s, 60 s y 10 min en MΩ. El DAR y el IP los calcula la aplicación.</div>' +
      hfRow_([hfField_('hf_ai_v', 'Tensión de prueba (V)', raw ? raw.tension_prueba_v : 1000), hfField_('hf_ai_temp', 'Temp. devanado (°C)', raw ? raw.windingTemperatureC : '')]);
    HIST_COMBOS_.forEach(function (c, ci) {
      var m = ms[c] || {};
      html += '<strong>' + c + '</strong>' + hfRow_([hfField_('hf_ai_' + ci + '_0', 'R 30 s (MΩ)', m.r30sMegaohm), hfField_('hf_ai_' + ci + '_1', 'R 60 s (MΩ)', m.r60sMegaohm), hfField_('hf_ai_' + ci + '_2', 'R 10 min (MΩ)', m.r10minMegaohm)]);
    });
  } else {
    var o = raw || {};
    var pcbOn = raw ? !!o.pcb_realizado : false, fqOn = raw ? !!o.fisicoquimico_realizado : true;
    html += '<label class="check-line"><input type="checkbox" id="hf_oil_fq"' + (fqOn ? ' checked' : '') + '> Fisicoquímico</label>' +
      hfRow_([hfField_('hf_oil_agua', 'Agua (ppm)', o.agua_ppm), hfField_('hf_oil_rigidez', 'Rigidez dieléctrica (kV)', o.rigidez_dielectrica_kv)]) +
      hfSelect_('hf_oil_rigidez_m', 'Rigidez — método y separación de electrodos', [['', '— sin registrar —'], ['D877', 'ASTM D877'], ['D1816_1MM', 'ASTM D1816 · 1 mm'], ['D1816_2MM', 'ASTM D1816 · 2 mm']], o.rigidez_metodo || '') +
      hfRow_([hfField_('hf_oil_tension', 'Tensión interfacial (dinas/cm)', o.tension_interfacial_dinas_cm), hfField_('hf_oil_acidez', 'Número ácido (mg KOH/g)', o.numero_acido_mg_koh_g), hfField_('hf_oil_densidad', 'Densidad relativa', o.densidad_relativa)]) +
      hfRow_([hfSelect_('hf_oil_color', 'Color ASTM', [['', '—']].concat(HIST_OIL_COLORS_), o.color_astm || ''),
        hfSelect_('hf_oil_examen', 'Aspecto (examen visual)', [['', '— sin observar —'], 'Claro, sin partículas', 'Con partículas en suspensión', 'Con sedimentos', 'Turbio'], o.examen_visual || '')]) +
      '<label class="check-line"><input type="checkbox" id="hf_oil_pcb"' + (pcbOn ? ' checked' : '') + ' onchange="histToggleOilPcb_()"> PCB</label>' +
      '<div id="hf_oil_pcb_box"' + (pcbOn ? '' : ' hidden') + ' style="display:' + (pcbOn ? 'flex' : 'none') + '; flex-direction:column; gap:10px;">' +
      hfSelect_('hf_oil_pcb_m', 'Método de análisis (obligatorio)', [['', 'Seleccione el método…']].concat(OIL_PCB_METODOS_), OIL_PCB_METODOS_.indexOf(o.pcb_metodo) !== -1 ? o.pcb_metodo : '') +
      hfRow_([hfSelect_('hf_oil_pcb_res', 'Resultado', [['no', 'Cuantificado'], ['si', 'No cuantificado (< límite)']], o.pcb_menor_que ? 'si' : 'no'), hfField_('hf_oil_pcb_lim', 'Límite de cuantificación (< mg/kg)', o.pcb_limite_cuantificacion)]) +
      hfRow_(HIST_AROCLORES_.slice(0, 4).map(function (k) { return hfField_('hf_oil_' + k, k.replace('aroclor_', 'Aroclor ') + ' (ppm)', o[k]); })) +
      hfRow_(HIST_AROCLORES_.slice(4).map(function (k) { return hfField_('hf_oil_' + k, k.replace('aroclor_', 'Aroclor ') + ' (ppm)', o[k]); })) +
      '</div>';
  }
  box.innerHTML = html;
}

function histToggleOilPcb_() {
  var on = document.getElementById('hf_oil_pcb').checked;
  var b = document.getElementById('hf_oil_pcb_box');
  b.hidden = !on; b.style.display = on ? 'flex' : 'none';
}

/** Arma las lecturas del servidor desde el formulario; devuelve {readings} o {error}. Lecturas > 0, sin ceros sembrados. */
function histBuildReadings_(type) {
  function need(id, what) { var v = hfNum_(id); return (v === null || isNaN(v) || v <= 0) ? null : v; }
  if (type === 'TTR') {
    var keys = getPhaseKeys(), labels = hfPhaseLabels_(keys), ph = {};
    for (var i = 0; i < keys.length; i++) {
      var v = need('hf_ttr_' + i);
      if (v === null) return { error: 'Digite la relación medida de todas las fases (mayor que 0): falta ' + labels[i] };
      ph[keys[i]] = { measuredRatio: v, excitationCurrentMa: null, phaseDeviationDeg: null, nota: null, valorAnterior: null };
    }
    var meas = {}; meas[String(hfVal_('hf_ttr_tap'))] = ph;
    return { readings: { testVoltageV: null, measurements: meas } };
  }
  if (type === 'RESISTENCIA_DEVANADOS') {
    var atKeys = getPhaseKeys().map(function (k) { return TTR_TO_WR_PHASE_MAP[k] || k; }), btKeys = getSecondaryPhaseKeys_();
    function side(prefix, ks, label) {
      var any = [prefix + '_temp'].concat(ks.map(function (k, i) { return prefix + '_' + i; })).some(function (id) { return String(hfVal_(id)).trim() !== ''; });
      if (!any) return { skip: true };
      var temp = hfNum_(prefix + '_temp');
      if (temp === null || isNaN(temp)) return { error: label + ': falta la temperatura del devanado' };
      var phases = {};
      for (var i = 0; i < ks.length; i++) {
        var v = need(prefix + '_' + i);
        if (v === null) return { error: label + ': digite las resistencias de todas las fases (mayores que 0)' };
        phases[ks[i]] = { resistanceOhm: v, repetida: false, nota: '', valorAnterior: null };
      }
      return { temp: temp, phases: phases };
    }
    var at = side('hf_wr_at', atKeys, 'AT'), bt = side('hf_wr_bt', btKeys, 'BT');
    if (at.error) return { error: at.error };
    if (bt.error) return { error: bt.error };
    if (at.skip && bt.skip) return { error: 'Digite al menos un lado (AT o BT)' };
    return { readings: {
      measurements: at.skip ? [] : [{ tapPosition: Number(hfVal_('hf_wr_tap')), windingTemperatureC: at.temp, phases: at.phases }],
      secondary: bt.skip ? null : { windingTemperatureC: bt.temp, phases: bt.phases }
    } };
  }
  if (type === 'AISLAMIENTO') {
    var volt = need('hf_ai_v');
    if (volt === null) return { error: 'Digite la tensión de prueba (V)' };
    var temp = hfNum_('hf_ai_temp');
    if (temp === null || isNaN(temp)) return { error: 'Digite la temperatura del devanado (°C)' };
    var ms = {};
    for (var ci = 0; ci < HIST_COMBOS_.length; ci++) {
      var r30 = need('hf_ai_' + ci + '_0'), r60 = need('hf_ai_' + ci + '_1'), r10 = need('hf_ai_' + ci + '_2');
      if (r30 === null || r60 === null || r10 === null) return { error: HIST_COMBOS_[ci] + ': digite R 30 s, R 60 s y R 10 min (mayores que 0)' };
      ms[HIST_COMBOS_[ci]] = { r30sMegaohm: r30, r60sMegaohm: r60, r10minMegaohm: r10, nota: null, valorAnterior: null };
    }
    return { readings: { metodo: 'completo', tension_prueba_v: volt, windingTemperatureC: temp, measurements: ms } };
  }
  // Aceite (Fisicoquímico y/o PCB; el servidor aplica oilValidateReadings_: método de PCB obligatorio, etc.)
  var fq = document.getElementById('hf_oil_fq').checked, pcb = document.getElementById('hf_oil_pcb').checked;
  if (!fq && !pcb) return { error: 'Activa Fisicoquímico y/o PCB' };
  function opt(id) { var v = hfNum_(id); return (v === null || isNaN(v)) ? null : v; }
  var r = { fisicoquimico_realizado: fq, dga_realizado: false, pcb_realizado: pcb, sample_taken_by: null, sample_date: hfVal_('hfDate') || null,
    temperatura_aceite_c: null, humedad_relativa_pct: null, temperatura_laboratorio_c: null };
  var fqKeys = { agua_ppm: 'hf_oil_agua', rigidez_dielectrica_kv: 'hf_oil_rigidez', tension_interfacial_dinas_cm: 'hf_oil_tension', numero_acido_mg_koh_g: 'hf_oil_acidez', densidad_relativa: 'hf_oil_densidad' };
  Object.keys(fqKeys).forEach(function (k) {
    var v = fq ? opt(fqKeys[k]) : null;
    r[k] = v;
  });
  for (var kk in fqKeys) { if (r[kk] !== null && r[kk] <= 0) return { error: 'Los valores del fisicoquímico deben ser mayores que 0' }; }
  r.color_astm = fq ? (hfVal_('hf_oil_color') || null) : null;
  r.examen_visual = fq ? (hfVal_('hf_oil_examen') || null) : null;
  r.rigidez_metodo = fq ? (hfVal_('hf_oil_rigidez_m') || null) : null;
  OIL_DGA_GASES.forEach(function (g) { r[g.key] = null; });
  r.pcb_metodo = pcb ? (hfVal_('hf_oil_pcb_m') || null) : null;
  r.pcb_incertidumbre_valor = null; r.pcb_incertidumbre_unidad = null;
  r.pcb_menor_que = pcb ? hfVal_('hf_oil_pcb_res') === 'si' : false;
  r.pcb_limite_cuantificacion = pcb && r.pcb_menor_que ? opt('hf_oil_pcb_lim') : null;
  HIST_AROCLORES_.forEach(function (k) { r[k] = pcb && !r.pcb_menor_que ? opt('hf_oil_' + k) : null; });
  return { readings: r };
}

function submitHistoric_(ev, confirmDup) {
  if (ev && ev.preventDefault) ev.preventDefault();
  if (histSaving_) return;
  var status = document.getElementById('histStatus');
  var editing = histEditingId_ ? (state.currentTests || []).filter(function (t) { return t.id === histEditingId_; })[0] : null;
  var type = editing ? editing.test_type : hfVal_('hfType');
  var fecha = hfVal_('hfDate');
  if (!fecha) { setStatus_(status, 'La fecha real de la prueba es obligatoria', false, true); return; }
  var built = histBuildReadings_(type);
  if (built.error) { setStatus_(status, built.error, false, true); return; }
  var body = {
    fecha_prueba: fecha, numero_informe_origen: hfVal_('hfNumero').trim(), instrument_used: hfVal_('hfInstrument').trim(), readings: built.readings
  };
  if (confirmDup) body.confirm_duplicado = true;
  if (editing) body.id = editing.id; else { body.transformer_id = state.currentTransformerId; body.test_type = type; }
  histSaving_ = true;
  var btn = document.getElementById('histSubmit'); btn.disabled = true;
  setStatus_(status, 'Guardando…', false);
  readFileAsBase64_(document.getElementById('hfFile'))
    .then(function (ev2) {
      if (ev2) { body.file_base64 = ev2.base64; body.file_mime_type = ev2.mimeType; }
      return callApi(editing ? 'updateHistoricalTest' : 'createHistoricalTest', 'POST', body, 0, { noRetry: true });
    })
    .then(function () {
      return callApi('listTests', 'GET', { transformer_id: state.currentTransformerId }).then(function (tests) {
        state.currentTests = tests || [];
        saveDraft_('mya_cache_tests_' + state.currentTransformerId, state.currentTests);
        renderDetail();
      });
    })
    .then(function () {
      showToast_(editing ? 'Registro histórico actualizado' : 'Prueba histórica cargada', 'success');
      closeHistoricModal_();
    })
    .catch(function (err) {
      if (err && err.status === 409 && !confirmDup) {
        return appConfirm_((err.message || 'Ya existe un registro igual.') + '\n\n¿Guardar de todos modos?', 'Guardar igual').then(function (ok) {
          histSaving_ = false; btn.disabled = false;
          if (ok) submitHistoric_(null, true); else setStatus_(status, 'No se guardó: ya existe un registro Histórico del mismo tipo y fecha.', false, true);
        });
      }
      setStatus_(status, (err && err.message) || 'No se pudo guardar el registro', false, true);
    })
    .then(function () { histSaving_ = false; btn.disabled = false; });
}

function handleEditHistoric_(id) { openHistoricModal_(id); }

function handleDeleteHistoric_(id) {
  if (state.role !== 'Administrador') return;
  appConfirm_('¿Borrar este registro Histórico? No se puede deshacer. (Si tenía documento fuente, el archivo queda en «Documentos Generales».)', 'Borrar').then(function (ok) {
    if (!ok) return;
    callApi('deleteHistoricalTest', 'POST', { id: id }, 0, { noRetry: true })
      .then(function () { return callApi('listTests', 'GET', { transformer_id: state.currentTransformerId }); })
      .then(function (tests) {
        state.currentTests = tests || [];
        saveDraft_('mya_cache_tests_' + state.currentTransformerId, state.currentTests);
        renderDetail();
        showToast_('Registro histórico borrado', 'success');
      })
      .catch(function (err) { appAlert_((err && err.message) || 'No se pudo borrar el registro'); });
  });
}

/** Detalle de un Histórico: valores digitados y cifras derivadas, SIN veredicto ni estados por fila. */
function renderHistoricTestDetail_(test) {
  var raw = test.raw_readings || {}, calc = test.calculated_results || {};
  function tbl(head, rows) {
    return '<div class="table-wrap"><table><thead><tr>' + head.map(function (h) { return '<th>' + h + '</th>'; }).join('') + '</tr></thead><tbody>' +
      rows.map(function (r) { return '<tr>' + r.map(function (c) { return '<td class="mono">' + escapeHtml_(c == null ? '—' : String(c)) + '</td>'; }).join('') + '</tr>'; }).join('') + '</tbody></table></div>';
  }
  var f2 = function (v) { return (typeof v === 'number' && !isNaN(v)) ? v.toFixed(2) : '—'; };
  var html = '<div class="field-note">Fecha real de la prueba: <strong>' + fmtDate_(test.fecha_prueba) + '</strong>' + (test.numero_informe_origen ? ' &middot; Informe original N.º ' + escapeHtml_(test.numero_informe_origen) : '') +
    ' &middot; Cargado por ' + escapeHtml_(test.cargado_por || '—') + (test.cargado_el ? ' el ' + fmtDate_(test.cargado_el) : '') +
    (test.attachment_url ? ' &middot; <a href="' + test.attachment_url + '" target="_blank" rel="noopener">Documento fuente</a>' : ' &middot; <strong>sin documento fuente</strong>') + '</div>' +
    '<div class="field-note">Registro Histórico: no está certificado ni evaluado por la aplicación (sin veredicto).</div>';
  if (test.test_type === 'TTR') {
    var rows = [];
    Object.keys(calc.taps || {}).forEach(function (tp) { Object.keys(calc.taps[tp].phases || {}).forEach(function (k) { var p = calc.taps[tp].phases[k]; rows.push(['TAP ' + tp, k, f2(p.appliedTheoreticalRatio), p.measuredRatio, f2(p.errorPercent) + ' %']); }); });
    html += tbl(['TAP', 'Fase', 'Relación teórica', 'Relación medida', 'Error'], rows);
  } else if (test.test_type === 'RESISTENCIA_DEVANADOS') {
    var wrows = [];
    (calc.taps || []).forEach(function (tp) { Object.keys(tp.phases || {}).forEach(function (k) { var p = tp.phases[k]; wrows.push(['AT · TAP ' + tp.tapPosition, k, p.resistanceOhm, tp.windingTemperatureC != null ? tp.windingTemperatureC : '—', f2(p.deviationFromAvgPercent) + ' %']); }); });
    if (calc.secondary) Object.keys(calc.secondary.phases || {}).forEach(function (k) { var p = calc.secondary.phases[k]; wrows.push(['BT', k, p.resistanceOhm, calc.secondary.windingTemperatureC != null ? calc.secondary.windingTemperatureC : '—', f2(p.deviationFromAvgPercent) + ' %']); });
    html += tbl(['Devanado', 'Fase', 'Resistencia (Ω)', 'Temp. (°C)', 'Desviación'], wrows);
  } else if (test.test_type === 'AISLAMIENTO') {
    var arows = HIST_COMBOS_.map(function (c) { var m = (raw.measurements || {})[c] || {}, d = (calc.measurements || {})[c] || {}; return [c, m.r30sMegaohm, m.r60sMegaohm, m.r10minMegaohm, f2(d.dar), f2(d.ip)]; });
    html += '<div class="field-note">Tensión de prueba: ' + escapeHtml_(String(raw.tension_prueba_v || '—')) + ' V &middot; Temperatura: ' + escapeHtml_(String(raw.windingTemperatureC != null ? raw.windingTemperatureC : '—')) + ' °C</div>' +
      tbl(['Combinación', 'R 30 s (MΩ)', 'R 60 s (MΩ)', 'R 10 min (MΩ)', 'DAR', 'IP'], arows);
  } else {
    var orows = [];
    if (raw.fisicoquimico_realizado) {
      [['Agua (ppm)', raw.agua_ppm], ['Rigidez dieléctrica (kV)', raw.rigidez_dielectrica_kv], ['Método de rigidez', raw.rigidez_metodo], ['Tensión interfacial (dinas/cm)', raw.tension_interfacial_dinas_cm],
        ['Número ácido (mg KOH/g)', raw.numero_acido_mg_koh_g], ['Densidad relativa', raw.densidad_relativa], ['Color ASTM', raw.color_astm], ['Aspecto', raw.examen_visual]].forEach(function (p) { if (p[1] != null && p[1] !== '') orows.push(p); });
    }
    if (raw.pcb_realizado) {
      orows.push(['PCB — método', raw.pcb_metodo]);
      orows.push(['PCB — resultado', raw.pcb_menor_que ? 'No cuantificado (< ' + raw.pcb_limite_cuantificacion + ' mg/kg)' : (calc.sections && calc.sections.pcb ? calc.sections.pcb.totalPcbPpm + ' ppm' : '—')]);
    }
    html += tbl(['Ensayo', 'Valor'], orows);
  }
  return html;
}
