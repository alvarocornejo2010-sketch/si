# Servidor: dónde y cómo se ejecuta

Decisión de alojamiento (Render o Cloudflare), arquitectura del servicio y lo que hay que comprobar antes de contratar nada.

> **Estado: desplegado en Render (Frankfurt) como PRUEBA en el plan gratuito.** El plan gratuito duerme el servicio tras 15 minutos sin visitas y no tiene disco persistente: sirve para comprobar que funciona, no para vigilar de forma continua. Para eso hace falta el plan de pago con disco (ver `render.yaml`). El servidor ya está construido y probado en local (ver "Cómo ejecutarlo"). Los precios y límites salen de resúmenes de búsqueda de las páginas oficiales: el entorno donde se preparó este documento no podía abrirlas. Verifícalos en las páginas enlazadas al final antes de pagar.

## Qué tiene que hacer el servidor

Con velas de 1 hora (y más adelante de 1 día) no hace falta recibir cada operación del mercado: basta con actuar justo cuando cierra cada vela.

1. Al cierre de cada vela (minuto 0 de cada hora UTC; las 00:00 UTC para las diarias), descargar las velas nuevas de Binance.
2. Calcular las features, consultar los modelos, aplicar el consenso y los filtros de riesgo, y decidir.
3. Recordar el estado anterior de cada par (los avisos necesitan saber si ya había una entrada) y guardar un diario de señales.
4. Enviar los avisos (Telegram) y servir los resultados a la web.
5. Reentrenar los modelos cada cierto tiempo. Esto se hace aparte, en Python.

No necesita velocidad de milisegundos, mucha CPU ni varias máquinas: cada ciclo son unas decenas de peticiones y unos milisegundos de cálculo por par.

## Recomendación: Render

**Un único servicio Node siempre encendido** con el vigilante horario, la API de lectura y una base de datos SQLite en un disco persistente. El entrenamiento en Python se hace en tu ordenador al principio y, si quieres automatizarlo, como tarea programada aparte.

Por qué:

- Es un servidor normal: lo que ya hay en el repositorio funciona casi sin cambios.
- Soporta Python de forma nativa para el entrenamiento y para cualquier modelo que no se pueda exportar.
- Tiene disco persistente para el estado y el diario, sin pagar una base de datos aparte.
- Eliges la región, lo que ayuda con el bloqueo por ubicación de Binance (ver más abajo).
- Coste previsible y bajo.

## Comparación

| | Render | Cloudflare |
|---|---|---|
| Qué es | Servidor normal siempre encendido (Node, Python, Docker) | Funciones sin servidor con programación horaria |
| Encaje con el proyecto | Un servicio Node con vigilante, API y SQLite en disco | Worker con disparador horario y base de datos D1 |
| Coste orientativo | Starter 7 USD/mes más disco a 0,25 USD/GB al mes | Plan de pago desde 5 USD/mes; el gratuito limita la CPU a 10 ms por ejecución |
| Plan gratuito | Duerme el servicio tras 15 minutos sin tráfico: no sirve para vigilar | CPU insuficiente para el ciclo completo, probablemente |
| Estado y datos | Disco persistente (solo servicios de pago) | D1, KV o R2; no hay disco |
| Python y entrenamiento | Nativo: otro servicio o tarea programada | Python Workers y Contenedores existen, pero entrenar ahí es más complejo |
| Cambios en nuestro código | Ninguno de fondo | Reescribir la capa de servidor (almacenamiento, programación, HTTP) |
| Incógnitas | Bloqueo de Binance por IP | Lo mismo, y no está claro desde qué ubicación sale la tarea programada |

## Costes orientativos

| Concepto | Importe | Nota |
|---|---|---|
| Render, servicio Starter (512 MB, 0,5 CPU) | 7 USD/mes | Siempre encendido |
| Disco persistente de 1 GB | 0,25 USD/mes | Sobra para años de señales |
| Tarea programada de entrenamiento (opcional) | Por minuto mientras corre, mínimo 1 USD/mes por servicio | Solo si automatizas el reentrenamiento |
| **Total típico** | **≈ 7,25 USD/mes** | |

