/* Interface d'édition de sources.json. */
'use strict';

// sessionStorage peut être indisponible (navigation privée stricte) : on tolère.
const sessionStore = (() => {
    try {
        if (typeof window.sessionStorage !== 'object' || window.sessionStorage === null) {
            throw new Error('sessionStorage indisponible');
        }
        return window.sessionStorage;
    } catch {
        const data = new Map();
        return { getItem: k => (data.has(k) ? data.get(k) : null), setItem: (k, v) => data.set(k, String(v)), removeItem: k => data.delete(k) };
    }
})();

// Drapeau empêchant une boucle de redirection si le cookie de session ne prend pas.
const REDIRECT_FLAG = 'tmp-moodle:admin:redirect-once';
// Compteur d'allers-retours OAuth sans session : au-delà de 2, on arrête la boucle.
const ATTEMPTS_KEY = 'tmp-moodle:admin:oauth-attempts';

const state = {
    original: null,      // objet tel que chargé
    data: null,          // copie de travail
    sha: null,           // sha GitHub de la version de départ
    updatedAt: null,
    selection: null,     // {kind:'semester'|'ue'|'course', ...}
    dirty: false,
    save: { status: '', kind: 'idle' },
};

const $ = selector => document.querySelector(selector);
const el = (tag, attrs = {}, ...children) => {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) {
        if (value === undefined || value === null || value === false) continue;
        if (key === 'class') node.className = value;
        else if (key === 'text') node.textContent = value;
        else if (key === 'html') node.innerHTML = value;
        else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
        else if (key === 'dataset') Object.assign(node.dataset, value);
        else node.setAttribute(key, value === true ? '' : value);
    }
    for (const child of children.flat()) {
        if (child === null || child === undefined || child === false) continue;
        node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return node;
};

// ---------- thème ----------
function applyTheme(theme) {
    document.documentElement.dataset.theme = theme;
    $('#theme-btn').textContent = theme === 'dark' ? '☀' : '☾';
}
applyTheme(Store.theme || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'));
Store.theme = document.documentElement.dataset.theme;
$('#theme-btn').addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    applyTheme(next);
    Store.theme = next;
});

// ---------- état ----------
function setState(kind, label) {
    const node = $('#state');
    node.dataset.kind = kind;
    $('#state-label').textContent = label;
}

function refreshDirty() {
    state.dirty = Boolean(state.original) && Model.serialize(state.original) !== Model.serialize(state.data);
    $('#review-btn').disabled = !state.dirty;
    $('#revert-btn').disabled = !state.dirty;
    if (state.dirty) setState('dirty', 'Modifications non enregistrées');
    else if (state.original) setState('saved', 'À jour avec GitHub');
}

function selectionKey() {
    const s = state.selection;
    if (!s) return null;
    if (s.kind === 'course') return `S${s.semester}:${s.ue}:${s.id}`;
    if (s.kind === 'ue') return `S${s.semester}:${s.ue}`;
    return `S${s.semester}`;
}

function markDirty() {
    refreshDirty();
    const slot = selectionKey();
    if (slot) Store.writeDraft(slot, Model.serialize(state.data));
    renderTree();
}

// ---------- helpers de données ----------
function semesterByNumero(numero) {
    return state.data.semestres.find(semester => semester.numero === numero);
}

function ueOf(semester, ueNumero) {
    return (semester.ues || []).find(ue => ue.numero === ueNumero);
}

function courseOf(ue, id) {
    return (ue.cours || []).find(course => course.id === id);
}

function courseLabel(course) {
    return course?.nom?.trim() || '(sans titre)';
}

function ueLabel(ue) {
    return `UE ${ue.numero} — ${ue.nom || '(sans nom)'}`;
}

// ---------- chargement ----------
async function boot() {
    // Au retour de GitHub, le jeton de session arrive dans le fragment d'URL.
    Store.adoptSessionFromURL();
    const session = await Store.session();
    renderSession(session);
    const needLogin = (Store.mode === 'worker' && !session.authenticated)
        || (Store.mode === 'direct' && !Store.token);
    if (needLogin) {
        // Redirection directe vers GitHub. Elle ne boucle plus : la session ne
        // dépend plus d'un cookie mais d'un jeton rangé dans le navigateur.
        // Si deux allers-retours échouent d'affilée, on montre l'écran de
        // connexion pour ne pas enfermer l'utilisateur dans une boucle.
        const attempts = Number(sessionStore.getItem(ATTEMPTS_KEY) || '0');
        if (Store.mode === 'worker' && attempts < 2) {
            sessionStore.setItem(ATTEMPTS_KEY, String(attempts + 1));
            location.replace('/auth/github');
            return;
        }
        showLocked(session, attempts >= 2);
        return;
    }
    sessionStore.removeItem(REDIRECT_FLAG);
    sessionStore.removeItem(ATTEMPTS_KEY);
    await loadFromGitHub(session);
}

// Écran affiché tant que l'administrateur n'est pas authentifié : rien du
// tableau de bord n'est visible, on ne montre que le bouton de connexion.
function showLocked(session, justReturned = false) {
    setState('idle', 'Non connecté');
    $('#tree').replaceChildren(el('p', { class: 'empty-note' }, 'Connectez-vous pour accéder aux cours.'));
    $('#drafts').replaceChildren(el('p', { class: 'empty-note' }, '—'));
    $('#add-semester-btn').disabled = true;
    $('#export-btn').disabled = true;
    $('#validate-btn').disabled = true;
    const content = $('#content');
    const blocks = [];
    if (justReturned) {
        blocks.push(el('div', { class: 'banner warn', style: 'margin:0 0 16px' },
            'Vous revenez de GitHub, mais la session n\'a pas été conservée par ce navigateur. ',
            'Le site fonctionne donc en lecture seule tant que la connexion n\'est pas reconnue.'));
    }
    blocks.push(el('div', { class: 'banner info', style: 'max-width:520px;margin:40px auto' },
        el('h1', { style: 'font-size:22px;margin:0 0 8px' }, 'Éditeur de cours'),
        el('p', { style: 'margin:0 0 16px' },
            'Cette page permet de modifier les cours du site. Une connexion GitHub est nécessaire.'),
        Store.mode === 'worker'
            ? el('a', { class: 'btn btn-primary', href: '/auth/github',
                onclick: () => sessionStore.setItem(ATTEMPTS_KEY, '0') }, 'Se connecter avec GitHub')
            : el('button', { class: 'btn btn-primary', type: 'button', onclick: () => openModeDialog() }, 'Saisir un jeton GitHub')));
    content.replaceChildren(...blocks);
    $('#sidebar').hidden = true;
    $('#savebar').hidden = true;
}

