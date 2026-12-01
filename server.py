#!/usr/bin/env python3
"""交我录 · 本机静态服务

只做三件事：把 app/ 里的文件发出去、回答 /__ping 心跳、别把连接攥死。

为什么不用 python -m http.server：
  1. 它把每个请求都打印到窗口，几十行日志刷过去，真出错了反而看不见；
  2. 它默认用 HTTP/1.0 但行为随版本变化，浏览器有时会攥着一条早就死掉的连接复用，
     表现就是"放一会儿不动，再点就没反应"；
  3. 它没有心跳接口，页面没法知道自己和服务已经断了。

用法：
  python server.py                 # 127.0.0.1:8765，服务 ./app
  python server.py --port 9000
  python server.py --dir app --bind 127.0.0.1
"""

import argparse
import json
import base64
import io
import json
import os
import socket
import sys
import tempfile
import threading
import time
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

STARTED = time.time()
VERSION = "1.0"

# 本地 OCR（可选）：装没装 rapidocr_onnxruntime 决定这个能力开不开。
# 装了就用来在“发图给模型之前”把页眉里的身份信息遮掉。
_OCR = None
_OCR_ERROR = None
_OCR_LOCK = threading.Lock()
_OCR_RUN_LOCK = threading.Lock()
_TMP_DIR = tempfile.mkdtemp(prefix="jw-ocr-")
_WINOCR = None
_WINOCR_ERROR = None


def winocr_engine():
    """只负责把 Windows 自带 OCR 的引擎准备好，不读图。

    返回 engine 或 None；失败原因记在 _WINOCR_ERROR 里，供 /ocr/status 显示。
    """
    global _WINOCR, _WINOCR_ERROR
    if _WINOCR is not None or _WINOCR_ERROR is not None:
        return _WINOCR
    try:
        from winrt.windows.media.ocr import OcrEngine
        from winrt.windows.globalization import Language
        eng = None
        for tag in ("zh-Hans-CN", "zh-Hans"):
            try:
                eng = OcrEngine.try_create_from_language(Language(tag))
            except Exception:
                eng = None
            if eng is not None:
                break
        if eng is None:
            eng = OcrEngine.try_create_from_user_profile_languages()
        if eng is None:
            raise RuntimeError("系统没有可用的 OCR 语言包")
        _WINOCR = eng
    except Exception as exc:
        _WINOCR_ERROR = "%s: %s" % (type(exc).__name__, exc)
        _WINOCR = None
    return _WINOCR


def run_windows_ocr(path):
    """用 Windows 自带 OCR 读一张图，返回 (boxes, "windows") 或 (None, "")。

    速度实测：页眉条带约 110 ms，整页 1000px 约 420 ms；不需要下载任何模型。
    非 Windows、或系统没装中文 OCR 语言包时，返回 None 让上层回退。
    """
    if winocr_engine() is None:
        return None, ""
    try:
        import asyncio
        from winrt.windows.graphics.imaging import BitmapDecoder
        from winrt.windows.storage import StorageFile, FileAccessMode

        async def _run():
            f = await StorageFile.get_file_from_path_async(path)
            stream = await f.open_async(FileAccessMode.READ)
            dec = await BitmapDecoder.create_async(stream)
            bmp = await dec.get_software_bitmap_async()
            return await _WINOCR.recognize_async(bmp)

        result = asyncio.run(_run())
        boxes = []
        for line in result.lines:
            for word in line.words:
                r = word.bounding_rect
                boxes.append({
                    "text": word.text,
                    "score": 1.0,
                    "x": int(r.x), "y": int(r.y),
                    "w": int(r.width), "h": int(r.height),
                })
        return boxes, "windows"
    except Exception as exc:
        _WINOCR_ERROR = "%s: %s" % (type(exc).__name__, exc)
        return None, ""



