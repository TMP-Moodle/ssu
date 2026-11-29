/* Modèle et validation de sources.json.
 *
 * Les règles reproduisent volontairement celles de scripts/generate-static.py et
 * de sources-format.js : un document accepté ici doit passer tel quel au commit,
 * sans que la génération de la page simplifiée échoue côté Pages.
 */
'use strict';

const ID_PATTERN = /^S\d+_UE\d+(?:\.\d+)*_COURS\d+(?:ET\d+)*$/;
const DATE_FR = /^(\d{2})\/(\d{2})\/(\d{4})$/;
const DATE_ISO = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_FULL = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:\d{2})$/;
const ALLOWED_ROOT = ['semestres'];
const ALLOWED_SEMESTER = ['numero', 'ues', 'id', 'ressources', 'champs'];
const ALLOWED_UE = ['numero', 'nom', 'cours'];
const ALLOWED_COURSE = ['id', 'numero', 'nom', 'date', 'presentiel', 'visio', 'information', 'ressources', 'champs'];
const ALLOWED_RESOURCES = ['videos', 'videos_anterieures', 'pdf', 'pdf_anterieur'];
const VIDEO_FIELDS = ['url', 'ajoute_le', 'secours'];
const LINK_FIELDS = ['url', 'ajoute_le'];

const LIMITS = { name: 300, url: 2000, information: 2000, date: 40, numero: 9007199254740991 };

