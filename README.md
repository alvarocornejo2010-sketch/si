# Radar de trading

Vigila criptomonedas con datos públicos de Binance y te dice, para cada par, si toca **Entrar**, **Esperar** o **Evitar**. Avisa en pantalla, con sonido y con notificación del navegador cuando una señal cambia, y por Telegram si lo configuras.

Funciona de dos formas:

- **Servidor** (`npm start`): un proceso vigila 24 horas, analiza al cierre de cada vela, guarda un diario de señales y manda los avisos. La web es una vista de lo que calcula el servidor.
- **Solo web** (`npm run web`, o abriendo `index.html`): el navegador descarga los datos y calcula todo, pero solo vigila con la pestaña abierta.

No necesita cuenta, clave de API ni instalar dependencias.

> **Importante.** Es una herramienta educativa. Las señales salen de reglas matemáticas aplicadas a precios pasados: no son asesoramiento financiero y no garantizan resultados. Los parámetros por defecto son valores convencionales, **no están optimizados ni validados con dinero real**. Usa el simulador de la app para ver cómo se habría comportado en el pasado, y no arriesgues dinero que no puedas perder.

## Modelos y plan de desarrollo

La app combina las opiniones de varios **modelos**: hoy las reglas de tendencia incluidas, y cualquier modelo que añadas después (un servidor Python con tu modelo entrenado, uno de TensorFlow.js u otro). El consenso se calcula a partir de todos y los filtros de riesgo pueden vetar la entrada.

- **`docs/PLAN.md`**: hoja de ruta por fases (servidor por horas, evaluación honesta, modelos de aprendizaje automático clásico, velas diarias, riesgo, operar con dinero), con la condición para dar cada paso por hecho.
- **`docs/SERVIDOR.md`**: dónde y cómo ejecutarlo en un servidor (Render frente a Cloudflare), costes orientativos y el riesgo del bloqueo de Binance por ubicación.
- **`docs/MODELOS.md`**: cómo añadir un modelo, el formato exacto de las peticiones, las features y cómo generar el dataset para entrenar.

## Cómo usarla

