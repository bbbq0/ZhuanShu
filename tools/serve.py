"""Local dev server for the Zhuan Shu app.

Serves the project folder (like `python -m http.server`) and adds two endpoints so the
browser-side tools can maintain the glyph database on disk:

  GET  /api/list?dir=tools/cache/commons/seal   → JSON list of file names
  POST /api/save?file=data/zhuan-db.json         → writes the request body
       (only paths under data/ ending in .json or .js are writable)

Binds to 127.0.0.1 only.   usage: python tools/serve.py [port]
"""
import http.server, json, os, sys, urllib.parse

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WRITABLE = os.path.join(ROOT, 'data')


class H(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **k):
        super().__init__(*a, directory=ROOT, **k)

    def _json(self, code, obj):
        b = json.dumps(obj, ensure_ascii=False).encode('utf-8')
        self.send_response(code)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def _safe(self, rel, base):
        p = os.path.normpath(os.path.join(ROOT, rel))
        return p if p.startswith(base + os.sep) or p == base else None

    def do_GET(self):
        u = urllib.parse.urlparse(self.path)
        if u.path == '/api/list':
            q = urllib.parse.parse_qs(u.query)
            d = self._safe(q.get('dir', [''])[0], ROOT)
            if not d or not os.path.isdir(d):
                return self._json(404, {'error': 'no such dir'})
            return self._json(200, sorted(os.listdir(d)))
        if u.path == '/api/ping':
            return self._json(200, {'ok': True})
        return super().do_GET()

    def do_POST(self):
        u = urllib.parse.urlparse(self.path)
        if u.path != '/api/save':
            return self._json(404, {'error': 'unknown'})
        q = urllib.parse.parse_qs(u.query)
        rel = q.get('file', [''])[0]
        p = self._safe(rel, WRITABLE)
        if not p or not (p.endswith('.json') or p.endswith('.js')):
            return self._json(403, {'error': 'only data/*.json|*.js is writable'})
        n = int(self.headers.get('Content-Length') or 0)
        body = self.rfile.read(n)
        os.makedirs(os.path.dirname(p), exist_ok=True)
        tmp = p + '.tmp'
        with open(tmp, 'wb') as f:
            f.write(body)
        os.replace(tmp, p)
        return self._json(200, {'ok': True, 'bytes': len(body), 'file': rel})

    def end_headers(self):
        self.send_header('Cache-Control', 'no-store')
        super().end_headers()

    def log_message(self, fmt, *args):
        if '/api/' in (args[0] if args else ''):
            super().log_message(fmt, *args)


if __name__ == '__main__':
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8765
    print('serving', ROOT, 'on http://127.0.0.1:%d' % port, flush=True)
    http.server.ThreadingHTTPServer(('127.0.0.1', port), H).serve_forever()
