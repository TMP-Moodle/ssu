"""Read-only SSU inventory and review snapshot; requires the local Moodle helper.

Usage: PYTHONPATH=<profile>/scripts python automation/observe_ssu.py --db <private.sqlite>
No writes to the site, no public artifacts and no model calls from this command.
"""
import argparse
import concurrent.futures
import hashlib
import json
from datetime import datetime
from pathlib import Path
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo

from ledger import Ledger, Observation


def scan(helper, pdf, links, cookie):
    page=helper.recuperer(cookie)
    if 'login/index.php' in page[:4000] or 'Log in to the site' in page:
        raise ValueError('SSU session unavailable')
    files=pdf.inventory(page)
    found=list(links.urls(page))
    _,activities=helper.analyser(page)
    if len(files)!=sum(a['type']=='File' for a in activities) or len(found)!=sum(a['type']=='URL' for a in activities):
        raise ValueError('incomplete SSU resource inventory')

    def file(item):
        id,title=item
        try:
            body=pdf.download(id,cookie)
        except Exception:
            return Observation(id,'unconfirmed','other',title,accessible=False,confirmed=False)
        sha=hashlib.sha256(body).hexdigest()
        return Observation(id,sha,'pdf',title,proof=sha)

    def link(item):
        url,title=item
        id=urlsplit(url).query.removeprefix('id=')
        try:
            is_video=links.panopto(url,cookie)
        except Exception:
            return Observation(id,'unconfirmed','other',title,accessible=False,confirmed=False)
        # Observing a Panopto link on SSU confirms detection, not playback,
        # a Panopto revision, or publication on the mirror.
        return Observation(id,'ssu-link','video' if is_video else 'other',title,
                           proof='Lien vidéo Panopto détecté sur SSU' if is_video else None)

    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
        rows=list(pool.map(file,files.items()))+list(pool.map(link,found))
    return rows


def main():
    import moodle_ue25 as helper
    import publier_pdf_ue25 as pdf
    import annonce_video_ue25 as links
    ap=argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--db',type=Path,required=True)
    arg=ap.parse_args()
    if arg.db.name!='review.sqlite':
        raise ValueError('this command uses a review.sqlite DB only')
    with Ledger(arg.db) as ledger:
        paused=helper.PAUSE_DEBUT<=datetime.now(ZoneInfo('Europe/Paris'))<helper.PAUSE_FIN
        ledger.set_paused(paused)
        if not paused:
            try:
                rows=scan(helper,pdf,links,helper.lire_cookie())
                ledger.observe(rows,complete=True)
            except Exception as e:
                ledger.observe(complete=False,error=type(e).__name__)
                raise
        state=ledger.status()
        print(json.dumps({'state':state['state'],'tracked':len(ledger.resources()),'pending':len(state['pending']),
                          'unverifiable':len(state['unverifiable'])}))

if __name__=='__main__':
    main()
