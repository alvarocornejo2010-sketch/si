# Cómo añadir un modelo

Un **modelo** es cualquier cosa que, viendo las velas hasta la última cerrada, opina sobre si conviene comprar. Puede ser un servidor Python con un modelo entrenado, un modelo de TensorFlow.js en el navegador o una regla escrita a mano.

La app no sabe qué hay dentro: solo exige el contrato de este documento. Así se pueden cambiar o añadir modelos sin tocar el resto.

## Flujo de una decisión

```
velas ─► features (js/features.js) ─► cada modelo opina ─► consenso ─► filtros de riesgo ─► Entrar / Esperar / Evitar
```

1. Cada modelo activo recibe el contexto de la **última vela cerrada** y devuelve una opinión.
2. El **consenso** combina las opiniones: media de las puntuaciones ponderada por `peso × confianza`.
3. Los **filtros de riesgo** pueden vetar la entrada aunque el consenso sea alto: precio bajo la media de 200, RSI de 75 o más, precio a más de 3 ATR de su media. Mandan sobre los modelos.
4. Se aplican los umbrales: **Entrar** con 45 puntos o más y sin vetos, **Evitar** con −30 o menos, **Esperar** en el resto.

Un modelo que falla, no responde en 4 segundos o devuelve algo inválido **se descarta en esa vela** sin romper nada, y la app lo indica. Si ninguno puede opinar, no hay señal.

## La opinión

```json
{
  "score": 62,
  "confidence": 0.7,
  "reasons": [{ "label": "Momentum", "detail": "El histograma del MACD acelera" }]
}
```

| Campo | Obligatorio | Significado |
|---|---|---|
| `score` | sí | De −100 a +100. Positivo favorece comprar, negativo lo desaconseja. Se acota a ese rango. |
| `confidence` | no | De 0 a 1: cuánto se fía el propio modelo. Por defecto 0,5. Con 0 el modelo no cuenta. |
| `reasons` | no | Hasta 8 motivos `{label, detail}` que se muestran en pantalla. Opcional pero muy útil. |

## Temporalidades: un modelo, un tamaño de vela

Un modelo se entrena con velas de un tamaño concreto (1 hora, 1 día...). Aplicarlo a otro da resultados sin sentido: los rangos, el ruido y el coste relativo de operar son distintos. Por eso un modelo puede declarar las temporalidades para las que está entrenado:

- Un modelo **local** lo hace con `intervals: ['1h']`.
- Un modelo **remoto** lo declara en `/health` con `"intervals": ["1h"]`; la app lo guarda al añadirlo.

Si falta, el modelo se considera válido para todas. Si la temporalidad que se analiza no está en la lista, la app **no lo consulta** (ni siquiera hace la petición), lo muestra como "No aplica" y no cuenta en el consenso ni en el simulador. Valores válidos: `15m`, `1h`, `4h`, `1d`.

## Opción A: modelo remoto por HTTP (recomendada para Python)

Tu servidor expone dos rutas. La app las llama desde el navegador.

### `GET /health`

```json
{ "ok": true, "name": "Mi modelo", "version": "3", "contract": 1, "featuresVersion": 1, "intervals": ["1h"] }
```

La app lo usa al añadir el modelo (y con el botón **Probar**). Rechaza el modelo si `contract` o `featuresVersion` no coinciden con los de la app. `intervals` es opcional (ver arriba).

### `POST /predict`

Petición:

```json
{
  "contract": 1,
  "symbol": "BTCUSDT",
  "interval": "1h",
  "time": 1791028800,
  "featuresVersion": 1,
  "featureNames": ["ret_1", "ret_3", "..."],
  "features": [-0.004, -0.0065, "..."],
  "candles": [[1790942400, 90100.1, 90350.0, 89900.5, 90210.7, 812.4], "..."]
}
```

- `time` es la apertura (en segundos UTC) de la vela cerrada que se analiza. `candles` termina en esa vela y trae hasta 300 velas `[tiempo, apertura, máximo, mínimo, cierre, volumen]`.
- `features` está en el orden de `featureNames`. Es **exactamente** el vector con el que se debe haber entrenado el modelo.

Respuesta: la opinión de arriba (`score`, `confidence`, `reasons`).

Responde con un código HTTP de error (por ejemplo 400) y un JSON `{"error": "..."}` si la petición no es válida. La app mostrará el error.

### Reglas de funcionamiento

