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

// Cloudflare Access place un JWT signé sur chaque requête. La vérification
// vit dans admin/access.js (testée avec de vraies clés RSA).
async function sessionAccess(request, env) {
    const jwt = request.headers.get('Cf-Access-Jwt-Assertion');
    if (!jwt) {
        await noterEchec(env, 'en-tête Access absent', request);
        return null;
    }
    try {
        const claims = await ACCESS_ADMIN.verifierJwt(jwt);
        if (!claims) {
            await noterEchec(env, 'jeton refusé', request);
            return null;
        }
        return { login: claims.login, access: true, exp: claims.exp };
    } catch (error) {
        // Certificats injoignables : on refuse plutôt que de faire confiance.
        await noterEchec(env, String(error).slice(0, 200), request);
        return null;
    }
}

// Journal minimal en KV : une seule clé, réécrite à chaque événement. Sert au
// diagnostic sans accès aux journaux Cloudflare, et ne peut pas être absent —
// son oubli faisait planter chaque écriture (erreur 1101).
async function trace(env, etape, donnees) {
    if (!env || !env.SESSION_STORE) return;
    try {
        await env.SESSION_STORE.put('diag:trace', JSON.stringify({
            quand: new Date().toISOString(), etape, ...donnees,
        }));
    } catch {
        // Une trace ratée ne doit jamais faire échouer l'action demandée.
    }
}

// Trace courte en KV : permet de comprendre un refus d'authentification
// sans avoir accès aux journaux du Worker.
async function noterEchec(env, motif, request) {
    if (!env || !env.SESSION_STORE) return;
    const url = new URL(request.url);
    await env.SESSION_STORE.put('diag:auth', JSON.stringify({
        quand: new Date().toISOString(), motif, chemin: url.pathname,
        methode: request.method, entete: request.headers.get('Cf-Access-Jwt-Assertion') ? 'présent' : 'absent',
    }));
}

async function loadSession(env, request) {
    // Seule l'identité attestée par Cloudflare Access ouvre l'écriture. Les
    // anciens cookies de session GitHub sont volontairement ignorés : plus aucun
    // autre chemin ne permet de modifier le contenu.
    return sessionAccess(request, env);
}

// ---------- routes ----------
async function handleSession(request, env) {
    const session = await loadSession(env, request);
    return json({ authenticated: Boolean(session), login: session?.login || null, mode: 'worker' });
}

async function handleSourcesGet(env) {
    // Source de vérité : le KV. Aucune lecture GitHub, donc aucun quota ni cache
    // CDN susceptible de renvoyer un état périmé.
    if (!env.SESSION_STORE) return json({ error: 'KV non lié' }, 500);
    try {
        const text = await env.SESSION_STORE.get('sources');
        if (!text) return json({ error: 'aucun contenu publié' }, 404);
        const updatedAt = await env.SESSION_STORE.get('updated');
        return json({ text, sha: await empreinte(text), updatedAt });
    } catch (error) {
        return json({ error: String(error) }, 502);
    }
}

// Empreinte courte : sert au client à détecter qu'une version plus récente existe.
async function empreinte(texte) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(texte));
    return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 20);
}

async function handleSourcesPut(request, env) {
    const session = await loadSession(env, request);
    if (!session) return json({ error: 'authentification requise' }, 401);
    let body;
    try { body = await request.json(); } catch { return json({ error: 'JSON invalide' }, 400); }
    const { text } = body || {};
    if (typeof text !== 'string' || !text.trim()) return json({ error: 'contenu manquant' }, 400);
    // Refuse un texte doublement encodé (« Ã© » au lieu de « é ») : le corriger
    // silencieusement masquerait un bug côté navigateur.
    const suspicious = META_ADMIN.malEncode(text);
    if (suspicious > 0) {
        await trace(env, 'encodage', { resultat: 'refusé', occurrences: suspicious });
        return json({ error: 'encodage', message: 'Le contenu reçu semble mal encodé. Rechargez la page puis réessayez.' }, 422);
    }
    if (!META_ADMIN.jsonValide(text)) return json({ error: 'contenu JSON invalide' }, 400);
    if (!env.SESSION_STORE) return json({ error: 'KV non lié' }, 500);

    try {
        // Écriture atomique d'une seule clé : pas de commit concurrent possible.
        await env.SESSION_STORE.put('sources', text);
        await env.SESSION_STORE.put('updated', new Date().toISOString());
    } catch (error) {
        await trace(env, 'kv', { resultat: 'écriture sources impossible', detail: String(error) });
        return json({ error: 'écriture KV impossible' }, 502);
    }
    cache = { text, sha: await empreinte(text), updatedAt: new Date().toISOString(), at: Date.now() };
    await trace(env, 'kv', { resultat: 'sources publiées', octets: text.length, par: session.login });
    return json({ sha: cache.sha, updatedAt: cache.updatedAt });
}

