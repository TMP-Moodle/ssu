/* Exécuter avec node --test admin/model.test.js. Aucun paquet requis. */
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Model = require('./model.js');

const root = path.join(__dirname, '..');
const sourcesText = fs.readFileSync(path.join(root, 'sources.json'), 'utf8');
const sources = () => JSON.parse(sourcesText);

test('un aller-retour sans modification ne produit aucun diff', () => {
    assert.equal(Model.serialize(sources()), sourcesText);
});

test('sources.json publié ne contient aucune erreur bloquante', () => {
    const { errors } = Model.validate(sources());
    assert.deepEqual(errors, []);
});

test('sanitize retire les secours vides créés par l\'interface', () => {
    const data = sources();
    const video = data.semestres[0].ues[0].cours[0].ressources.videos[0];
    video.secours = { url: '' };
    Model.sanitize(data);
    assert.equal(video.secours, undefined);
    assert.deepEqual(Model.validate(data).errors, []);
});

test('identifiants et numéros invalides sont refusés', () => {
    const bad = (mutate) => {
        const data = sources();
        mutate(data);
        return Model.validate(data).errors.join(' | ');
    };
    assert.match(bad(data => { data.semestres[0].ues[0].cours[0].id = 'COURS1'; }), /format attendu/);
    assert.match(bad(data => { data.semestres[0].ues[0].cours[0].numero = 0; }), /entier positif/);
    assert.match(bad(data => { data.semestres[0].ues[0].numero = '2,5'; }), /chiffres et points seulement/);
    assert.match(bad(data => { delete data.semestres[0].ues[0].cours[0].nom; }), /nom : requis/);
    assert.match(bad(data => { data.semestres[0].ues[0].cours[1].id = data.semestres[0].ues[0].cours[0].id; }), /déjà utilisé/);
    assert.match(bad(data => { data.semestres[0].ues[0].cours[0].inconnu = 1; }), /champ\(s\) inconnu\(s\)/);
    assert.match(bad(data => { data.semestres[0].ues[0].cours[0].presentiel = 'oui'; }), /booléen attendu/);
});

test('dates : formats acceptés, dates inexistantes refusées', () => {
    assert.equal(Model.dateError('16/10/2026'), '');
    assert.equal(Model.dateError('2026-10-16'), '');
    assert.equal(Model.dateError('2026-10-16T00:16:00+01:00'), '');
    assert.equal(Model.dateError(''), '');
    assert.match(Model.dateError('31/02/2026'), /inexistante/);
    assert.match(Model.dateError('2026-13-01'), /inexistante/);
    assert.match(Model.dateError('16-10-2026'), /Format attendu/);
    assert.equal(Model.dateError('29/02/2024'), '');
});

test('ressources : deux parties maximum, seconde partie seule, URL http', () => {
    const mutate = (change) => {
        const data = sources();
        change(data.semestres[0].ues[0].cours[0].ressources);
        return Model.validate(data).errors.join(' | ');
    };
    assert.match(mutate(r => { r.videos = [{ url: 'https://a' }, { url: 'https://b' }, { url: 'https://c' }]; }), /deux parties maximum/);
    assert.equal(mutate(r => { r.videos = [null, { url: 'https://b' }]; }), '');
    assert.match(mutate(r => { r.videos = [null]; }), /null autorisé uniquement/);
    assert.match(mutate(r => { r.videos = [{ url: 'https://a' }, null]; }), /null autorisé uniquement/);
    assert.match(mutate(r => { r.videos = [null, { url: 'https://b' }, { url: 'https://c' }]; }), /deux parties maximum/);
    assert.match(mutate(r => { r.pdf = { url: 'javascript:alert(1)' }; }), /http/);
    assert.match(mutate(r => { r.videos = [{ url: 'https://a', secours: {} }]; }), /secours.url/);
    assert.equal(mutate(r => { r.videos = [{ secours: { url: 'https://secours' } }]; }), '');
});

test('diff : compte les lignes ajoutées et supprimées', () => {
    const before = 'a\nb\nc\n';
    const after = 'a\nB\nc\n';
    const diff = Model.lineDiff(before, after);
    assert.equal(diff.added, 1);
    assert.equal(diff.removed, 1);
    assert.deepEqual(Model.lineDiff(before, before), { lines: [['ctx', 'a'], ['ctx', 'b'], ['ctx', 'c'], ['ctx', '']], added: 0, removed: 0 });
});