// ---------- bandeau de disponibilité ----------
// Le bandeau du site annonce soit que TMP Moodle est à jour (avec l'heure de la
// dernière vérification), soit que Moodle SSU sera bientôt récupéré.
const AVIS_EN_AVANCE = 'TMP Moodle sera bientôt mis à jour.';
const ETAT_AJOUR = 'TMP Moodle est à jour avec Moodle SSU';

let dispo = { verification: null, textes: null, source: 'tmp' };

async function chargerBandeau() {
    try {
        const meta = await Store.meta();
        dispo.verification = meta.verification;
        dispo.textes = meta.textes;
        const titre = meta.textes?.messages?.disponibilite_titre || '';
        dispo.source = titre === ETAT_AJOUR ? 'tmp' : 'ssu';
        renderDispo();
    } catch (error) {
        const label = $('#dispo-label');
        if (label) label.textContent = 'Source indisponible';
    }
}

function renderDispo() {
    const tmp = $('#seg-tmp'), ssu = $('#seg-ssu'), refresh = $('#dispo-refresh');
    if (!tmp) return;
    const surTmp = dispo.source === 'tmp';
    tmp.setAttribute('aria-pressed', String(surTmp));
    ssu.setAttribute('aria-pressed', String(!surTmp));

    // La date affichée est celle réellement utilisée par le bandeau du site.
    // Avec SSU, il n'y a pas de vérification à montrer : on énonce la situation.
    const verif = dispo.verification;
    const bloc = $('#verif');
    bloc.dataset.etat = surTmp ? 'tmp' : 'ssu';
    $('#verif-valeur').textContent = verif ? `${verif.date} à ${verif.heure}` : 'inconnue';
    $('#verif-note').textContent = surTmp
        ? 'Dernière vérification'
        : 'Moodle SSU est en avance sur TMP Moodle';
    refresh.disabled = !surTmp;
    refresh.title = surTmp
        ? `Inscrire la date et l'heure actuelles${verif ? ' (actuellement ' + verif.date + ' à ' + verif.heure + ')' : ''}`
        : 'La vérification ne concerne que TMP Moodle';
    $('#dispo-label').textContent = 'Bandeau :';
}

function maintenant() {
    const parts = new Intl.DateTimeFormat('fr-FR', {
        timeZone: 'Europe/Paris', day: '2-digit', month: '2-digit', year: 'numeric',
        hour: '2-digit', minute: '2-digit', hour12: false,
    }).formatToParts(new Date()).reduce((acc, part) => ({ ...acc, [part.type]: part.value }), {});
    return { date: `${parts.day}/${parts.month}/${parts.year}`, heure: `${parts.hour}h${parts.minute}` };
}

async function ecrireBandeau(source) {
    // On n'envoie que l'intention : le Worker relit le fichier et n'écrit que la
    // clé concernée, ce qui évite d'écraser un autre réglage fait entre-temps.
    const verification = source === 'tmp' ? maintenant() : null;
    // Mise à jour immédiate de l'affichage : l'écriture distante se termine
    // ensuite, sans bloquer le clic sur le segment.
    const precedent = { verification: dispo.verification, source: dispo.source };
    if (verification) dispo.verification = verification;
    dispo.source = source;
    renderDispo();
    $('#dispo').classList.add('is-saving');
    try {
        const corps = { source };
        if (verification) corps.verification = verification;
        await Store.metaSave(corps, source === 'ssu'
            ? 'Annonce Moodle SSU en avance'
            : 'TMP Moodle à jour');
        const message = source === 'ssu'
            ? 'Bandeau réglé sur « SSU en avance ».'
            : `Bandeau réglé sur « à jour », vérifié le ${dispo.verification.date} à ${dispo.verification.heure}.`;
        flash(message);
    } catch (error) {
        dispo.verification = precedent.verification;
        dispo.source = precedent.source;
        renderDispo();
        alert('Mise à jour impossible : ' + error.message);
    } finally {
        $('#dispo').classList.remove('is-saving');
        renderDispo();
    }
}

async function actualiserHeure() {
    if (dispo.source !== 'tmp') return;
    const verification = maintenant();
    const bouton = $('#dispo-refresh');
    bouton.disabled = true;
    try {
        await Store.metaSave({ verification }, `Vérification du ${verification.date} à ${verification.heure}`);
        dispo.verification = verification;
        renderDispo();
        flash(`Dernière vérification : ${verification.date} à ${verification.heure}.`);
    } catch (error) {
        alert('Actualisation impossible : ' + error.message);
    } finally {
        renderDispo();
    }
}

function flash(texte) {
    const banner = el('div', { class: 'banner ok' }, texte);
    $('#content').prepend(banner);
    setTimeout(() => banner.remove(), 8000);
}

// Tiroir de navigation sur téléphone : la liste des cours masque le formulaire,
// on l'ouvre à la demande et on la referme après un choix.
function basculerMenu(force) {
    const ouvert = force !== undefined ? force : !document.body.classList.contains('menu-ouvert');
    document.body.classList.toggle('menu-ouvert', ouvert);
    const bouton = $('#menu-btn');
    if (bouton) bouton.setAttribute('aria-expanded', String(ouvert));
    const voile = $('#menu-overlay');
    if (voile) voile.hidden = !ouvert;
}

// Échap ferme le tiroir, comme n'importe quel panneau.
document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && document.body.classList.contains('menu-ouvert')) basculerMenu(false);
});

