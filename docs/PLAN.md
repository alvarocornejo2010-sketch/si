# Plan de desarrollo

Hoja de ruta para llevar Radar de trading de "analiza con reglas en el navegador" a "un servidor que analiza con modelos de aprendizaje automático y avisa". Va paso a paso: cada paso dice **qué se hace** y **cuándo se da por hecho**. Marca `[x]` según avances.

## Decisiones tomadas

| Tema | Decisión |
|---|---|
| Modelos | Aprendizaje automático clásico: regresión logística y árboles potenciados (LightGBM). Sin redes profundas por ahora. |
| Dónde se procesa | En un servidor, las 24 horas. La web pasa a ser una vista de lo que calcula el servidor. |
| Temporalidad | Se empieza con velas de **1 hora**. El objetivo es pasar a velas **diarias**. Todo se construye para las dos desde el principio. |
| Alojamiento | **Render**, con un único servicio siempre encendido. Aún sin desplegar. Detalle y comparación con Cloudflare en `docs/SERVIDOR.md`. |

## Qué cambia con estas decisiones

1. **"Tiempo real" para velas de 1 h o 1 d significa actuar justo al cierre de cada vela**, no recibir cada operación. Por eso el WebSocket deja de ser prioridad: basta con descargar las velas nuevas poco después del cierre.
2. **El servidor guarda el estado.** Los avisos necesitan recordar lo anterior (si ya había una entrada abierta), así que hace falta una base de datos.
3. **Los modelos clásicos se entrenan en Python fuera del servidor y se ejecutan dentro del servicio Node, exportados a JSON.** Un solo servicio, sin servidor Python en producción, con una prueba que garantice que Python y JavaScript dan el mismo resultado. Si un modelo no se puede exportar, sigue valiendo el contrato remoto (`docs/MODELOS.md`).
4. **Un modelo por temporalidad.** Uno entrenado con 1 h no se aplica a velas de 1 d: el contrato ya lo impide con `intervals`.
5. **El coste de operar pesa mucho más en 1 h que en 1 d** (ver 2.5). Se empieza por 1 h como has pedido, pero se mide también 1 d desde el principio, porque puede ser donde la estrategia tenga más margen.

## Principios

1. **Medir antes de confiar.** Un modelo no influye en una señal hasta superar una línea base fuera de muestra, tras costes.
2. **Sin mirar al futuro.** Las pruebas lo vigilan. Si algo "funciona demasiado bien", se sospecha de una fuga de información.
3. **Modelos intercambiables.** Todos cumplen el mismo contrato (`docs/MODELOS.md`).
4. **El riesgo manda.** Los filtros de riesgo pueden vetar lo que digan los modelos.
5. **Pasos pequeños.** Un cambio cada vez, con su prueba.
6. **Honestidad.** La mayoría de las estrategias no ganan dinero de forma sostenida. Si un modelo no supera la línea base, descartarlo es un resultado correcto.

## Arquitectura objetivo

```
   Tu ordenador (entrenamiento, Python)                  Servidor (Render, un servicio Node)
 ┌────────────────────────────────────┐        ┌──────────────────────────────────────────────┐
 │ histórico ► dataset (features +     │        │ cada hora, al cerrar la vela:                  │
 │ etiquetas) ► regresión logística,   │        │   Binance ► features ► modelos ► consenso ►    │
 │ LightGBM ► calibración ► validación │ model  │   filtros de riesgo ► decisión                 │
 │ temporal ► exportar a JSON          ├───────►│ modelos = reglas + archivos JSON versionados    │
 └────────────────────────────────────┘ .json  │ SQLite en disco: estado por par y diario        │
                                                │ API de solo lectura ► web · Telegram            │
                                                └──────────────────────────────────────────────┘
```

---

## Fase 0: base (hecha)

