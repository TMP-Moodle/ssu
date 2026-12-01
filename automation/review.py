"""Build a review snapshot from a private ledger. Never writes to production."""
import argparse
import copy
import json
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

from ledger import Ledger, Observation

LABELS = {'paused': ('⏸', 'Surveillance suspendue'), 'unavailable': ('⚠', 'Vérification indisponible'),
          'pending': ('⏳', 'TMP Moodle sera bientôt mis à jour.'),
          'up_to_date': ('✓', 'TMP Moodle est à jour avec Moodle SSU')}


def courses(data):
    seen=set()
    for semester in data['semestres']:
        if semester['numero']!=3:
            continue
        for ue in semester['ues']:
            if ue['numero']!='2.5':
                continue
            for c in ue['cours']:
                if c['id'] in seen:
                    raise ValueError('duplicate course ID')
                seen.add(c['id']); yield c


def publish_snapshot(ledger, dataset, textes, *, now=None, commit=None):
    """commit(expected, candidate) must conditionally write and return public readback."""
    status=ledger.status(now=now)
    candidate=copy.deepcopy(dataset); texts=copy.deepcopy(textes)
    plans=[]
    for c in courses(candidate):
        # A previous current link does not cover a new, distinct SSU version.
        missing={a['kind'] for a in status['pending'] if a['tmp_id']==c['id'] and a['kind'] in {'pdf','video'}}
        # The ledger only clears these after verification, not just because an old URL exists.
        plan=ledger.plan_info(c['id'], c.get('information'), missing_kinds=missing, now=now)
        if plan.action=='write':
            if plan.value is None:
                c.pop('information',None)
            else:
                c['information']=plan.value
            plans.append((c['id'],plan))
    icon,label=LABELS[status['state']]
    detail='S3 / UE 2.5'
    verification=None
    if status['last_success_at'] is not None:
        t=datetime.fromtimestamp(status['last_success_at'], ZoneInfo('Europe/Paris'))
        verification={'date':t.strftime('%d/%m/%Y'),'heure':t.strftime('%-Hh%M')}
        detail+=(' · Dernier relevé reçu : ' if status['unverifiable'] else ' · Dernier contrôle réussi : ')+t.strftime('%d/%m/%Y à %Hh%M')
    if status['state']=='pending':
        detail='Moodle SSU est en avance sur TMP Moodle'
    elif status['state']=='up_to_date':
        detail='Dernière vérification le {date} à {heure}.'
    texts['messages'].update(disponibilite_icone=icon,disponibilite_titre=label,derniere_verification=detail)
    if commit is not None and candidate!=dataset:
        result=commit(dataset,candidate)
        if result!=candidate:
            raise RuntimeError('public snapshot did not match; no acknowledgement')
        for id,plan in plans:
            ledger.ack_info(id,plan.token,plan.value)
    return {'sources':candidate,'textes':texts,'verification':verification,'status':{'scope':status['scope'],
            'state':status['state'],'last_success_at':status['last_success_at']}}


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    for arg in ('db','sources','textes','output'):
        parser.add_argument('--'+arg,type=Path,required=True)
    parser.add_argument('--observation',type=Path,help='private JSON with complete, observations, optional error/paused')
    args=parser.parse_args()
    with Ledger(args.db) as ledger:
        if args.observation:
            source=json.loads(args.observation.read_text())
            ledger.set_paused(source.get('paused',False))
            if not source.get('paused',False):
                ledger.observe([Observation(**x) for x in source['observations']],complete=source['complete'],error=source.get('error'))
        result=publish_snapshot(ledger,json.loads(args.sources.read_text()),json.loads(args.textes.read_text()))
    args.output.write_text(json.dumps(result,ensure_ascii=False,indent=2))

if __name__=='__main__':
    main()