Alternativa en Cloudflare: Workers de pago a partir de 5 USD/mes (incluye 10 millones de peticiones y 30 millones de ms de CPU al mes). D1 cobra almacenamiento (0,75 USD/GB al mes) y filas leídas y escritas, con un nivel gratuito para pruebas.

No hace falta una base de datos de pago aparte: el Postgres gratuito de Render caduca a los 30 días y no tiene copias de seguridad, y SQLite en el disco del servicio cubre de sobra este volumen.

## El riesgo que hay que probar primero: Binance bloquea por ubicación

Binance responde HTTP 451 a las peticiones desde ubicaciones restringidas (Estados Unidos, entre otras). Lo decide por la **IP de salida** del servidor, no por la región que elijas en el panel: hay usuarios que reportan 451 desde una región de la UE de un proveedor y 200 desde la de Asia del mismo proveedor, porque la IP de salida se geolocalizaba en otro sitio.

Lo documentado oficialmente es que `data-api.binance.vision` es la dirección de "solo datos de mercado". No hay una declaración oficial de que quede exenta del bloqueo, así que no hay que darlo por hecho.

Antes de construir nada más:

1. Ejecuta en tu ordenador `node tools/check-connectivity.js`. Te dice qué direcciones de Binance responden desde tu red y cuáles de varias alternativas (Kraken, Coinbase, Bybit, OKX).
2. Cuando exista el servicio, ejecuta lo mismo en el servidor y elige región según el resultado. Frankfurt y Singapur son las candidatas fuera de Estados Unidos.
3. Si ninguna región funciona: otra fuente de datos o un proxy con IP fija. La capa de datos ya está separada para poder cambiarla.

Los modelos se entrenan con los datos de una fuente. Si luego se alimentan con otra (por ejemplo Binance.US, que es otro mercado), los precios y los volúmenes no son idénticos y el modelo puede degradarse.

## Si prefieres Cloudflare

Es posible y más barato, pero encaja peor ahora:

- **Hay que reescribir la capa de servidor.** No hay disco ni procesos permanentes: el estado iría a D1 y los modelos a R2, KV o empaquetados con el código.
- **CPU.** El plan gratuito da 10 ms de CPU por ejecución, que no basta para calcular los indicadores de unas 1.000 velas por par. En el plan de pago, una tarea programada con intervalo de una hora o más puede usar hasta 15 minutos de CPU, de sobra.
- **Python.** Python Workers está disponible y Pyodide incluye scikit-learn, LightGBM y XGBoost, pero entrenar ahí no es práctico. Con los modelos exportados a JSON no hace falta.
- **Contenedores** (disponibles desde abril de 2026) permitirían ejecutar Python en Cloudflare con facturación por CPU activa: más piezas y más novedad.
- **Ubicación de salida.** No está claro desde dónde sale la tarea programada, y eso importa por el bloqueo de Binance. Por verificar.

La parte lógica del proyecto (indicadores, estrategia, features, modelos) está escrita sin depender de Node ni del navegador. Si más adelante quieres Cloudflare, esa parte se puede llevar a un Worker sin reescribirla; lo que cambiaría es la capa de servidor.

## Arquitectura del servicio

```
        cada hora, 5 segundos después del cierre de la vela
                          │
   Binance ──► descarga de velas ──► Models.analyze (reglas + modelos JSON)
                                            │
                              consenso ► filtros de riesgo ► decisión
                                            │
              ┌─────────────────────────────┼──────────────────────────┐
              ▼                             ▼                          ▼
        SQLite (disco):               Telegram                 API de solo lectura
        estado por par y              (aviso si hay            (la web muestra el
        diario de señales             transición)               estado y el diario)
```

Decisiones de diseño:

- **Un ciclo idempotente.** Una clave única (par, temporalidad, vela) impide avisos duplicados si el servicio se reinicia o se reintenta.
- **Recuperación al arrancar.** Si el servicio estuvo parado, procesa las velas perdidas pero solo avisa de las recientes, para no enviar avisos antiguos.
- **Solo velas cerradas.** Igual que ahora en la web.
- **Una temporalidad por modelo.** Un modelo entrenado con 1 h no se aplica a 1 d (el contrato ya lo impide con `intervals`).
- **Secretos fuera del repositorio.** El token de Telegram y similares van en variables de entorno del panel de Render.
- **API de solo lectura** y CORS limitado al origen de la web. No expone claves ni acepta órdenes.
- **Copias.** Exportar la base de datos de forma periódica. Normalmente un servicio con disco persistente no escala a varias instancias y tiene un corte breve en cada despliegue (confírmalo en la documentación de Render); para un vigilante horario es aceptable.

## Datos a verificar antes de contratar

Marca cada punto en las páginas oficiales:

- [ ] Precio actual del servicio Starter y del disco persistente en Render.
- [ ] Que el servicio de pago no se duerme, que el disco se puede asociar a él y qué implica el disco en los despliegues (corte breve, una sola instancia).
- [ ] Regiones disponibles (Oregon, Ohio, Virginia, Frankfurt y Singapur según la documentación consultada).
- [ ] Qué dirección de Binance responde desde la región elegida (`tools/check-connectivity.js` en el servidor).
- [ ] Si te decides por Cloudflare: límite de CPU de las tareas programadas, si Python Workers admite los paquetes que necesitas y desde qué ubicación se ejecuta la tarea.

## Qué hace falta de tu parte para desplegar

1. Confirmar Render y la región (según tu país y el diagnóstico de conectividad).
2. Una cuenta de Render con método de pago.
3. Para los avisos: crear un bot de Telegram hablando con `@BotFather` y guardar el token (nunca en el repositorio ni en el chat).
4. Los pares que quieres vigilar.

## Cómo ejecutarlo

```bash
npm start            # servidor completo con datos de Binance
npm run start:demo   # con precios simulados, sin conexión a Binance
```

Al arrancar descarga las velas, analiza la última vela cerrada de cada par y queda esperando al siguiente cierre (5 segundos después de la hora en punto, UTC). Si el mercado aún no ha publicado la vela, o hay un corte de red, reintenta a los 5, 10, 20, 40 y 60 segundos. Si estuvo parado, al volver procesa las velas perdidas (hasta 48) pero solo avisa de las recientes. Al recibir `SIGTERM` (Render lo manda en cada despliegue) termina el ciclo en curso y se cierra ordenadamente.

### Variables de entorno

