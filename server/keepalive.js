// Mantiene despierto un servicio gratuito de Render: cada pocos minutos se visita a sí mismo por su
// dirección PÚBLICA. Para Render eso es tráfico entrante, así que no lo duerme (lo hace tras 15 minutos sin visitas).
//
// Solo funciona mientras el servicio está despierto: si llegara a dormirse, nadie lo despierta. Por eso
// conviene un vigilante externo como copia de seguridad (ver docs/SERVIDOR.md).
function startKeepAlive({ url, everyMin, fetchImpl = globalThis.fetch, setTimer = setInterval, clearTimer = clearInterval, log = () => {} }) {
  const target = `${url.replace(/\/+$/, '')}/health`;
  let failures = 0;

  async function ping() {
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), 20000) : null;
    try {
      const res = await fetchImpl(target, { signal: ctrl ? ctrl.signal : undefined, headers: { 'User-Agent': 'radar-keepalive' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      if (failures) log('info', `Mantener despierto: recuperado tras ${failures} fallos`);
      failures = 0;
      log('debug', 'Mantener despierto: ok');
      return true;
    } catch (e) {
      failures++;
      // Se avisa en el primer fallo y luego de vez en cuando, para no llenar los registros.
      if (failures === 1 || failures % 6 === 0) log('warn', `Mantener despierto falló (${failures}): ${(e && e.name === 'AbortError') ? 'sin respuesta en 20 s' : (e && e.message) || e}`);
      return false;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  const handle = setTimer(ping, everyMin * 60 * 1000);
  if (handle && handle.unref) handle.unref(); // no impide que el proceso termine al parar
  return { ping, stop: () => clearTimer(handle), target };
}

module.exports = { startKeepAlive };
