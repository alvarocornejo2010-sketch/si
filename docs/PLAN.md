# Plan de desarrollo

Hoja de ruta para llevar Radar de trading de "analiza con reglas" a "analiza con modelos en tiempo real". Está pensada para ir paso a paso: cada paso dice **qué se hace** y **cuándo se da por hecho**. Marca `[x]` según avances.

## Objetivo

Que la app combine varios modelos (reglas, aprendizaje automático, contexto) y avise cuándo entrar, esperar o evitar, **en tiempo real y sin tener la pestaña abierta**, y que cada modelo demuestre con datos que aporta algo antes de influir en una señal.

## Principios

1. **Medir antes de confiar.** Un modelo no influye en una señal hasta superar una línea base fuera de muestra, tras costes.
2. **Sin mirar al futuro.** Las pruebas lo vigilan. Si algo "funciona demasiado bien", se sospecha de una fuga de información.
3. **Modelos intercambiables.** Todos cumplen el mismo contrato (`docs/MODELOS.md`); la app no sabe qué hay dentro.
4. **El riesgo manda.** Los filtros de riesgo pueden vetar lo que digan los modelos.
5. **Pasos pequeños.** Un cambio cada vez, con su prueba, antes de pasar al siguiente.
6. **Honestidad.** La mayoría de las estrategias no ganan dinero de forma sostenida. Si un modelo no supera la línea base, el resultado correcto es descartarlo.

## Arquitectura objetivo

```
 Binance (REST + WebSocket)
        │
   [Ingesta] ───► [Almacén de velas] ───► [Dataset: features + etiquetas]
        │                                          │
        ▼                                          ▼
 [Features v1] ──────────────────────────► [Entrenamiento (Python)]
        │                                          │
        ▼                                          ▼
 ┌───────────── Modelos ─────────────┐      [Registro: versión, métricas]
 │ reglas │ modelo A │ modelo B │ LLM │◄─────────┘
 └───────────────┬───────────────────┘
                 ▼
     [Consenso] ─► [Filtros de riesgo] ─► [Decisión] ─► [Avisos: app, Telegram]
                                               │
                                               └─► [Diario de señales] ─► [Monitor en vivo]
```

Lo que ya existe está en la fase 0. Lo que falta aparece en las fases siguientes.

---

## Fase 0: base (hecha)

- [x] Indicadores, estrategia de reglas, filtros de riesgo y plan de stop/objetivo (`js/indicators.js`, `js/strategy.js`)
- [x] Simulador sin mirar al futuro, con comisiones y deslizamiento, y puntuador intercambiable
- [x] Datos de Binance con servidores alternativos, historial largo paginado y modo demo señalado
- [x] **Contrato de modelos**: registro, consenso ponderado, filtros de riesgo aparte, tiempo máximo y aislamiento de fallos (`js/models.js`)
- [x] **Adaptador de modelos remotos** por HTTP, con caché por vela cerrada y servidor de ejemplo en Python (`models/example_server.py`)
- [x] **Gancho para modelos locales** en JavaScript (`js/local-models.js`)
- [x] **Features versionadas y etiquetas de triple barrera**, iguales para entrenar y para operar (`js/features.js`)
- [x] **Exportador de dataset** (`tools/export-dataset.js`)
- [x] Panel "Qué opina cada modelo" y gestión de modelos en Ajustes
- [x] Avisos en pantalla, sonido y notificación con histéresis
- [x] 82 pruebas unitarias, incluida la comunicación real con el servidor Python

**Límite actual:** la app solo vigila con la pestaña abierta y consulta cada 30 segundos.

---

## Fase 1: tiempo real y servicio 24/7

Sin esto, "tiempo real" es solo una consulta cada 30 s y solo mientras tengas la pestaña abierta.

### 1.1 Velas en directo por WebSocket
- [ ] Conectar a los flujos `kline` de Binance (uno por par) y actualizar precio y vela en curso sin esperar al sondeo.
- [ ] Al llegar `x: true` (vela cerrada), lanzar el análisis al instante en vez de esperar al siguiente sondeo.
- [ ] Reconexión automática con espera creciente; si falla, volver al sondeo actual.
- [ ] Al reconectar, descargar las velas perdidas por REST para no dejar huecos.

**Hecho cuando:** el precio de cada fila se mueve cada segundo; una vela cerrada produce señal en menos de 2 s; cortar y volver la conexión no deja huecos ni avisos duplicados. Se prueba con un WebSocket simulado.

### 1.2 Servicio que vigila 24 horas
- [ ] Un proceso Node que reutilice los módulos actuales (ya funcionan en Node): ingesta por WebSocket, análisis al cierre de cada vela, mismos avisos.
- [ ] Guardar velas y señales en una base de datos (SQLite al principio).
- [ ] Salud y registros: ruta `/health`, logs con nivel, reinicio automático.

**Hecho cuando:** el servicio lleva 7 días seguidos sin perder velas y sus señales coinciden con las que calcularía la app sobre las mismas velas.

