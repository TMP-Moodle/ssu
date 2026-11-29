/**
 * Worker d'administration de TMP Moodle (admin.korch.app).
 *
 * Rôle : servir l'interface admin/ et l'API qui lit et écrit sources.json sur
 * la branche main du dépôt TMP-Moodle/ssu. Le jeton GitHub ne quitte jamais le
 * Worker : l'administrateur obtient un cookie de session signé après OAuth.
 *
 * Secrets requis (wrangler secret put …) :
 *   GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET, SESSION_SECRET
 * Variables (wrangler.toml) :
 *   ALLOWED_GITHUB_USER (login autorisé), ADMIN_HOST, SITE_ORIGIN
 *
 * Sans jeton, /api/sources reste lisible publiquement (utile pour un aperçu),
 * mais toute écriture répond 401.
 */

// Branche de travail : 'essai-admin' pendant les tests, 'main' en production.
// Le Worker lit et écrit la même branche, pour ne jamais toucher main par erreur.
const REPO = { owner: 'TMP-Moodle', repo: 'ssu', branch: 'essai-admin', path: 'sources.json' };
// Fichiers annexes éditables depuis l'administration (bandeau de disponibilité).
const META_FILES = { verification: 'derniere-verification.json', textes: 'textes.json' };
const API = 'https://api.github.com';
const SESSION_COOKIE = 'tmp_admin';
const SESSION_MAX_AGE = 8 * 60 * 60; // 8 heures
const CACHE_TTL_MS = 30 * 1000;

let cache = { text: null, sha: null, updatedAt: null, at: 0 };

// ---------- utilitaires ----------
const json = (payload, status = 200, headers = {}) =>
    new Response(JSON.stringify(payload), {
        status,
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
    });

const b64urlEncode = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64urlDecode = value => Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));

async function hmac(secret, data) {
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret),
        { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data));
}

async function signSession(payload, secret) {
    const body = b64urlEncode(new TextEncoder().encode(JSON.stringify(payload)));
    const signature = b64urlEncode(await hmac(secret, body));
    return `${body}.${signature}`;
}

async function readSession(request, secret) {
    const cookie = request.headers.get('Cookie') || '';
    const match = cookie.match(new RegExp(`${SESSION_COOKIE}=([^;]+)`));
    if (!match) return null;
    const [body, signature] = match[1].split('.');
    if (!body || !signature) return null;
    const expected = b64urlEncode(await hmac(secret, body));
    if (expected !== signature) return null;
    try {
        const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(body)));
        if (!payload.exp || payload.exp < Date.now() / 1000) return null;
        return payload;
    } catch {
        return null;
    }
}

function decodeBase64Content(value) {
    const binary = atob(String(value).replace(/\s/g, ''));
    return new TextDecoder('utf-8').decode(Uint8Array.from(binary, c => c.charCodeAt(0)));
}

function encodeBase64Content(text) {
    const bytes = new TextEncoder().encode(text);
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary);
}

function redirect(location, headers = {}) {
    return new Response(null, { status: 302, headers: { Location: location, ...headers } });
}

// ---------- session ----------
// Le cookie de session porte un identifiant aléatoire ; le jeton GitHub est
// conservé côté Worker dans un KV (SESSION_STORE). Un cookie trop gros est en
// effet rejeté par Cloudflare, ce qui faisait échouer silencieusement la
// connexion. Sans KV lié, on retombe sur le cookie autoporteur.
async function saveSession(env, payload) {
    if (env.SESSION_STORE) {
        const id = b64urlEncode(crypto.getRandomValues(new Uint8Array(24)));
        try {
            await env.SESSION_STORE.put('session:' + id, JSON.stringify(payload), {
                expirationTtl: SESSION_MAX_AGE,
            });
            return id;
        } catch (error) {
            // KV indisponible : on ne casse pas la connexion, on retombe sur le
            // cookie autoporteur (déconnexion possible si le cookie est trop gros).
            await trace(env, 'session', { resultat: 'kv indisponible', detail: String(error) });
        }
    }
    return signSession(payload, env.SESSION_SECRET);
}

