#!/usr/bin/env python3
"""Génère worker-site/site.js : Worker qui sert le site public en lisant le KV.

Le HTML, le CSS et le JS sont embarqués au déploiement (visuel inchangé). Seules
les données (sources.json, textes.json, derniere-verification.json) viennent du KV,
ce qui supprime Git du chemin de lecture : plus de cache CDN ni de quota.

Usage : python3 build_site_worker.py [--dry]
"""
import base64
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if not (ROOT / 'index.html').is_file() or not (ROOT / 'sources-format.js').is_file():
    sys.exit('racine inattendue : %s' % ROOT)

TEXTES = ('index.html', 'index.css', 'courses.js', 'textes.js', 'theme.js',
          'sources-format.js', 'manifest.webmanifest')
DONNEES = ('sources.json', 'textes.json', 'derniere-verification.json')
ICONES = ('icon-192.png', 'icon-512.png', 'icon-maskable-512.png',
          'apple-touch-icon.png', 'favicon-32.png')


def lire():
    fichiers = {nom: (ROOT / nom).read_text(encoding='utf-8') for nom in TEXTES}
    icones = {}
    for nom in ICONES:
        chemin = ROOT / 'icons' / nom
        if chemin.exists():
            icones['icons/' + nom] = base64.b64encode(chemin.read_bytes()).decode('ascii')
    return fichiers, icones


def source(fichiers, icones):
    return '''// Servi sur le domaine public. Fichiers figés au déploiement, données dans le KV.
const FILES = %(fichiers)s;
const ICONES = %(icones)s;
const TYPES = {
  'index.html': 'text/html; charset=utf-8',
  'index.css': 'text/css; charset=utf-8',
  'courses.js': 'text/javascript; charset=utf-8',
  'textes.js': 'text/javascript; charset=utf-8',
  'theme.js': 'text/javascript; charset=utf-8',
  'sources-format.js': 'text/javascript; charset=utf-8',
  'manifest.webmanifest': 'application/manifest+json; charset=utf-8',
};

// Cache mémoire très court : deux visiteurs rapprochés ne font qu'une lecture KV.
let cache = { valeur: null, at: 0 };
const TTL_MS = 3000;

async function donnees(env) {
  if (cache.valeur && Date.now() - cache.at < TTL_MS) return cache.valeur;
  const [sources, textes, verification] = await Promise.all([
    env.DATA.get('sources'),
    env.DATA.get('textes'),
    env.DATA.get('verification'),
  ]);
  if (!sources) throw new Error('données absentes du KV');
  cache = { valeur: { sources, textes, verification }, at: Date.now() };
  return cache.valeur;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const chemin = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);

    if (chemin === 'icons/' || chemin.startsWith('icons/') || ICONES[chemin]) {
      const b64 = ICONES[chemin];
      if (!b64) return new Response('Image inconnue', { status: 404 });
      const octets = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
      return new Response(octets, {
        headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' },
      });
    }

    if (chemin === 'version.json') {
      // Remplace le manifeste de version : sa valeur change à chaque écriture KV.
      const { sources } = await donnees(env);
      const empreinte = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(sources));
      const hex = Array.from(new Uint8Array(empreinte)).map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 20);
      return new Response(JSON.stringify({ version: hex }), {
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
                   'Access-Control-Allow-Origin': '*' },
      });
    }

    if (chemin === 'sources.json' || chemin === 'textes.json' || chemin === 'derniere-verification.json') {
      try {
        const valeur = await donnees(env);
        const cle = chemin === 'sources.json' ? 'sources'
          : chemin === 'textes.json' ? 'textes' : 'verification';
        const corps = valeur[cle];
        if (!corps) return new Response('{"error":"donnée absente"}', {
          status: 404, headers: { 'Content-Type': 'application/json; charset=utf-8' },
        });
        return new Response(corps, {
          headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
                     'Access-Control-Allow-Origin': '*' },
        });
      } catch (error) {
        return new Response(JSON.stringify({ error: String(error) }), {
          status: 502, headers: { 'Content-Type': 'application/json; charset=utf-8' },
        });
      }
    }

    if (chemin in FILES) {
      return new Response(FILES[chemin], {
        headers: { 'Content-Type': TYPES[chemin] || 'text/plain; charset=utf-8' },
      });
    }
    return new Response('Page inconnue.', { status: 404 });
  },
};
''' % {'fichiers': json.dumps(fichiers, ensure_ascii=True),
       'icones': json.dumps(icones)}


if __name__ == '__main__':
    fichiers, icones = lire()
    if '--review' in sys.argv:
        cible = "const DATA_BASE = location.hostname === 'tmpx.korch.app'\n            ? location.origin + '/' : 'https://tmp-moodle.korch.app/';"
        if fichiers['index.html'].count(cible) != 1:
            sys.exit('chargeur de recette inattendu')
        fichiers['index.html'] = fichiers['index.html'].replace(cible, "const DATA_BASE = location.origin + '/';")
    texte = source(fichiers, icones)
    sortie = ROOT / 'worker-site' / 'site.js'
    sortie.write_text(texte, encoding='utf-8')
    print('site.js :', len(texte), 'octets |', len(fichiers), 'fichiers |', len(icones), 'icônes')