### 1.3 Avisos por Telegram
- [ ] Bot de Telegram con el token y el chat en variables de entorno (nunca en el código).
- [ ] Las mismas transiciones que la app (entrada, pierde fuerza, evitar), sin repetir, con modo silencio.

**Hecho cuando:** recibes el aviso en el móvil con la app cerrada y no llega dos veces el mismo.

### 1.4 Diario de señales
- [ ] Guardar cada señal con su puntuación, la opinión de cada modelo, el plan y el precio.
- [ ] Anotar después el resultado real: ¿tocó objetivo, stop o ninguno a tiempo?
- [ ] **Modo sombra**: un modelo puede opinar y registrarse sin influir en la señal. Hoy un modelo con peso 0 simplemente no se consulta.

**Hecho cuando:** puedes ver, para cualquier modelo, qué dijo en cada vela y qué pasó después.

### 1.5 Despliegue
- [ ] Elegir dónde corre (un servidor propio o un servicio en la nube), con variables de entorno y copias de la base de datos.

**Puerta a la fase 2:** 2 semanas estables, sin velas perdidas y sin avisos duplicados.

---

## Fase 2: datos y evaluación honesta

La parte más importante. Sin una evaluación fiable, cualquier modelo parecerá bueno.

### 2.1 Histórico largo
- [ ] Descargar al menos 3 a 5 años de velas de 1 h de varios pares (BTC, ETH y algunos más) con `tools/export-dataset.js`.
- [ ] Comprobar huecos y duplicados; guardar en un formato eficiente (CSV o Parquet).
- [ ] Incluir pares que cayeron o dejaron de cotizar para no evaluar solo a los supervivientes.

### 2.2 Validación temporal (walk-forward)
- [ ] Entrenar con una ventana y probar en la siguiente, deslizando en el tiempo.
- [ ] Dejar un hueco entre entrenamiento y prueba igual al horizonte de la etiqueta (48 velas) para que no se filtre información.

### 2.3 Métricas que importan
- [ ] Resultado medio por operación en múltiplos del riesgo (R) tras costes, factor de beneficio, caída máxima y número de operaciones.
- [ ] Estabilidad por par y por periodo (alcista, bajista, lateral).
- [ ] Calibración si el modelo da probabilidades.
- [ ] **No usar la precisión sola.** Con la etiqueta actual, la mayoría de las filas suelen ser negativas (en el dataset de demostración, un 59 %): un modelo que siempre dice "no" acierta esa proporción sin saber nada.

### 2.4 Líneas base obligatorias
- [ ] Comprar y mantener.
- [ ] Las reglas de tendencia actuales.
- [ ] Entradas aleatorias con las mismas reglas de salida.
- [ ] Etiquetas mezcladas al azar (mide cuánto "gana" un modelo sin información real).

### 2.5 Costes realistas
- [ ] Comisión por operación y deslizamiento medidos, no supuestos. Con stop 1R y objetivo 2R hay que acertar un 33 % solo para no perder, antes de costes.

**Hecho cuando:** el marco reproduce las cifras del simulador actual y **suspende** un modelo trampa que mira al futuro (prueba de sanidad).

**Puerta a la fase 3:** existe un informe reproducible con las líneas base ya medidas.

---

## Fase 3: primeros modelos

Empezar simple. En datos financieros ruidosos, los modelos sencillos y bien validados suelen aguantar mejor que los complejos.

### 3.1 Entorno de entrenamiento
- [ ] Carpeta `training/` con Python, entorno virtual y dependencias fijadas.
- [ ] Carga del CSV y del `.meta.json`, y partición temporal.

### 3.2 Modelo lineal
- [ ] Regresión logística regularizada sobre las features v1: la línea base de aprendizaje, y es interpretable.

### 3.3 Árboles potenciados
- [ ] LightGBM o XGBoost con regularización fuerte y parada temprana en una validación temporal.
- [ ] Importancia de features para entender qué usa.

### 3.4 Calibración y puntuación
- [ ] Calibrar probabilidades (isotónica o Platt).
- [ ] Convertir probabilidad en puntuación respecto a la tasa base (ver `docs/MODELOS.md`).
- [ ] **Recalibrar los umbrales de la app** (45 para entrar) con datos fuera de muestra, porque hoy están pensados para las reglas.

### 3.5 Servirlo
- [ ] Servidor `/predict` según el contrato, con `version` única y el `.meta.json` guardado junto al modelo.
- [ ] Añadirlo en Ajustes, Modelos.

### 3.6 Prueba en sombra
- [ ] Dejarlo opinando en vivo sin influir (fase 1.4) y comparar con lo que ocurre.

**Puerta de promoción:** un modelo pasa a influir en las señales solo si, en validación temporal, supera las líneas base tras costes, con un número de operaciones suficiente, en varios pares, y en sombra no empeora durante al menos 4 semanas. Si no, se queda en sombra o se descarta.

---

## Fase 4: modelos avanzados (solo si la fase 3 muestra ventaja real)

