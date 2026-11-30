/* Tests des règles du bandeau et de l'encodage — le cœur des pannes du 29/11. */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const Meta = require('./meta.js');

const TEXTES = JSON.stringify({
    site: { nom: 'TMP Moodle' },
    messages: { disponibilite_titre: 'autre chose', autre: 'inchangé' },
}, null, 2) + '\n';

test('source tmp : le titre « à jour » est écrit', () => {
    const doc = JSON.parse(Meta.appliquerBandeau(TEXTES, 'tmp'));
    assert.strictEqual(doc.messages.disponibilite_titre, 'TMP Moodle est à jour avec Moodle SSU');
});

test('source ssu : le titre « bientôt mis à jour » est écrit', () => {
    const doc = JSON.parse(Meta.appliquerBandeau(TEXTES, 'ssu'));
    assert.strictEqual(doc.messages.disponibilite_titre, 'TMP Moodle sera bientôt mis à jour.');
});

test('avec SSU, le sous-titre annonce l\'avance du Moodle SSU', () => {
    const doc = JSON.parse(Meta.appliquerBandeau(TEXTES, 'ssu'));
    assert.strictEqual(doc.messages.derniere_verification,
        'Moodle SSU est en avance sur TMP Moodle');
    assert.ok(!doc.messages.derniere_verification.includes('{date}'));
});

test('avec TMP, le sous-titre redevient le gabarit de vérification', () => {
    const apresSsu = Meta.appliquerBandeau(TEXTES, 'ssu');
    const doc = JSON.parse(Meta.appliquerBandeau(apresSsu, 'tmp'));
    assert.strictEqual(doc.messages.derniere_verification,
        'Dernière vérification le {date} à {heure}.');
});

test('l\'icône suit la source : coche pour TMP, sablier pour SSU', () => {
    assert.strictEqual(JSON.parse(Meta.appliquerBandeau(TEXTES, 'tmp')).messages.disponibilite_icone, '✓');
    assert.strictEqual(JSON.parse(Meta.appliquerBandeau(TEXTES, 'ssu')).messages.disponibilite_icone, '⏳');
});

test('le reste du fichier n\'est pas touché', () => {
    const doc = JSON.parse(Meta.appliquerBandeau(TEXTES, 'ssu'));
    assert.strictEqual(doc.site.nom, 'TMP Moodle');
    assert.strictEqual(doc.messages.autre, 'inchangé');
});

test('les accents restent corrects après écriture puis relecture', () => {
    const une = Meta.appliquerBandeau(TEXTES, 'ssu');
    const deux = Meta.appliquerBandeau(une, 'tmp');
    assert.ok(deux.includes('bientôt') || deux.includes('est à jour'));
    assert.strictEqual(Meta.malEncode(deux), 0, 'aucun caractère doublement encodé');
});

test('deux écritures successives donnent un JSON valide (pas de concaténation)', () => {
    const une = Meta.appliquerBandeau(TEXTES, 'ssu');
    const deux = Meta.appliquerBandeau(une, 'tmp');
    assert.ok(Meta.jsonValide(deux));
    assert.strictEqual(JSON.parse(deux).messages.disponibilite_titre,
        'TMP Moodle est à jour avec Moodle SSU');
});

test('un textes.json absent produit un document minimal valide', () => {
    const doc = JSON.parse(Meta.appliquerBandeau(null, 'tmp'));
    assert.strictEqual(doc.messages.disponibilite_titre, 'TMP Moodle est à jour avec Moodle SSU');
});

test('une source inconnue est rejetée', () => {
    assert.throws(() => Meta.appliquerBandeau(TEXTES, 'main'), /source inconnue/);
});

test('détection de double encodage', () => {
    assert.ok(Meta.malEncode('sera bientÃ´t mis Ã jour') > 0);
    assert.strictEqual(Meta.malEncode('sera bientôt mis à jour'), 0);
    assert.strictEqual(Meta.malEncode('Santé publique et économie de la santé'), 0);
});

test('validerMeta accepte une source seule', () => {
    const r = Meta.validerMeta({ source: 'ssu' });
    assert.deepStrictEqual(r.erreurs, []);
    assert.strictEqual(r.source, 'ssu');
    assert.strictEqual(r.verification, undefined, 'ne pas écrire une clé non demandée');
});

test('validerMeta accepte une vérification seule', () => {
    const r = Meta.validerMeta({ verification: { date: '30/11/2026', heure: '0h55' } });
    assert.deepStrictEqual(r.erreurs, []);
    assert.deepStrictEqual(r.verification, { date: '30/11/2026', heure: '0h55' });
    assert.strictEqual(r.source, undefined);
});

test('validerMeta refuse les formats de date et d\'heure', () => {
    assert.ok(Meta.validerMeta({ verification: { date: '2026-11-30', heure: '0h55' } }).erreurs.length);
    assert.ok(Meta.validerMeta({ verification: { date: '30/11/2026', heure: '00:55' } }).erreurs.length);
    assert.ok(Meta.validerMeta({ verification: { date: '31/02/2026', heure: '10h00' } }).erreurs.length === 0,
        'la validité calendaire n\'est pas du ressort du Worker');
});

test('validerMeta refuse un corps vide ou une source inconnue', () => {
    assert.ok(Meta.validerMeta({}).erreurs.length);
    assert.ok(Meta.validerMeta({ source: 'autre' }).erreurs.length);
    assert.ok(Meta.validerMeta(null).erreurs.length);
});

test('jsonValide distingue un fichier exploitable d\'un fichier corrompu', () => {
    assert.ok(Meta.jsonValide(TEXTES));
    assert.ok(!Meta.jsonValide(TEXTES + '\\n' + TEXTES));
    assert.ok(!Meta.jsonValide('pas du json'));
    assert.ok(!Meta.jsonValide('null'));
});
