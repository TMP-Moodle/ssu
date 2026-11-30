/* Tests des gestes réels de l'éditeur : ajouter une UE, la supprimer, renommer,
 * changer un lien, ajouter un cours. On teste le modèle, pas le DOM : ce sont ces
 * fonctions qui décident de ce qui part dans le KV.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const Model = require('./model.js');

const DOC = () => JSON.parse(JSON.stringify({
    semestres: [
        { numero: 3, ues: [
            { numero: '1.2', nom: 'Santé publique', cours: [
                { id: 'S3_UE1.2_COURS1', numero: 1, nom: 'Cours A', date: '',
                  presentiel: false, visio: false, information: '',
                  ressources: { videos: [{ url: 'https://a.example/v1', ajoute_le: '2026-11-01' }] } },
                { id: 'S3_UE1.2_COURS2', numero: 2, nom: 'Cours B', date: '',
                  presentiel: false, visio: false, information: '' },
            ] },
        ] },
    ],
}));

// Reproduit ce que fait app.js : sérialisation, relecture, validation.
function publier(doc) {
    const texte = Model.serialize(doc);
    const relu = JSON.parse(texte);
    const { errors, warnings } = Model.validate(relu);
    return { texte, relu, errors, warnings };
}

test('ajouter une UE : elle apparaît, une seule fois, et le document reste valide', () => {
    const doc = DOC();
    doc.semestres[0].ues.push({ numero: '2.3', nom: 'Pharmacologie', cours: [] });
    const { relu, errors } = publier(doc);
    assert.deepStrictEqual(errors, []);
    const numeros = relu.semestres[0].ues.map(ue => ue.numero);
    assert.deepStrictEqual(numeros, ['1.2', '2.3']);
    assert.strictEqual(relu.semestres[0].ues[1].nom, 'Pharmacologie');
});

test('une UE sans nom est refusée : elle ne peut pas être publiée', () => {
    const doc = DOC();
    doc.semestres[0].ues.push({ numero: '2.4', nom: '', cours: [] });
    const { errors } = publier(doc);
    assert.ok(errors.some(e => e.includes('nom : requis')),
        'un nom vide doit bloquer la publication, sinon la page statique casse');
});

test('supprimer une UE : les autres sont intactes, aucun cours orphelin', () => {
    const doc = DOC();
    doc.semestres[0].ues.push({ numero: '2.3', nom: 'À supprimer', cours: [] });
    doc.semestres[0].ues = doc.semestres[0].ues.filter(ue => ue.numero !== '2.3');
    const { relu, errors } = publier(doc);
    assert.deepStrictEqual(errors, []);
    assert.strictEqual(relu.semestres[0].ues.length, 1);
    assert.strictEqual(relu.semestres[0].ues[0].cours.length, 2);
});

test('supprimer le dernier cours laisse l\'UE en place et vide', () => {
    const doc = DOC();
    const ue = doc.semestres[0].ues[0];
    ue.cours.pop(); ue.cours.pop();
    const { relu, errors } = publier(doc);
    assert.deepStrictEqual(errors, []);
    assert.strictEqual(relu.semestres[0].ues.length, 1);
    assert.deepStrictEqual(relu.semestres[0].ues[0].cours, []);
});

test('renommer une UE ne touche qu\'au nom', () => {
    const doc = DOC();
    const avant = Model.serialize(doc);
    doc.semestres[0].ues[0].nom = 'Santé publique et économie de la santé';
    const apres = Model.serialize(doc);
    const { relu, errors } = publier(doc);
    assert.deepStrictEqual(errors, []);
    assert.strictEqual(relu.semestres[0].ues[0].nom, 'Santé publique et économie de la santé');
    assert.strictEqual(relu.semestres[0].ues[0].cours.length, 2);
    const diff = Model.lineDiff(avant, apres);
    assert.strictEqual(diff.added, 1);
    assert.strictEqual(diff.removed, 1);
});

test('renommer un cours conserve ses ressources', () => {
    const doc = DOC();
    doc.semestres[0].ues[0].cours[0].nom = 'Cours A (renommé)';
    const { relu } = publier(doc);
    assert.strictEqual(relu.semestres[0].ues[0].cours[0].nom, 'Cours A (renommé)');
    assert.strictEqual(relu.semestres[0].ues[0].cours[0].ressources.videos[0].url, 'https://a.example/v1');
});

test('changer un lien remplace l\'URL sans perdre la date d\'ajout', () => {
    const doc = DOC();
    doc.semestres[0].ues[0].cours[0].ressources.videos[0].url = 'https://b.example/v2';
    const { relu, errors } = publier(doc);
    assert.deepStrictEqual(errors, []);
    const video = relu.semestres[0].ues[0].cours[0].ressources.videos[0];
    assert.strictEqual(video.url, 'https://b.example/v2');
    assert.strictEqual(video.ajoute_le, '2026-11-01');
});

test('un lien non http est refusé', () => {
    const doc = DOC();
    doc.semestres[0].ues[0].cours[0].ressources.videos[0].url = 'javascript:alert(1)';
    const { errors } = publier(doc);
    assert.ok(errors.length > 0, 'une URL javascript: doit être bloquante');
});

test('ajouter un cours lui donne un identifiant conforme au format du site', () => {
    const doc = DOC();
    const ue = doc.semestres[0].ues[0];
    const cours = Model.newCourse(3, ue);
    assert.strictEqual(cours.id, 'S3_UE1.2_COURS3');
    assert.ok(Model.ID_PATTERN.test(cours.id));
    ue.cours.push(cours);
    const { errors } = publier(doc);
    // Le cours naît sans nom : il doit être le seul point bloquant, et disparaître
    // dès que l'utilisateur le remplit.
    assert.deepStrictEqual(errors.map(e => e.replace(/^.*\./, '')), ['nom : requis']);
    ue.cours[ue.cours.length - 1].nom = 'Nouveau cours';
    assert.deepStrictEqual(publier(doc).errors, []);
});

test('ajouter un cours à une UE vide commence à COURS1', () => {
    const ue = { numero: '4.1', cours: [] };
    assert.strictEqual(Model.newCourse(1, ue).id, 'S1_UE4.1_COURS1');
});

test('un identifiant de cours en double est refusé', () => {
    const doc = DOC();
    doc.semestres[0].ues[0].cours[1].id = 'S3_UE1.2_COURS1';
    const { errors } = publier(doc);
    assert.ok(errors.length > 0, 'deux cours ne peuvent pas partager un id');
});

test('supprimer une UE entière ne laisse pas de ressources orphelines au niveau semestre', () => {
    const doc = DOC();
    doc.semestres[0].ues = [];
    const { relu, errors } = publier(doc);
    assert.deepStrictEqual(errors, []);
    assert.deepStrictEqual(relu.semestres[0].ues, []);
    assert.strictEqual(relu.semestres[0].numero, 3);
});

test('l\'aller-retour sérialisation est stable : deux passes donnent le même texte', () => {
    const doc = DOC();
    const une = Model.serialize(doc);
    const deux = Model.serialize(JSON.parse(une));
    assert.strictEqual(une, deux);
});

test('une clé inconnue est retirée à la sérialisation, jamais publiée', () => {
    const doc = DOC();
    doc.semestres[0].ues[0].champFantome = 'x';
    const { relu } = publier(doc);
    assert.ok(!('champFantome' in relu.semestres[0].ues[0]));
    // Et si elle arrivait brute, la validation la refuserait.
    const brut = JSON.parse(Model.serialize(DOC()));
    brut.semestres[0].ues[0].champFantome = 'x';
    assert.ok(Model.validate(brut).errors.some(e => e.includes('inconnu')));
});
