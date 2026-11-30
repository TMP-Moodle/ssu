/* Relie les textes et la dernière vérification aux pages. */
'use strict';
window.SiteTexts = (() => {
    let texts;
    function get(path, values = {}) {
        const value = path.split('.').reduce((node, key) => node?.[key], texts);
        if (typeof value !== 'string') throw new Error(`Texte absent : ${path}`);
        return value.replace(/\{(\w+)\}/g, (placeholder, key) =>
            Object.hasOwn(values, key) ? String(values[key]) : placeholder);
    }
    // Le sablier emoji s'affiche mal selon les polices : on le dessine.
    const SABLIER = '<svg width="14" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor"' +
        ' stroke-width="2" stroke-linecap="round"><path d="M6 2h12M6 22h12"/>' +
        '<path d="M6 2c0 5.5 6 6.5 6 10s-6 4.5-6 10"/>' +
        '<path d="M18 2c0 5.5-6 6.5-6 10s6 4.5 6 10"/></svg>';

    function apply() {
        const note = document.querySelector('.availability-note');
        const icone = document.getElementById('availability-icon');
        if (note && icone && texts?.messages) {
            const attente = texts.messages.disponibilite_icone === '⏳';
            note.dataset.etat = attente ? 'attente' : 'jour';
            icone.innerHTML = attente ? SABLIER : '✓';
        }
        for (const [attribute, target] of [
            ['data-texte', null],
            ['data-texte-content', 'content'],
            ['data-texte-aria-label', 'aria-label'],
        ]) {
            document.querySelectorAll(`[${attribute}]`).forEach(node => {
                const value = get(node.getAttribute(attribute));
                if (target) node.setAttribute(target, value);
                else node.textContent = value;
            });
        }
    }
    const domReady = document.readyState === 'loading'
        ? new Promise(resolve => document.addEventListener('DOMContentLoaded', resolve, { once: true }))
        : Promise.resolve();
    const ready = Promise.all(['textes.json', 'derniere-verification.json'].map(async file => {
        const response = await fetch(globalThis.SiteAssets?.data(file) || file, { cache: 'no-store' });
        if (!response.ok) throw new Error(`${file} : HTTP ${response.status}`);
        return response.json();
    })).then(async ([loadedTexts, verification]) => {
        if (typeof verification.date !== 'string' || typeof verification.heure !== 'string') {
            throw new Error('derniere-verification.json : date et heure requises');
        }
        texts = loadedTexts;
        texts.messages.derniere_verification = get('messages.derniere_verification', verification);
        // Sablier = Moodle SSU en avance : le bandeau prend un ton d'attente.
        const note = document.querySelector('.availability-note');
        if (note) note.dataset.etat = texts.messages.disponibilite_icone === '⏳' ? 'attente' : 'jour';
        await domReady;
        apply();
    });
    ready.catch(error => {
        console.error('Chargement des textes :', error);
        domReady.then(() => {
            const status = document.getElementById('courses-status');
            status.hidden = false;
            status.setAttribute('role', 'alert');
            status.className = 'alert alert-danger';
            status.textContent = 'Impossible de charger les textes. Vérifiez textes.json et derniere-verification.json puis rechargez la page avec un serveur web.';
        });
    });
    return { get, ready, get loaded() { return Boolean(texts); } };
})();