- [ ] **Series temporales profundas** (LSTM, TCN, Transformer pequeño) frente al modelo de árboles. Con datos tan ruidosos, a menudo no ganan: comparar antes de adoptar.
- [ ] **Régimen de mercado** (volatilidad y tendencia) para dar más peso a cada modelo donde funciona y apagarlo donde falla.
- [ ] **Datos adicionales**: tasa de financiación, interés abierto, liquidaciones, desequilibrio del libro de órdenes (endpoints públicos de Binance Futures), índice de miedo y codicia.
- [ ] **Un modelo de lenguaje (por ejemplo Claude) como modelo de contexto**: resumir noticias o eventos y devolver puntuación y justificación. Cuidado: no es reproducible, tiene coste y latencia, y no se puede simular en el pasado porque el modelo "conoce" lo que ocurrió. Se evalúa solo en vivo y en sombra, y conviene usarlo más como filtro o explicación que como generador de señales.

**Puerta:** cada modelo nuevo pasa la misma puerta de promoción que los de la fase 3.

---

## Fase 5: decisión y riesgo

- [ ] **Pesos del consenso**: pasar de pesos fijos a pesos aprendidos (stacking) con validación temporal.
- [ ] **Filtros de cartera**: máximo de posiciones abiertas, correlación entre pares (BTC y ETH no son dos apuestas independientes), exposición total y pérdida diaria máxima.
- [ ] **Tamaño de posición** por volatilidad, o Kelly fraccionado con tope.
- [ ] **Varias temporalidades**: entrar en 1 h solo si 4 h y 1 d acompañan.
- [ ] **Mejores salidas**: stop móvil y salidas parciales, evaluadas con el marco de la fase 2.

---

## Fase 6: operar con dinero (opcional, con límites duros)

No se empieza hasta que las fases 1 a 3 estén superadas.

- [ ] **Simulación en vivo** (paper trading) de 8 semanas o más, con comisiones y retrasos reales. Si se aleja mucho del backtest, hay un problema.
- [ ] **Entorno de pruebas de Binance (testnet)**: órdenes con stop, errores, reintentos y reconciliación de posiciones.
- [ ] **Dinero real mínimo**, solo el que puedas perder. Clave API con permiso de operar y **sin permiso de retirada**, limitada a tu IP.
- [ ] **Límites duros**: pérdida diaria máxima, número máximo de órdenes, botón de parada manual y parada automática.
- [ ] **Revisión semanal**: lo ocurrido frente a lo esperado.

Antes de operar con dinero real, revisa las implicaciones legales y fiscales en tu país.

---

## Fase 7: producto (opcional)

- [ ] Cuentas de usuario y varios usuarios.
- [ ] Notificaciones push en el móvil (aplicación web instalable).
- [ ] Panel con el rendimiento real de cada modelo.

---

## Resumen de puertas

| De | A | Condición |
|---|---|---|
| 1 | 2 | 2 semanas estables, sin velas perdidas ni avisos duplicados |
| 2 | 3 | Informe reproducible con las líneas base medidas y prueba de sanidad superada |
| 3 | influir en señales | Supera las líneas base fuera de muestra tras costes, en varios pares, y 4 semanas en sombra |
| 3 | 6 | Fases 1 a 3 superadas y 8 semanas de simulación en vivo |

## Riesgos que vigilar

- **Sobreajuste por probar muchas cosas.** Probar 100 modelos y quedarse con el mejor casi siempre da un ganador falso. Anota todo lo probado y reserva un tramo final de datos que se mira una sola vez.
- **Fuga de información.** Que una feature o la etiqueta use datos del futuro. Las pruebas actuales lo vigilan; hay que mantenerlas con cada feature nueva.
- **Cambios de régimen.** Lo que funcionó en un mercado alcista puede fallar en uno lateral o bajista.
- **Costes y deslizamiento.** Pueden borrar una ventaja pequeña, sobre todo con velas cortas.
- **Disponibilidad.** Binance puede estar bloqueado en tu país o red; el servicio de la fase 1 necesita un servidor desde donde se acceda.
- **Seguridad.** Claves API fuera del código, sin permiso de retirada, con restricción de IP.
- **Expectativas.** Un modelo que no supera la línea base es un resultado válido, no un fracaso.

## Siguiente paso recomendado

1. **Fase 1.1** (WebSocket): es lo que convierte esto en tiempo real de verdad y es independiente de los modelos.
2. En paralelo, **fase 2.1** (descargar histórico), que se puede hacer ya con `tools/export-dataset.js` desde una red con acceso a Binance.

## Decisiones abiertas

Conviene decidirlas pronto porque cambian el diseño:

1. ¿Qué tipo de modelos tienes en mente: aprendizaje automático clásico, aprendizaje profundo, un modelo de lenguaje, varios?
2. ¿Dónde se ejecutarán: tu ordenador o un servidor?
3. ¿Qué horizonte de operación: minutos (15 min), horas (1 h, 4 h) o días?
4. ¿Solo compra al contado, o también ventas en corto y futuros? Hoy la estrategia solo compra.
5. ¿Quieres avisos por Telegram o prefieres otro canal?
6. ¿Piensas operar con dinero real en algún momento o solo recibir avisos?
