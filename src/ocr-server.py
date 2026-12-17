#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""常驻本地 OCR 服务（给 dsh-cua-suite 的 cua_flow ocr / ocrSend 用）。

只绑定 127.0.0.1 随机端口 + 随机 token；模型加载一次常驻进程，后续每张图只做推理。
用法: python ocr-server.py <port> <token>
GET /ping?token=...
GET /ocr?token=...&path=<图片路径>[&crop=x0,y0,x1,y1]
返回: {"ok":true,"ms":..,"lines":[{"t":文本,"s":置信度,"cx":..,"cy":..,"x0":..,"y0":..,"x1":..,"y1":..}]}
"""
import json
import sys
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import urlparse, parse_qs

port = int(sys.argv[1])
token = sys.argv[2]

from rapidocr_onnxruntime import RapidOCR  # noqa: E402
import numpy as np  # noqa: E402
from PIL import Image  # noqa: E402

engine = RapidOCR()
MIN_CONF = 0.30


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def _send(self, obj, code=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        u = urlparse(self.path)
        q = parse_qs(u.query)
        if q.get("token", [""])[0] != token:
            return self._send({"ok": False, "error": "bad token"}, 403)
        if u.path == "/ping":
            return self._send({"ok": True})
        if u.path != "/ocr":
            return self._send({"ok": False, "error": "unknown route"}, 404)
        path = q.get("path", [""])[0]
        if not path:
            return self._send({"ok": False, "error": "missing path"})
        try:
            t0 = time.time()
            crop = q.get("crop", [""])[0]
            if crop:
                x0, y0, x1, y1 = [int(float(v)) for v in crop.split(",")]
                img = Image.open(path).convert("RGB").crop((x0, y0, x1, y1))
                arr = np.array(img)[:, :, ::-1]  # RGB -> BGR
                result, _ = engine(arr)
            else:
                result, _ = engine(path)
            lines = []
            for box, text, score in (result or []):
                sc = float(score)
                if sc < MIN_CONF:
                    continue
                xs = [float(p[0]) for p in box]
                ys = [float(p[1]) for p in box]
                lines.append({
                    "t": text, "s": round(sc, 3),
                    "x0": round(min(xs), 1), "y0": round(min(ys), 1),
                    "x1": round(max(xs), 1), "y1": round(max(ys), 1),
                    "cx": round(sum(xs) / len(xs), 1), "cy": round(sum(ys) / len(ys), 1),
                })
            return self._send({"ok": True, "ms": round((time.time() - t0) * 1000), "lines": lines})
        except Exception as e:  # noqa: BLE001
            return self._send({"ok": False, "error": str(e)[:300]})

    def do_POST(self):
        return self._send({"ok": False, "error": "unsupported"}, 405)


print("READY", port, flush=True)
HTTPServer(("127.0.0.1", port), Handler).serve_forever()
