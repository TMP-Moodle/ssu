#!/usr/bin/env python3
"""Serveur local pour l'éditeur : simule GitHub pour sources.json, textes.json
et derniere-verification.json (outil jetable, rien n'est écrit sur le disque).
"""
import base64
import json
import sys
import threading
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
LOCK = threading.Lock()
STATE = {
    'sources.json': {'text': (ROOT / 'sources.json').read_text(encoding='utf-8'), 'sha': 'shaA'},
    'textes.json': {'text': (ROOT / 'textes.json').read_text(encoding='utf-8'), 'sha': 'shaB'},
    'derniere-verification.json': {'text': (ROOT / 'derniere-verification.json').read_text(encoding='utf-8'), 'sha': 'shaC'},
}
COMMITS = {'n': 0}


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **k):
        super().__init__(*a, directory=str(ROOT), **k)

    def log_message(self, fmt, *args):
        pass

    def _json(self, payload, status=200):
        body = json.dumps(payload).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _fichier(self):
        prefix = '/github/repos/TMP-Moodle/ssu/contents/'
        if self.path.startswith(prefix):
            nom = self.path[len(prefix):].split('?')[0]
            return nom if nom in STATE else None
        return None

    def do_GET(self):
        if self.path == '/api/session':
            self._json({'authenticated': True, 'login': 'dev-local', 'mode': 'worker'})
            return
        if self.path == '/api/sources':
            with LOCK:
                self._json({'text': STATE['sources.json']['text'], 'sha': STATE['sources.json']['sha'],
                            'updatedAt': '2026-11-29T22:00:00Z'})
            return
        if self.path == '/api/meta':
            with LOCK:
                self._json({'verification': json.loads(STATE['derniere-verification.json']['text']),
                            'textes': json.loads(STATE['textes.json']['text'])})
            return
        nom = self._fichier()
        if nom:
            with LOCK:
                self._json({'name': nom, 'path': nom, 'sha': STATE[nom]['sha'],
                            'content': base64.b64encode(STATE[nom]['text'].encode()).decode(),
                            'encoding': 'base64'})
            return
        super().do_GET()

    def do_PUT(self):
        longueur = int(self.headers.get('Content-Length', 0))
        corps = json.loads(self.rfile.read(longueur) or b'{}')
        # Le mode « worker » local n'envoie pas de jeton : l'authentification est
        # simulée, seuls les chemins /github/* exigent un Bearer.
        authentifie = (str(self.headers.get('Authorization', '')).startswith('Bearer ')
                       or self.path.startswith('/api/'))
        if not authentifie:
            self._json({'message': 'Requires authentication'}, 401)
            return
        if self.path == '/api/sources':
            with LOCK:
                if corps.get('sha') and corps['sha'] != STATE['sources.json']['sha']:
                    self._json({'error': 'conflit'}, 409)
                    return
                STATE['sources.json']['text'] = corps['text']
                COMMITS['n'] += 1
                STATE['sources.json']['sha'] = 'sha%d' % COMMITS['n']
                self._json({'sha': STATE['sources.json']['sha'], 'commit': 'c%03d' % COMMITS['n']})
            return
        if self.path == '/api/meta':
            with LOCK:
                # même contrat que le Worker : une seule clé modifiée par action
                if 'verification' in corps:
                    STATE['derniere-verification.json']['text'] = json.dumps(corps['verification'], indent=2) + '\n'
                if corps.get('source') in ('tmp', 'ssu'):
                    textes = json.loads(STATE['textes.json']['text'])
                    textes['messages']['disponibilite_titre'] = (
                        'TMP Moodle sera bientôt mis à jour.' if corps['source'] == 'ssu'
                        else 'TMP Moodle est à jour avec Moodle SSU')
                    STATE['textes.json']['text'] = json.dumps(textes, ensure_ascii=False, indent=2) + '\n'
                COMMITS['n'] += 1
                self._json({'commit': 'c%03d' % COMMITS['n']})
            return
        nom = self._fichier()
        if nom:
            with LOCK:
                STATE[nom]['text'] = base64.b64decode(corps['content']).decode()
                COMMITS['n'] += 1
                self._json({'content': {'sha': 'sha%d' % COMMITS['n']}, 'commit': {'sha': 'c%03d' % COMMITS['n']}})
            return
        self._json({'message': 'not found'}, 404)


if __name__ == '__main__':
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8770
    print(f'http://127.0.0.1:{port}/admin/index.html', flush=True)
    ThreadingHTTPServer(('127.0.0.1', port), Handler).serve_forever()