def ocr_engine():
    """第一次调用时加载模型，之后复用。没装就记下原因，返回 None。"""
    global _OCR, _OCR_ERROR
    if _OCR is not None or _OCR_ERROR is not None:
        return _OCR
    with _OCR_LOCK:
        if _OCR is not None or _OCR_ERROR is not None:
            return _OCR
        try:
            from rapidocr_onnxruntime import RapidOCR
            _OCR = RapidOCR()
        except Exception as exc:  # 没装 / 装坏了
            _OCR_ERROR = "%s: %s" % (type(exc).__name__, exc)
            _OCR = None
    return _OCR



class Handler(SimpleHTTPRequestHandler):
    # 每条请求用完就关连接。本地服务不在乎这点开销，
    # 但能保证浏览器不会攥着一条已经失效的长连接反复失败。
    protocol_version = "HTTP/1.0"
    server_version = "JiaoWoLu/" + VERSION

    def setup(self):
        super().setup()
        try:
            # 空闲超过 45 秒就断开，别让死连接占着线程
            self.connection.settimeout(45)
            self.connection.setsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1)
        except OSError:
            pass

    def end_headers(self):
        # 改代码后刷新就生效，不用清缓存
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        super().end_headers()

    def do_GET(self):
        path = self.path.split("?")[0]
        if path == "/__ping" or path.endswith("/__ping"):
            body = json.dumps({
                "ok": True,
                "app": "jiaowolu",
                "version": VERSION,
                "uptime": round(time.time() - STARTED, 1),
            }).encode("utf-8")
            self._json(200, body)
            return
        if path in ("/ocr/status", "/api/ocr/status"):
            engine = winocr_engine()
            if engine is not None:
                self._json(200, json.dumps({
                    "ok": True, "ready": True, "engine": "windows", "error": "",
                }).encode("utf-8"))
                return
            eng = ocr_engine()
            self._json(200, json.dumps({
                "ok": True,
                "ready": eng is not None,
                "engine": "rapidocr" if eng is not None else "",
                "error": _WINOCR_ERROR or _OCR_ERROR or "",
            }).encode("utf-8"))
            return
        super().do_GET()

    def do_POST(self):
        path = self.path.split("?")[0]
        if path in ("/ocr", "/api/ocr"):
            self._handle_ocr()
            return
        self.send_error(404, "no such endpoint")

    def _json(self, code, body):
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _handle_ocr(self):
        """收一张 dataURL 图片，返回文字行与位置。只在本机跑，不出网。

        优先用 Windows 自带的 OCR（100~400 ms/页，零模型下载）；
        没有系统 OCR 时退回 RapidOCR（准确，但慢一个数量级）。
        """
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length <= 0 or length > 16 * 1024 * 1024:
            self._json(413, b'{"ok":false,"error":"bad size"}')
            return
        raw = self.rfile.read(length)
        t0 = time.time()
        try:
            payload = json.loads(raw.decode("utf-8"))
            data_url = payload.get("image") or ""
            if "," in data_url:
                data_url = data_url.split(",", 1)[1]
            path = os.path.join(_TMP_DIR, "ocr-in.jpg")
            with open(path, "wb") as fh:
                fh.write(base64.b64decode(data_url))
        except Exception as exc:
            self._json(400, json.dumps({"ok": False, "error": "bad request", "detail": str(exc)}).encode("utf-8"))
            return

        engine_name = ""
        boxes = None
        with _OCR_RUN_LOCK:
            try:
                boxes, engine_name = run_windows_ocr(path)
            except Exception:
                boxes = None
            if boxes is None:
                eng = ocr_engine()
                if eng is None:
                    self._json(501, json.dumps({
                        "ok": False,
                        "error": "no_ocr",
                        "detail": _OCR_ERROR or "",
                    }).encode("utf-8"))
                    return
                try:
                    res, _ = eng(path)
                    boxes = []
                    for item in (res or []):
                        pts = [[int(p[0]), int(p[1])] for p in item[0]]
                        xs = [p[0] for p in pts]; ys = [p[1] for p in pts]
                        boxes.append({
                            "text": item[1],
                            "score": round(float(item[2]), 3),
                            "x": min(xs), "y": min(ys),
                            "w": max(xs) - min(xs), "h": max(ys) - min(ys),
                        })
                    engine_name = "rapidocr"
                except Exception as exc:
                    self._json(500, json.dumps({
                        "ok": False,
                        "error": "ocr_failed",
                        "detail": "%s: %s" % (type(exc).__name__, exc),
                    }).encode("utf-8"))
                    return
        self._json(200, json.dumps({
            "ok": True,
            "engine": engine_name,
            "ms": int((time.time() - t0) * 1000),
            "boxes": boxes,
        }).encode("utf-8"))


    def log_message(self, fmt, *args):
        # 只报 4xx/5xx，正常请求不刷屏
        code = str(args[1]) if len(args) > 1 else ""
        if code[:1] in ("4", "5"):
            sys.stderr.write("  ! %s %s\n" % (code, args[0] if args else ""))
            sys.stderr.flush()

    def handle_one_request(self):
        try:
            super().handle_one_request()
        except (ConnectionError, TimeoutError, socket.timeout):
            # 浏览器关标签页、切网络时会留下半截连接，这不是错误
            self.close_connection = True

    def handle_error(self, request=None, client_address=None):
        # 默认会把整段 traceback 打到窗口里，演示时非常难看
        pass


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def handle_error(self, request, client_address):
        pass


