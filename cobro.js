/**
 * Aviso de pago (control del proveedor, A.S.T.). Independiente de app.js: usa sus globales
 * state, CONTROL_ACCESO_URL y APP_ID. El pago de M&A vence el día 6 de cada mes: del 1 al 6, con sesión
 * iniciada, pregunta a Control de Acceso si hay pago pendiente y, si lo hay, muestra el aviso (se repite
 * cada avisoPagoIntervaloMin minutos). La suspensión del día 7 la aplica el servidor.
 */
(function () {
  'use strict';

  var MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
  var WHATSAPP_URL = 'https://wa.me/573137713430?text=' + encodeURIComponent('Hola, escribo por el pago del servicio de M&A Ingeniería y Consultoría');
  var DIA_VENCE = 6;
  var proximaConsulta = 0;
  var consultando = false;

  function mostrarAviso() {
    if (document.getElementById('aviso-pago')) return;
    var hoy = new Date();
    var venceHoy = hoy.getDate() === DIA_VENCE;
    var titulo = venceHoy ? 'Hoy vence tu pago' : 'Recordatorio de pago';
    var mensaje = venceHoy
      ? 'Hoy es la fecha de pago del servicio de esta aplicación. Realiza tu pago hoy para evitar la suspensión del servicio.'
      : 'Se acerca la fecha de pago del servicio de esta aplicación: vence el ' + DIA_VENCE + ' de ' + MESES[hoy.getMonth()] + '. Realiza tu pago a tiempo para evitar la suspensión del servicio.';
    var overlay = document.createElement('div');
    overlay.id = 'aviso-pago';
    overlay.setAttribute('role', 'alertdialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.style.cssText = 'position:fixed;inset:0;background:rgba(15,23,42,.6);display:flex;align-items:center;justify-content:center;z-index:999999;padding:16px;';
    overlay.innerHTML =
      '<div style="background:#1e293b;color:#e2e8f0;max-width:380px;width:100%;border-radius:12px;padding:28px 24px;box-shadow:0 20px 50px rgba(0,0,0,.4);text-align:center;">' +
        '<div style="font-size:34px;margin-bottom:8px;">⏰</div>' +
        '<h2 style="font-size:17px;margin:0 0 12px;color:#fbbf24;">' + titulo + '</h2>' +
        '<p style="font-size:14px;line-height:1.5;color:#cbd5e1;margin:0 0 20px;">' + mensaje + '</p>' +
        '<div style="display:flex;gap:10px;justify-content:center;flex-wrap:wrap;">' +
          '<a href="' + WHATSAPP_URL + '" target="_blank" rel="noopener" style="background:#22c55e;color:#0f172a;text-decoration:none;border-radius:8px;padding:12px 18px;font-weight:700;font-size:14px;">Escribir por WhatsApp</a>' +
          '<button type="button" id="aviso-pago-cerrar" style="background:#2563eb;color:#fff;border:none;border-radius:8px;padding:12px 24px;font-weight:600;cursor:pointer;font-size:14px;">Entendido</button>' +
        '</div>' +
      '</div>';
    document.body.appendChild(overlay);
    document.getElementById('aviso-pago-cerrar').addEventListener('click', function () { overlay.remove(); });
  }

  function quitarAviso() {
    var o = document.getElementById('aviso-pago');
    if (o) o.remove();
  }

  function revisar() {
    if (!state || !state.token) { proximaConsulta = 0; quitarAviso(); return; }
    if (new Date().getDate() > DIA_VENCE) { quitarAviso(); return; }
    if (consultando || Date.now() < proximaConsulta) return;
    consultando = true;
    fetch(CONTROL_ACCESO_URL + '?action=estadoServicio&app=' + encodeURIComponent(APP_ID), { cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        var minutos = parseFloat(d && d.avisoPagoIntervaloMin) || 15;
        proximaConsulta = Date.now() + minutos * 60 * 1000;
        if (d && d.avisoPago && d.active !== false && state.token) mostrarAviso();
      })
      .catch(function () { proximaConsulta = Date.now() + 60 * 1000; })
      .then(function () { consultando = false; });
  }

  setInterval(revisar, 2000);
})();
