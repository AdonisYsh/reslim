"""Small Flask API used as the Python fixture images."""
import os

import numpy as np
import requests
from flask import Flask, jsonify, request

app = Flask(__name__)


@app.get("/healthz")
def healthz():
    return jsonify(ok=True)


@app.post("/stats")
def stats():
    body = request.get_json(silent=True) or {}
    data = np.asarray(body.get("values", []), dtype=float)
    if data.size == 0:
        return jsonify(error="values must be a non-empty list"), 400
    return jsonify(
        count=int(data.size),
        mean=float(data.mean()),
        std=float(data.std()),
        p95=float(np.percentile(data, 95)),
    )


@app.get("/upstream")
def upstream():
    url = os.environ.get("UPSTREAM_URL", "https://example.com/")
    resp = requests.get(url, timeout=5)
    return jsonify(url=url, status=resp.status_code)


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=int(os.environ.get("PORT", "8000")))
