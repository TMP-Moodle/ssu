import copy, json, tempfile, unittest
from pathlib import Path
from ledger import Ledger, Observation
from review import publish_snapshot
from workflow import attach, digest, publish_pdf

CAT={'semestres':[{'numero':3,'ues':[{'numero':'2.5','cours':[{'id':'S3_UE2.5_COURS3','nom':'Traitements anti-rétroviraux','information':'Info initiale','ressources':{}}]}]}]}
ID='S3_UE2.5_COURS3'

class Site:
    def __init__(self): self.data=copy.deepcopy(CAT); self.delay=False; self.writes=0
    def read(self): return copy.deepcopy(self.data)
    def compare_and_write(self,expected,candidate):
        if expected!=self.data: raise ValueError('conflict')
        self.data=copy.deepcopy(candidate); self.writes+=1
        return self.public_read()
    def public_read(self): return copy.deepcopy(CAT if self.delay else self.data)

class Storage:
    def __init__(self): self.blobs={}; self.writes=0
    def url(self,key): return 'https://review.example.org/'+key
    def put_if_absent(self,key,name,data):
        assert name=='S3 UE 2.5 Traitements anti-rétroviraux.pdf'
        self.blobs.setdefault(key,data); self.writes+=1
    def public_pdf(self,url): return self.blobs[url.removeprefix('https://review.example.org/')]

class ReviewTest(unittest.TestCase):
    def test_pdf_replay_and_info_readback(self):
        with tempfile.TemporaryDirectory() as td, Ledger(Path(td)/'db') as l:
            now=100
            l.observe([Observation('42','v1','pdf','19. Traitement antiretroviraux')],complete=True,now=now)
            row=attach(l,l.get('42'),CAT,ID)
            p=Path(td)/'p.pdf'; p.write_bytes(b'PDF original'); row=l.record_artifact('42','v1',row['revision'],str(p),fingerprint=digest(p.read_bytes()))
            site=Site(); store=Storage(); texts={'messages':{}}
            snapshot=publish_snapshot(l,site.read(),texts,now=now,commit=site.compare_and_write)
            self.assertEqual(snapshot['status']['state'],'pending')
            self.assertEqual(snapshot['textes']['messages']['disponibilite_titre'],'TMP Moodle sera bientôt mis à jour.')
            self.assertEqual(snapshot['textes']['messages']['derniere_verification'],'Moodle SSU est en avance sur TMP Moodle')
            self.assertIn('Le PDF vient', str(site.read()))
            site.delay=True
            opts=dict(site=site,storage=store,transform=lambda b,n:b+n.encode(),validate=lambda d: json.dumps(d))
            with self.assertRaisesRegex(ValueError,'not visible'):
                publish_pdf(l,row,**opts)
            self.assertEqual(l.get('42')['state'],'prepared')
            site.delay=False
            row=publish_pdf(l,l.get('42'),**opts)
            self.assertEqual(row['state'],'verified'); self.assertEqual(store.writes,1)
            self.assertIn('anti-r%C3%A9troviraux.pdf',row['link'])
            snapshot=publish_snapshot(l,site.read(),texts,now=now,commit=site.compare_and_write)
            self.assertEqual(snapshot['status']['state'],'up_to_date')
            snapshot=publish_snapshot(l,site.read(),texts,now=now+86400)
            self.assertEqual(snapshot['status']['state'],'up_to_date')
            self.assertEqual(snapshot['textes']['messages']['disponibilite_titre'],'TMP Moodle est à jour avec Moodle SSU')
            self.assertEqual(snapshot['textes']['messages']['derniere_verification'],'Dernière vérification le {date} à {heure}.')
            self.assertEqual(snapshot['verification'],{'date':'01/01/1970','heure':'1h01'})
            self.assertIn('Info initiale',str(site.read())); self.assertNotIn('Le PDF vient',str(site.read()))

    def test_invalid_target_keeps_pending(self):
        with tempfile.TemporaryDirectory() as td, Ledger(Path(td)/'db') as l:
            l.observe([Observation('42','v1','pdf','titre')],complete=True)
            with self.assertRaises(ValueError): attach(l,l.get('42'),CAT,'outside')
            self.assertEqual(len(l.due()),1)
