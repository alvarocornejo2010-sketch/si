/*
 * Gráficos (TradingView Lightweight Charts v5, incluido en vendor/).
 *   PriceChart : velas + medias + Bollinger, y debajo RSI y MACD en paneles propios.
 *   EquityChart: capital de la estrategia frente a comprar y mantener.
 */
(function (root) {
  'use strict';
  const LW = root.LightweightCharts;
  const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

  function palette() {
    return {
      bg: css('--surface'),
      text: css('--ink-2'),
      grid: css('--chart-grid'),
      up: css('--go-solid'),
      down: css('--avoid-solid'),
      ema20: css('--c-ema20'),
      ema50: css('--c-ema50'),
      ema200: css('--c-ema200'),
      band: css('--c-band'),
      accent: css('--accent'),
      ink: css('--ink'),
      muted: css('--ink-3'),
    };
  }

  const nfs = new Map();
  /** Número con decimales según su magnitud y el formato de miles del navegador. */
  function fmt(v) {
    if (!Number.isFinite(v)) return '';
    if (v === 0) return '0';
    const a = Math.abs(v);
    const d = a >= 1000 ? 0 : a >= 100 ? 2 : a >= 1 ? 3 : a >= 0.1 ? 4 : a >= 0.001 ? 5 : 6;
    if (!nfs.has(d)) nfs.set(d, new Intl.NumberFormat(undefined, { minimumFractionDigits: d, maximumFractionDigits: d }));
    return nfs.get(d).format(v);
  }

  /** Pasos mínimos de precio según la magnitud (para el eje del gráfico de velas). */
  const stepFor = (price) => {
    const a = Math.abs(price);
    return a >= 1000 ? 0.01 : a >= 100 ? 0.01 : a >= 1 ? 0.001 : a >= 0.1 ? 0.0001 : a >= 0.001 ? 0.00001 : 0.000001;
  };

  function baseOptions(p) {
    return {
      autoSize: true,
      layout: {
        background: { type: 'solid', color: p.bg },
        textColor: p.text,
        fontFamily: "'Archivo', system-ui, sans-serif",
        fontSize: 12,
        panes: { separatorColor: p.grid, separatorHoverColor: p.grid, enableResize: false },
      },
      grid: { vertLines: { color: p.grid }, horzLines: { color: p.grid } },
      rightPriceScale: { borderVisible: false },
      timeScale: { borderVisible: false, timeVisible: true, secondsVisible: false, rightOffset: 4 },
      crosshair: { mode: 0 },
    };
  }

  const lineOpts = (color, width = 1.5) => ({
    color,
    lineWidth: width,
    priceLineVisible: false,
    lastValueVisible: false,
    crosshairMarkerVisible: false,
  });

  const toLine = (candles, arr, scale = 1) => {
    const out = [];
    for (let i = 0; i < candles.length; i++) {
      const v = arr[i];
      if (typeof v === 'number' && !Number.isNaN(v)) out.push({ time: candles[i].time, value: v * scale });
    }
    return out;
  };

  class PriceChart {
    constructor(el) {
      this.el = el;
      const p = palette();
      this.chart = LW.createChart(el, baseOptions(p));

      this.candle = this.chart.addSeries(
        LW.CandlestickSeries,
        {
          upColor: p.up,
          downColor: p.down,
          wickUpColor: p.up,
          wickDownColor: p.down,
          borderVisible: false,
          priceLineVisible: true,
        },
        0
      );
      this.ema20 = this.chart.addSeries(LW.LineSeries, lineOpts(p.ema20), 0);
      this.ema50 = this.chart.addSeries(LW.LineSeries, lineOpts(p.ema50), 0);
      this.ema200 = this.chart.addSeries(LW.LineSeries, lineOpts(p.ema200, 2), 0);
      this.bbU = this.chart.addSeries(LW.LineSeries, { ...lineOpts(p.band, 1), lineStyle: 2 }, 0);
      this.bbL = this.chart.addSeries(LW.LineSeries, { ...lineOpts(p.band, 1), lineStyle: 2 }, 0);

      this.rsi = this.chart.addSeries(
        LW.LineSeries,
        { ...lineOpts(p.accent, 1.5), lastValueVisible: true, priceFormat: { type: 'custom', formatter: (v) => v.toFixed(0), minMove: 1 } },
        1
      );
      [30, 50, 70].forEach((price) =>
        this.rsi.createPriceLine({ price, color: p.band, lineWidth: 1, lineStyle: 2, axisLabelVisible: false, title: '' })
      );

      this.hist = this.chart.addSeries(
        LW.HistogramSeries,
        { priceLineVisible: false, lastValueVisible: false, priceFormat: { type: 'custom', formatter: fmt, minMove: 0.000001 } },
        2
      );
      this.macdLine = this.chart.addSeries(LW.LineSeries, lineOpts(p.ema50, 1.3), 2);
      this.macdSig = this.chart.addSeries(LW.LineSeries, lineOpts(p.ema20, 1.3), 2);

      this.markers = LW.createSeriesMarkers(this.candle, []);
      this.key = null;
      this.lastTime = null;
      this.view = { ma: true, bb: false };

      this.ro = new ResizeObserver(() => this.layoutPanes());
      this.ro.observe(el);
      this.layoutPanes();
    }

    layoutPanes() {
      const h = this.el.clientHeight;
      if (!h) return;
      const panes = this.chart.panes();
      if (panes.length < 3) return;
      const sub = Math.max(90, Math.round(h * 0.18));
      panes[1].setHeight(sub);
      panes[2].setHeight(sub);
      panes[0].setHeight(Math.max(120, h - sub * 2 - 8));
    }

    setView(view) {
      this.view = { ...this.view, ...view };
      const ma = this.view.ma;
      const bb = this.view.bb;
      this.ema20.applyOptions({ visible: ma });
      this.ema50.applyOptions({ visible: ma });
      this.ema200.applyOptions({ visible: ma });
      this.bbU.applyOptions({ visible: bb });
      this.bbL.applyOptions({ visible: bb });
    }

    setTheme() {
      const p = palette();
      this.chart.applyOptions({
        layout: {
          background: { type: 'solid', color: p.bg },
          textColor: p.text,
          panes: { separatorColor: p.grid, separatorHoverColor: p.grid },
        },
        grid: { vertLines: { color: p.grid }, horzLines: { color: p.grid } },
      });
      this.candle.applyOptions({ upColor: p.up, downColor: p.down, wickUpColor: p.up, wickDownColor: p.down });
      this.ema20.applyOptions({ color: p.ema20 });
      this.ema50.applyOptions({ color: p.ema50 });
      this.ema200.applyOptions({ color: p.ema200 });
      this.bbU.applyOptions({ color: p.band });
      this.bbL.applyOptions({ color: p.band });
      this.rsi.applyOptions({ color: p.accent });
      this.macdLine.applyOptions({ color: p.ema50 });
      this.macdSig.applyOptions({ color: p.ema20 });
      this.refreshHistColors = true;
      if (this.lastShown) this.show(this.lastShown);
    }

    /**
     * Pinta velas e indicadores. Si solo cambió la última vela (o llegó una nueva) actualiza
     * esos puntos y respeta el zoom del usuario; si cambió el par o la temporalidad, recarga todo.
     */
    show({ key, candles, ind }) {
      const p = palette();
      this.lastShown = { key, candles, ind };
      const n = candles.length;
      if (!n) return;

      const idx = this.key === key && this.lastTime != null ? candles.map((c) => c.time).lastIndexOf(this.lastTime) : -1;
      const incremental = idx >= 0 && n - 1 - idx <= 1 && !this.refreshHistColors;

      const ohlc = (c) => ({ time: c.time, open: c.open, high: c.high, low: c.low, close: c.close });
      const histPoint = (i) => ({
        time: candles[i].time,
        value: ind.macd.hist[i],
        color: ind.macd.hist[i] >= 0 ? p.up : p.down,
      });
      const pt = (arr, i, scale = 1) => ({ time: candles[i].time, value: arr[i] * scale });
      const valid = (v) => typeof v === 'number' && !Number.isNaN(v);

      if (incremental) {
        for (let i = idx; i < n; i++) {
          this.candle.update(ohlc(candles[i]));
          if (valid(ind.ema20[i])) this.ema20.update(pt(ind.ema20, i));
          if (valid(ind.ema50[i])) this.ema50.update(pt(ind.ema50, i));
          if (valid(ind.ema200[i])) this.ema200.update(pt(ind.ema200, i));
          if (valid(ind.bb.upper[i])) {
            this.bbU.update(pt(ind.bb.upper, i));
            this.bbL.update(pt(ind.bb.lower, i));
          }
          if (valid(ind.rsi[i])) this.rsi.update(pt(ind.rsi, i));
          if (valid(ind.macd.hist[i])) this.hist.update(histPoint(i));
          if (valid(ind.macd.line[i])) this.macdLine.update(pt(ind.macd.line, i));
          if (valid(ind.macd.signal[i])) this.macdSig.update(pt(ind.macd.signal, i));
        }
      } else {
        this.candle.setData(candles.map(ohlc));
        this.ema20.setData(toLine(candles, ind.ema20));
        this.ema50.setData(toLine(candles, ind.ema50));
        this.ema200.setData(toLine(candles, ind.ema200));
        this.bbU.setData(toLine(candles, ind.bb.upper));
        this.bbL.setData(toLine(candles, ind.bb.lower));
        this.rsi.setData(toLine(candles, ind.rsi));
        this.hist.setData(
          candles.map((_, i) => i).filter((i) => valid(ind.macd.hist[i])).map(histPoint)
        );
        this.macdLine.setData(toLine(candles, ind.macd.line));
        this.macdSig.setData(toLine(candles, ind.macd.signal));
        if (this.key !== key) {
          const last = candles[n - 1].close;
          this.candle.applyOptions({ priceFormat: { type: 'custom', formatter: fmt, minMove: stepFor(last) } });
          this.chart.timeScale().setVisibleLogicalRange({ from: Math.max(0, n - 140), to: n + 4 });
        }
        this.refreshHistColors = false;
      }
      this.key = key;
      this.lastTime = candles[n - 1].time;
    }

    setMarkers(trades) {
      const p = palette();
      const list = [];
      for (const t of trades || []) {
        list.push({ time: t.entryTime, position: 'belowBar', color: p.ink, shape: 'arrowUp' });
        list.push({
          time: t.exitTime,
          position: 'aboveBar',
          color: t.pnl > 0 ? p.up : p.down,
          shape: 'arrowDown',
          text: `${t.returnPct >= 0 ? '+' : ''}${t.returnPct.toFixed(1)}%`,
        });
      }
      list.sort((a, b) => a.time - b.time);
      this.markers.setMarkers(list);
    }
  }

  class EquityChart {
    constructor(el) {
      const p = palette();
      this.chart = LW.createChart(el, {
        ...baseOptions(p),
        timeScale: { borderVisible: false, timeVisible: false, rightOffset: 2 },
        crosshair: { mode: 0 },
      });
      const pf = { type: 'price', precision: 1, minMove: 0.1 };
      this.strategy = this.chart.addSeries(LW.LineSeries, { ...lineOpts(p.accent, 2.2), lastValueVisible: true, priceFormat: pf });
      this.hold = this.chart.addSeries(LW.LineSeries, { ...lineOpts(p.band, 1.6), lastValueVisible: true, priceFormat: pf });
    }

    show(result) {
      const scale = (arr) => arr.map((p) => ({ time: p.time, value: p.value * 100 }));
      this.strategy.setData(scale(result.equityCurve));
      this.hold.setData(scale(result.buyHoldCurve));
      this.chart.timeScale().fitContent();
    }

    destroy() {
      this.chart.remove();
    }

    setTheme() {
      const p = palette();
      this.chart.applyOptions({
        layout: { background: { type: 'solid', color: p.bg }, textColor: p.text },
        grid: { vertLines: { color: p.grid }, horzLines: { color: p.grid } },
      });
      this.strategy.applyOptions({ color: p.accent });
      this.hold.applyOptions({ color: p.band });
    }
  }

  root.ChartView = { PriceChart, EquityChart, palette };
})(window);