- [x] Indicadores, estrategia de reglas, filtros de riesgo y plan de stop y objetivo (`js/indicators.js`, `js/strategy.js`)
- [x] Simulador sin mirar al futuro, con comisiones y deslizamiento, y puntuador intercambiable
- [x] Datos de Binance con servidores alternativos, historial largo paginado y modo demo señalado
- [x] **Contrato de modelos**: registro, consenso ponderado, filtros de riesgo aparte, tiempo máximo, aislamiento de fallos y restricción por temporalidad (`js/models.js`)
- [x] **Adaptador de modelos remotos** por HTTP, con caché por vela cerrada y servidor de ejemplo en Python (`models/example_server.py`)
- [x] **Gancho para modelos locales** en JavaScript (`js/local-models.js`)
- [x] **Features versionadas y etiquetas de triple barrera**, iguales para entrenar y para operar (`js/features.js`)
- [x] **Exportador de dataset** (`tools/export-dataset.js`)
- [x] **Diagnóstico de conectividad** con Binance y alternativas (`tools/check-connectivity.js`)
- [x] Panel "Qué opina cada modelo", gestión de modelos en Ajustes y avisos con histéresis
- [x] Pruebas unitarias, incluida la comunicación real con el servidor Python

**Límite actual:** solo vigila con la pestaña abierta y consulta cada 30 segundos.

---

## Fase 1: servidor por horas

El objetivo es que el sistema vigile solo, con la pestaña cerrada.

**Estado:** 1.1, 1.2 y 1.3 están construidas y probadas en local con datos simulados (`server/`). Falta comprobar la conectividad desde el servidor real (1.0), probar Telegram con un bot real, anotar los resultados del diario (1.4) y desplegar (1.5).

### 1.0 Comprobar que el servidor llega a Binance
- [x] Herramienta de diagnóstico hecha.
- [x] Ejecutar `node tools/check-connectivity.js` en tu ordenador: Binance y las cuatro alternativas responden.
- [x] Ejecutarlo en el servidor elegido, en la región elegida: **Render, Frankfurt, plan gratuito (prueba)**. El primer ciclo descargó y analizó los 8 pares sin errores, así que Binance responde desde esa IP de salida (26 nov 2026). Conviene repetirlo de vez en cuando: la IP puede cambiar.

**Hecho cuando:** sabes qué dirección de Binance responde desde el servidor. Si ninguna, se decide antes de seguir: otra región, otra fuente de datos (Kraken, Coinbase, Bybit, OKX) o un proxy con IP fija. **No se construye más hasta resolver esto.**

### 1.1 Vigilante horario
- [x] Proceso Node que, poco después del cierre de cada vela (5 segundos tras la hora en punto UTC para 1 h), descarga las velas de cada par y llama a `Models.analyze`: los mismos módulos que usa la web.
- [x] Reintentos a los 5, 10, 20, 40 y 60 segundos si la vela cerrada aún no aparece o hay un corte de red; las velas abiertas se descartan.
- [x] Estado en SQLite sobre disco: última señal por par (con el estado de histéresis) y diario de señales.
- [x] Idempotente: una clave única (par, temporalidad, vela) evita avisos duplicados tras un reinicio, y la señal, el estado y el aviso se guardan en una sola transacción.
- [x] Recuperación al arrancar: procesa las velas perdidas mientras estuvo parado (hasta 48), pero solo avisa de las recientes.
- [x] Configuración por variables de entorno: pares y temporalidades (`1h` ahora, `1d` después). Un valor inválido impide arrancar y se explica.
- [x] Parada ordenada con `SIGTERM`.

**Hecho cuando:** deja el servicio una noche en local y el diario tiene una fila por par y por hora, sin huecos ni duplicados, incluso tras matarlo y reiniciarlo.
*Probado con Binance simulado y reloj simulado (170 horas, reinicios, parones). Falta una noche real.*