document.addEventListener('click', event => {
    if (event.target.closest('#menu-btn')) return basculerMenu();
    if (event.target.closest('#menu-overlay') || event.target.closest('#menu-close')) return basculerMenu(false);
    if (document.body.classList.contains('menu-ouvert') && event.target.closest('.tree-courses a, .tree-semester button')) {
        basculerMenu(false);
    }

    if (event.target.closest('#seg-tmp')) return void ecrireBandeau('tmp');
    if (event.target.closest('#seg-ssu')) return void ecrireBandeau('ssu');
    if (event.target.closest('#dispo-refresh')) return void actualiserHeure();
    if (event.target.closest('#export-kv')) return void exporter();
});

// Instantané téléchargeable : sans Git dans le chemin d'écriture, c'est la seule
// copie de secours accessible en un clic.
async function exporter() {
    try {
        const [sources, meta] = await Promise.all([Store.load(), Store.meta()]);
        const paquet = {
            exporte_le: new Date().toISOString(),
            sources: JSON.parse(sources.text),
            textes: meta.textes,
            derniere_verification: meta.verification,
        };
        const blob = new Blob([JSON.stringify(paquet, null, 2)], { type: 'application/json' });
        const lien = el('a', { href: URL.createObjectURL(blob) });
        lien.download = `tmp-moodle-${new Date().toISOString().slice(0, 10)}.json`;
        lien.click();
        setTimeout(() => URL.revokeObjectURL(lien.href), 4000);
    } catch (error) {
        alert('Export impossible : ' + error.message);
    }
}

async function loadFromGitHub(session) {
    setState('busy', 'Chargement…');
    try {
        const { text, sha, updatedAt } = await Store.load();
        state.original = JSON.parse(text);
        state.data = Model.sanitize(JSON.parse(text));
        state.sha = sha;
        state.updatedAt = updatedAt;
        document.title = 'Éditeur de cours — TMP Moodle';
        $('#boot-banner')?.remove();
        refreshDirty();
        restoreSelection();
        renderAll();
        renderDrafts();
        chargerBandeau();
        if (updatedAt) {
            setState('saved', `À jour · ${new Date(updatedAt).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' })}`);
        }
    } catch (error) {
        setState('error', 'Erreur de chargement');
        const banner = $('#boot-banner') || el('div', { id: 'boot-banner' });
        banner.className = 'banner error';
        banner.replaceChildren(
            el('p', {}, `Impossible de charger sources.json : ${error.message}`),
            el('button', { class: 'btn', type: 'button', onclick: () => location.reload() }, 'Réessayer'));
        if (!banner.isConnected) $('#content').prepend(banner);
    }
}

function renderSession(session) {
    const button = $('#mode-btn');
    if (Store.mode === 'worker') {
        button.textContent = session.authenticated
            ? `Connecté${session.login ? ` · ${session.login}` : ''}`
            : 'Se connecter';
    } else {
        button.textContent = Store.token ? 'Jeton GitHub ✓' : 'Connexion';
    }
    button.onclick = () => {
        if (Store.mode === 'worker' && session.authenticated) {
            if (confirm('Se déconnecter ?')) {
                Store.clearSession();
                location.href = '/auth/logout';
            }
            return;
        }
        openModeDialog();
    };
}

function restoreSelection() {
    const saved = sessionStore.getItem('tmp-moodle:admin:selection');
    if (saved) {
        try {
            const parsed = JSON.parse(saved);
            if (resolveSelection(parsed)) { state.selection = parsed; return; }
        } catch { /* sélection invalide, on repart du début */ }
    }
    const firstUe = state.data.semestres.flatMap(s => (s.ues || []).map(ue => ({ s, ue })))[0];
    if (firstUe) state.selection = { kind: 'ue', semester: firstUe.s.numero, ue: firstUe.ue.numero };
    else if (state.data.semestres[0]) state.selection = { kind: 'semester', semester: state.data.semestres[0].numero };
}

function resolveSelection(sel) {
    const semester = semesterByNumero(sel.semester);
    if (!semester) return null;
    if (sel.kind === 'semester') return { semester };
    const ue = ueOf(semester, sel.ue);
    if (!ue) return null;
    if (sel.kind === 'ue') return { semester, ue };
    const course = courseOf(ue, sel.id);
    return course ? { semester, ue, course } : null;
}

// ---------- arborescence ----------
function renderTree() {
    const tree = $('#tree');
    tree.replaceChildren();
    if (!state.data) return;
    const current = selectionKey();
    const semesters = [...state.data.semestres].sort((a, b) => b.numero - a.numero);
    for (const semester of semesters) {
        const block = el('div', { class: 'tree-semester' },
            el('button', {
                class: 'btn btn-sm btn-ghost', type: 'button', style: 'justify-content:flex-start;flex:1;text-align:left',
                title: 'Ressources communes du semestre',
                onclick: () => select({ kind: 'semester', semester: semester.numero }),
            }, `Semestre ${semester.numero}`),
            el('button', {
                class: 'btn btn-sm btn-ghost', type: 'button', title: 'Ajouter une UE à ce semestre',
                onclick: event => { event.stopPropagation(); addUe(semester.numero); },
            }, '+ UE'));
        tree.appendChild(block);
        const list = el('div');
        const ues = [...(semester.ues || [])];
        if (!ues.length) list.appendChild(el('p', { class: 'empty-note' }, 'Aucune UE.'));
        for (const ue of ues) {
            const key = `S${semester.numero}:${ue.numero}`;
            const open = current === key || (current || '').startsWith(key + ':');
            const details = el('details', { class: 'tree-ue', open: open ? true : null });
            details.appendChild(el('summary', {
                onclick: event => {
                    event.preventDefault();
                    select({ kind: 'ue', semester: semester.numero, ue: ue.numero });
                },
            }, ueLabel(ue)));
            const courses = el('ul', { class: 'tree-courses' });
            for (const course of ue.cours || []) {
                const ckey = `${key}:${course.id}`;
                courses.appendChild(el('li', {},
                    el('a', {
                        href: '#',
                        'aria-current': ckey === current ? 'true' : null,
                        onclick: event => {
                            event.preventDefault();
                            select({ kind: 'course', semester: semester.numero, ue: ue.numero, id: course.id });
                        },
                    },
                    el('span', { class: 'num' }, String(course.numero).padStart(2, '0')),
                    el('span', {}, courseLabel(course)),
                    course.presentiel || course.visio ? el('span', { class: 'flag', title: 'Présentiel / visio' }, '◉') : null)));
            }
            details.appendChild(courses);
            details.appendChild(el('button', {
                class: 'btn btn-sm btn-ghost', type: 'button', style: 'margin:2px 0 8px 22px',
                onclick: () => addCourse(semester.numero, ue.numero),
            }, '+ Cours'));
            list.appendChild(details);
        }
        tree.appendChild(list);
    }
}

