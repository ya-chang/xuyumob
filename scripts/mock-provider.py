#!/usr/bin/env python3
"""草稿：OpenAI 兼容中转站替身，纯标准库。落仓位置 scripts/mock-provider.py
用法: python3 scripts/mock-provider.py [port=18080]
App 里 baseUrl 填 http://10.0.2.2:18080/v1（模拟器访问宿主机），key 随便填。
特殊模型名触发异常路径，用来验 1.0.1「一直转圈」类 bug 是否修好：
  model=mock-slow  -> 延迟 35s 才回（验客户端超时/可取消）
  model=mock-error -> 500
  model=mock-401   -> 401
"""
import json, sys, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

MODELS = {"object": "list", "data": [
    {"id": "mock-fast", "object": "model"},
    {"id": "mock-slow", "object": "model"},
    {"id": "mock-error", "object": "model"},
]}
REPLY = "你好，我是模拟回复。这条中文用来验气泡渲染、换行与 Token 统计。"

class H(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        sys.stderr.write("[mock] %s\n" % (fmt % args))

    def _json(self, code, obj):
        body = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path.rstrip("/").endswith("/models"):
            self._json(200, MODELS)
        else:
            self._json(404, {"error": {"message": "not found: " + self.path}})

    def do_POST(self):
        n = int(self.headers.get("Content-Length", 0))
        try:
            req = json.loads(self.rfile.read(n) or b"{}")
        except Exception:
            req = {}
        model = req.get("model", "mock-fast")
        if model == "mock-error":
            return self._json(500, {"error": {"message": "mock upstream error"}})
        if model == "mock-401":
            return self._json(401, {"error": {"message": "invalid api key"}})
        if model == "mock-slow":
            time.sleep(35)
        usage = {"prompt_tokens": 123, "completion_tokens": 45, "total_tokens": 168}
        if req.get("stream"):
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            for i in range(0, len(REPLY), 6):
                chunk = {"id": "chatcmpl-mock", "object": "chat.completion.chunk",
                         "model": model,
                         "choices": [{"index": 0, "delta": {"content": REPLY[i:i+6]},
                                      "finish_reason": None}]}
                self.wfile.write(("data: %s\n\n" % json.dumps(chunk, ensure_ascii=False)).encode())
                self.wfile.flush()
                time.sleep(0.05)
            done = {"id": "chatcmpl-mock", "object": "chat.completion.chunk", "model": model,
                    "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
                    "usage": usage}
            self.wfile.write(("data: %s\n\ndata: [DONE]\n\n" %
                              json.dumps(done, ensure_ascii=False)).encode())
        else:
            self._json(200, {"id": "chatcmpl-mock", "object": "chat.completion",
                             "model": model, "usage": usage,
                             "choices": [{"index": 0, "finish_reason": "stop",
                                          "message": {"role": "assistant", "content": REPLY}}]})

if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 18080
    print(f"mock provider on 0.0.0.0:{port}", flush=True)
    ThreadingHTTPServer(("0.0.0.0", port), H).serve_forever()