### 1.2 API de solo lectura y la web como vista
- [x] `/health`, `/api/state` (señal y opinión de cada modelo por par), `/api/signals` (diario), `/api/alerts` y `/api/candles`.
- [x] La web detecta que la sirve el servidor y lee de él en lugar de calcular en el navegador. El cálculo local sigue disponible (`npm run web` o `?local`).
- [x] CORS limitado al origen configurado, API de solo lectura y solo se sirven los archivos de la web.
- [x] **Proteger el acceso con contraseña** (`APP_PASSWORD`, cookie firmada, freno a intentos). *Para activarla en Render hay que definir la variable en el panel.*
- [x] ~~Panel "Mi cuenta" con entrada manual~~ → sustituido por **Mi cartera (dinero ficticio)**: compras simuladas con precio real, comisiones, deslizamiento según liquidez, stop y objetivo automáticos (también con la web cerrada, mirando las velas), mejor y peor momento, historial con "si la hubieras mantenido", estadísticas y copia de seguridad.
- [x] Más monedas: 18 de Binance (incluidas sus memecoins) y memecoins de Solana vía DexScreener y GeckoTerminal, con buscador por nombre o contrato y avisos de liquidez baja y monedas recién creadas.
- [x] **Copytrading**: seguir billeteras de Solana, avisos de cada compra y venta, copia manual o automática en la cartera ficticia (vendiendo la misma parte que el trader), resultado de copiar a cada uno y avisos por Telegram desde el servidor con la web cerrada (`COPY_WALLETS`).
- [ ] Verificar las billeteras de los traders (la de Orangie viene de listas públicas, sin confirmar) y probar el RPC público de Solana desde el navegador y desde Render.
- [ ] Comprobar en la red real el formato de DexScreener y GeckoTerminal (`node tools/check-connectivity.js` en tu ordenador).
- [ ] Conectar el exchange en solo lectura para sustituir la entrada manual (exige contraseña activa; la clave solo con permiso de lectura, en variable de entorno).
- [ ] Más claridad por par: fiabilidad de la señal, qué la invalidaría y lista de comprobación antes de operar.

**Hecho cuando:** abres la web con el servicio en marcha y ves las mismas señales que registra el diario.
*Probado en un navegador contra el servidor real: mismas señales que la API, avisos nuevos del servidor como avisos emergentes, y aviso claro si el servidor cae.*

### 1.3 Avisos por Telegram
- [x] Notificador de Telegram con el token y el chat en variables de entorno. El token se elimina de cualquier mensaje de error y nunca sale por la API.
- [x] Las mismas transiciones que la web (entrada, pierde fuerza y, si se activa, evitar), sin repetir, con reintentos mientras el aviso siga siendo reciente.
- [ ] Probarlo con un bot real.
- [ ] Modo silencio (por ejemplo, por la noche).

**Hecho cuando:** recibes el aviso en el móvil con todo cerrado y no llega dos veces el mismo.

### 1.4 Diario y modo sombra
- [x] Guardar con cada señal la puntuación, la opinión de cada modelo y el plan.
- [ ] Anotar después el resultado real: ¿tocó objetivo, stop o ninguno a tiempo?
- [ ] **Modo sombra**: un modelo opina y se registra sin influir en la señal. Hoy un modelo con peso 0 simplemente no se consulta.

**Hecho cuando:** para cualquier modelo puedes ver qué dijo en cada vela y qué pasó después.

### 1.5 Despliegue en Render
- [x] `render.yaml` (Blueprint) con el servicio, el disco, la región y las variables de entorno: **borrador sin probar**. Los secretos se introducen en el panel de Render.
- [x] Ruta `/health` y registros por la salida estándar.
- [ ] Revisar el Blueprint con Render y desplegar, junto con el usuario.
- [ ] Copia periódica de la base de datos.

### 1.6 Opcional: precio en vivo por WebSocket en la web
Para velas de 1 h o 1 d no hace falta para decidir; es solo comodidad visual. Se deja para después.

**Puerta a la fase 2:** 2 semanas estables en producción, sin velas perdidas ni avisos duplicados.

---

## Fase 2: datos y evaluación honesta

La parte más importante. Sin una evaluación fiable, cualquier modelo parecerá bueno.

### 2.1 Histórico largo, en 1 h y en 1 d
- [ ] Descargar al menos 3 a 5 años de velas de 1 h **y de 1 d** de varios pares, con `tools/export-dataset.js` desde una máquina que llegue a Binance. Cinco años son unas 43.800 velas de 1 h por par, pero solo unas 1.800 diarias.
- [ ] Comprobar huecos y duplicados.
- [ ] Incluir pares que cayeron o dejaron de cotizar, para no evaluar solo a los supervivientes.

