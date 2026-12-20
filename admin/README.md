# Administration de TMP Moodle

Interface web pour modifier les cours (`sources.json`) et le bandeau de
disponibilité (`textes.json`, `derniere-verification.json`) sans éditer le JSON
à la main.

## Architecture

Les données vivent dans un KV Cloudflare, pas dans Git. Deux Workers partagent
le même namespace KV (`tmp-moodle-admin-sessions`) :

| Worker | Binding KV | Rôle |
| --- | --- | --- |
| `tmp-moodle-admin` | `SESSION_STORE` | Sert cette interface et l'API d'écriture (`admin/worker.js`) |
| `tmp-moodle-site` | `DATA` | Sert le site public et lit les données dans le KV (`worker-site/site.js`) |

Une modification enregistrée dans l'admin est donc visible sur le site public
en quelques secondes : le site garde les données 3 secondes en mémoire. Il n'y a
ni commit, ni workflow, ni republication.

Clés du KV :

| Clé | Contenu |
| --- | --- |
| `sources` | Contenu de `sources.json` |
| `textes` | Contenu de `textes.json` |
| `verification` | Contenu de `derniere-verification.json` |
| `updated` | Date ISO de la dernière écriture |
| `preview:sources`, `preview:updated` | Version d'aperçu, lue par `/api/preview` |
| `diag:trace`, `diag:auth` | Dernier événement et dernier refus d'authentification, pour le diagnostic |

Les fichiers `sources.json`, `textes.json` et `derniere-verification.json` du
dépôt ne sont pas lus en production. Ils servent aux tests, au serveur de
développement et à la génération de la version simplifiée.

## Authentification

L'hôte de l'admin est protégé par **Cloudflare Access**. Le Worker vérifie le
JWT `Cf-Access-Jwt-Assertion` de chaque requête d'écriture (`access.js`). Sans
JWT valide, la lecture reste possible mais toute écriture répond 401.

Le Worker refuse tout hôte absent de sa liste (`admin.korch.app`,
`admin.tmp-moodle.korch.app`, `admin-tmp-moodle.korch.app` et les noms de
`ADMIN_HOST`). Un accès direct par `*.workers.dev` contournerait Access.

## Fichiers

| Fichier | Rôle |
| --- | --- |
| `index.html` | Structure de la page et boîtes de dialogue |
| `admin.css` | Styles, aux mêmes variables de couleur que le site public |
| `app.js` | Interface : arborescence, formulaire, brouillons, publication |
| `model.js` | Modèle, validation (mêmes règles que `scripts/generate-static.py` et `sources-format.js`), sérialisation, diff |
| `store.js` | Lecture et écriture via l'API du Worker |
| `worker.js` | Worker Cloudflare : routes `/api/*`, service des fichiers de l'interface |
| `access.js` | Vérification du JWT Cloudflare Access (expose `ACCESS_ADMIN`) |
| `meta.js` | Règles du bandeau et détection du double encodage UTF-8 (expose `META_ADMIN`) |
| `rapport.html`, `rapport.pptx` | Présentation du projet, servie sur `/rapport` et `/rapport.pptx` |
| `wrangler.toml` | Configuration du Worker `tmp-moodle-admin` |

## API du Worker

| Route | Méthode | Rôle |
| --- | --- | --- |
| `/api/session` | GET | Indique si la requête porte une identité Access valide |
| `/api/sources` | GET, PUT | Lit ou écrit la clé `sources` (PUT authentifié, JSON revalidé) |
| `/api/meta` | GET, PUT | Lit ou écrit le bandeau (`textes` et `verification`) |
| `/api/preview` | GET | Renvoie la version d'aperçu |
| `/api/diag` | GET | Renvoie le journal de diagnostic |

Avant d'écrire, le Worker refuse un texte mal encodé (« Ã© » au lieu de « é »),
avec une erreur 422, ainsi qu'un JSON invalide.

## Tests

```sh
node --test admin/*.test.js scripts/test-*.js
python3 scripts/test-version.py
```

## Déploiement

### Admin

```sh
cd admin
npx wrangler deploy --config wrangler.toml
```

`worker.js` utilise des globales définies hors de ce fichier :
`ACCESS_ADMIN` (dans `access.js`), `META_ADMIN` (dans `meta.js`),
`ADMIN_BINARY` (le PowerPoint encodé en base64), `readDiag` et `dropSession`.
Le Worker déployé les regroupe dans un seul script. L'étape d'assemblage n'est
pas encore dans le dépôt, donc déployer `worker.js` seul ne fonctionne pas tel
quel.

### Site public

```sh
python3 worker-site/build_site_worker.py
```

Le script embarque le HTML, le CSS, le JS et les icônes dans
`worker-site/site.js`, puis on déploie ce fichier comme Worker
`tmp-moodle-site` avec le binding KV `DATA`. `site.js` est généré : il est
ignoré par Git. Le script exige que la racine du dépôt s'appelle `ssu`.

## Restes de l'ancienne architecture

Avant le KV, l'admin écrivait `sources.json` sur GitHub après une connexion
OAuth GitHub. Il en reste quelques traces, inactives pour l'écriture :

- les routes `/auth/github`, `/auth/callback` et `/auth/logout`, ainsi que les
  secrets `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `SESSION_SECRET` et les
  variables `ALLOWED_GITHUB_USER` et `SITE_ORIGIN`. Les sessions GitHub ne
  donnent plus le droit d'écrire ;
- le mode « direct » de `store.js` (jeton GitHub personnel dans le
  localStorage), qui écrit sur GitHub, donc pas dans le KV lu par le site ;
- `scripts/dev-admin-server.py`, qui simule l'API GitHub en mémoire
  (`python3 scripts/dev-admin-server.py 8765`, puis
  http://127.0.0.1:8765/admin/index.html).