- **Una petición por par y por vela cerrada.** La respuesta se guarda en memoria: no se vuelve a preguntar por la misma vela. Con velas de 1 h, un modelo con 8 pares recibe 8 peticiones por hora.
- **Tiempo máximo: 4 segundos.** Pasado ese tiempo, el modelo no cuenta en esa vela.
- **CORS.** El navegador hace la llamada desde otro origen, así que el servidor debe permitirlo: `Access-Control-Allow-Origin`, `Access-Control-Allow-Headers: Content-Type` y responder a `OPTIONS`. `models/example_server.py` lo hace.
- **Direcciones.** Funciona con `http://localhost:PUERTO` aunque la app esté en `https`. Un servidor en otra máquina necesita `https` si la app se sirve por `https`.
- **Seguridad.** El servidor de ejemplo usa `Access-Control-Allow-Origin: *`, válido en local. Si lo publicas, limítalo a tu dominio. La app no envía claves ni datos personales: solo velas públicas.

### Crear tu servidor a partir del ejemplo

```bash
python3 models/example_server.py --port 8765
```

1. Copia `models/example_server.py`.
2. Cambia **solo** la función `predict_model(payload)` para que use tu modelo y devuelva `(score, confianza, motivos)`.
3. Mantén `FEATURES_VERSION` igual al de `js/features.js`.
4. Pon el `VERSION` de tu modelo (por ejemplo, un hash o la fecha de entrenamiento). Cambia al reentrenar y así la caché no mezcla modelos.
5. En la app: **Ajustes, Modelos, Dirección** `http://localhost:8765`, **Añadir**.

### Usarlo desde el servidor

En el servidor (`npm start`) los modelos remotos se configuran con la variable de entorno `REMOTE_MODELS`, una lista en JSON:

```bash
REMOTE_MODELS='[{"id":"xgb-1h","name":"XGBoost 1 h","url":"http://localhost:8765","version":"3","weight":1,"intervals":["1h"]}]' npm start
```

`id` (minúsculas, números y guiones) y `url` son obligatorios; `weight` va de 0 a 5 (por defecto 1). Con `intervals` el modelo solo se consulta para esas temporalidades. El servidor consulta cada modelo una vez por par y por vela cerrada; si falla o tarda más de 4 segundos, esa vela se analiza sin él y el diario lo registra. Un modelo con peso 0 no se consulta.

Cuidado con la URL: puede llevar claves. No se muestra en `/api/state` ni en `/health`, pero sí está en la variable de entorno.

El modelo de ejemplo **no está entrenado**: es una combinación lineal fija para demostrar la conexión. No lo uses para decidir.

Probar a mano:

```bash
curl -s http://localhost:8765/health
```

## Opción B: modelo local en JavaScript

Para modelos que corren en el navegador (TensorFlow.js, ONNX Runtime Web) o reglas propias. Edita `js/local-models.js`:

```js
window.Radar.registerModel({
  id: 'mi-modelo',        // minúsculas, números y guiones
  name: 'Mi modelo',
  version: '1',
  minCandles: 200,
  intervals: ['1h'],       // opcional: solo se usa con velas de 1 h
  async predict(ctx) {     // puede ser síncrono o devolver una Promise
    const f = ctx.features; // vector de js/features.js
    return { score: 0, confidence: 0.5 };
  },
}, { weight: 1 });
```

`ctx` contiene `symbol`, `interval`, `candles`, `index` (la vela cerrada analizada), `ind` (indicadores), `features` y `rules` (la puntuación de las reglas de tendencia).

El peso y la activación se gestionan en **Ajustes, Modelos**. El simulador solo puede usar modelos **síncronos**; los asíncronos funcionan en vivo.

## Modelos de aprendizaje automático clásico

Para regresión logística y árboles potenciados (LightGBM, XGBoost, scikit-learn) hay dos formas de servirlos. La segunda es la que sigue el plan (`docs/PLAN.md`, fase 3.6).

| | Servidor Python remoto | Exportado a JSON y ejecutado en el servicio |
|---|---|---|
| Disponible | Ya (contrato de este documento) | Pendiente (fase 3.6) |
| Piezas en producción | Un servicio más, con Python | Ninguna más: lo ejecuta el servicio Node |
| Coste y latencia | Otro servicio y una petición por par y por vela | Sin coste extra ni red |
| Riesgo | Un servicio más que puede caerse | Que Python y JavaScript den resultados distintos: se evita con una prueba de paridad |
| Cuándo usarlo | Para probar rápido o con modelos que no se pueden exportar | Para producción con los modelos clásicos |

En los dos casos el modelo se entrena igual: dataset de `tools/export-dataset.js`, validación temporal con hueco y calibración (ver más abajo).

## Features (versión 1)