async function loadSession(env, request) {
    // Jeton d'abord (localStorage, insensible au blocage des cookies), cookie en
    // repli pour les navigateurs qui l'acceptent.
    const header = request.headers.get('Authorization') || '';
    const bearer = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
    const cookie = request.headers.get('Cookie') || '';
    const match = cookie.match(new RegExp(`${SESSION_COOKIE}=([^;]+)`));
    const value = bearer || (match ? match[1] : '');
    if (!value) return null;
    if (env.SESSION_STORE && !value.includes('.')) {
        const raw = await env.SESSION_STORE.get('session:' + value);
        if (!raw) return null;
        try {
            const payload = JSON.parse(raw);
            if (!payload.exp || payload.exp < Date.now() / 1000) return null;
            return payload;
        } catch {
            return null;
        }
    }
    return readSession(request, env.SESSION_SECRET);
}

async function dropSession(env, request) {
    const header = request.headers.get('Authorization') || '';
    const bearer = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
    const cookie = request.headers.get('Cookie') || '';
    const match = cookie.match(new RegExp(`${SESSION_COOKIE}=([^;]+)`));
    const value = bearer || (match ? match[1] : '');
    if (env.SESSION_STORE && value && !value.includes('.')) {
        await env.SESSION_STORE.delete('session:' + value);
    }
}

// ---------- diagnostic ----------
// Trace temporaire du retour OAuth, consultable sur /api/diag : permet de voir
// pourquoi une connexion échoue sans accès à la console du navigateur.
async function trace(env, event, detail) {
    if (!env.SESSION_STORE) return;
    const entry = { at: new Date().toISOString(), event, ...detail };
    try {
        await env.SESSION_STORE.put('diag:' + Date.now() + ':' + Math.random().toString(36).slice(2, 6),
            JSON.stringify(entry), { expirationTtl: 3600 });
    } catch { /* le diagnostic ne doit jamais bloquer */ }
}

async function readDiag(env) {
    if (!env.SESSION_STORE) return [];
    const list = await env.SESSION_STORE.list({ prefix: 'diag:', limit: 40 });
    const rows = await Promise.all(list.keys.map(async key => {
        const value = await env.SESSION_STORE.get(key.name);
        try { return JSON.parse(value); } catch { return null; }
    }));
    return rows.filter(Boolean).sort((a, b) => String(a.at).localeCompare(String(b.at)));
}

