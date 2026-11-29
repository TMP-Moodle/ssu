/* Accès à sources.json.
 *
 * Deux transports :
 *  - worker  : /api/sources (cache + lecture publique, écriture authentifiée)
 *  - direct  : API GitHub Contents depuis le navigateur, avec un jeton personnel
 *              saisi par l'utilisateur et conservé dans le localStorage du poste.
 *
 * Dans les deux cas, l'écriture utilise le sha courant pour éviter d'écraser
 * silencieusement une modification faite entre le chargement et l'enregistrement.
 */
'use strict';

const REPO = { owner: 'TMP-Moodle', repo: 'ssu', path: 'sources.json', branch: 'main' };

const LOCAL_KEY = {
    token: 'tmp-moodle:admin:github-token',
    drafts: 'tmp-moodle:admin:drafts',
    theme: 'tmp-moodle:admin:theme',
    mode: 'tmp-moodle:admin:mode',
    session: 'tmp-moodle:admin:session',
};

// Certains contextes de développement bloquent localStorage (accès refusé).
// Un stockage mémoire garde alors l'interface utilisable jusqu'au rechargement.
const memoryStorage = (() => {
    const data = new Map();
    return {
        getItem: key => (data.has(key) ? data.get(key) : null),
        setItem: (key, value) => { data.set(key, String(value)); },
        removeItem: key => { data.delete(key); },
    };
})();

const safeStorage = (() => {
    // Exception de navigation privée, iframe restreinte ou stockage bloqué.
    // On garde un stockage mémoire : l'interface reste utilisable pour la session.
    try {
        if (typeof window.localStorage !== 'object' || window.localStorage === null) {
            throw new Error('localStorage indisponible');
        }
        return window.localStorage;
    } catch {
        return memoryStorage;
    }
})();

class ConflictError extends Error {
    constructor(message) { super(message); this.name = 'ConflictError'; }
}
class AuthError extends Error {
    constructor(message) { super(message); this.name = 'AuthError'; }
}

function detectMode() {
    const saved = safeStorage.getItem(LOCAL_KEY.mode);
    if (saved === 'worker' || saved === 'direct') return saved;
    // Développement local (Live Server, python -m http.server) : écriture directe.
    const local = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
    if (local) return 'direct';
    // Servi par le Worker admin.korch.app : l'API est disponible à la racine.
    return location.protocol.startsWith('http') && !/(^|\.)github\.io$/.test(location.hostname)
        ? 'worker'
        : 'direct';
}

async function workerFetch(path, options = {}) {
    // Le jeton de session vient du localStorage : les cookies ne sont pas
    // fiables partout (WebView, navigation privée, anti-tracking).
    const token = Store.sessionToken;
    const headers = { ...(options.headers || {}) };
    if (token) headers.Authorization = `Bearer ${token}`;
    return fetch(path, { credentials: 'same-origin', ...options, headers });
}

async function githubFetch(method, body, token, chemin = REPO.path) {
    const url = `https://api.github.com/repos/${REPO.owner}/${REPO.repo}/contents/${chemin}`;
    const response = await fetch(url, {
        method,
        headers: {
            Accept: 'application/vnd.github+json',
            Authorization: `Bearer ${token}`,
            'X-GitHub-Api-Version': '2022-11-28',
            ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
    });
    if (response.status === 401 || response.status === 403) {
        const detail = await response.text().catch(() => '');
        throw new AuthError(response.status === 401
            ? 'Jeton refusé par GitHub. Vérifiez qu\'il est valide et qu\'il autorise le contenu du dépôt.'
            : `Accès refusé par GitHub (${response.status}). Le jeton doit avoir le droit « Contents : Read and write » sur ${REPO.owner}/${REPO.repo}. ${detail.slice(0, 160)}`);
    }
    if (!response.ok) throw new Error(`GitHub : HTTP ${response.status}`);
    return response.json();
}

function decodeBase64(value) {
    const binary = atob(String(value).replace(/\s/g, ''));
    const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
    return new TextDecoder('utf-8').decode(bytes);
}

function encodeBase64(text) {
    const bytes = new TextEncoder().encode(text);
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary);
}