| Variable | Por defecto | Qué hace |
|---|---|---|
| `PORT` | `8080` | Puerto (Render lo define solo) |
| `HOST` | `127.0.0.1` (`0.0.0.0` en Render) | Interfaz en la que escucha |
| `DATA_DIR` | `./data` | Carpeta de la base de datos SQLite. En Render, el disco persistente |
| `SYMBOLS` | BTC, ETH, SOL, BNB, XRP, ADA, DOGE, LINK, AVAX, SUI, PEPE, SHIB, BONK, WIF, FLOKI, PENGU, TRUMP, PNUT (contra USDT) | Pares a vigilar, separados por comas (máximo 30) |
| `INTERVALS` | `1h` | Temporalidades: `15m`, `1h`, `4h`, `1d` |
| `DATA_SOURCE` | `binance` | `binance` o `demo` (precios simulados) |
| `ENTER_SCORE`, `ATR_STOP`, `ATR_TARGET` | `45`, `1.5`, `3` | Umbral de entrada y distancias de stop y objetivo |
| `ALERT_AVOID` | `false` | Avisar también cuando un par pasa a Evitar. Desactivado porque la señal oscila cerca del umbral y por Telegram sería ruido |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | vacío | Avisos por Telegram. Hacen falta los dos |
| `PUBLIC_URL` | vacío | Dirección pública; se añade como enlace a los avisos de Telegram |
| `REMOTE_MODELS` | vacío | Servidores de modelos remotos, en JSON (ver `docs/MODELOS.md`) |
| `CYCLE_DELAY_SEC` | `5` | Segundos de cortesía tras el cierre de la vela |
| `LIVE_REFRESH_SEC` | `60` | Cada cuánto actualiza el precio en vivo (`0` lo desactiva) |
| `REBUILD_CANDLES` | `120` | Con la base vacía, cuántas velas pasadas repasa para reconstruir el estado y el diario (de ellas solo avisa de las recientes) |
| `KEEP_ALIVE_URL` | `RENDER_EXTERNAL_URL` | Dirección pública a la que se visita a sí mismo para que Render no lo duerma. En local no hace nada |
| `KEEP_ALIVE_MIN` | `10` | Cada cuántos minutos (1 a 14) |
| `KEEP_ALIVE` | `true` | `false` lo desactiva |
| `APP_PASSWORD` | vacío | Contraseña de acceso (10 a 200 caracteres). Si se define, la web y la API piden iniciar sesión. **Se escribe solo en el panel de Render, nunca en el chat ni en el repositorio** |
| `SESSION_DAYS` | `30` | Cuántos días dura la sesión tras entrar (1 a 90) |
| `SESSION_SECRET` | vacío | Opcional: sal extra para firmar las sesiones |
| `TRUST_PROXY` | `true` en Render | Confía en `X-Forwarded-For/Proto` del proxy (dirección del cliente y cookie `Secure`) |
| `COPY_WALLETS` | vacío | Copytrading: billeteras de Solana de las que avisar por Telegram, como `Nombre:dirección,Nombre:dirección` (máximo 15). Necesita Telegram configurado |
| `COPY_RPC_URL` | RPC público de Solana | RPC para leer las billeteras. Si lleva una clave (Helius, QuickNode), trátala como secreto: solo en el panel de Render |
| `COPY_POLL_SEC` | `60` | Cada cuántos segundos revisa las billeteras (20 a 600) |
| `CORS_ORIGIN` | vacío | Origen autorizado si la web se aloja en otro sitio |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn` o `error` |

Un valor inválido hace que el servidor no arranque y explique todos los errores a la vez.

### Rutas

Todas son de solo lectura, salvo `POST /api/login` y `POST /api/logout` (solo con contraseña). La web se sirve desde `/`.

| Ruta | Devuelve |
|---|---|
| `/health` | Estado del servicio y resumen del último ciclo (la usa Render para comprobar que está vivo). Sin sesión, solo `{ok:true}` |
| `/api/state` | Última señal de cada par, con la opinión de cada modelo y el precio en vivo |
| `/api/signals` | Diario de señales (`symbol`, `interval`, `limit`, `before`) |
| `/api/alerts` | Avisos generados (`limit`, `after`) |
| `/api/candles` | Velas de un par (`symbol`, `interval`, `limit`, `since`) |

### Contraseña

Sin `APP_PASSWORD` la web y la API son públicas (el servidor lo avisa en el registro al arrancar). Con ella:

- La portada pasa a ser una pantalla de acceso; `/api/*` y los archivos de la web responden `401` sin sesión.
- `/health` sigue abierta pero solo devuelve `{"ok":true}` (Render y los vigilantes externos la necesitan; así no revela nada).
- Al entrar, el navegador recibe una cookie `HttpOnly`, `SameSite=Strict` (y `Secure` tras el proxy de Render) firmada con HMAC. No se guarda nada en el servidor, así que sobrevive a que el servicio gratuito se duerma. Cambiar la contraseña cierra todas las sesiones.
- Freno a la fuerza bruta: 5 fallos por dirección y 40 en total cada 15 minutos; después, `429` con `Retry-After`.
- La contraseña se compara en tiempo constante y nunca aparece en la API ni en los registros.

La cartera de dinero ficticio se guarda **solo en el navegador**, no en el servidor. Las memecoins de Solana (DEX) tampoco pasan por el servidor: la web consulta directamente DexScreener y GeckoTerminal.

### Qué se guarda

En SQLite, dentro de `DATA_DIR`:

- **Diario de señales**: una fila por par, temporalidad y vela cerrada, con la puntuación, el plan y la opinión de cada modelo.
- **Estado de los avisos por par**: para que la histéresis sobreviva a un reinicio.
- **Avisos**: con su estado (`local`, `pending`, `sent`, `failed`, `suppressed`). Los antiguos que no llegaron a enviarse se marcan `suppressed`, no se envían tarde.

Copia esa carpeta de vez en cuando. En Render, el disco persistente no se borra al desplegar, pero conviene tener una copia aparte.

### Funcionar gratis en Render

El plan gratuito duerme el servicio tras 15 minutos sin visitas y no tiene disco: al dormirse o reiniciarse se borra la base de datos. Dos medidas lo compensan sin pagar nada:

1. **Mantenerse despierto.** El servicio se visita a sí mismo, por su dirección pública, cada 10 minutos. Para Render es tráfico entrante. Un mes completo despierto son unas 744 horas y el plan gratuito da 750 por espacio de trabajo, así que cabe **un** servicio.
2. **Reconstruir lo borrado.** Con la base vacía repasa las últimas 120 velas: recupera el diario y el estado de los avisos y solo avisa de lo reciente.

Límites que siguen existiendo:

- Si el servicio llegara a dormirse (un fallo, un mantenimiento), **nadie lo despierta**. Copia de seguridad gratuita: un vigilante externo (por ejemplo [UptimeRobot](https://uptimerobot.com) o [cron-job.org](https://cron-job.org)) que visite `/health` cada 5 minutos.
- El diario **más allá de lo reconstruible** (resultados reales de cada señal, historial largo) se pierde en cada reinicio. Para conservarlo hace falta una base de datos externa; hay opciones gratuitas (Neon, Turso, Cloudflare D1) y requieren una cuenta tuya y una clave en las variables de entorno.
- Si tras una reconstrucción la última vela tenía un evento reciente, ese aviso puede enviarse otra vez (un duplicado como mucho).
- Render puede cambiar las condiciones del plan gratuito. Es una prueba, no un servicio con garantías.

### Despliegue en Render

`render.yaml` es un **borrador sin probar**: define un servicio de pago pequeño, el disco de 1 GB, la región y las variables. Se revisa y se despliega junto con el usuario después de comprobar la conectividad y los precios. Los secretos (token de Telegram) se escriben en el panel de Render, no en el archivo.

## Fuentes consultadas

- Render: [precios](https://render.com/pricing), [plan gratuito](https://render.com/docs/free), [regiones](https://render.com/docs/regions) y [coste del alojamiento](https://render.com/articles/how-much-does-cloud-application-hosting-cost-for-small-businesses).
- Cloudflare: [límites de Workers](https://developers.cloudflare.com/workers/platform/limits/), [precios de Workers](https://developers.cloudflare.com/workers/platform/pricing/), [precios de D1](https://developers.cloudflare.com/d1/platform/pricing/), [Python Workers disponible de forma general](https://blog.cloudflare.com/python-workers-ga/) y [Contenedores disponibles de forma general](https://developers.cloudflare.com/changelog/2026-04-13-containers-sandbox-ga).
- Pyodide: [paquetes incluidos](https://pyodide.readthedocs.io/en/stable/usage/packages-in-pyodide.html).
- Binance: [direcciones de solo datos de mercado](https://developers.binance.com/docs/binance-spot-api-docs/faqs/market_data_only). El comportamiento del HTTP 451 por IP de salida procede de reportes de usuarios, por ejemplo [este](https://station.railway.com/questions/451-http-error-code-sudainely-appeared-d498fca0), no de documentación oficial.
