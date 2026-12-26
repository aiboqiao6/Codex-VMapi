"""Loopback-only, read-only delivery of the two verified CRXs; no network fetch."""
import http.server
from pathlib import Path
from urllib.parse import urlsplit

DIRECTORY = Path('/opt/official-extensions')


class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        name = urlsplit(self.path).path
        if name not in ['/updates.xml', '/keepassxc.crx', '/ublock-lite.crx']:
            self.send_error(404)
            return
        try:
            data = (DIRECTORY / name[1:]).read_bytes()
        except OSError:
            self.send_error(503)
            return
        self.send_response(200)
        self.send_header('Content-Type', 'application/xml' if name.endswith('.xml') else 'application/x-chrome-extension')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *_):
        pass


if __name__ == '__main__':
    http.server.ThreadingHTTPServer(('127.0.0.1', 18993), Handler).serve_forever()
