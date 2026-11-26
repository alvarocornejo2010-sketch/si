// Canales de aviso externos. Hoy: Telegram.
//
// El token de Telegram forma parte de la URL de la API, así que se elimina de cualquier mensaje
// de error antes de que salga de este módulo: no debe acabar en registros ni en la base de datos.

function createTelegramNotifier({ token, chatId, fetchImpl = globalThis.fetch, timeoutMs = 8000 }) {
  if (!token || !chatId) throw new Error('Telegram necesita token y chat');
  const redact = (msg) => String(msg).split(token).join('***');
  return {
    name: 'telegram',
    async send(text) {
      const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
      try {
        const res = await fetchImpl(`https://api.telegram.org/bot${token}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
          signal: ctrl ? ctrl.signal : undefined,
        });
        let body = null;
        try {
          body = await res.json();
        } catch (_) {
          /* respuesta sin JSON */
        }
        if (!res.ok || (body && body.ok === false)) {
          throw new Error(`Telegram respondió ${res.status}${body && body.description ? `: ${body.description}` : ''}`);
        }
      } catch (e) {
        throw new Error(redact(e && e.name === 'AbortError' ? 'Telegram no respondió a tiempo' : (e && e.message) || 'error desconocido'));
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
  };
}

module.exports = { createTelegramNotifier };