function select(sel) {
    state.selection = sel;
    sessionStore.setItem('tmp-moodle:admin:selection', JSON.stringify(sel));
    renderAll();
}

// ---------- formulaire ----------
function field(label, input, { wide = false, help = '' } = {}) {
    const wrap = el('div', { class: `field${wide ? ' wide' : ''}` },
        el('label', {}, label), input);
    if (help) wrap.appendChild(el('span', { class: 'help' }, help));
    return wrap;
}

function textInput(value, onInput, attrs = {}) {
    return el('input', {
        type: 'text', value: value ?? '', spellcheck: 'false',
        oninput: event => onInput(event.target.value),
        ...attrs,
    });
}

function textArea(value, onInput, attrs = {}) {
    const node = el('textarea', { spellcheck: 'true', oninput: event => onInput(event.target.value), ...attrs });
    node.value = value ?? '';
    return node;
}

function urlInput(value, onInput) {
    return el('input', { type: 'url', value: value ?? '', spellcheck: 'false', placeholder: 'https://…', oninput: event => onInput(event.target.value) });
}

function renderAll() {
    renderTree();
    renderContent();
    if ($('#sidebar').hidden && state.original) $('#sidebar').hidden = false;
    $('#savebar').hidden = !state.original;
    $('#save-status').textContent = state.save.status || '';
}

function renderContent() {
    const content = $('#content');
    const scroll = window.scrollY;
    content.replaceChildren();
    const resolved = state.selection && resolveSelection(state.selection);
    if (resolved?.course) content.appendChild(renderCourse(resolved.semester, resolved.ue, resolved.course));
    else if (resolved?.ue) content.appendChild(renderUe(resolved.semester, resolved.ue));
    else if (resolved?.semester) content.appendChild(renderSemester(resolved.semester));
    else content.appendChild(el('p', { class: 'hint' }, 'Choisissez un cours dans l\'arborescence, ou ajoutez une UE.'));
    window.scrollTo({ top: scroll });
}

function renderSemester(semester) {
    const frag = document.createDocumentFragment();
    frag.appendChild(el('div', { class: 'content-head' },
        el('h1', {}, `Semestre ${semester.numero}`),
        el('span', { class: 'crumb' }, `${(semester.ues || []).length} UE`)));
    frag.appendChild(el('p', { class: 'hint' },
        'Ressources communes au semestre : elles s\'affichent dans la rubrique « Autres semestres » du site, à côté du semestre.'));

    // Pas d'objet créé à l'affichage : un ressources vide casserait le générateur.
    const resources = semester.ressources || {};
    frag.appendChild(renderVideoGroup(resources, 'videos', 'Enregistrements du semestre', true));
    frag.appendChild(renderVideoGroup(resources, 'videos_anterieures', 'Enregistrements de l\'année précédente', false));
    frag.appendChild(renderPdfGroup(resources, 'pdf', 'Dossier ou PDF du semestre'));
    frag.appendChild(renderPdfGroup(resources, 'pdf_anterieur', 'Dossier ou PDF de l\'année précédente'));

    frag.appendChild(el('div', { class: 'row-actions' },
        el('button', { class: 'btn', type: 'button', onclick: () => addUe(semester.numero) }, '+ Nouvelle UE')));
    return frag;
}

// Met à jour l'arborescence et l'en-tête d'un cours sans reconstruire le
// formulaire : le champ en cours d'édition garde le focus.
function updateUeLabels(semester, ue, previousNumero) {
    renderTree();
    const title = document.querySelector('#content h1');
    if (title && title.textContent.startsWith('UE ')) title.textContent = `UE ${ue.numero || '—'}`;
    const crumb = document.querySelector('#content .crumb');
    if (crumb) crumb.textContent = `Semestre ${semester.numero}`;
    const hint = document.querySelector('#content .hint');
    if (hint && /cours\./.test(hint.textContent)) {
        hint.textContent = `${(ue.cours || []).length} cours. Le nom de l'UE est partagé par tous ses cours.`;
    }
    return previousNumero;
}

function renderUe(semester, ue) {
    const frag = document.createDocumentFragment();
    frag.appendChild(el('div', { class: 'content-head' },
        el('h1', {}, `UE ${ue.numero}`),
        el('span', { class: 'crumb' }, `Semestre ${semester.numero}`)));
    frag.appendChild(el('p', { class: 'hint' }, `${(ue.cours || []).length} cours. Le nom de l'UE est partagé par tous ses cours.`));

    const fields = el('div', { class: 'field-grid' });
    // Pas de rendu complet ici : reconstruire le formulaire à chaque frappe
    // détruit le champ et fait perdre le focus. On met à jour les libellés.
    const numeroInput = textInput(ue.numero, value => {
        const previous = ue.numero;
        updateIdsForUe(semester, ue, value);
        ue.numero = value;
        markDirty();
        updateUeLabels(semester, ue, previous);
        const title = document.querySelector('#content h1');
        if (title) title.textContent = `UE ${value || '—'}`;
        const subtitle = document.querySelector('#content .crumb');
        if (subtitle) subtitle.textContent = `Semestre ${semester.numero}`;
    });
    fields.appendChild(field('Numéro d\'UE', numeroInput, { help: 'Chiffres et points, ex. 2.8' }));
    fields.appendChild(field('Nom de l\'UE', textInput(ue.nom, value => { ue.nom = value; markDirty(); renderTree(); })));
    frag.appendChild(el('section', { class: 'block' }, el('h3', {}, 'UE'), fields));

    if (!(ue.cours || []).length) frag.appendChild(el('p', { class: 'empty-note' }, 'Aucun cours dans cette UE.'));

    frag.appendChild(el('div', { class: 'row-actions' },
        el('button', { class: 'btn btn-primary', type: 'button', onclick: () => addCourse(semester.numero, ue.numero) }, '+ Nouveau cours'),
        el('button', { class: 'btn btn-danger', type: 'button', onclick: () => removeUe(semester, ue) }, 'Supprimer l\'UE')));
    return frag;
}

