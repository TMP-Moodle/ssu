#!/usr/bin/env python3
"""Serveur de test : sert le dépôt + simule l'API Contents de GitHub.

Aucune donnée réelle n'est écrite : l'état vit en mémoire et repart du fichier à
chaque démarrage. Sert à exercer admin/ de bout en bout sans toucher à GitHub.
"""
import json
import base64
import sys
import threading
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SOURCE = ROOT / 'sources.json'
STATE = {'text': SOURCE.read_text(encoding='utf-8'), 'sha': 'abc123def456', 'commits': 0}
LOCK = threading.Lock()


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def log_message(self, fmt, *args):
        sys.stderr.write('%s %s\n' % (self.command, self.path))

    def _json(self, payload, status=200):
        body = json.dumps(payload).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _path_is_contents(self):
        return self.path.startswith('/github/repos/TMP-Moodle/ssu/contents/sources.json')

    def do_GET(self):
        if self.path == '/api/session':
            self._json({'authenticated': True, 'login': 'dev-local', 'mode': 'worker'})
            return
        if self.path == '/api/sources':
            with LOCK:
                payload = {'text': STATE['text'], 'sha': STATE['sha'],
                           'updatedAt': '2026-11-29T20:00:00Z'}
            self._json(payload)
            return
        if self._path_is_contents():
            with LOCK:
                payload = {
                    'name': 'sources.json',
                    'path': 'sources.json',
                    'sha': STATE['sha'],
                    'content': base64.b64encode(STATE['text'].encode('utf-8')).decode('ascii'),
                    'encoding': 'base64',
                }
            self._json(payload)
            return
        if self.path == '/__state':
            self._json({'sha': STATE['sha'], 'commits': STATE['commits'], 'length': len(STATE['text'])})
            return
        super().do_GET()

    def do_PUT(self):
        if self.path == '/api/sources':
            length = int(self.headers.get('Content-Length', 0))
            body = json.loads(self.rfile.read(length) or b'{}')
            with LOCK:
                if body.get('sha') and body['sha'] != STATE['sha']:
                    self._json({'error': 'conflict'}, 409)
                    return
                STATE['text'] = body['text']
                STATE['sha'] = 'sha%02d' % (STATE['commits'] + 1)
                STATE['commits'] += 1
                payload = {'sha': STATE['sha'], 'commit': 'commit%02d%040d' % (STATE['commits'], 0)}
            self._json(payload, 200)
            return
        if not self._path_is_contents():
            self._json({'message': 'not found'}, 404)
            return
        length = int(self.headers.get('Content-Length', 0))
        body = json.loads(self.rfile.read(length) or b'{}')
        if not str(self.headers.get('Authorization', '')).startswith('Bearer '):
            self._json({'message': 'Requires authentication'}, 401)
            return
        with LOCK:
            if body.get('sha') and body['sha'] != STATE['sha']:
                self._json({'message': 'sha does not match'}, 409)
                return
            STATE['text'] = base64.b64decode(body['content']).decode('utf-8')
            STATE['sha'] = 'sha%02d' % (STATE['commits'] + 1)
            STATE['commits'] += 1
            payload = {'content': {'sha': STATE['sha']}, 'commit': {'sha': 'commit%02d%040d' % (STATE['commits'], 0)}}
        self._json(payload, 200)


def main():
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8765
    server = ThreadingHTTPServer(('127.0.0.1', port), Handler)
    print(f'http://127.0.0.1:{port}/admin/index.html', flush=True)
    server.serve_forever()


if __name__ == '__main__':
    main()