### 2.2 Validación temporal (walk-forward)
- [ ] Entrenar con una ventana y probar en la siguiente, deslizando en el tiempo.
- [ ] Dejar un hueco entre entrenamiento y prueba igual al horizonte de la etiqueta (48 velas) para que no se filtre información.
- [ ] Tener en cuenta que las etiquetas se solapan: filas consecutivas comparten futuro, así que la muestra efectiva es mucho menor que el número de filas.

### 2.3 Métricas que importan
- [ ] Resultado medio por operación en múltiplos del riesgo (R) **tras costes**, factor de beneficio, caída máxima y número de operaciones.
- [ ] Estabilidad por par y por periodo (alcista, bajista, lateral).
- [ ] Calibración si el modelo da probabilidades.
- [ ] **No usar la precisión sola.** La mayoría de las filas suelen ser negativas (en el dataset de demostración, un 59 %): un modelo que siempre dice "no" acierta esa proporción sin saber nada.

### 2.4 Líneas base obligatorias
- [ ] Comprar y mantener.
- [ ] Las reglas de tendencia actuales.
- [ ] Entradas aleatorias con las mismas reglas de salida.
- [ ] Etiquetas mezcladas al azar (mide cuánto "gana" un modelo sin información real).

### 2.5 Costes realistas, y por qué importa la temporalidad
- [ ] Comisión y deslizamiento medidos, no supuestos.
- [ ] Expresar el coste en múltiplos del riesgo para cada temporalidad.

Con stop a 1R y objetivo a 2R, el porcentaje de aciertos necesario para no perder es `(1 + c) / 3`, donde `c` es el coste de una operación completa en múltiplos del riesgo. Ejemplo ilustrativo, con ATR supuestos que hay que medir con tus datos:

| | Velas de 1 h | Velas de 1 d |
|---|---|---|
| ATR (tamaño típico de una vela) | 0,5 % del precio | 2,5 % del precio |
| Stop a 1,5 ATR | 0,75 % | 3,75 % |
| Coste de una operación (≈ 0,3 % del precio) | 0,4 R | 0,08 R |
| Aciertos necesarios para no perder | ≈ 47 % | ≈ 36 % |

Con velas de 1 h los costes se comen buena parte del margen; con velas diarias, mucho menos. Por eso la evaluación mide las dos temporalidades desde el principio, y los múltiplos de ATR del stop y del objetivo se tratan como parámetros a evaluar con cuidado, no a tocar hasta que salga bien.

### 2.6 Primera comparación 1 h frente a 1 d
- [ ] Medir las reglas actuales en las dos temporalidades con todo lo anterior. Es la primera evidencia para decidir dónde poner el esfuerzo de modelado.

**Hecho cuando:** el marco reproduce las cifras del simulador actual y **suspende** un modelo trampa que mira al futuro (prueba de sanidad).

**Puerta a la fase 3:** existe un informe reproducible con las líneas base medidas para 1 h y 1 d.

---

## Fase 3: primeros modelos de aprendizaje automático clásico (1 h)

Empezar simple: en datos financieros ruidosos, los modelos sencillos y bien validados suelen aguantar mejor que los complejos.

### 3.1 Entorno de entrenamiento
- [ ] Carpeta `training/` con Python, entorno virtual y dependencias fijadas (numpy, pandas, scikit-learn, lightgbm).
- [ ] Carga del CSV y del `.meta.json`, y partición temporal con hueco.

### 3.2 Regresión logística
- [ ] Regularizada, con las features estandarizadas. Es la línea base de aprendizaje y es interpretable: los coeficientes dicen qué pesa.
- [ ] Las features horarias (hora y día) no aportan en velas diarias: se excluyen en 1 d y el modelo guarda qué features usa.

### 3.3 Árboles potenciados (LightGBM)
- [ ] Árboles pequeños, regularización fuerte, parada temprana en una validación temporal.
- [ ] Importancia de features para entender qué usa.

### 3.4 Meta-etiquetado: filtrar las entradas de las reglas
- [ ] Entrenar solo con las velas en las que las reglas dicen Entrar, y predecir la probabilidad de que esa entrada llegue al objetivo antes que al stop. El modelo decide "tomar o saltar" las entradas de las reglas.
- [ ] Compararlo con el enfoque directo (predecir sobre todas las velas). Tiene menos filas pero más relevantes.