function updateIdsForUe(semester, ue, newNumero) {
    const old = ue.numero;
    if (!newNumero || newNumero === old) return;
    for (const course of ue.cours || []) {
        course.id = course.id.replace(`S${semester.numero}_UE${old}_`, `S${semester.numero}_UE${newNumero}_`);
    }
}

function renderCourse(semester, ue, course) {
    const frag = document.createDocumentFragment();
    frag.appendChild(el('div', { class: 'content-head' },
        el('h1', {}, courseLabel(course)),
        el('span', { class: 'crumb' }, `Semestre ${semester.numero} · UE ${ue.numero}`)));
    frag.appendChild(el('p', { class: 'hint' },
        el('code', {}, course.id),
        ` — numéro ${course.numero}. L'identifiant porte la progression « Terminé » des visiteurs : ne le changez pas sans raison.`));

    // --- identité ---
    const ident = el('div', { class: 'field-grid' });
    // Le titre met à jour l'en-tête et l'arborescence sans reconstruire le
    // formulaire : le champ garde le focus pendant la saisie.
    ident.appendChild(field('Titre du cours', textInput(course.nom, value => {
        course.nom = value;
        markDirty();
        renderTree();
        const title = document.querySelector('#content h1');
        if (title) title.textContent = courseLabel(course);
    }), { wide: true }));
    ident.appendChild(field('Identifiant', textInput(course.id, value => { course.id = value.trim(); markDirty(); }, { spellcheck: 'false' }), { help: 'Format S3_UE2.8_COURS1 ; groupe possible : S3_UE2.8_COURS1ET2' }));
    ident.appendChild(field('Numéro dans l\'UE', el('input', {
        type: 'number', min: '1', value: course.numero ?? 1,
        oninput: event => { course.numero = Number(event.target.value); markDirty(); renderTree(); },
    }), { help: 'Départage deux cours à la même date' }));
    ident.appendChild(field('Nombre de cours regroupés', el('input', {
        type: 'number', min: '1', value: groupedCount(course) || 1,
        onchange: event => { course.id = groupedId(course, Number(event.target.value)); markDirty(); renderAll(); },
    }), { help: 'Progression partagée, ex. 2 → COURS1ET2' }));
    frag.appendChild(el('section', { class: 'block' }, el('h3', {}, 'Cours'), ident));

    // --- séance ---
    const seance = el('div', { class: 'field-grid' });
    seance.appendChild(field('Date', el('input', {
        type: 'date', value: toInputDate(course.date),
        onchange: event => { course.date = fromInputDate(event.target.value); markDirty(); },
    }), { help: 'Vide si le cours n\'est pas programmé' }));
    seance.appendChild(field('Modalité', el('div', { style: 'display:flex;gap:16px;padding-top:6px' },
        el('label', { class: 'check' }, el('input', {
            type: 'checkbox', checked: Boolean(course.presentiel),
            onchange: event => { course.presentiel = event.target.checked; markDirty(); },
        }), 'Présentiel'),
        el('label', { class: 'check' }, el('input', {
            type: 'checkbox', checked: Boolean(course.visio),
            onchange: event => { course.visio = event.target.checked; markDirty(); },
        }), 'Visio'))));
    seance.appendChild(field('Information personnalisée', textArea(course.information, value => { course.information = value; markDirty(); }), {
        wide: true,
        help: 'Affichée sous le titre. Vide = message calculé automatiquement par le site. Pas de HTML ni de Markdown.',
    }));
    frag.appendChild(el('section', { class: 'block' }, el('h3', {}, 'Séance'), seance));

    // --- ressources ---
    const resources = course.ressources || {};
    frag.appendChild(renderVideoGroup(resources, 'videos', 'Enregistrements de cette année', true));
    frag.appendChild(renderVideoGroup(resources, 'videos_anterieures', 'Enregistrements de l\'année précédente', false));
    frag.appendChild(renderPdfGroup(resources, 'pdf', 'PDF de cette année'));
    frag.appendChild(renderPdfGroup(resources, 'pdf_anterieur', 'PDF de l\'année précédente'));

    frag.appendChild(el('div', { class: 'row-actions' },
        el('button', { class: 'btn', type: 'button', onclick: () => duplicateCourse(semester, ue, course) }, 'Dupliquer'),
        el('button', {
            class: 'btn btn-danger', type: 'button',
            onclick: () => removeCourse(semester, ue, course),
        }, 'Supprimer le cours')));
    return frag;
}

function groupedCount(course) {
    const match = /_COURS(\d+(?:ET\d+)*)$/.exec(course.id || '');
    return match ? match[1].split('ET').length : 1;
}

function groupedId(course, count) {
    const match = /^([\s\S]*_COURS)(\d+)(?:ET\d+)*$/.exec(course.id || '');
    if (!match) return course.id;
    const parts = Array.from({ length: Math.max(1, count) }, (_, index) => String(Number(match[2]) + index));
    return match[1] + parts.join('ET');
}

function toInputDate(value) {
    const text = String(value ?? '').trim();
    const fr = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(text);
    if (fr) return `${fr[3]}-${fr[2]}-${fr[1]}`;
    const iso = /^(\d{4}-\d{2}-\d{2})/.exec(text);
    return iso ? iso[1] : '';
}

function fromInputDate(value) {
    if (!value) return '';
    const [year, month, day] = value.split('-');
    return `${day}/${month}/${year}`;
}