Definidas en `js/features.js`. Cada una de la vela `i` usa solo datos hasta `i`, y ninguna depende de la escala del precio.

| Nombre | Qué es |
|---|---|
| `ret_1`, `ret_3`, `ret_12`, `ret_24` | Rendimiento logarítmico de 1, 3, 12 y 24 velas |
| `atr_pct` | ATR dividido por el precio (volatilidad relativa) |
| `ema20_dist`, `ema50_dist`, `ema200_dist` | (Precio − media) / ATR |
| `ema20_50` | (Media 20 − media 50) / ATR |
| `ema50_slope` | Cambio de la media 50 en 5 velas / ATR |
| `rsi` | (RSI − 50) / 50, entre −1 y 1 |
| `macd_hist`, `macd_hist_delta` | Histograma del MACD y su cambio, / ATR |
| `bb_pctb`, `bb_width` | Posición dentro de las bandas de Bollinger y su ancho relativo |
| `adx`, `di_diff` | Fuerza de la tendencia (ADX / 100) y (+DI − −DI) / 100 |
| `rel_volume` | Volumen / media de 20 velas |
| `body`, `upper_wick`, `lower_wick` | Cuerpo y mechas de la vela, / ATR |
| `hour_sin`, `hour_cos`, `dow_sin`, `dow_cos` | Hora y día de la semana (UTC) codificados en círculo |

**Si cambias una fórmula, el orden o el significado de una feature, sube `VERSION` en `js/features.js` y `FEATURES_VERSION` en tu servidor.** Un modelo entrenado con otra versión no debe recibir estos datos: la app lo detecta al añadirlo.

## Entrenar: dataset y etiqueta

```bash
node tools/export-dataset.js --symbol BTCUSDT --interval 1h --candles 20000 --out data/btc-1h.csv
```

Genera `data/btc-1h.csv` (una fila por vela cerrada) y `data/btc-1h.meta.json` (versión de features, configuración de la etiqueta y proporción de positivos). **Guarda el `.meta.json` junto al modelo.**

Columnas: `time`, `close`, las 25 features, `label`, `outcome` y `r`.

La **etiqueta** es de triple barrera y coincide con lo que simula el simulador: se entra a la apertura de la vela siguiente, con stop a 1,5 ATR y objetivo a 3 ATR, y se mira qué se toca primero en un máximo de 48 velas.

| `label` | `outcome` | Significado |
|---|---|---|
| 1 | `target` | Objetivo antes que stop (+2R) |
| 0 | `stop` | Stop primero (−1R). Si caben ambos en una vela, gana el stop |
| 0 | `timeout` | Ninguno a tiempo; `r` es el resultado al cierre |

Con stop 1R y objetivo 2R, el punto de equilibrio es acertar **un 33 % de las veces antes de costes**. Compara siempre con la proporción de positivos de tu dataset (`positiveRate`): un modelo que solo acierta lo que acierta el azar no sirve aunque su precisión parezca alta.

Importante al entrenar:

- Divide **por tiempo**, nunca al azar. Entre entrenamiento y validación deja un hueco de al menos 48 velas (el horizonte de la etiqueta) para que no se filtre información.
- Descarga el historial con `fetchHistory`, que encadena peticiones; la app y la herramienta usan el mismo código de features.
- Las etiquetas usan el futuro: solo sirven para entrenar, nunca para decidir en vivo.

## De probabilidad a puntuación

Si tu modelo devuelve la probabilidad `p` de que se alcance el objetivo, conviértela a puntuación respecto a la tasa base `p0` (el `positiveRate` del `.meta.json`): un modelo sin ventaja devuelve `p ≈ p0`, es decir, puntuación 0. Un mapeo sencillo es `score = 100 × tanh((p − p0) / s)`, con `s` elegido en validación. Antes, **calibra** las probabilidades. Los umbrales de la app (45 para entrar) están pensados para las reglas de tendencia: al incorporar un modelo real hay que recalibrarlos con datos fuera de muestra.

## Reglas de oro

1. **Nada de mirar al futuro.** El modelo solo ve datos hasta la vela cerrada.
2. **Las mismas features al entrenar y al operar.** Por eso hay una única definición.
3. **Versiona.** Cada modelo lleva `version`; cambia al reentrenar.
4. **Un backtest bonito no basta.** Se valida fuera de muestra, tras costes y en varios pares (ver `docs/PLAN.md`).
5. **Los filtros de riesgo no se tocan para que un modelo "funcione".**
6. **Un modelo por temporalidad.** Declara `intervals` y no reutilices un modelo de 1 h con velas diarias.
