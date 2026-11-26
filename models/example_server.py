#!/usr/bin/env python3
"""
Servidor de modelo de EJEMPLO para Radar de trading.

NO es un modelo entrenado: combina unas pocas features con pesos fijos escritos a mano.
Sirve para dos cosas:
  1. Comprobar que la app se conecta y muestra la opinión de un modelo remoto.
  2. Ser la plantilla de tu servidor real: cambia SOLO la función `predict_model`.

Usa únicamente la biblioteca estándar de Python (sin instalar nada):

    python3 models/example_server.py --port 8765

Luego, en la app: Ajustes > Modelos > añadir  http://localhost:8765

Contrato (detalle en docs/MODELOS.md):
    GET  /health   -> {"ok": true, "name": ..., "version": ...}
    POST /predict  -> recibe velas + features, devuelve {"score": -100..100, "confidence": 0..1, "reasons": [...]}
"""
import argparse
import json
import math
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

CONTRACT = 1
FEATURES_VERSION = 1  # debe coincidir con js/features.js
NAME = "Ejemplo (no entrenado)"
VERSION = "0.1"
# Temporalidades para las que está entrenado tu modelo. None = todas. La app no lo aplicará a otras.
INTERVALS = None


def clip(x, lo, hi):
    return max(lo, min(hi, x))


def predict_model(payload):
    """Sustituye esta función por tu modelo.

    `payload["features"]` es una lista de números en el orden de `payload["featureNames"]`.
    `payload["candles"]` son las últimas velas [tiempo, apertura, máximo, mínimo, cierre, volumen].
    Devuelve (score de -100 a 100, confianza de 0 a 1, lista de motivos).
    """
    f = dict(zip(payload["featureNames"], payload["features"]))
    z = (
        0.9 * clip(f["ema200_dist"] / 4, -1, 1)  # tendencia de fondo
        + 0.7 * clip(f["ema20_50"] / 2, -1, 1)  # tendencia media
        + 0.6 * clip(f["macd_hist"], -1, 1)  # impulso
        + 0.4 * clip(f["rsi"] * 2, -1, 1)  # fuerza relativa
        - 0.8 * max(0.0, f["rsi"] - 0.5)  # penaliza la sobrecompra (RSI > 75)
    )
    score = math.tanh(z) * 100
    confidence = clip(0.35 + f["adx"] * 1.5, 0.2, 0.9)  # más confianza cuando hay tendencia
    reasons = [
        {"label": "Modelo de ejemplo", "detail": "Combinación lineal fija de features. No está entrenado: solo demuestra la conexión."},
        {"label": "Distancia a la media de 200", "detail": f"{f['ema200_dist']:+.2f} ATR"},
    ]
    return score, confidence, reasons


class Handler(BaseHTTPRequestHandler):
    def _send(self, status, body):
        data = json.dumps(body).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        # CORS: el navegador llama a este servidor desde otra dirección. En local basta con "*";
        # si lo publicas en Internet, restringe el origen a tu dominio.
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Allow-Private-Network", "true")
        self.end_headers()
        self.wfile.write(data)

    def do_OPTIONS(self):
        self._send(204, {})

    def do_GET(self):
        if self.path.split("?")[0] == "/health":
            health = {"ok": True, "name": NAME, "version": VERSION, "contract": CONTRACT, "featuresVersion": FEATURES_VERSION}
            if INTERVALS:
                health["intervals"] = INTERVALS
            self._send(200, health)
        else:
            self._send(404, {"error": "no encontrado"})

    def do_POST(self):
        if self.path.split("?")[0] != "/predict":
            return self._send(404, {"error": "no encontrado"})
        try:
            length = int(self.headers.get("Content-Length", 0))
            if length <= 0 or length > 5_000_000:
                return self._send(413, {"error": "tamaño de petición no válido"})
            payload = json.loads(self.rfile.read(length))
            if payload.get("contract") != CONTRACT:
                return self._send(400, {"error": f"contrato {payload.get('contract')} no soportado (se espera {CONTRACT})"})
            if payload.get("featuresVersion") != FEATURES_VERSION:
                return self._send(400, {"error": f"versión de features {payload.get('featuresVersion')} no soportada (se espera {FEATURES_VERSION})"})
            score, confidence, reasons = predict_model(payload)
            self._send(200, {"score": score, "confidence": confidence, "reasons": reasons, "version": VERSION})
        except (ValueError, KeyError, TypeError) as exc:
            self._send(400, {"error": f"petición no válida: {exc}"})

    def log_message(self, fmt, *args):  # un registro breve en vez del predeterminado
        print(f"[modelo] {self.address_string()} {fmt % args}")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--intervals", help="temporalidades del modelo separadas por comas, por ejemplo 1h o 1h,1d")
    args = parser.parse_args()
    global INTERVALS
    if args.intervals:
        INTERVALS = [x.strip() for x in args.intervals.split(",") if x.strip()]
    server = ThreadingHTTPServer((args.host, args.port), Handler)
    print(f"Modelo de ejemplo en http://{args.host}:{args.port}  (Ctrl+C para parar)")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nParado.")


if __name__ == "__main__":
    main()