### 3.5 Calibración y puntuación
- [ ] Calibrar probabilidades con una porción de datos posterior al entrenamiento (isotónica o Platt).
- [ ] Convertir la probabilidad en puntuación respecto a la tasa base (ver `docs/MODELOS.md`).
- [ ] **Recalibrar los umbrales de la app** (45 para entrar) con datos fuera de muestra, porque hoy están pensados para las reglas.

### 3.6 Exportar a JSON y ejecutar en el servicio
- [ ] Formato de modelo en JSON: versión, versión de features, temporalidad, etiqueta usada, calibración y, según el tipo, los coeficientes o los árboles.
- [ ] Evaluador en JavaScript (`js/ml.js`) para regresión logística y árboles.
- [ ] **Prueba de paridad:** Python guarda entradas y salidas de ejemplo; una prueba comprueba que JavaScript da exactamente lo mismo.
- [ ] El modelo entra como modelo local, con `intervals: ['1h']` y una `version` única.

**Hecho cuando:** la prueba de paridad pasa y el servicio ejecuta el modelo sin Python.

### 3.7 Reentrenamiento
- [ ] Rutina periódica (por ejemplo mensual) que entrena un candidato y lo compara con el actual sobre los últimos tramos.
- [ ] Solo sustituye al actual si mejora con margen; el anterior se conserva para volver atrás.
- [ ] Opcional: ejecutarla como tarea programada en el servidor.

### 3.8 Prueba en sombra
- [ ] Dejarlo opinando en vivo sin influir (fase 1.4) y comparar con lo que ocurre.

**Puerta de promoción:** un modelo pasa a influir en las señales solo si, en validación temporal, supera las líneas base tras costes, con un número de operaciones suficiente y en varios pares, y en sombra no empeora durante al menos 4 semanas. Si no, se queda en sombra o se descarta.

---

## Fase 4: pasar a velas diarias (1 d)

La infraestructura ya admite las dos temporalidades; esta fase añade los modelos y los matices de 1 d.

- [ ] El servicio ejecuta también el ciclo diario (00:00 UTC) con modelos propios. Un modelo de 1 h nunca se aplica a 1 d.
- [ ] **Menos datos.** Con pocos años hay pocas filas: entrenar con muchos pares a la vez (las features no dependen de la escala) y evaluar par a par.
- [ ] **Parámetros propios**: horizonte de la etiqueta en días (por ejemplo 10 a 20 velas) y múltiplos de ATR evaluados para 1 d.
- [ ] **Intervalos de confianza.** Con pocas operaciones, los resultados son muy inciertos: se informa del margen de error, no solo de la media.
- [ ] Decidir con la evidencia de la fase 2.6 si el esfuerzo principal pasa a 1 d.

**Puerta:** la misma de promoción que en la fase 3.

---

## Fase 5: decisión y riesgo

- [ ] **Pesos del consenso**: pasar de pesos fijos a pesos aprendidos (stacking) con validación temporal.
- [ ] **Filtros de cartera**: máximo de posiciones abiertas, correlación entre pares (BTC y ETH no son dos apuestas independientes), exposición total y pérdida diaria máxima.
- [ ] **Tamaño de posición** por volatilidad, o Kelly fraccionado con tope.
- [ ] **Varias temporalidades**: entrar en 1 h solo si 1 d acompaña.
- [ ] **Mejores salidas**: stop móvil y salidas parciales, evaluadas con el marco de la fase 2.

---

## Fase 6: operar con dinero (opcional, con límites duros)

No se empieza hasta superar las fases 1 a 3.

- [ ] **Simulación en vivo** (paper trading) de 8 semanas o más, con comisiones y retrasos reales. Si se aleja mucho del backtest, hay un problema.
- [ ] **Entorno de pruebas de Binance (testnet)**: órdenes con stop, errores, reintentos y reconciliación de posiciones.
- [ ] **Dinero real mínimo**, solo el que puedas perder. Clave API con permiso de operar y **sin permiso de retirada**, limitada a la IP del servidor.
- [ ] **Límites duros**: pérdida diaria máxima, número máximo de órdenes, botón de parada manual y parada automática.
- [ ] **Revisión semanal**: lo ocurrido frente a lo esperado.

