/* Vérification du JWT émis par Cloudflare Access.
 *
 * Isolé du Worker pour être testable avec de vraies clés RSA : une erreur ici
 * enfermerait l'administrateur hors de son propre éditeur.
 */
'use strict';

const TEAM = 'solitary-rain-e954.cloudflareaccess.com';

// WebCrypto est global dans un Worker ; sous Node 18 il faut le chercher.
function webcrypto() {
    if (globalThis.crypto && globalThis.crypto.subtle) return globalThis.crypto;
    if (typeof require === 'function') return require('node:crypto').webcrypto;
    throw new Error('WebCrypto indisponible');
}

function b64url(segment) {
    const s = String(segment).replace(/-/g, '+').replace(/_/g, '/');
    return Uint8Array.from(atob(s + '='.repeat((4 - s.length % 4) % 4)), c => c.charCodeAt(0));
}

function lirePartie(segment) {
    return JSON.parse(new TextDecoder().decode(b64url(segment)));
}

/** Vérifie signature, expiration et éventuellement l'audience.
 *  `options.fetchImpl` et `options.maintenant` permettent de tester sans réseau.
 *  Renvoie les revendications, ou null si le jeton n'est pas valable. */
async function verifierJwt(jwt, options = {}) {
    const recuperer = options.fetchImpl || fetch;
    const maintenant = options.maintenant || (() => Date.now() / 1000);
    if (typeof jwt !== 'string') return null;
    const parties = jwt.split('.');
    if (parties.length !== 3) return null;
    const [entete, charge, signature] = parties;

    let enTete, revendications;
    try {
        enTete = lirePartie(entete);
        revendications = lirePartie(charge);
    } catch {
        return null;
    }
    if (enTete.alg !== 'RS256' || !enTete.kid) return null;
    if (!revendications.exp || revendications.exp < maintenant()) return null;
    if (options.audience && revendications.aud !== options.audience) return null;

    const url = options.certsUrl || `https://${TEAM}/cdn-cgi/access/certs`;
    const reponse = await recuperer(url);
    if (!reponse.ok) throw new Error('certs Access : HTTP ' + reponse.status);
    const { keys } = await reponse.json();
    const jwk = (keys || []).find(k => k.kid === enTete.kid);
    if (!jwk) return null;

    const cle = await webcrypto().subtle.importKey('jwk',
        { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    const valide = await webcrypto().subtle.verify({ name: 'RSASSA-PKCS1-v1_5' }, cle, b64url(signature),
        new TextEncoder().encode(`${entete}.${charge}`));
    if (!valide) return null;
    return { login: revendications.email || 'access', exp: revendications.exp };
}

const Access = { TEAM, verifierJwt };

if (typeof module !== 'undefined' && module.exports) module.exports = Access;
if (typeof globalThis !== 'undefined') globalThis.ACCESS_ADMIN = Access;