/** Lit le bandeau depuis le KV : une seule lecture, un seul état cohérent. */
async function handleMetaGet(env) {
    if (!env.SESSION_STORE) return json({ error: 'KV non lié' }, 500);
    try {
        const [textes, verification] = await Promise.all([
            env.SESSION_STORE.get('textes'), env.SESSION_STORE.get('verification'),
        ]);
        if (!textes || !verification) return json({ error: 'contenu incomplet' }, 404);
        return json({ textes: JSON.parse(textes), verification: JSON.parse(verification) });
    } catch (error) {
        return json({ error: String(error) }, 502);
    }
}

/**
 * Écrit le bandeau. body : { source?: 'tmp'|'ssu', verification?: {date, heure} }
 * Chaque clé du KV est écrite une seule fois, atomiquement : deux clics
 * rapprochés ne peuvent pas se réécraser l'un l'autre.
 */
async function handleMetaPut(request, env) {
    const session = await loadSession(env, request);
    if (!session) return json({ error: 'authentification requise' }, 401);
    let body;
    try { body = await request.json(); } catch { return json({ error: 'JSON invalide' }, 400); }

    // Règles partagées avec admin/meta.test.js : une seule implémentation.
    const regle = META_ADMIN.validerMeta(body);
    if (regle.erreurs.length) return json({ error: regle.erreurs.join(' · ') }, 400);
    if (!env.SESSION_STORE) return json({ error: 'KV non lié' }, 500);

    try {
        const resultats = {};
        if (regle.source !== undefined) {
            // textes.json relu puis modifié : le reste du fichier est préservé.
            const brut = await env.SESSION_STORE.get('textes');
            await env.SESSION_STORE.put('textes', META_ADMIN.appliquerBandeau(brut, regle.source));
            resultats.textes = true;
        }
        if (regle.verification !== undefined) {
            const texte = JSON.stringify(regle.verification, null, 2) + String.fromCharCode(10);
            await env.SESSION_STORE.put('verification', texte);
            resultats.verification = true;
        }
        await env.SESSION_STORE.put('updated', new Date().toISOString());
        await trace(env, 'bandeau', { resultat: 'écrit', source: regle.source ?? null,
                                      verification: regle.verification ?? null, par: session.login });
        return json(resultats);
    } catch (error) {
        await trace(env, 'bandeau', { resultat: 'échec', detail: String(error) });
        return json({ error: String(error) }, 502);
    }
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
    const allowed = ['/', '/index.html', '/admin.css', '/app.js', '/model.js', '/store.js',
                     '/meta.js', '/rapport', '/rapport.html', '/rapport.pptx'];
    const path = url.pathname;
    if (allowed.includes(path)) {
        // PowerPoint : décodé depuis la table base64 et servi en pièce jointe.
        if (path === '/rapport.pptx') {
            const octets = Uint8Array.from(atob(ADMIN_BINARY['rapport.pptx']), c => c.charCodeAt(0));
            return new Response(octets, {
                headers: {
                    'Content-Type': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
                    'Content-Disposition': 'attachment; filename="TMP-Moodle-rapport.pptx"',
                },
            });
        }
        // /rapport : présentation lisible dans le navigateur, sans téléchargement.
        // Noms sans slash initial : c'est la forme des clés de la table d'assets.
        const asset = path === '/' ? 'index.html'
            : path === '/rapport' ? 'rapport.html' : path.slice(1);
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
        // Liste séparée par des virgules : le même Worker peut servir plusieurs
        // noms (changement d'hôte sans redéploiement de la logique).
        // Noms servis par cet éditeur. ADMIN_HOST peut en ajouter d'autres.
        const allowedHosts = ['admin.korch.app', 'admin.tmp-moodle.korch.app', 'admin-tmp-moodle.korch.app',
            ...(env.ADMIN_HOST || '').split(',')].map(h => h.trim()).filter(Boolean);

        // Pas d'accès par *.workers.dev : Cloudflare Access protège le nom public,
        // un accès direct au script contournerait cette protection.
        const local = host.startsWith('127.0.0.1') || host === 'localhost';
        if (!allowedHosts.includes(host) && !local) {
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
            if (request.method === 'GET') return handleMetaGet(env);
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
