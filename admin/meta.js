/* Règles pures du bandeau et du contrôle d'encodage.
 *
 * Extraites du Worker pour être testables sans Cloudflare : ce sont exactement
 * les fonctions qui ont produit les pannes « le bandeau revient à SSU » et
 * « bientôt » → « bientÃ´t ».
 */
'use strict';

const TITRES = {
    tmp: 'TMP Moodle est à jour avec Moodle SSU',
    ssu: 'TMP Moodle sera bientôt mis à jour.',
};

// Sous-titre du bandeau. Avec SSU, aucune vérification n'a de sens : on énonce
// la situation. Le gabarit {date}/{heure} est rempli par textes.js côté site.
// Icône du bandeau : coche quand TMP est à jour, sablier quand SSU a de l'avance.
const ICONES = {
    tmp: '✓',
    ssu: '⏳',
};

const SOUS_TITRES = {
    tmp: 'Dernière vérification le {date} à {heure}.',
    ssu: 'Moodle SSU est en avance sur TMP Moodle',
};

const DATE_FR = /^\d{2}\/\d{2}\/\d{4}$/;
const HEURE = /^\d{1,2}h\d{2}$/;

/** Vrai si le texte contient des séquences typiques d'un double encodage
 *  UTF-8→latin-1 (« Ã© », « â€™ »). On refuse plutôt que de « réparer » en
 *  silence : une correction automatique masquerait le vrai bug. */
function malEncode(texte) {
    if (typeof texte !== 'string') return 0;
    return (texte.match(/[\u00c3\u00c2][\u0080-\u00bf]/g) || []).length;
}

/** Valide un corps { source, verification } envoyé à /api/meta.
 *  Renvoie { erreurs: [], source?, verification? } — les clés absentes sont
 *  simplement omises du résultat, pour n'écrire que ce qui a changé. */
function validerMeta(corps) {
    const erreurs = [];
    const sortie = {};
    if (corps === null || typeof corps !== 'object' || Array.isArray(corps)) {
        return { erreurs: ['corps attendu'], };
    }
    if (corps.source !== undefined) {
        if (corps.source !== 'tmp' && corps.source !== 'ssu') {
            erreurs.push('source attendue : tmp ou ssu');
        } else {
            sortie.source = corps.source;
        }
    }
    if (corps.verification !== undefined) {
        const v = corps.verification;
        if (v === null || typeof v !== 'object') {
            erreurs.push('verification : objet attendu');
        } else if (typeof v.date !== 'string' || !DATE_FR.test(v.date)) {
            erreurs.push('date attendue au format JJ/MM/AAAA');
        } else if (typeof v.heure !== 'string' || !HEURE.test(v.heure)) {
            erreurs.push('heure attendue au format 9h30');
        } else {
            sortie.verification = { date: v.date, heure: v.heure };
        }
    }
    if (sortie.source === undefined && sortie.verification === undefined && !erreurs.length) {
        erreurs.push('rien à mettre à jour');
    }
    return { erreurs, source: sortie.source, verification: sortie.verification };
}

/** Applique un choix de bandeau à un textes.json déjà décodé.
 *  Renvoie une nouvelle chaîne JSON : seul `messages.disponibilite_titre`
 *  change, tout le reste du fichier est recopié tel quel. */
function appliquerBandeau(texteBrut, source) {
    if (!(source in TITRES)) throw new Error('source inconnue : ' + source);
    let doc;
    if (typeof texteBrut === 'string' && texteBrut.trim()) {
        doc = JSON.parse(texteBrut);
    } else if (texteBrut && typeof texteBrut === 'object') {
        doc = texteBrut;
    } else {
        doc = {};
    }
    if (!doc.messages || typeof doc.messages !== 'object') doc.messages = {};
    doc.messages.disponibilite_titre = TITRES[source];
    doc.messages.derniere_verification = SOUS_TITRES[source];
    doc.messages.disponibilite_icone = ICONES[source];
    return JSON.stringify(doc, null, 2) + String.fromCharCode(10);
}

/** Vrai si le contenu est un JSON exploitable (objet ou tableau). */
function jsonValide(texte) {
    try {
        const valeur = JSON.parse(texte);
        return valeur !== null && typeof valeur === 'object';
    } catch {
        return false;
    }
}

const Meta = { TITRES, SOUS_TITRES, ICONES, malEncode, validerMeta, appliquerBandeau, jsonValide };

if (typeof module !== 'undefined' && module.exports) module.exports = Meta;
if (typeof globalThis !== 'undefined') globalThis.META_ADMIN = Meta;
