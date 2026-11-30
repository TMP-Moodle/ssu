/* Tests de la vérification Access, avec de vraies clés RSA générées à la volée. */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const Access = require('./access.js');

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'cle-de-test', alg: 'RS256', use: 'sig' };
const JWKS = { keys: [jwk] };
const fetchCles = async () => ({ ok: true, json: async () => JWKS });

const b64url = valeur => Buffer.from(typeof valeur === 'string' ? valeur : JSON.stringify(valeur))
    .toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

// La signature est un base64url d'octets : on repasse par Buffer pour être exact.
function signer(revendications = {}, entete = { alg: 'RS256', kid: 'cle-de-test' }) {
    const corps = `${b64url(entete)}.${b64url({ email: 'chevrier.titouan@gmail.com',
        exp: Math.floor(Date.now() / 1000) + 600, ...revendications })}`;
    const signature = crypto.sign('RSA-SHA256', Buffer.from(corps), privateKey)
        .toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    return `${corps}.${signature}`;
}

test('un jeton correctement signé est accepté', async () => {
    const r = await Access.verifierJwt(signer(), { fetchImpl: fetchCles });
    assert.ok(r, 'jeton valide attendu');
    assert.strictEqual(r.login, 'chevrier.titouan@gmail.com');
});

test('une signature modifiée est refusée', async () => {
    const bon = signer();
    const [h, c, s] = bon.split('.');
    const faux = `${h}.${c}.${s.slice(0, -4)}AAAA`;
    assert.strictEqual(await Access.verifierJwt(faux, { fetchImpl: fetchCles }), null);
});

test('une charge modifiée est refusée', async () => {
    const bon = signer();
    const [, charge, signature] = bon.split('.');
    const autre = b64url({ email: 'intrus@example.com', exp: Math.floor(Date.now() / 1000) + 600 });
    assert.strictEqual(await Access.verifierJwt(`${bon.split('.')[0]}.${autre}.${signature}`,
        { fetchImpl: fetchCles }), null);
});

test('un jeton expiré est refusé', async () => {
    const expire = signer({ exp: Math.floor(Date.now() / 1000) - 10 });
    assert.strictEqual(await Access.verifierJwt(expire, { fetchImpl: fetchCles }), null);
});

test('une clé inconnue est refusée', async () => {
    const autre = signer({}, { alg: 'RS256', kid: 'autre-cle' });
    assert.strictEqual(await Access.verifierJwt(autre, { fetchImpl: fetchCles }), null);
});

test('un algorithme autre que RS256 est refusé', async () => {
    const none = `${b64url({ alg: 'none', kid: 'cle-de-test' })}.${b64url({ exp: 9999999999 })}.`;
    assert.strictEqual(await Access.verifierJwt(none, { fetchImpl: fetchCles }), null);
});

test('un jeton malformé ne fait pas planter la vérification', async () => {
    for (const mauvais of ['', 'a', 'a.b', 'a.b.c.d', 'nimporte.quoi.ici']) {
        assert.strictEqual(await Access.verifierJwt(mauvais, { fetchImpl: fetchCles }), null);
    }
});

test('une audience imposée doit correspondre', async () => {
    const jeton = signer({ aud: 'app-123' });
    assert.ok(await Access.verifierJwt(jeton, { fetchImpl: fetchCles, audience: 'app-123' }));
    assert.strictEqual(await Access.verifierJwt(jeton, { fetchImpl: fetchCles, audience: 'autre' }), null);
});