// « Ajouté le » : un sélecteur de date et une heure facultative, plutôt qu'un
// format à taper. Sans heure, on enregistre JJ/MM/AAAA ; avec heure, on écrit
// l'ISO complet avec le décalage réel de Paris à cette date (été/hiver).
function decouperAjout(valeur) {
    const texte = String(valeur ?? '').trim();
    const isoComplet = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(texte);
    if (isoComplet) {
        return { date: `${isoComplet[1]}-${isoComplet[2]}-${isoComplet[3]}`,
                 heure: `${isoComplet[4]}:${isoComplet[5]}` };
    }
    const fr = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(texte);
    if (fr) return { date: `${fr[3]}-${fr[2]}-${fr[1]}`, heure: '' };
    const iso = /^(\d{4}-\d{2}-\d{2})$/.exec(texte);
    return { date: iso ? iso[1] : '', heure: '' };
}

// Décalage de Paris pour une date locale donnée, en minutes.
function decalageParis(date, heure) {
    const [a, m, j] = date.split('-').map(Number);
    const [h, mi] = heure.split(':').map(Number);
    const supposeUtc = Date.UTC(a, m - 1, j, h, mi);
    const format = new Intl.DateTimeFormat('en-US', {
        timeZone: 'Europe/Paris', hour12: false,
        year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    }).formatToParts(new Date(supposeUtc)).reduce((acc, p) => ({ ...acc, [p.type]: p.value }), {});
    const commeParis = Date.UTC(Number(format.year), Number(format.month) - 1, Number(format.day),
        Number(format.hour) % 24, Number(format.minute));
    return Math.round((commeParis - supposeUtc) / 60000);
}

function composerAjout(date, heure) {
    if (!date) return '';
    if (!heure) return fromInputDate(date);
    const minutes = decalageParis(date, heure);
    const signe = minutes < 0 ? '-' : '+';
    const absolu = Math.abs(minutes);
    const decalage = `${signe}${String(Math.floor(absolu / 60)).padStart(2, '0')}:${String(absolu % 60).padStart(2, '0')}`;
    return `${date}T${heure}${decalage}`;
}

function addedAtInput(link, onChange) {
    const parts = decouperAjout(link.ajoute_le);
    let date = parts.date;
    let heure = parts.heure;

    const champHeure = el('input', {
        type: 'time', value: heure, disabled: !date, 'aria-label': 'Heure d\'ajout',
        onchange: event => { heure = event.target.value; appliquer(); },
    });

    function appliquer() {
        champHeure.disabled = !date;
        if (!date) { heure = ''; champHeure.value = ''; }
        link.ajoute_le = composerAjout(date, heure);
        onChange();
    }

    const champDate = el('input', {
        type: 'date', value: date, 'aria-label': 'Date d\'ajout',
        onchange: event => { date = event.target.value; appliquer(); },
    });

    const conteneur = el('div', { class: 'date-heure' }, champDate, champHeure);
    return field('Ajouté le', conteneur, { help: 'Badge « Nouveau » pendant 72 h. L\'heure est facultative.' });
}

function renderVideoGroup(resources, key, title, withBackup) {
    const parts = Array.isArray(resources[key]) ? resources[key] : [];
    const body = el('div');
    body.appendChild(el('p', { class: 'empty-note' }, parts.length ? '' : 'Aucun enregistrement.'));
    parts.forEach((part, index) => {
        if (!part) {
            body.appendChild(el('div', { class: 'part' },
                el('div', { class: 'part-head' },
                    el('strong', {}, index === 0 ? 'Première partie' : 'Seconde partie'),
                    el('button', {
                        class: 'btn btn-sm', type: 'button',
                        onclick: () => { parts[index] = { url: '' }; markDirty(); renderContent(); },
                    }, 'Renseigner'))));
            return;
        }
        const grid = el('div', { class: 'field-grid' });
        grid.appendChild(field('URL', urlInput(part.url, value => { part.url = value; markDirty(); }), { wide: true }));
        grid.appendChild(addedAtInput(part, markDirty));
        if (withBackup) {
            const backup = part.secours || { url: '' };
            grid.appendChild(field('URL du lien alternatif', urlInput(backup.url, value => {
                backup.url = value;
                if (!value.trim() && !backup.ajoute_le && !part.secours) return;
                if (!value.trim() && !backup.ajoute_le) delete part.secours;
                else part.secours = backup;
                markDirty();
            }), { wide: true }));
            if (part.secours) grid.appendChild(addedAtInput(part.secours, markDirty));
        }
        body.appendChild(el('div', { class: 'part' },
            el('div', { class: 'part-head' },
                el('strong', {}, index === 0 ? 'Première partie' : 'Seconde partie'),
                el('button', {
                    class: 'btn btn-sm btn-danger', type: 'button',
                    onclick: () => { parts.splice(index, 1); if (!parts.length) delete resources[key]; markDirty(); renderContent(); },
                }, 'Retirer')),
            grid));
    });
    const actions = el('div', { class: 'tree-bar', style: 'margin-top:10px' });
    const count = parts.filter(Boolean).length;
    if (count < 2) actions.appendChild(el('button', {
        class: 'btn btn-sm', type: 'button',
        onclick: () => {
            if (!Array.isArray(resources[key])) resources[key] = [];
            if (resources[key].length === 0) resources[key].push({ url: '' });
            else if (resources[key].length === 1) resources[key].push({ url: '' });
            markDirty();
            renderContent();
        },
    }, count === 0 ? '+ Première partie' : (parts.length === 1 ? '+ Seconde partie' : '+ Partie')));
    if (parts.length === 1 && !parts[0]?.url) {
        actions.appendChild(el('button', {
            class: 'btn btn-sm btn-ghost', type: 'button',
            title: 'Le cours n\'existe qu\'en seconde partie',
            onclick: () => { resources[key] = [null, parts[0]]; markDirty(); renderContent(); },
        }, 'Seconde partie seulement'));
    }
    body.appendChild(actions);
    return el('section', { class: 'block' }, el('h3', {}, title), body);
}