const Store = {
    mode: detectMode(),

    setMode(mode) {
        Store.mode = mode;
        safeStorage.setItem(LOCAL_KEY.mode, mode);
    },

    get sessionToken() { return safeStorage.getItem(LOCAL_KEY.session) || ''; },

    /** Récupère le jeton transmis dans le fragment d'URL après connexion. */
    adoptSessionFromURL() {
        const match = /[#&]s=([A-Za-z0-9_-]+)/.exec(location.hash || '');
        if (!match) return false;
        safeStorage.setItem(LOCAL_KEY.session, match[1]);
        history.replaceState(null, '', location.pathname + location.search);
        return true;
    },

    clearSession() {
        safeStorage.removeItem(LOCAL_KEY.session);
    },

    get token() { return safeStorage.getItem(LOCAL_KEY.token) || ''; },
    setToken(value) {
        if (value) safeStorage.setItem(LOCAL_KEY.token, value);
        else safeStorage.removeItem(LOCAL_KEY.token);
    },

    async session() {
        if (Store.mode !== 'worker') return { authenticated: Boolean(Store.token), mode: 'direct' };
        try {
            const response = await workerFetch('/api/session');
            if (!response.ok) return { authenticated: false, mode: 'worker' };
            return await response.json();
        } catch {
            return { authenticated: false, mode: 'worker' };
        }
    },

    /** Lit la version publiée avec son sha. */
    async load() {
        if (Store.mode === 'worker') {
            const response = await workerFetch('/api/sources');
            if (!response.ok) throw new Error(`Serveur : HTTP ${response.status}`);
            const payload = await response.json();
            return { text: payload.text, sha: payload.sha, updatedAt: payload.updatedAt || null };
        }
        if (!Store.token) throw new AuthError('Jeton GitHub requis.');
        const payload = await githubFetch('GET', null, Store.token);
        return { text: decodeBase64(payload.content), sha: payload.sha, updatedAt: null };
    },

    /**
     * Enregistre le contenu. `sha` est le sha lu au chargement : s'il a changé
     * côté GitHub, l'écriture est refusée (409) plutôt que d'écraser.
     */
    async save(text, sha, message) {
        if (Store.mode === 'worker') {
            const response = await workerFetch('/api/sources', {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ text, sha, message }),
            });
            if (response.status === 401) throw new AuthError('Session expirée : reconnectez-vous avec GitHub.');
            if (response.status === 409) throw new ConflictError('sources.json a changé sur GitHub depuis votre chargement.');
            if (!response.ok) {
                const detail = await response.text().catch(() => '');
                throw new Error(`Enregistrement refusé (HTTP ${response.status}) ${detail.slice(0, 200)}`);
            }
            return await response.json();
        }
        try {
            const payload = await githubFetch('PUT', {
                message,
                content: encodeBase64(text),
                sha,
                branch: REPO.branch,
            }, Store.token);
            return { sha: payload.content.sha, commit: payload.commit.sha };
        } catch (error) {
            if (/HTTP 409|sha/i.test(error.message)) throw new ConflictError('sources.json a changé sur GitHub depuis votre chargement.');
            throw error;
        }
    },

    // ---------- bandeau de disponibilité ----------
    /** Lit derniere-verification.json et textes.json (via le Worker en mode worker). */
    async meta() {
        if (Store.mode === 'worker') {
            const response = await workerFetch('/api/meta');
            if (!response.ok) throw new Error(`Bandeau : HTTP ${response.status}`);
            const payload = await response.json();
            if (payload.error) throw new Error(payload.error);
            return payload;
        }
        if (!Store.token) throw new AuthError('Jeton GitHub requis.');
        const lire = async chemin => {
            const payload = await githubFetch('GET', null, Store.token, chemin);
            return JSON.parse(decodeBase64(payload.content));
        };
        return {
            verification: await lire('derniere-verification.json'),
            textes: await lire('textes.json'),
        };
    },

    /** Écrit le bandeau : { verification } et/ou { textes }. */
    async metaSave(corps, message) {
        if (Store.mode === 'worker') {
            const response = await workerFetch('/api/meta', {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(corps),
            });
            if (response.status === 401) throw new AuthError('Session expirée : reconnectez-vous.');
            if (!response.ok) {
                const detail = await response.text().catch(() => '');
                throw new Error(`Refusé (${response.status}) ${detail.slice(0, 160)}`);
            }
            return response.json();
        }
        if (!Store.token) throw new AuthError('Jeton GitHub requis.');
        const resultats = {};
        if (corps.verification) {
            const courant = await githubFetch('GET', null, Store.token, 'derniere-verification.json');
            const contenu = JSON.stringify(corps.verification, null, 2) + '\n';
            const payload = await githubFetch('PUT', {
                message: message || 'Vérification', content: encodeBase64(contenu),
                sha: courant.sha, branch: REPO.branch,
            }, Store.token, 'derniere-verification.json');
            resultats.verification = { commit: payload.commit.sha };
        }
        if (corps.source) {
            // Relit textes.json juste avant : seule la clé du bandeau est changée.
            const courant = await githubFetch('GET', null, Store.token, 'textes.json');
            const contenu = JSON.parse(decodeBase64(courant.content));
            if (!contenu.messages) contenu.messages = {};
            contenu.messages.disponibilite_titre = corps.source === 'ssu'
                ? 'TMP Moodle sera bientôt mis à jour.'
                : 'TMP Moodle est à jour avec Moodle SSU';
            const payload = await githubFetch('PUT', {
                message: message || 'Bandeau de disponibilité',
                content: encodeBase64(JSON.stringify(contenu, null, 2) + '\n'),
                sha: courant.sha, branch: REPO.branch,
            }, Store.token, 'textes.json');
            resultats.textes = { commit: payload.commit.sha };
        }
        return resultats;
    },

    // ---------- brouillons locaux ----------
    readDrafts() {
        try { return JSON.parse(safeStorage.getItem(LOCAL_KEY.drafts) || '{}'); } catch { return {}; }
    },
    writeDraft(slot, text) {
        const drafts = Store.readDrafts();
        drafts[slot] = { text, savedAt: new Date().toISOString() };
        safeStorage.setItem(LOCAL_KEY.drafts, JSON.stringify(drafts));
    },
    dropDraft(slot) {
        const drafts = Store.readDrafts();
        delete drafts[slot];
        safeStorage.setItem(LOCAL_KEY.drafts, JSON.stringify(drafts));
    },
    get theme() { return safeStorage.getItem(LOCAL_KEY.theme) || ''; },
    set theme(value) {
        if (value) safeStorage.setItem(LOCAL_KEY.theme, value);
        else safeStorage.removeItem(LOCAL_KEY.theme);
    },
};

if (typeof window !== 'undefined') window.Store = Store;
