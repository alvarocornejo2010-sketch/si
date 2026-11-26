#!/usr/bin/env node
// Exporta un dataset (features + etiqueta) para entrenar un modelo.
//
//   node tools/export-dataset.js --symbol BTCUSDT --interval 1h --candles 20000 --out data/btc-1h.csv
//
// Opciones:
//   --symbol    par de Binance (por defecto BTCUSDT)
//   --interval  15m | 1h | 4h | 1d (por defecto 1h)
//   --candles   velas a descargar (por defecto 5000)
//   --stop / --target / --horizon   etiqueta: stop y objetivo en ATR y velas máximas (1.5 / 3 / 48)
//   --out       archivo CSV de salida (por defecto data/<par>-<intervalo>.csv)
//   --demo      usa precios SIMULADOS (solo para probar el formato; NO sirven para entrenar)
//
// Además del CSV escribe <archivo>.meta.json con la versión de features y la configuración de la
// etiqueta: guárdalo junto al modelo para usar exactamente lo mismo al servirlo.
const fs = require('node:fs');
const path = require('node:path');
const MarketData = require('../js/data.js');
const Features = require('../js/features.js');

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) args[key] = true;
    else {
      args[key] = next;
      i++;
    }
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const symbol = String(args.symbol || 'BTCUSDT').toUpperCase();
  const interval = String(args.interval || '1h');
  const count = Number(args.candles || 5000);
  const labelCfg = {
    stopAtr: Number(args.stop || 1.5),
    targetAtr: Number(args.target || 3),
    horizon: Number(args.horizon || 48),
  };
  if (!MarketData.SYMBOL_RE.test(symbol)) throw new Error(`Símbolo no válido: ${symbol}`);
  if (!MarketData.INTERVAL_SEC[interval]) throw new Error(`Intervalo no válido: ${interval}`);
  if (!(count >= 300)) throw new Error('--candles debe ser al menos 300');

  let candles;
  if (args.demo) {
    console.warn('AVISO: --demo genera precios simulados. Sirve para probar el formato, no para entrenar.');
    const series = new MarketData.DemoSeries(symbol, interval, count, Date.now());
    candles = series.candles;
  } else {
    console.log(`Descargando ${count} velas de ${symbol} (${interval}) de Binance…`);
    candles = await MarketData.fetchHistory(symbol, interval, count, {
      onProgress: (n, total) => process.stdout.write(`\r  ${n}/${total}`),
    });
    process.stdout.write('\n');
  }

  const ds = Features.buildDataset(candles, labelCfg);
  const out = path.resolve(String(args.out || `data/${symbol.toLowerCase()}-${interval}${args.demo ? '-demo' : ''}.csv`));
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, Features.toCSV(ds));

  const wins = ds.rows.filter((r) => r.label === 1).length;
  const meta = {
    symbol,
    interval,
    demo: !!args.demo,
    candles: candles.length,
    rows: ds.rows.length,
    from: ds.rows[0] && ds.rows[0].time,
    to: ds.rows[ds.rows.length - 1] && ds.rows[ds.rows.length - 1].time,
    featuresVersion: ds.featuresVersion,
    featureNames: ds.names,
    label: ds.label,
    positiveRate: ds.rows.length ? wins / ds.rows.length : null,
    createdAt: new Date().toISOString(),
  };
  fs.writeFileSync(out.replace(/\.csv$/, '') + '.meta.json', JSON.stringify(meta, null, 2) + '\n');

  console.log(`Listo: ${ds.rows.length} filas, ${ds.names.length} features, ${(100 * wins / ds.rows.length).toFixed(1)} % de etiquetas positivas.`);
  console.log(`CSV:  ${out}`);
}

main().catch((e) => {
  console.error('Error:', e.message);
  process.exit(1);
});