function renderPdfGroup(resources, key, title) {
    const link = resources[key];
    const body = el('div');
    if (!link) {
        body.appendChild(el('p', { class: 'empty-note' }, 'Aucun PDF.'));
        body.appendChild(el('button', {
            class: 'btn btn-sm', type: 'button',
            onclick: () => { resources[key] = { url: '' }; markDirty(); renderContent(); },
        }, '+ PDF'));
        return el('section', { class: 'block' }, el('h3', {}, title), body);
    }
    const grid = el('div', { class: 'field-grid' });
    grid.appendChild(field('URL', urlInput(link.url, value => { link.url = value; markDirty(); }), { wide: true }));
    grid.appendChild(addedAtInput(link, markDirty));
    body.appendChild(grid);
    body.appendChild(el('div', { class: 'tree-bar', style: 'margin-top:10px' },
        el('button', {
            class: 'btn btn-sm btn-danger', type: 'button',
            onclick: () => { delete resources[key]; markDirty(); renderContent(); },
        }, 'Retirer')));
    return el('section', { class: 'block' }, el('h3', {}, title), body);
}

// ---------- opérations ----------
function addUe(semesterNumero) {
    const semester = semesterByNumero(semesterNumero);
    const used = (semester.ues || []).map(ue => ue.numero);
    let base = '1.1';
    if (used.length) {
        const last = used[used.length - 1];
        const [major, minor] = last.split('.');
        base = `${major}.${Number(minor || 0) + 1}`;
        while (used.includes(base)) base = `${major}.${Number(base.split('.')[1]) + 1}`;
    }
    const ue = { numero: base, nom: '', cours: [] };
    (semester.ues || (semester.ues = [])).push(ue);
    markDirty();
    select({ kind: 'ue', semester: semester.numero, ue: ue.numero });
}

function addCourse(semesterNumero, ueNumero) {
    const semester = semesterByNumero(semesterNumero);
    const ue = ueOf(semester, ueNumero);
    if (!ue.cours) ue.cours = [];
    const course = Model.newCourse(semesterNumero, ue);
    ue.cours.push(course);
    markDirty();
    select({ kind: 'course', semester: semesterNumero, ue: ueNumero, id: course.id });
    requestAnimationFrame(() => {
        const title = $('#content input[type="text"]');
        title?.focus();
    });
}

function duplicateCourse(semester, ue, course) {
    const copy = JSON.parse(JSON.stringify(course));
    copy.numero = (ue.cours || []).reduce((max, item) => Math.max(max, Number(item.numero) || 0), 0) + 1;
    copy.id = `S${semester.numero}_UE${ue.numero}_COURS${copy.numero}`;
    copy.nom = `${course.nom} (copie)`;
    ue.cours.push(copy);
    markDirty();
    select({ kind: 'course', semester: semester.numero, ue: ue.numero, id: copy.id });
}

function removeCourse(semester, ue, course) {
    const known = (state.original.semestres || [])
        .flatMap(item => (item.ues || []).flatMap(entry => entry.cours || []))
        .some(entry => entry.id === course.id);
    const warning = known
        ? 'Il existe dans la version publiée : sa suppression fera disparaître la progression « Terminé » des visiteurs.'
        : 'Ce cours n\'existe que dans votre copie de travail.';
    if (!confirm(`Supprimer « ${courseLabel(course)} » ?\n\n${warning}`)) return;
    ue.cours = ue.cours.filter(entry => entry !== course);
    markDirty();
    select({ kind: 'ue', semester: semester.numero, ue: ue.numero });
}

function removeUe(semester, ue) {
    const count = (ue.cours || []).length;
    if (!confirm(`Supprimer l'UE ${ue.numero} et ses ${count} cours ?`)) return;
    semester.ues = semester.ues.filter(entry => entry !== ue);
    markDirty();
    if (semester.ues.length) select({ kind: 'ue', semester: semester.numero, ue: semester.ues[0].numero });
    else select({ kind: 'semester', semester: semester.numero });
}

// ---------- enregistrement ----------
$('#review-btn').addEventListener('click', openReview);
$('#revert-btn').addEventListener('click', () => {
    if (!confirm('Abandonner toutes les modifications non enregistrées ?')) return;
    state.data = JSON.parse(JSON.stringify(state.original));
    const slot = selectionKey();
    if (slot) Store.dropDraft(slot);
    markDirty();
    renderAll();
});
$('#export-btn').addEventListener('click', () => {
    const text = Model.serialize(state.data || { semestres: [] });
    const blob = new Blob([text], { type: 'application/json' });
    const link = el('a', { href: URL.createObjectURL(blob), download: 'sources.json' });
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
});
$('#validate-btn').addEventListener('click', () => {
    if (!state.data) return;
    const { errors, warn } = Model.validate(state.data);
    if (errors.length) alert(`Erreurs :\n\n${errors.join('\n')}`);
    else if (warn.length) alert(`Aucune erreur bloquante.\n\nPoints à vérifier :\n\n${warn.join('\n')}`);
    else alert('Aucune erreur détectée.');
});

function openReview() {
    const before = Model.serialize(state.original);
    const after = Model.serialize(state.data);
    const { errors, warn } = Model.validate(state.data);
    const diff = Model.lineDiff(before, after);
    $('#diff-stats').textContent = `+${diff.added} / −${diff.removed} lignes`;
    const output = $('#diff-output');
    output.replaceChildren();
    const lines = diff.lines;
    // Affiche les changements groupés avec 3 lignes de contexte.
    let lastShown = -10;
    lines.forEach(([kind, text], index) => {
        if (kind !== 'ctx') {
            if (index - lastShown > 4) output.appendChild(el('span', { class: 'hunk' }, '···'));
            output.appendChild(el('span', { class: kind }, (kind === 'add' ? '+ ' : kind === 'del' ? '− ' : '  ') + text));
            lastShown = index;
            return;
        }
        if (index - lastShown <= 3) {
            output.appendChild(el('span', { class: 'ctx' }, '  ' + text));
            lastShown = index;
        }
    });
    if (!diff.added && !diff.removed) output.appendChild(el('p', { class: 'empty-note' }, 'Aucune différence.'));
    const errorBox = $('#diff-errors');
    errorBox.hidden = !errors.length;
    errorBox.replaceChildren(el('strong', {}, 'Corrections nécessaires avant publication'), el('ul', {}, errors.slice(0, 12).map(message => el('li', {}, message))));
    const warnBox = $('#diff-warn');
    warnBox.hidden = !warn.length;
    warnBox.replaceChildren(el('strong', {}, 'Points à vérifier (non bloquants)'), el('ul', {}, warn.slice(0, 12).map(message => el('li', {}, message))));
    $('#confirm-save').disabled = Boolean(errors.length) || !state.dirty;
    $('#commit-msg').value = defaultCommitMessage();
    $('#diff-dialog').showModal();
}

