# Radar de trading

Aplicación web que vigila criptomonedas con datos públicos de Binance y te dice, para cada par, si toca **Entrar**, **Esperar** o **Evitar**. Avisa en pantalla, con sonido y con notificación del navegador cuando una señal cambia.

No necesita cuenta, clave de API ni instalar dependencias.

> **Importante.** Es una herramienta educativa. Las señales salen de reglas matemáticas aplicadas a precios pasados: no son asesoramiento financiero y no garantizan resultados. Los parámetros por defecto son valores convencionales, **no están optimizados ni validados con dinero real**. Usa el simulador de la app para ver cómo se habría comportado en el pasado, y no arriesgues dinero que no puedas perder.

## Cómo usarla

Necesitas [Node.js](https://nodejs.org) 18 o superior.

```bash
npm start
```

Abre <http://localhost:8080>.

También puedes abrir `index.html` con doble clic, pero así el navegador no deja activar las notificaciones del sistema (solo funcionan desde `localhost` o `https`). El sonido y los avisos en pantalla funcionan igual.

Para cambiar el puerto: `PORT=3000 npm start`.

### Qué verás

- **Lista de pares** con la señal de cada uno, su precio y una escala de −100 a +100 que marca dónde está la puntuación respecto a los umbrales.
- **Detalle del par**: la decisión en grande, la explicación factor por factor, el gráfico (velas, medias, Bollinger, RSI y MACD) y el plan de operación.
- **Plan de operación**: precio de entrada (el actual), stop y objetivo, más una calculadora que te dice cuánto comprar para arriesgar solo un porcentaje de tu capital (sin apalancamiento).
- **Simulador**: aplica las mismas reglas a las velas cargadas y compara con comprar y mantener.
- **Avisos**: historial de los últimos 50.

### Si Binance no responde

La app prueba tres servidores (`data-api.binance.vision`, `api.binance.com`, `api.binance.us`). Si ninguno responde, lo dice y te ofrece reintentar. Binance está bloqueado en algunos países y redes.

Hay un **modo demo** (Ajustes, o el botón del aviso) con precios simulados para probar la interfaz. Está señalado en todas partes: banner, etiqueta y prefijo `[Demo]` en los avisos. Nunca operes con esas señales.

## Cómo decide

Cada vela **cerrada** recibe una puntuación de −100 a +100 sumando seis factores:

| Factor | Puntos | Qué mira |
|---|---|---|
| Tendencia de fondo | ±25 | Precio sobre/bajo la media de 200 velas |
| Tendencia media | ±20 | Media de 20 sobre/bajo la de 50 |
| Precio frente a su media corta | ±10 | Cierre sobre/bajo la media de 20 |
| Impulso (MACD) | −20 a +20 | Signo del histograma y si crece o se frena |
| Fuerza relativa (RSI) | ±15 | Sano en 50–68, penaliza la debilidad y la sobrecompra |
| Volumen | ±10 | Si la vela viene con volumen superior al normal |

Si el **ADX** indica mercado lateral (menos de 18), la puntuación se multiplica por 0,6, porque las señales de tendencia fallan más ahí.

- **Entrar**: puntuación de 45 o más **y** ningún bloqueo.
- **Evitar**: puntuación de −30 o menos.
- **Esperar**: todo lo demás.

**Bloqueos** (impiden entrar aunque la puntuación sea alta): precio bajo la media de 200, RSI de 75 o más (sobrecompra) y precio a más de 3 ATR de su media de 20 (perseguir el precio).

**Stop y objetivo**: stop a 1,5 ATR por debajo de la entrada y objetivo a 3 ATR por encima (relación riesgo/beneficio 1 a 2). El ATR es el tamaño típico de una vela, así que los niveles se adaptan a la volatilidad de cada par.

La señal se calcula siempre sobre la **última vela cerrada**, nunca sobre la que sigue formándose, para que no aparezca y desaparezca mientras la vela se mueve. El precio que ves sí es en vivo. Por eso con velas de 1 h la señal solo cambia una vez por hora.

La app también te dice cuántas velas lleva activa la señal: cuanto más antigua, menos recorrido suele quedar.

## Avisos

Tres tipos, que se generan cuando llega una vela nueva:

- **Señal de entrada**: un par pasa a Entrar.
- **La entrada pierde fuerza**: tras una entrada, la puntuación llega a 10 o menos (se usa un umbral distinto del de entrada para no recibir avisos por oscilaciones pequeñas).
- **No entres**: un par pasa a Evitar (se puede desactivar en Ajustes).

Pulsa **Activar avisos** para que además suene un tono y llegue una notificación del navegador. Los avisos siempre se ven dentro de la app.

**Limitaciones que debes conocer:**

- La app tiene que estar **abierta en una pestaña** para avisarte. No hay servidor que vigile por ti cuando la cierras.
- Al abrirla, la primera lectura solo fija la referencia: no te avisa de cambios ocurridos mientras estaba cerrada.
- Los navegadores ralentizan las pestañas en segundo plano, así que un aviso puede llegar con hasta un minuto de retraso.

## El simulador

Reproduce la estrategia sobre las velas cargadas (hasta 1.000; las primeras 200 se usan para calentar los indicadores):

- Entra a la **apertura de la vela siguiente** a la señal, nunca en el mismo cierre.
- Vigila stop y objetivo dentro de cada vela. Si caben los dos en la misma vela, asume que saltó el stop (lo más prudente). Si hay un hueco que salta el stop, ejecuta al precio de apertura, peor que el stop.
- Sale por stop, por objetivo o cuando la puntuación llega a 10 o menos.
- Descuenta comisión (0,1 % por lado) y deslizamiento (0,05 % por orden a mercado; el objetivo se ejecuta como orden límite, sin deslizamiento).
- Arriesga un 1 % del capital por operación, sin apalancamiento.

Compara el resultado con **comprar y mantener** y avisa cuando hay pocas operaciones para sacar conclusiones. Si ajustas los parámetros hasta que el simulador salga bien, estás ajustando la estrategia al pasado, no encontrando una ventaja.

## Ajustes

Todo se guarda en tu navegador (`localStorage`): pares vigilados (hasta 20, puedes añadir cualquier par de Binance), temporalidad, capital y riesgo, puntuación mínima para entrar, distancias de stop y objetivo, y preferencias de avisos.

## Estructura

```
index.html          Página
css/style.css       Estilos (claro y oscuro automáticos)
js/indicators.js    EMA, RSI, MACD, Bollinger, ATR, ADX
js/strategy.js      Puntuación, señales, plan, tamaño de posición, simulador, lógica de avisos
js/data.js          Binance (con servidores alternativos) y datos de demostración
js/chart.js         Gráficos
js/app.js           Interfaz
server.js           Servidor estático sin dependencias
test/               Pruebas unitarias
vendor/             TradingView Lightweight Charts (Apache-2.0) y la fuente Archivo (SIL OFL)
```

El código de `js/indicators.js`, `js/strategy.js` y `js/data.js` funciona tanto en el navegador como en Node, por eso se prueba sin navegador.

## Pruebas

```bash
npm test
```

Cubren los indicadores (incluida una comprobación de que **ninguno mira al futuro**), la puntuación y los bloqueos, el tamaño de posición, la lógica de avisos, la contabilidad exacta del simulador (objetivo = +2R, stop = −1R, huecos, comisiones) y la descarga de datos con servidores alternativos.

## Ideas para ampliar

- Avisos por Telegram o correo desde un servidor que vigile 24 horas, para no depender de la pestaña abierta.
- Confirmación en varias temporalidades (por ejemplo, exigir tendencia alcista en 4 h para entrar en 1 h).
- Otros mercados (acciones, divisas) añadiendo un proveedor de datos en `js/data.js`.
