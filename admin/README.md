# Éditeur de sources.json

Interface web pour ajouter, modifier et supprimer les cours sans éditer le JSON
à la main. Elle écrit `sources.json` sur la branche `main` du dépôt ; le
workflow `.github/workflows/regenerer.yml` régénère ensuite `version.json` et
`version-simplifiee.html`, et `pages.yml` republie le site (30 à 90 secondes).

## Fichiers

| Fichier | Rôle |
| --- | --- |
| `index.html` | Structure de la page, boîtes de dialogue de relecture et de connexion |
| `admin.css` | Styles, aux mêmes variables de couleur que le site public |
| `model.js` | Modèle, validation (règles de `scripts/generate-static.py`), sérialisation, diff |
| `store.js` | Lecture/écriture : API du Worker ou API GitHub Contents avec jeton |
| `app.js` | Interface : arborescence, formulaire, brouillons, publication |
| `worker.js` | Worker Cloudflare : session OAuth GitHub + proxy d'écriture |
| `model.test.js` | Tests : `node --test admin/model.test.js` |
| `../scripts/dev-admin-server.py` | Serveur local de test avec API GitHub simulée |

## Utilisation locale

```sh
python3 scripts/dev-admin-server.py 8765
# http://127.0.0.1:8765/admin/index.html
```

Le serveur de test simule GitHub en mémoire : aucune écriture réelle n'a lieu et
les données repartent de `sources.json` à chaque démarrage.

## Déploiement du Worker

```sh
cd admin
npx wrangler deploy --config wrangler.toml
npx wrangler secret put GITHUB_CLIENT_ID
npx wrangler secret put GITHUB_CLIENT_SECRET
npx wrangler secret put SESSION_SECRET     # openssl rand -hex 32
```

Créer une OAuth App GitHub (Settings → Developer settings → OAuth Apps) avec
l'URL de rappel `https://tmp-moodle.korch.app/auth/callback`, puis déclarer la
route `tmp-moodle.korch.app/*` sur la zone `korch.app` — Cloudflare crée alors
le CNAME proxifié. L'éditeur est servi sur `/admin/`, la racine redirige.

Cloudflare ne route pas un Worker par chemin sur un hôte qui ne lui appartient
pas : le Worker possède l'hôte entier et c'est `worker.js` qui décide de servir
`/admin/`. Un second Worker sur le même hôte n'est pas possible sans route plus
spécifique.

## Sécurité

- Le jeton GitHub de l'administrateur vit dans un cookie de session HttpOnly
  signé (HMAC-SHA256, 8 heures) : jamais de jeton dans le JavaScript de la page.
- `ALLOWED_GITHUB_USER` limite la connexion au compte attendu.
- L'écriture exige le `sha` lu au chargement : une modification concurrente est
  refusée (409) au lieu d'être écrasée.
- Le contenu envoyé est revalidé côté Worker (JSON) puis côté navigateur par le
  modèle, avec les règles du générateur officiel.

## Mode dégradé

Si le Worker est indisponible, une page servie par GitHub Pages peut écrire
directement via l'API GitHub avec un jeton personnel fine-grained limité au
dépôt (Contents : Read and write), stocké dans le localStorage du poste
uniquement. Ce mode se choisit avec le bouton « Connexion ».