function defaultCommitMessage() {
    const resolved = state.selection && resolveSelection(state.selection);
    if (resolved?.course) return `Mise à jour du cours ${resolved.course.id}`;
    if (resolved?.ue) return `Mise à jour de l'UE ${resolved.ue.numero}`;
    return 'Mise à jour de sources.json';
}

$('#cancel-save').addEventListener('click', () => $('#diff-dialog').close());

$('#confirm-save').addEventListener('click', async () => {
    const button = $('#confirm-save');
    const message = $('#commit-msg').value.trim() || 'Mise à jour de sources.json';
    button.disabled = true;
    button.textContent = 'Publication…';
    try {
        const text = Model.serialize(state.data);
        const result = await Store.save(text, state.sha, message);
        state.sha = result.sha;
        state.original = JSON.parse(text);
        state.data = JSON.parse(text);
        Store.readDrafts && Object.keys(Store.readDrafts()).forEach(slot => Store.dropDraft(slot));
        $('#diff-dialog').close();
        refreshDirty();
        renderAll();
        setState('saved', 'Enregistré · publié');
        state.save.status = `Enregistré à ${new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}. Visible immédiatement sur le site.`;
        $('#save-status').textContent = state.save.status;
        const banner = el('div', { class: 'banner ok' },
            'Contenu enregistré. ',
            'Rechargez tmpx.korch.app pour voir le résultat. Le site public et main restent inchangés.');
        $('#content').prepend(banner);
        setTimeout(() => banner.remove(), 12000);
    } catch (error) {
        const box = $('#diff-errors');
        box.hidden = false;
        box.replaceChildren(el('strong', {}, 'Publication impossible'), el('p', {}, error.message));
        if (error.name === 'ConflictError') {
            box.appendChild(el('p', {}, 'Rechargez la page pour repartir de la version GitHub à jour : vos modifications restent dans le brouillon local de cette section.'));
        }
        button.disabled = false;
    } finally {
        button.textContent = 'Enregistrer et publier';
    }
});

// ---------- brouillons ----------
function renderDrafts() {
    const container = $('#drafts');
    const drafts = Store.readDrafts();
    container.replaceChildren();
    const entries = Object.entries(drafts);
    if (!entries.length) { container.appendChild(el('p', { class: 'empty-note' }, 'Aucun brouillon.')); return; }
    for (const [slot, draft] of entries) {
        container.appendChild(el('div', { style: 'display:flex;gap:6px;align-items:center;margin-bottom:6px' },
            el('button', {
                class: 'btn btn-sm btn-ghost', type: 'button', style: 'flex:1;justify-content:flex-start;text-align:left',
                title: `Enregistré ${new Date(draft.savedAt).toLocaleString('fr-FR')}`,
                onclick: () => {
                    if (!confirm('Remplacer la copie de travail par ce brouillon ?')) return;
                    try {
                        state.data = JSON.parse(draft.text);
                        markDirty();
                        renderAll();
                    } catch { alert('Brouillon illisible.'); }
                },
            }, slot),
            el('button', {
                class: 'btn btn-sm btn-icon', type: 'button', title: 'Supprimer ce brouillon',
                onclick: () => { Store.dropDraft(slot); renderDrafts(); },
            }, '×')));
    }
}

// ---------- connexion ----------
function openModeDialog() {
    const workerBlock = $('#mode-worker');
    const directBlock = $('#mode-direct');
    const saveButton = $('#save-token');
    const isWorker = Store.mode === 'worker';
    workerBlock.hidden = !isWorker;
    directBlock.hidden = isWorker;
    saveButton.hidden = isWorker;
    $('#mode-intro').textContent = isWorker
        ? 'Mode Worker : les écritures passent par le Worker.'
        : 'Mode direct : les écritures passent par api.github.com depuis ce navigateur.';
    $('#token-input').value = Store.token;
    $('#mode-dialog').showModal();
}

$('#save-token').addEventListener('click', async () => {
    const value = $('#token-input').value.trim();
    if (!value) { alert('Jeton vide.'); return; }
    Store.setToken(value);
    $('#mode-dialog').close();
    location.reload();
});
$('#clear-token').addEventListener('click', () => {
    Store.setToken('');
    alert('Jeton effacé de ce navigateur.');
    location.reload();
});

$('#add-semester-btn').addEventListener('click', () => {
    if (!state.data) return;
    const used = state.data.semestres.map(semester => semester.numero);
    const numero = Number(prompt('Numéro du nouveau semestre :', String(Math.max(0, ...used) + 1)));
    if (!numero || !Number.isInteger(numero)) return;
    if (used.includes(numero)) { alert('Ce semestre existe déjà.'); return; }
    state.data.semestres.push({ numero, ues: [] });
    state.data.semestres.sort((a, b) => a.numero - b.numero);
    markDirty();
    select({ kind: 'semester', semester: numero });
});

window.addEventListener('beforeunload', event => {
    if (state.dirty) { event.preventDefault(); event.returnValue = ''; }
});

// Signale une mise à jour distante sans écraser le travail en cours.
setInterval(async () => {
    if (!state.sha || document.visibilityState === 'hidden') return;
    try {
        const { sha } = await Store.load();
        if (sha !== state.sha && !state.dirty) {
            setState('dirty', 'Version plus récente sur GitHub — rechargez');
        }
    } catch { /* réseau indisponible : on réessaiera */ }
}, 120000);

boot();
