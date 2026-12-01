"""Deterministic publication behind explicitly injected, environment-scoped adapters."""
import copy
import hashlib
from pathlib import Path
from urllib.parse import quote, urlsplit
from review import courses


def digest(body):
    return hashlib.sha256(body).hexdigest()


def checkpoint(row):
    return row['ssu_id'], row['version'], row['revision']


def attach(ledger, row, dataset, answer):
    """The model returns an ID or uncertainty, never names, URLs, or shell snippets."""
    if answer is None:
        return ledger.transition(*checkpoint(row),'needs_review',reason='Rapprochement sémantique incertain')
    target=next((c for c in courses(dataset) if c['id']==answer),None)
    if target is None:
        raise ValueError('invalid model suggestion')
    return ledger.set_mapping(*checkpoint(row),target['id'],target['nom'],reason='Rapprochement sémantique IA')


def publish_pdf(ledger, row, *, site, storage, transform, validate):
    """site has read/compare_and_write/public_read; storage has put_if_absent/public_pdf.

    Callers must supply adapters scoped to the same environment. No network
    defaults or production fallbacks. If a timeout occurs after PUT, replay
    verifies the exact desired link instead of overwriting or duplicating it.
    """
    if row['kind']!='pdf' or row['state'] not in {'attached','prepared'} or row['mapping_needs_review']:
        raise ValueError('PDF not ready for publication')
    origin=site.read(); dataset=copy.deepcopy(origin)
    target=next((c for c in courses(dataset) if c['id']==row['tmp_id']),None)
    if not target or target['nom']!=row['tmp_title']:
        return ledger.invalidate_mapping(*checkpoint(row),reason='Fiche TMP modifiée')
    original=Path(row['artifact']).read_bytes()
    if digest(original)!=row['artifact_fingerprint']:
        raise ValueError('private PDF checksum mismatch')
    title=target['nom'].strip().replace('/',' – ').replace('\\',' – ')
    name=f'S3 UE 2.5 {title}.pdf'
    data=transform(original,name)
    sha=digest(data)
    key=f'{row["ssu_id"]}/{sha}/{quote(name,safe="")}'
    url=storage.url(key)
    parsed=urlsplit(url)
    if parsed.scheme!='https' or parsed.query or parsed.fragment or parsed.username:
        raise ValueError('unexpected public PDF URL')
    res=target.setdefault('ressources',{})
    current=(res.get('pdf') or {}).get('url')
    if current and current!=url:
        return ledger.transition(*checkpoint(row),'action_required',reason='PDF différent déjà présent : remplacement à valider')
    if row['state']=='attached':
        row=ledger.transition(*checkpoint(row),'prepared')
    if not current:
        res['pdf']={'url':url}
        validate(dataset)
        storage.put_if_absent(key,name,data)
    if digest(storage.public_pdf(url))!=sha:
        raise ValueError('public PDF differs from the prepared copy')
    if not current:
        site.compare_and_write(origin,dataset)
    live=site.public_read()
    c=next((c for c in courses(live) if c['id']==target['id']),None)
    if not c or (c.get('ressources',{}).get('pdf') or {}).get('url')!=url:
        raise ValueError('link not visible in public course yet')
    return ledger.transition(*checkpoint(row),'verified',link=url,fingerprint=sha,proof='PDF public et fiche TMP relus')