Necesitas [Node.js](https://nodejs.org) **22.13 o superior** (el servidor usa la base de datos SQLite que trae Node; mostrará un aviso de que es una función experimental).

```bash
npm start
```

Abre <http://localhost:8080>. La web detecta que la sirve el servidor y pasa sola a **modo servidor**: no calcula nada, muestra lo que el servidor ha analizado y sus avisos.

Otras formas de arrancarlo:

```bash
npm run start:demo   # servidor con precios simulados, para probar sin Binance
npm run web          # solo la web, sin servidor: el navegador calcula todo
```

Con la web abierta desde el servidor, añade `?local` a la dirección para forzar el cálculo en el navegador.

También puedes abrir `index.html` con doble clic (modo solo web), pero así el navegador no deja activar las notificaciones del sistema (solo funcionan desde `localhost` o `https`). El sonido y los avisos en pantalla funcionan igual.

La configuración del servidor (pares, temporalidades, Telegram, puerto…) se hace con variables de entorno: ver `docs/SERVIDOR.md`. Para cambiar el puerto: `PORT=3000 npm start`.

### Qué verás

- **Lista de pares** con la señal de cada uno, su precio y una escala de −100 a +100 que marca dónde está la puntuación respecto a los umbrales.
- **Detalle del par**: la decisión en grande, la explicación factor por factor, el gráfico (velas, medias, Bollinger, RSI y MACD) y el plan de operación.
- **Plan de operación**: precio de entrada (el actual), stop y objetivo, más una calculadora que te dice cuánto comprar para arriesgar solo un porcentaje de tu capital (sin apalancamiento).
- **Simulador**: aplica las mismas reglas a las velas cargadas y compara con comprar y mantener.
- **Qué opina cada modelo**: la opinión, la confianza y el consenso. Se gestionan en Ajustes, Modelos.
- **Avisos**: historial de los últimos 50.

### Si Binance no responde

La app prueba tres servidores (`data-api.binance.vision`, `api.binance.com`, `api.binance.us`). Si ninguno responde, lo dice y te ofrece reintentar. Binance está bloqueado en algunos países y redes.

Para saber qué responde desde tu red (y, más adelante, desde el servidor), ejecuta:

```bash
node tools/check-connectivity.js
```

Hay un **modo demo** (Ajustes, o el botón del aviso) con precios simulados para probar la interfaz. Está señalado en todas partes: banner, etiqueta y prefijo `[Demo]` en los avisos. Nunca operes con esas señales.

## Cómo decide

Esto describe las **reglas de tendencia**, el modelo incluido en la app. Si añades más modelos, sus opiniones se combinan con esta (ver `docs/MODELOS.md`) y los bloqueos de abajo siguen vetando la entrada.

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

## Mi cartera (dinero ficticio)

Todo en una pantalla: arriba tu cartera simulada (empieza con 10 000 $ ficticios) y debajo los mercados, el gráfico y la ficha de compra.

- Eliges una moneda, pones cuánto dinero ficticio quieres invertir, un stop y un objetivo (opcionales) y pulsas **Comprar**. La operación aparece en "Mi cartera" y se actualiza con el precio real: resultado en dólares y en %, su mejor y su peor momento, distancia al stop y al objetivo.
- **Costes realistas:** en Binance, 0,1 % de comisión por lado y un pequeño deslizamiento; en memecoins de Solana, 1 % por lado (pool y bot de trading) y el impacto en el precio según la liquidez del par (como una pool real de producto constante). Una compra grande en una moneda con poca liquidez sale cara, igual que en la realidad.
- **Stop y objetivo automáticos:** se comprueban con el precio en vivo y con las velas, también lo que pasó mientras la web estaba cerrada. Si el precio salta por debajo del stop, se vende al precio real, peor que el stop.
- **Historial:** cada operación cerrada con su resultado, el motivo y cuánto valdría hoy si la hubieras mantenido.
- La cantidad sugerida arriesga el % de la cartera que elijas. Se guarda solo en tu navegador ("Guardar copia" y "Cargar copia").

### Copytrading

Sigue billeteras de Solana de traders de memecoins. Cada vez que una compra o vende, la web te avisa y, según lo que elijas para cada trader:

- **Solo avisar:** aparece en "Actividad" con un botón **Copiar** (o **Vender** si tienes su moneda copiada).
- **Copiar automáticamente:** compra en tu cartera ficticia la cantidad que fijes y, cuando el trader vende, vende la misma parte (si vende la mitad, tú también).
- **En pausa.**

Lee la cadena directamente (RPC público de Solana, configurable en Ajustes): no depende de ningún servicio de pago. Cuando abres la web después de un rato, se pone al día con lo que hicieron mientras estaba cerrada (hasta 25 operaciones por billetera) y lo copia al precio al que compró el trader, que es el mejor caso posible. Cada trader muestra **cuánto habrías ganado tú copiándole**, que suele ser menos que lo que gana él: entras después y a peor precio.

Para elegir a quién seguir, usa los rankings de [kolscan.io](https://kolscan.io/leaderboard) o [gmgn.ai](https://gmgn.ai) y copia la dirección de la billetera. La lista trae una dirección atribuida a Orangie en listas públicas, **sin verificar**: compruébala antes.

Con la web cerrada, el servidor puede avisarte por **Telegram** (`COPY_WALLETS`, ver `docs/SERVIDOR.md`).

### Monedas

- **Binance:** las principales y las memecoins que cotizan allí (PEPE, SHIB, BONK, WIF, FLOKI, PENGU, TRUMP, PNUT…).
- **Memecoins de Solana (DEX):** las que no están en Binance, como FARTCOIN, POPCAT, MEW, GOAT, MOODENG o CHILLGUY, con datos de DexScreener (precio y liquidez) y GeckoTerminal (velas). El buscador añade cualquier otra por nombre o **contrato**: si sigues a un trader, pega el contrato que comparta, porque hay muchas copias con el mismo nombre. Las monedas con poca liquidez o recién creadas muestran un aviso.

`node tools/check-connectivity.js` comprueba desde tu ordenador que Binance, DexScreener y GeckoTerminal responden y que cada contrato de la lista es la moneda que dice ser.

Con `APP_PASSWORD` definida en el servidor, la web pide contraseña (ver `docs/SERVIDOR.md`).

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

Reproduce la estrategia (reglas más los modelos locales síncronos; los modelos remotos no se pueden simular) sobre las velas cargadas (hasta 1.000; las primeras 200 se usan para calentar los indicadores):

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
js/paper.js         Cartera de dinero ficticio: compras, ventas, costes, stops y estadísticas
js/copy.js          Copytrading: lee compras y ventas de billeteras de Solana desde la cadena
js/dex.js           Memecoins de Solana: DexScreener (precio, búsqueda) y GeckoTerminal (velas)
js/account.js       Cálculos de riesgo y tamaño de posición (se reutilizarán al conectar una cuenta real)
server/auth.js      Contraseña de acceso (cookie firmada y freno a intentos)
js/strategy.js      Reglas de tendencia, filtros de riesgo, decisión, plan, simulador, lógica de avisos
js/features.js      Features y etiquetas para modelos (versionadas)
js/models.js        Contrato de modelos, registro, consenso y adaptador remoto
js/data.js          Binance (servidores alternativos, historial largo) y datos de demostración
js/chart.js         Gráficos
js/app.js           Interfaz
js/local-models.js  Aquí se registran modelos locales en JavaScript (opcional)
models/             Servidor de modelo de ejemplo en Python (plantilla)
tools/              Exportador de dataset para entrenar y diagnóstico de conectividad
docs/               Plan de desarrollo y guía de modelos
server/             Servidor: vigilante horario, API de lectura, base de datos SQLite y avisos por Telegram
server.js           Servidor mínimo que solo sirve la web (npm run web)
render.yaml         Borrador del despliegue en Render (sin probar)
test/               Pruebas unitarias
vendor/             TradingView Lightweight Charts (Apache-2.0) y la fuente Archivo (SIL OFL)
```

El código de `js/indicators.js`, `js/strategy.js` y `js/data.js` funciona tanto en el navegador como en Node, por eso se prueba sin navegador.

## Pruebas

```bash
npm test
```

Cubren el servidor (el vigilante con reloj simulado: una fila por hora sin huecos ni duplicados, recuperación tras un parón, reinicios, avisos y reintentos; la base de datos; la API, incluida la seguridad de las rutas; el planificador y la configuración), los indicadores y las features (incluida una comprobación de que **ninguno mira al futuro**), la puntuación y los bloqueos, el tamaño de posición, la lógica de avisos, la contabilidad exacta del simulador (objetivo = +2R, stop = −1R, huecos, comisiones), que la etiqueta de entrenamiento coincide con el resultado del simulador, el consenso de modelos (fallos, tiempos y vetos), que un modelo no se aplica a una temporalidad para la que no está entrenado, la descarga de datos, el diagnóstico de conectividad y la comunicación real con el servidor Python de ejemplo (esta última se omite si no hay `python3`).

## Qué sigue

Consulta `docs/PLAN.md`. El siguiente paso recomendado es recibir las velas por WebSocket y, después, un servicio que vigile 24 horas con avisos por Telegram.