Antes de operar con dinero real, revisa las implicaciones legales y fiscales en tu país.

---

## Fase 7: más adelante (opcional)

- [ ] Régimen de mercado (volatilidad y tendencia) para dar más peso a cada modelo donde funciona y apagarlo donde falla.
- [ ] Datos adicionales: tasa de financiación, interés abierto, liquidaciones, desequilibrio del libro de órdenes (endpoints públicos de Binance Futures), índice de miedo y codicia.
- [ ] Un modelo de lenguaje (por ejemplo Claude) como modelo de contexto: resumir noticias o eventos y devolver puntuación y justificación. No es reproducible, tiene coste y latencia y no se puede simular en el pasado (el modelo "conoce" lo que ocurrió): se evaluaría solo en vivo y en sombra, más como filtro o explicación que como generador de señales.
- [ ] Redes profundas, solo si los modelos clásicos muestran ventaja real y hay datos de sobra.
- [ ] Cuentas de usuario, notificaciones push y panel con el rendimiento real de cada modelo.

---

## Resumen de puertas

| De | A | Condición |
|---|---|---|
| 1.0 | resto de la fase 1 | Se sabe qué dirección de Binance responde desde el servidor |
| 1 | 2 | 2 semanas estables en producción, sin velas perdidas ni avisos duplicados |
| 2 | 3 | Informe reproducible con las líneas base de 1 h y 1 d, y prueba de sanidad superada |
| 3 y 4 | influir en señales | Supera las líneas base fuera de muestra tras costes, en varios pares, y 4 semanas en sombra |
| 3 | 6 | Fases 1 a 3 superadas y 8 semanas de simulación en vivo |

## Riesgos que vigilar

- **Bloqueo de Binance por ubicación.** Se decide por la IP de salida del servidor, no por la región elegida. Es lo primero que hay que probar (1.0).
- **Costes en velas de 1 h.** Pueden borrar una ventaja pequeña; en 1 d pesan mucho menos (2.5).
- **Sobreajuste por probar muchas cosas.** Probar 100 modelos y quedarse con el mejor casi siempre da un ganador falso. Anota todo lo probado y reserva un tramo final de datos que se mira una sola vez.
- **Fuga de información.** Que una feature o la etiqueta use datos del futuro, o que el entrenamiento y la prueba se solapen. Las pruebas actuales vigilan lo primero; la validación temporal con hueco, lo segundo.
- **Cambios de régimen.** Lo que funcionó en un mercado alcista puede fallar en uno lateral o bajista.
- **Desfase entre Python y JavaScript.** Se evita con la prueba de paridad de la fase 3.6.
- **Un único servicio.** Si se cae, no hay avisos; la recuperación al arrancar los reconstruye pero pueden retrasarse. La copia de la base de datos evita perder el diario.
- **Seguridad.** Claves API y token de Telegram fuera del código, sin permiso de retirada y con restricción de IP.
- **Expectativas.** Un modelo que no supera la línea base es un resultado válido, no un fracaso.

## Siguiente paso recomendado

1. **Tú:** ejecuta `node tools/check-connectivity.js` en tu ordenador (1.0). Tarda unos segundos y dice si Binance responde desde tu red.
2. **Tú:** elige la región (Frankfurt o Singapur) y, si quieres los avisos por Telegram, crea un bot con `@BotFather` (ver `docs/SERVIDOR.md`).
3. **Juntos:** revisar `render.yaml`, crear el servicio y ejecutar el diagnóstico de conectividad en el servidor (1.0 y 1.5). Es el primer paso que gasta dinero, así que se hace con tu confirmación.
4. **En paralelo, si llegas a Binance:** descarga el histórico de 1 h y 1 d (2.1) para empezar a medir.

## Decisiones abiertas

1. ¿Qué región (Frankfurt o Singapur según tu país)? Render está elegido.
2. ¿Quieres los avisos por Telegram?
3. ¿Qué pares vigilar al principio (BTC y ETH como mínimo)?
4. ¿Presupuesto mensual aproximado?
5. ¿Solo compras al contado o también ventas en corto y futuros? Hoy la estrategia solo compra.
6. ¿Piensas operar con dinero real en algún momento o solo recibir avisos?