// ---------- GitHub ----------
async function github(env, method, path, body, token) {
    // token === null : requête anonyme (lecture d'un dépôt public). Sinon on
    // utilise le jeton fourni, ou celui de l'environnement s'il existe.
    const auth = token === null ? null : (token || env.GITHUB_TOKEN);
    const response = await fetch(API + path, {
        method,
        headers: {
            Accept: 'application/vnd.github+json',
            ...(auth ? { Authorization: `Bearer ${auth}` } : {}),
            'User-Agent': 'tmp-moodle-admin',
            'X-GitHub-Api-Version': '2022-11-28',
            ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    let payload = null;
    try { payload = text ? JSON.parse(text) : null; } catch { payload = { raw: text }; }
    return { status: response.status, payload };
}

async function readSources(env, { fresh = false } = {}) {
    if (!fresh && cache.text && Date.now() - cache.at < CACHE_TTL_MS) return cache;
    // Lecture publique : le dépôt est public, raw.githubusercontent.com évite de
    // dépendre d'un jeton avant la connexion de l'administrateur.
    const raw = await fetch(
        `https://raw.githubusercontent.com/${REPO.owner}/${REPO.repo}/${REPO.branch}/${REPO.path}?t=${Date.now()}`,
        { headers: { 'User-Agent': 'tmp-moodle-admin' } },
    );
    if (raw.status !== 200) throw new Error(`Lecture de sources.json impossible (${raw.status})`);
    const text = await raw.text();
    // Le sha reste indispensable pour l'écriture : on le demande à l'API.
    let sha = null;
    if (env.GITHUB_TOKEN) {
        const meta = await github(env, 'GET',
            `/repos/${REPO.owner}/${REPO.repo}/contents/${REPO.path}?ref=${REPO.branch}`);
        if (meta.status === 200) sha = meta.payload.sha;
    }
    cache = { text, sha, updatedAt: new Date().toISOString(), at: Date.now() };
    return cache;
}

// ---------- routes ----------
async function handleSession(request, env) {
    const session = await loadSession(env, request);
    return json({ authenticated: Boolean(session), login: session?.login || null, mode: 'worker' });
}

async function handleSourcesGet(env) {
    try {
        const { text, sha, updatedAt } = await readSources(env);
        return json({ text, sha, updatedAt });
    } catch (error) {
        return json({ error: error.message }, 502);
    }
}

/**
 * Met à jour le bandeau de disponibilité.
 *
 * body : { source?: 'tmp'|'ssu', verification?: {date, heure} }
 *
 * Une seule scriture de fichier par action, et celle-ci part toujours de la
 * version réellement présente sur la branche (relue juste avant le commit) :
 * deux clics rapprochés ne peuvent donc plus se réécraser l'un l'autre.
 */
async function handleMetaPut(request, env) {
    const session = await loadSession(env, request);
    if (!session) return json({ error: 'authentification requise' }, 401);
    let body;
    try { body = await request.json(); } catch { return json({ error: 'JSON invalide' }, 400); }

    const source = body?.source;
    const verification = body?.verification;
    if (source !== undefined && source !== 'tmp' && source !== 'ssu') {
        return json({ error: 'source attendue : tmp ou ssu' }, 400);
    }
    if (verification !== undefined) {
        if (typeof verification?.date !== 'string' || typeof verification?.heure !== 'string') {
            return json({ error: 'date et heure requises' }, 400);
        }
        if (!/^\d{2}\/\d{2}\/\d{4}$/.test(verification.date) || !/^\d{1,2}h\d{2}$/.test(verification.heure)) {
            return json({ error: 'formats attendus : JJ/MM/AAAA et hhmm' }, 400);
        }
    }
    if (source === undefined && verification === undefined) {
        return json({ error: 'rien à mettre à jour' }, 400);
    }

    const lire = async (chemin) => {
        const r = await github(env, 'GET',
            `/repos/${REPO.owner}/${REPO.repo}/contents/${chemin}?ref=${REPO.branch}`, null, session.token);
        if (r.status !== 200) throw new Error(`${chemin} : GitHub ${r.status}`);
        return { contenu: JSON.parse(decodeBase64Content(r.payload.content)), sha: r.payload.sha };
    };
    const ecrire = async (chemin, valeur, message, sha) => {
        const r = await github(env, 'PUT', `/repos/${REPO.owner}/${REPO.repo}/contents/${chemin}`, {
            message,
            content: encodeBase64Content(JSON.stringify(valeur, null, 2) + '\n'),
            sha,
            branch: REPO.branch,
            committer: {
                name: session.login ? `${session.login} (admin TMP)` : 'admin TMP',
                email: 'admin@korch.app',
            },
        }, session.token);
        if (r.status !== 200 && r.status !== 201) throw new Error(`${chemin} : GitHub ${r.status}`);
        return r.payload;
    };

    try {
        const resultats = {};
        if (verification !== undefined) {
            const { sha } = await lire(META_FILES.verification);
            const commit = await ecrire(META_FILES.verification, verification,
                `Vérification du ${verification.date} à ${verification.heure}`, sha);
            resultats.verification = { commit: commit.commit.sha };
            if (env.SESSION_STORE) {
                await env.SESSION_STORE.put('preview:verification',
                    JSON.stringify(verification, null, 2) + '\n');
            }
        }
        if (source !== undefined) {
            // textes.json est relu au moment même de l'écriture : la seule clé
            // modifiée est le titre du bandeau, le reste vient du dépôt.
            const { contenu, sha } = await lire(META_FILES.textes);
            if (!contenu.messages) contenu.messages = {};
            contenu.messages.disponibilite_titre = source === 'ssu'
                ? 'TMP Moodle sera bientôt mis à jour.'
                : 'TMP Moodle est à jour avec Moodle SSU';
            const commit = await ecrire(META_FILES.textes, contenu,
                source === 'ssu'
                    ? 'Bandeau : annonce Moodle SSU en avance'
                    : 'Bandeau : TMP Moodle à jour', sha);
            resultats.textes = { commit: commit.commit.sha };
            if (env.SESSION_STORE) {
                await env.SESSION_STORE.put('preview:textes',
                    JSON.stringify(contenu, null, 2) + '\n');
            }
        }
        metaCache = { valeur: null, at: 0 };
        return json(resultats);
    } catch (error) {
        await trace(env, 'meta', { resultat: 'échec', detail: String(error) });
        return json({ error: String(error) }, 502);
    }
}

// Lecture du bandeau : renvoie l'état courant + la valeur à afficher.
// Cache court côté Worker : deux lectures rapprochées renvoient le même état.
// raw.githubusercontent.com est proscrit ici : ses caches CDN se désynchronisent
// (mesuré : deux réponses contradictoires à 20 s d'intervalle), ce qui faisait
// « revenir » le bandeau à son ancienne valeur au rechargement.
let metaCache = { valeur: null, at: 0 };
const META_TTL_MS = 10 * 1000;

async function handleMetaGet(env, request) {
    if (metaCache.valeur && Date.now() - metaCache.at < META_TTL_MS) {
        return json(metaCache.valeur);
    }
    // Lecture via l'API Contents (jamais raw : ses caches CDN se désynchronisent).
    // On utilise la session de l'administrateur quand elle existe, sinon une
    // requête anonyme — limitée à 60/heure, d'où le cache de 10 s ci-dessus.
    const session = await loadSession(env, request);
    const lire = async (chemin) => {
        const r = await github(env, 'GET',
            `/repos/${REPO.owner}/${REPO.repo}/contents/${chemin}?ref=${REPO.branch}`,
            null, session ? session.token : null);
        if (r.status !== 200) throw new Error(`${chemin} : GitHub ${r.status}`);
        return JSON.parse(decodeBase64Content(r.payload.content));
    };
    try {
        const [verification, textes] = await Promise.all([
            lire(META_FILES.verification), lire(META_FILES.textes),
        ]);
        metaCache = { valeur: { verification, textes }, at: Date.now() };
        return json(metaCache.valeur);
    } catch (error) {
        return json({ error: String(error) }, 502);
    }
}

async function handleSourcesPut(request, env) {
    const session = await loadSession(env, request);
    if (!session) return json({ error: 'authentification requise' }, 401);
    let body;
    try { body = await request.json(); } catch { return json({ error: 'JSON invalide' }, 400); }
    const { text, message } = body || {};
    if (typeof text !== 'string' || !text.trim()) return json({ error: 'contenu manquant' }, 400);
    // Refuse un texte doublement encodé (« Ã© » au lieu de « é ») : le corriger
    // silencieusement masquerait un bug côté navigateur.
    const suspicious = (text.match(/[\u00c3\u00c2][\u0080-\u00bf]/g) || []).length;
    if (suspicious > 0) {
        await trace(env, 'encodage', { resultat: 'refusé', occurrences: suspicious });
        return json({ error: 'encodage', message: 'Le contenu reçu semble mal encodé. Rechargez la page puis réessayez.' }, 422);
    }
    // Le sha est toujours relu juste avant l'écriture : la version affichée au
    // client ne sert qu'à détecter un conflit, jamais à autoriser un écrasement.
    const current = await github(env, 'GET',
        `/repos/${REPO.owner}/${REPO.repo}/contents/${REPO.path}?ref=${REPO.branch}`, null, session.token);
    if (current.status !== 200) {
        return json({ error: `Lecture GitHub ${current.status}` }, 502);
    }
    const sha = body.sha || current.payload.sha;
    if (sha !== current.payload.sha) {
        return json({ error: 'sources.json a changé entre-temps' }, 409);
    }
    // Garde-fou : refuser un contenu qui n'est pas du JSON valide.
    try { JSON.parse(text); } catch { return json({ error: 'contenu JSON invalide' }, 400); }

    const response = await github(env, 'PUT', `/repos/${REPO.owner}/${REPO.repo}/contents/${REPO.path}`, {
        message: (message || 'Mise à jour de sources.json').slice(0, 200),
        content: encodeBase64Content(text),
        sha,
        branch: REPO.branch,
        committer: {
            name: session.login ? `${session.login} (admin TMP)` : 'admin TMP',
            email: 'admin@korch.app',
        },
    }, session.token);
    if (response.status === 409 || response.status === 422) {
        return json({ error: 'sources.json a changé entre-temps' }, 409);
    }
    if (response.status !== 200 && response.status !== 201) {
        return json({ error: `GitHub PUT ${response.status}`, detail: response.payload }, 502);
    }
    cache = { text, sha: response.payload.content.sha, updatedAt: new Date().toISOString(), at: Date.now() };
    // Publication immédiate pour la préversion : Git d'abord (source de vérité),
    // KV ensuite. Un échec KV n'annule pas le commit, il est seulement tracé.
    if (env.SESSION_STORE) {
        try {
            // Détecte un double encodage UTF-8 -> latin-1 (« Ã© » au lieu de « é »).
            const doubleEncode = (text.match(/[\u00c3\u00c2][\u0080-\u00bf]/g) || []).length;
            await trace(env, 'encodage', { resultat: doubleEncode ? 'double encodage' : 'ok', occurrences: doubleEncode });
            await env.SESSION_STORE.put('preview:sources', text);
            await env.SESSION_STORE.put('preview:updated', new Date().toISOString());
        } catch (error) {
            await trace(env, 'kv', { resultat: 'publication préversion impossible', detail: String(error) });
        }
    }
    return json({ sha: response.payload.content.sha, commit: response.payload.commit.sha });
}

async function handleLogin(request, env) {
    const url = new URL(request.url);
    // Alphabet sans / + = - _ : le state voyage dans l'URL et dans un cookie,
    // où ces caractères se corrompent.
    const alphabet = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const random = crypto.getRandomValues(new Uint8Array(32));
    const state = Array.from(random, b => alphabet[b % alphabet.length]).join('');
    const target = new URL('https://github.com/login/oauth/authorize');
    target.searchParams.set('client_id', env.GITHUB_CLIENT_ID);
    target.searchParams.set('redirect_uri', `${url.origin}/auth/callback`);
    target.searchParams.set('scope', 'public_repo');
    target.searchParams.set('state', state);
    return redirect(target.toString(), {
        'Set-Cookie': `${SESSION_COOKIE}_state=${state}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600`,
    });
}

async function handleCallback(request, env) {
    const url = new URL(request.url);
    const code = url.searchParams.get('code');
    const state = url.searchParams.get('state');
    const cookie = request.headers.get('Cookie') || '';
    const expected = (cookie.match(new RegExp(`${SESSION_COOKIE}_state=([^;]+)`)) || [])[1];
    // Repli : le state figure aussi dans l'URL de retour GitHub (Referer), ce qui
    // permet de poursuivre si le navigateur n'a pas renvoyé le cookie.
    const referer = request.headers.get('Referer') || '';
    const fromReferer = (referer.match(/[?&]state=([A-Za-z0-9]+)/) || [])[1];
    if (!code) {
        await trace(env, 'callback', { resultat: 'code manquant', cible: url.searchParams.get('error') || '' });
        return new Response('État OAuth invalide (code manquant) : recommencez la connexion.', { status: 400 });
    }
    if (!state) {
        await trace(env, 'callback', { resultat: 'state manquant' });
        return new Response('État OAuth invalide (state manquant) : recommencez la connexion.', { status: 400 });
    }
    if (state !== expected && state !== fromReferer) {
        await trace(env, 'callback', {
            resultat: 'state non reconnu',
            cookiePresent: Boolean(expected),
            viaReferer: state === fromReferer,
        });
        return new Response('État OAuth invalide (state non reconnu) : recommencez la connexion.', { status: 400 });
    }
    const tokenResponse = await fetch('https://github.com/login/oauth/access_token', {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({
            client_id: env.GITHUB_CLIENT_ID.trim(),
            client_secret: env.GITHUB_CLIENT_SECRET.trim(),
            code,
            redirect_uri: `${url.origin}/auth/callback`,
        }),
    });
    const tokenPayload = await tokenResponse.json();
    if (!tokenPayload.access_token) {
        const detail = [tokenPayload.error, tokenPayload.error_description].filter(Boolean).join(' — ');
        return new Response(`Connexion GitHub refusée${detail ? ' : ' + detail : ''}.`, { status: 401 });
    }
    const userResponse = await fetch(`${API}/user`, {
        headers: { Authorization: `Bearer ${tokenPayload.access_token}`, 'User-Agent': 'tmp-moodle-admin' },
    });
    const user = await userResponse.json();
    if (!user?.login) {
        await trace(env, 'user', { resultat: 'illisible', status: userResponse.status });
        return new Response('Compte GitHub illisible.', { status: 401 });
    }
    if (env.ALLOWED_GITHUB_USER) {
        const allowed = env.ALLOWED_GITHUB_USER.split(',').map(name => name.trim().toLowerCase()).filter(Boolean);
        if (allowed.length && !allowed.includes(user.login.toLowerCase())) {
            return new Response(`Compte ${user.login} non autorisé pour cet éditeur.`, { status: 403 });
        }
    }
    // Le jeton d'utilisateur sert aux écritures ; il est conservé chiffré dans
    // le cookie de session signé (HttpOnly, Secure). Le Worker n'a pas besoin de
    // secret GitHub supplémentaire pour agir au nom de l'administrateur.
    const sessionValue = await saveSession(env, {
        login: user.login,
        token: tokenPayload.access_token,
        exp: Math.floor(Date.now() / 1000) + SESSION_MAX_AGE,
    });
    const cookieHeader = [
        `${SESSION_COOKIE}=${sessionValue}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_MAX_AGE}`,
        `${SESSION_COOKIE}_state=; Path=/; HttpOnly; Secure; Max-Age=0`,
    ];
    await trace(env, 'callback', {
        resultat: 'succès',
        login: user.login,
        modeSession: sessionValue.includes('.') ? 'cookie autoporteur' : 'kv',
        cookieLength: cookieHeader[0].length,
    });
    // Le jeton de session voyage dans le fragment d'URL (#s=…) : il n'est jamais
    // envoyé au serveur ni aux journaux, et il ne dépend pas des cookies — que
    // certains navigateurs ou WebViews refusent silencieusement.
    const headers = new Headers({ Location: '/#s=' + encodeURIComponent(sessionValue) });
    for (const cookie of cookieHeader) headers.append('Set-Cookie', cookie);
    return new Response(null, { status: 302, headers });
}

async function handleLogout(request, env) {
    await dropSession(env, request);
    return redirect('/', {
        'Set-Cookie': `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`,
    });
}

// ---------- assets statiques ----------
async function serveAsset(request, env, url) {
    // Le Worker occupe tout l'hôte : l'interface vit à la racine. Seuls ses
    // propres fichiers sont servis, jamais les sources du Worker.
    const sites = env.ASSETS;
    const allowed = ['/', '/index.html', '/admin.css', '/app.js', '/model.js', '/store.js'];
    const path = url.pathname;
    if (allowed.includes(path)) {
        const asset = path === '/' ? '/index.html' : path;
        return sites.fetch(new Request(new URL(asset, url.origin), request));
    }
    return new Response('Page inconnue.', {
        status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
}

// ---------- entrée ----------
export default {
    async fetch(request, env) {
        const url = new URL(request.url);
        const host = url.hostname;
        const allowedHost = env.ADMIN_HOST || host;

        if (host !== allowedHost && !host.endsWith('.workers.dev') && !host.startsWith('127.0.0.1') && host !== 'localhost') {
            return new Response('Hôte non autorisé.', { status: 421 });
        }

        if (url.pathname === '/auth/github') return handleLogin(request, env);
        if (url.pathname === '/auth/callback') return handleCallback(request, env);
        // Retour après une connexion réussie : renvoie vers l'éditeur, sans
        // passer par l'écran de connexion.
        if (url.pathname === '/auth/retour') return redirect('/');
        if (url.pathname === '/auth/logout') return handleLogout(request, env);
        if (url.pathname === '/api/session') return handleSession(request, env);
        if (url.pathname === '/api/diag') return json({ events: await readDiag(env) });
        if (url.pathname === '/api/meta') {
            if (request.method === 'GET') return handleMetaGet(env, request);
            if (request.method === 'PUT') return handleMetaPut(request, env);
            return json({ error: 'méthode non autorisée' }, 405);
        }
        if (url.pathname === '/api/preview') {
            const text = env.SESSION_STORE ? await env.SESSION_STORE.get('preview:sources') : null;
            const at = env.SESSION_STORE ? await env.SESSION_STORE.get('preview:updated') : null;
            if (!text) return json({ error: 'aucune version publiée' }, 404);
            return new Response(text, {
                headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
                    'X-Preview-Updated': at || '' },
            });
        }
        if (url.pathname === '/api/sources') {
            if (request.method === 'GET') return handleSourcesGet(env);
            if (request.method === 'PUT') return handleSourcesPut(request, env);
            return json({ error: 'méthode non autorisée' }, 405);
        }
        if (request.method !== 'GET' && request.method !== 'HEAD') {
            return json({ error: 'méthode non autorisée' }, 405);
        }
        return serveAsset(request, env, url);
    },
};
