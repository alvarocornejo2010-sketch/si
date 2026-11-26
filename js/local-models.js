/*
 * Modelos locales en JavaScript (opcional).
 *
 * Aquí puedes registrar modelos que se ejecutan en el propio navegador, por ejemplo uno de
 * TensorFlow.js u ONNX Runtime Web. Para modelos en Python usa un servidor (models/example_server.py)
 * y añádelo desde Ajustes > Modelos.
 *
 * Contrato completo en docs/MODELOS.md. Ejemplo (descomenta y adapta):
 *
 *   window.Radar.registerModel({
 *     id: 'mi-modelo',              // minúsculas, números y guiones
 *     name: 'Mi modelo',
 *     version: '1',                 // cambia cuando lo reentrenes
 *     minCandles: 200,
 *     // ctx.features es el vector de js/features.js (en el orden de Features.NAMES).
 *     // Puede devolver el resultado directamente o una Promise.
 *     predict(ctx) {
 *       const f = ctx.features;
 *       return { score: 0, confidence: 0.5, reasons: [{ label: 'Ejemplo', detail: 'Sustituye esto por tu modelo' }] };
 *     },
 *   }, { weight: 1 });
 *
 * Nota: el simulador solo puede usar modelos locales SÍNCRONOS; los asíncronos funcionan en vivo.
 */