def port_busy(host, port):
    s = socket.socket()
    s.settimeout(0.4)
    try:
        s.connect((host, port))
        return True
    except OSError:
        return False
    finally:
        s.close()


def who_is_there(host, port):
    """问一下端口上那个东西是不是交我录。不是的话返回 None。"""
    import urllib.request
    try:
        with urllib.request.urlopen("http://%s:%d/__ping" % (host, port), timeout=1.5) as r:
            return json.loads(r.read().decode("utf-8"))
    except Exception:
        return None


def main():
    here = os.path.dirname(os.path.abspath(__file__))
    ap = argparse.ArgumentParser(description="交我录 本地静态服务")
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--bind", default="127.0.0.1")
    ap.add_argument("--dir", default=os.path.join(here, "app"))
    a = ap.parse_args()

    root = os.path.abspath(a.dir)
    if not os.path.isdir(root):
        sys.stderr.write("目录不存在：%s\n" % root)
        return 2

    # 重要：Windows 下开着 SO_REUSEADDR 时，两个进程能同时"绑上"同一个端口，
    # 谁收到请求说不准——表现出来就是"有时候好用有时候连不上"。所以先问清楚。
    if port_busy(a.bind, a.port):
        info = who_is_there(a.bind, a.port)
        if info and info.get("app") == "jiaowolu":
            print("  已经有一个交我录在跑了：http://%s:%d/" % (a.bind, a.port))
            print("  直接用它就行，不用再开一个窗口。要重开就先关掉原来那个。")
            return 0
        sys.stderr.write("端口 %d 被别的程序占着。换个端口：python server.py --port 8766\n" % a.port)
        return 1

    handler = partial(Handler, directory=root)
    try:
        httpd = Server((a.bind, a.port), handler)
    except OSError as e:
        sys.stderr.write("端口 %d 起不来：%s\n" % (a.port, e))
        sys.stderr.write("大概率是上一次的服务还开着。关掉那个黑窗口，或者重启电脑。\n")
        return 1

    os.chdir(root)
    url = "http://%s:%d/" % (a.bind, a.port)
    print("  交我录已就绪  %s" % url)
    print("  心跳           %s__ping" % url)
    print("  按 Ctrl+C 或者直接关掉这个窗口即可停止。")
    sys.stdout.flush()

    try:
        httpd.serve_forever(poll_interval=0.5)
    except KeyboardInterrupt:
        print("\n  已停止。")
    finally:
        httpd.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