// ---------- dates ----------
function isLeap(year) {
    return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function realDate(year, month, day) {
    const y = Number(year), m = Number(month), d = Number(day);
    if (m < 1 || m > 12 || d < 1) return false;
    const days = [31, isLeap(y) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    return d <= days[m - 1];
}

/** Renvoie un message d'erreur, ou '' si la date est acceptable. */
function dateError(value, { allowEmpty = true } = {}) {
    const text = String(value ?? '').trim();
    if (!text) return allowEmpty ? '' : 'Date requise.';
    const fr = DATE_FR.exec(text);
    if (fr) return realDate(fr[3], fr[2], fr[1]) ? '' : 'Date inexistante.';
    const iso = DATE_ISO.exec(text);
    if (iso) return realDate(iso[1], iso[2], iso[3]) ? '' : 'Date inexistante.';
    if (DATE_FULL.test(text)) {
        const base = DATE_ISO.exec(text.slice(0, 10));
        return realDate(base[1], base[2], base[3]) ? '' : 'Date inexistante.';
    }
    return 'Format attendu : JJ/MM/AAAA, AAAA-MM-JJ ou AAAA-MM-JJThh:mm±hh:mm.';
}

// ---------- validation complète ----------
function validate(data) {
    const errors = [];
    const warn = [];
    const seenIds = new Set();
    const seenSemesters = new Set();

    const fail = (path, message) => errors.push(`${path} : ${message}`);
    const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
    const extraKeys = (value, allowed, path) => {
        const extra = Object.keys(value).filter(key => !allowed.includes(key));
        if (extra.length) fail(path, 'champ(s) inconnu(s) : ' + extra.join(', '));
    };
    const text = (value, path, max, required = false) => {
        if (value === undefined || value === null) {
            if (required) fail(path, 'requis');
            return '';
        }
        if (typeof value !== 'string') { fail(path, 'texte attendu'); return ''; }
        const trimmed = value.trim();
        if (required && !trimmed) fail(path, 'requis');
        if (trimmed.length > max) fail(path, `longueur maximale ${max} caractères`);
        return trimmed;
    };

    if (!isObject(data)) { fail('racine', 'objet attendu'); return { errors, warn }; }
    extraKeys(data, ALLOWED_ROOT, 'racine');
    if (!Array.isArray(data.semestres)) { fail('semestres', 'tableau attendu'); return { errors, warn }; }

    data.semestres.forEach((semester, si) => {
        const sp = `Semestre ${si + 1}`;
        if (!isObject(semester)) { fail(sp, 'objet attendu'); return; }
        extraKeys(semester, ALLOWED_SEMESTER, sp);
        const numero = semester.numero;
        if (type(numero) !== 'number' || !Number.isInteger(numero) || numero < 1) {
            fail(sp + '.numero', 'entier positif attendu');
        } else if (seenSemesters.has(numero)) {
            fail(sp + '.numero', 'semestre dupliqué');
        } else {
            seenSemesters.add(numero);
        }
        if (semester.id !== undefined) text(semester.id, sp + '.id', 60, true);

        if (semester.ressources !== undefined) {
            validateResources(semester.ressources, sp + '.ressources', fail, text);
        }
        if (semester.ues !== undefined && !Array.isArray(semester.ues)) fail(sp + '.ues', 'tableau attendu');

        const seenUe = new Set();
        (Array.isArray(semester.ues) ? semester.ues : []).forEach((ue, ui) => {
            const up = `${sp} · UE ${ui + 1}`;
            if (!isObject(ue)) { fail(up, 'objet attendu'); return; }
            extraKeys(ue, ALLOWED_UE, up);
            const ueNumero = text(ue.numero, up + '.numero', 40, true);
            if (ueNumero && !/^\d+(?:\.\d+)*$/.test(ueNumero)) fail(up + '.numero', 'chiffres et points seulement (ex. 2.8)');
            if (seenUe.has(ueNumero)) fail(up + '.numero', 'UE dupliquée dans le semestre');
            seenUe.add(ueNumero);
            const ueNom = text(ue.nom, up + '.nom', LIMITS.name, true);
            if (!Array.isArray(ue.cours)) { fail(up + '.cours', 'tableau attendu'); return; }

            ue.cours.forEach((course, ci) => {
                const cp = `${up} · cours ${ci + 1}`;
                if (!isObject(course)) { fail(cp, 'objet attendu'); return; }
                extraKeys(course, ALLOWED_COURSE, cp);
                const id = text(course.id, cp + '.id', 80, true);
                if (id && !ID_PATTERN.test(id)) fail(cp + '.id', 'format attendu S<sem>_UE<ue>_COURS<n>');
                if (id && seenIds.has(id)) fail(cp + '.id', 'identifiant déjà utilisé ailleurs');
                seenIds.add(id);
                if (type(course.numero) !== 'number' || !Number.isInteger(course.numero) || course.numero < 1) {
                    fail(cp + '.numero', 'entier positif attendu');
                }
                text(course.nom, cp + '.nom', LIMITS.name, true);
                const message = dateError(course.date);
                if (message) fail(cp + '.date', message);
                ['presentiel', 'visio'].forEach(key => {
                    if (course[key] !== undefined && type(course[key]) !== 'boolean') fail(`${cp}.${key}`, 'booléen attendu');
                });
                text(course.information, cp + '.information', LIMITS.information);
                if (course.ressources !== undefined) validateResources(course.ressources, cp + '.ressources', fail, text);

                // Avertissements de cohérence (non bloquants)
                if (id && !id.startsWith(`S${numero}_UE${ueNumero}_`)) {
                    warn.push(`${cp} : l'identifiant ${id} ne correspond pas au semestre ${numero} / UE ${ueNumero}.`);
                }
                const resources = isObject(course.ressources) ? course.ressources : {};
                const hasCurrent = ['videos', 'pdf'].some(key => isObject(resources[key]) || (Array.isArray(resources[key]) && resources[key].some(Boolean)));
                const hasPrevious = ['videos_anterieures', 'pdf_anterieur'].some(key => isObject(resources[key]) || (Array.isArray(resources[key]) && resources[key].some(Boolean)));
                const scheduled = ['presentiel', 'visio'].some(key => course[key]);
                if (scheduled && !String(course.date ?? '').trim()) {
                    warn.push(`${cp} : cours en présentiel/visio sans date programmée.`);
                }
                if (hasPrevious && !hasCurrent) {
                    warn.push(`${cp} : seules les ressources de l'année précédente sont renseignées.`);
                }
                if (!hasCurrent && !hasPrevious && !String(course.information ?? '').trim()) {
                    warn.push(`${cp} : aucune ressource ni information personnalisée.`);
                }
            });
        });

        if (!Array.isArray(semester.ues) || semester.ues.length === 0) {
            if (!semester.ressources) warn.push(`${sp} : aucun cours et aucune ressource.`);
        }
    });

    return { errors, warn };
}

function validateResources(resources, path, fail, text) {
    if (resources === null || typeof resources !== 'object' || Array.isArray(resources)) {
        fail(path, 'objet attendu');
        return;
    }
    const extra = Object.keys(resources).filter(key => !ALLOWED_RESOURCES.includes(key));
    if (extra.length) fail(path, 'rubrique(s) inconnue(s) : ' + extra.join(', '));
    ['videos', 'videos_anterieures'].forEach(key => {
        if (resources[key] === undefined) return;
        if (!Array.isArray(resources[key])) { fail(`${path}.${key}`, 'tableau attendu'); return; }
        if (resources[key].length > 2) fail(`${path}.${key}`, 'deux parties maximum');
        resources[key].forEach((part, index) => {
            if (part === null) {
                // Seule la seconde partie existe : [null, {…}] est le seul null admis.
                if (index === 0 && resources[key].length === 2) return;
                fail(`${path}.${key}[${index}]`, 'null autorisé uniquement en première position avec une seconde partie');
                return;
            }
            validateLink(part, `${path}.${key}[${index}]`, fail, text, true);
        });
    });
    ['pdf', 'pdf_anterieur'].forEach(key => {
        if (resources[key] === undefined) return;
        validateLink(resources[key], `${path}.${key}`, fail, text, false);
    });
}

function validateLink(link, path, fail, text, withBackup) {
    if (link === null || typeof link !== 'object' || Array.isArray(link)) { fail(path, 'objet attendu'); return; }
    const extra = Object.keys(link).filter(key => !(withBackup ? VIDEO_FIELDS : LINK_FIELDS).includes(key));
    if (extra.length) fail(path, 'champ(s) inconnu(s) : ' + extra.join(', '));
    const hasBackup = withBackup && link.secours !== undefined;
    const url = text(link.url, path + '.url', LIMITS.url, false);
    if (url) checkUrl(url, path + '.url', fail);
    if (!url && !hasBackup) fail(path + '.url', 'requis (ou renseignez un secours)');
    const added = text(link.ajoute_le, path + '.ajoute_le', LIMITS.date);
    if (added) {
        const message = dateError(added, { allowEmpty: false });
        if (message) fail(path + '.ajoute_le', message);
    }
    if (hasBackup) {
        const backup = link.secours;
        if (backup === null || typeof backup !== 'object' || Array.isArray(backup)) { fail(path + '.secours', 'objet attendu'); return; }
        const extraBackup = Object.keys(backup).filter(key => !LINK_FIELDS.includes(key));
        if (extraBackup.length) fail(path + '.secours', 'champ(s) inconnu(s) : ' + extraBackup.join(', '));
        const backupUrl = text(backup.url, path + '.secours.url', LIMITS.url, true);
        if (backupUrl) checkUrl(backupUrl, path + '.secours.url', fail);
        const backupAdded = text(backup.ajoute_le, path + '.secours.ajoute_le', LIMITS.date);
        if (backupAdded) {
            const message = dateError(backupAdded, { allowEmpty: false });
            if (message) fail(path + '.secours.ajoute_le', message);
        }
    }
}

function checkUrl(value, path, fail) {
    let url;
    try { url = new URL(value); } catch { fail(path, 'URL invalide'); return; }
    if (!['http:', 'https:'].includes(url.protocol)) fail(path, 'seuls http:// et https:// sont acceptés');
}

// piège : typeof null === 'object'
function type(value) {
    return value === null ? 'null' : typeof value;
}

// ---------- transformations ----------
/** Retire les champs vides pour garder un JSON proche de l'existant. */
function normalize(data) {
    const out = { semestres: [] };
    for (const semester of data.semestres || []) {
        const sem = { numero: semester.numero };
        if (semester.id) sem.id = semester.id;
        sem.ues = (semester.ues || []).map(ue => ({
            numero: ue.numero,
            nom: ue.nom,
            cours: (ue.cours || []).map(course => normalizeCourse(course)),
        }));
        const semesterResources = normalizeResources(semester.ressources);
        if (semesterResources && Object.keys(semesterResources).length) sem.ressources = semesterResources;
        if (semester.champs !== undefined) sem.champs = semester.champs;
        out.semestres.push(sem);
    }
    return out;
}

function normalizeCourse(course) {
    const out = {
        id: course.id,
        numero: course.numero,
        nom: course.nom,
    };
    if (course.date !== undefined) out.date = course.date;
    if (course.presentiel !== undefined) out.presentiel = Boolean(course.presentiel);
    if (course.visio !== undefined) out.visio = Boolean(course.visio);
    if (course.information !== undefined) out.information = course.information;
    const courseResources = normalizeResources(course.ressources);
    // Un objet ressources vide fait échouer le générateur du site : on l'omette.
    if (courseResources && Object.keys(courseResources).length) out.ressources = courseResources;
    if (course.champs !== undefined) out.champs = course.champs;
    return out;
}

function normalizeResources(resources) {
    if (!resources || typeof resources !== 'object' || Array.isArray(resources)) return undefined;
    const out = {};
    for (const key of ALLOWED_RESOURCES) {
        const value = resources[key];
        if (value === undefined) continue;
        if (key === 'videos' || key === 'videos_anterieures') {
            const parts = value.map(part => (part === null ? null : normalizeLink(part, true))).filter(part => part !== undefined);
            if (parts.some(part => part !== null)) out[key] = parts;
        } else if (value) {
            const link = normalizeLink(value, false);
            if (link) out[key] = link;
        }
    }
    return out;
}

function normalizeLink(link, withBackup) {
    if (link === null || typeof link !== 'object' || Array.isArray(link)) return undefined;
    const out = {};
    if (link.url) out.url = link.url;
    if (link.ajoute_le) out.ajoute_le = link.ajoute_le;
    if (withBackup && link.secours) {
        const backup = {};
        if (link.secours.url) backup.url = link.secours.url;
        if (link.secours.ajoute_le) backup.ajoute_le = link.secours.ajoute_le;
        if (Object.keys(backup).length) out.secours = backup;
    }
    return Object.keys(out).length ? out : undefined;
}

/** Sérialisation stable (2 espaces, comme sources.json actuel).
 *  L'ordre des clés existantes est préservé : un aller-retour sans modification
 *  ne doit produire aucun diff dans git.
 */
function serialize(data) {
    return JSON.stringify(reorder(data), null, 2) + '\n';
}

function reorder(data) {
    const normalized = normalize(data);
    const out = { semestres: [] };
    (data.semestres || []).forEach((source, index) => {
        const target = normalized.semestres[index];
        const sem = {};
        for (const key of Object.keys(source)) sem[key] = target[key];
        for (const key of Object.keys(target)) if (!(key in sem)) sem[key] = target[key];
        sem.ues = (source.ues || []).map((ueSource, ui) => {
            const ueTarget = target.ues[ui];
            const ue = {};
            for (const key of Object.keys(ueSource)) ue[key] = ueTarget[key];
            for (const key of Object.keys(ueTarget)) if (!(key in ue)) ue[key] = ueTarget[key];
            return ue;
        });
        out.semestres.push(sem);
    });
    return out;
}

// ---------- diff ----------
function lineDiff(before, after) {
    const a = before.split('\n');
    const b = after.split('\n');
    // LCS en O(n*m) : sources.json fait ~1100 lignes, largement suffisant.
    const n = a.length, m = b.length;
    const lcs = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
        for (let j = m - 1; j >= 0; j--) {
            lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
        }
    }
    const lines = [];
    let i = 0, j = 0, added = 0, removed = 0;
    while (i < n && j < m) {
        if (a[i] === b[j]) { lines.push(['ctx', a[i]]); i++; j++; }
        else if (lcs[i + 1][j] >= lcs[i][j + 1]) { lines.push(['del', a[i]]); removed++; i++; }
        else { lines.push(['add', b[j]]); added++; j++; }
    }
    while (i < n) { lines.push(['del', a[i++]]); removed++; }
    while (j < m) { lines.push(['add', b[j++]]); added++; }
    return { lines, added, removed };
}

const Model = {
    ID_PATTERN, validate, normalize, serialize, dateError, lineDiff,
    /** Copie de travail : tout objet `secours` vide est retiré, sinon l'éditeur
     *  créerait un secours sans URL au simple affichage d'un cours. */
    sanitize(data) {
        for (const semester of data.semestres || []) {
            for (const ue of semester.ues || []) {
                for (const course of ue.cours || []) {
                    const resources = course.ressources;
                    if (!resources || typeof resources !== 'object') continue;
                    for (const key of ['videos', 'videos_anterieures']) {
                        if (!Array.isArray(resources[key])) continue;
                        for (const part of resources[key]) {
                            if (part && part.secours && !part.secours.url && !part.secours.ajoute_le) delete part.secours;
                        }
                    }
                }
            }
        }
        return data;
    },
    newCourse(semester, ue) {
        const numero = 1 + (ue.cours || []).reduce((max, course) => Math.max(max, Number(course.numero) || 0), 0);
        return {
            id: `S${semester}_UE${ue.numero}_COURS${numero}`,
            numero,
            nom: '',
            date: '',
            presentiel: false,
            visio: false,
            information: '',
        };
    },
};

if (typeof module !== 'undefined' && module.exports) module.exports = Model;
if (typeof window !== 'undefined') window.SourcesModel = Model;
