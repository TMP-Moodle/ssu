import tempfile
import unittest
from pathlib import Path


class LedgerTest(unittest.TestCase):
    def setUp(self):
        import ledger

        self.ledger_type = ledger.Ledger
        self.Observation = ledger.Observation
        tmp = tempfile.TemporaryDirectory(dir=Path(__file__).parent)
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / 'ledger.sqlite3'
        self.db = self.ledger_type(self.path)
        self.addCleanup(self.db.close)

    def item(self, version='sha256:v1', title='Traitement antirétroviraux', **kwargs):
        return self.Observation('61825', version, 'video', title, **kwargs)

    def test_complete_repeated_observation_is_durable_without_acknowledgement(self):
        seen = self.db.observe([self.item()], complete=True, now=10)
        self.assertEqual(seen, [('61825', 'new')])
        start = self.db.get('61825')
        self.assertEqual(start['state'], 'detected')
        self.assertEqual(self.db.observe([self.item()], complete=True, now=20), [])
        with self.ledger_type(self.path) as reopened:
            row = reopened.get('61825')
        self.assertEqual(row['last_seen_at'], 20)
        self.assertEqual(row['revision'], start['revision'])
        self.assertEqual(row['state'], 'detected')

    def test_partial_snapshot_does_not_withdraw_or_add(self):
        self.db.observe([self.item()], complete=True, now=10)
        self.db.observe([self.Observation('99', 'v', 'pdf', 'Other')], complete=False,
                        error='expired session', now=20)
        self.assertTrue(self.db.get('61825')['present'])
        self.assertIsNone(self.db.get('99'))
        self.assertEqual(self.db.health()['last_success_at'], 10)
        self.assertEqual(self.db.health()['last_error'], 'expired session')

    def test_rename_version_withdrawal_and_reappearance_are_distinct(self):
        self.db.observe([self.item()], complete=True, now=10)
        self.assertEqual(self.db.observe([self.item(title='Traitements')], complete=True, now=11),
                         [('61825', 'renamed')])
        self.assertEqual(self.db.observe([self.item('v2', 'Traitements')], complete=True, now=12),
                         [('61825', 'new_version')])
        self.assertFalse(self.db.get('61825', 'sha256:v1')['current'])
        self.assertEqual(self.db.observe([], complete=True, now=13), [('61825', 'withdrawn')])
        self.assertEqual(self.db.get('61825')['last_seen_at'], 12)
        self.assertEqual(self.db.observe([self.item('v2', 'Traitements')], complete=True, now=14),
                         [('61825', 'reappeared')])

    def test_stale_snapshot_is_rejected(self):
        self.db.observe([self.item()], complete=True, now=10)
        with self.assertRaises(ValueError):
            self.db.observe([], complete=True, now=9)
        self.assertTrue(self.db.get('61825')['present'])

    def test_duplicate_ids_reject_snapshot_atomically(self):
        with self.assertRaises(ValueError):
            self.db.observe([self.item(), self.item('v2')], complete=True, now=10)
        self.assertIsNone(self.db.get('61825'))
        self.assertIsNone(self.db.health()['last_success_at'])

    def transition(self, ssu_id, state, **kwargs):
        item = self.db.get(ssu_id)
        return self.db.transition(ssu_id, item['version'], item['revision'], state, **kwargs)

    def map(self, ssu_id='61825', tmp_id='S3_UE2.5_COURS3', **kwargs):
        item = self.db.get(ssu_id)
        return self.db.set_mapping(ssu_id, item['version'], item['revision'], tmp_id,
                                   'Traitements anti-rétroviraux', reason='même sujet', **kwargs)

    def test_accept_mapping_and_reuse_it_for_a_new_version(self):
        self.db.observe([self.item()], complete=True, now=10)
        self.transition('61825', 'awaiting_match')
        result = self.map()
        self.assertEqual(result['state'], 'attached')
        self.assertEqual(result['tmp_id'], 'S3_UE2.5_COURS3')
        self.assertEqual(result['mapping_reason'], 'même sujet')
        self.db.observe([self.item('v2')], complete=True, now=20)
        fresh = self.db.get('61825')
        self.assertEqual(fresh['tmp_id'], result['tmp_id'])
        self.assertFalse(fresh['mapping_needs_review'])
        self.assertEqual(self.transition('61825', 'attached')['state'], 'attached')

    def test_competing_same_kind_mapping_is_rejected(self):
        self.db.observe([self.item(), self.Observation('42', 'v', 'video', 'Other')],
                        complete=True, now=10)
        self.map()
        with self.assertRaises(ValueError):
            self.map('42')
        self.assertIsNone(self.db.get('42')['tmp_id'])

    def test_rename_flags_mapping_without_losing_it(self):
        self.db.observe([self.item()], complete=True, now=10)
        self.map()
        self.db.observe([self.item(title='Autre titre')], complete=True, now=20)
        self.assertTrue(self.db.get('61825')['mapping_needs_review'])
        self.assertFalse(self.map()['mapping_needs_review'])

    def test_stale_worker_cannot_acknowledge_after_version_change(self):
        self.db.observe([self.item()], complete=True, now=10)
        old = self.map()
        self.db.observe([self.item('v2')], complete=True, now=20)
        with self.assertRaises(ValueError):
            self.db.transition('61825', old['version'], old['revision'], 'prepared')
        self.assertEqual(self.db.get('61825', old['version'])['state'], 'attached')

    def test_verification_requires_explicit_public_readback(self):
        self.db.observe([self.item()], complete=True, now=10)
        self.map()
        self.transition('61825', 'prepared', artifact='/private/checked.mp4')
        with self.assertRaises(ValueError):
            self.transition('61825', 'verified', link='https://vimeo.com/123', now=30)
        result = self.transition('61825', 'verified', link='https://vimeo.com/123',
                                 proof='public TMP field and playback verified', now=31)
        self.assertEqual(result['verified_at'], 31)
        self.assertEqual(result['published_tmp_id'], result['tmp_id'])
        self.assertEqual(result['artifact'], '/private/checked.mp4')

    def test_remapping_does_not_transfer_old_publication_evidence(self):
        self.db.observe([self.item()], complete=True, now=10)
        self.map()
        self.transition('61825', 'prepared')
        self.transition('61825', 'verified', link='https://vimeo.com/123', proof='read back')
        change = self.map(tmp_id='S3_UE2.5_COURS4')
        self.assertEqual(change['state'], 'attached')
        self.assertEqual(change['published_tmp_id'], 'S3_UE2.5_COURS3')

    def test_pdf_publication_requires_sha256(self):
        self.db.observe([self.Observation('42', 'pdf-v1', 'pdf', 'Cours')], complete=True, now=10)
        self.map('42')
        self.transition('42', 'prepared')
        with self.assertRaises(ValueError):
            self.transition('42', 'verified', link='https://test.example/file.pdf', proof='read back')
        row = self.transition('42', 'verified', link='https://test.example/file.pdf',
                              proof='read back', fingerprint='a' * 64)
        self.assertEqual(row['fingerprint'], 'a' * 64)

    def test_retry_survives_restart_and_unchanged_source(self):
        self.db.observe([self.item()], complete=True, now=10)
        row = self.transition('61825', 'awaiting_match')
        first = self.db.record_failure('61825', row['version'], row['revision'], 'model quota',
                                       now=20, base_delay=5, max_delay=12)
        self.assertEqual(first['state'], 'awaiting_match')
        self.assertEqual(first['next_retry_at'], 25)
        self.db.observe([self.item()], complete=True, now=22)
        with self.ledger_type(self.path) as reopened:
            self.assertEqual(reopened.due(now=24), [])
            due = reopened.due(now=25)[0]
            self.assertEqual(due['retry_count'], 1)
            second = reopened.record_failure('61825', due['version'], due['revision'], 'model quota',
                                              now=25, base_delay=5, max_delay=12)
            self.assertEqual(second['next_retry_at'], 35)
            third = reopened.record_failure('61825', due['version'], second['revision'], 'model quota',
                                             now=35, base_delay=5, max_delay=12)
            self.assertEqual(third['next_retry_at'], 47)
        mapped = self.map()
        self.assertIsNone(mapped['next_retry_at'])
        self.assertEqual(mapped['failure_count'], 3)

    def test_one_acknowledged_alert_per_open_incident(self):
        first = self.db.report_incident('access', 'SSU access lost', now=1)
        self.assertTrue(self.db.mark_alerted(first, now=2))
        self.assertEqual(self.db.report_incident('access', 'SSU access still lost', now=3), first)
        self.assertEqual(self.db.pending_alerts(), [])
        self.assertTrue(self.db.resolve_incident(first, now=4))
        second = self.db.report_incident('access', 'SSU access lost again', now=5)
        self.assertNotEqual(second, first)
        self.assertEqual([x['incident_id'] for x in self.db.pending_alerts()], [second])

    def test_status_pause_failure_freshness_and_pending_priority(self):
        self.assertEqual(self.db.status(now=10)['state'], 'unavailable')
        self.db.observe([self.item()], complete=True, now=11)
        self.assertEqual(self.db.status(now=12)['state'], 'pending')
        self.db.observe(complete=False, now=13)
        self.assertEqual(self.db.status(now=14)['state'], 'unavailable')
        self.db.set_paused(True, reason='pause du profil')
        paused = self.db.status(now=14)
        self.assertEqual(paused['state'], 'paused')
        self.assertEqual(paused['last_success_at'], 11)
        self.assertEqual(self.db.due(now=14), [])
        self.db.set_paused(False)
        self.db.observe([self.item()], complete=True, now=15)
        self.assertEqual(self.db.status(now=26, max_age=10)['state'], 'stale')

    def test_status_requires_current_publication_or_verified_official_cover(self):
        self.db.observe([self.item(usable=False)], complete=True, now=10)
        self.map()
        self.assertEqual(self.db.status(now=11)['state'], 'pending')
        self.transition('61825', 'official_replacement', reason='annonce SSU confirmée',
                        link='https://vimeo.com/1', proof='same recording; public read-back', now=12)
        self.assertEqual(self.db.status(now=13)['state'], 'up_to_date')
        self.db.observe([self.item('v2')], complete=True, now=14)
        self.assertEqual(self.db.status(now=15)['state'], 'pending')
        self.db.observe([self.item('v2', accessible=False)], complete=True, now=16)
        self.assertEqual(self.db.status(now=17)['state'], 'unavailable')

    def test_private_artifact_can_be_recorded_before_matching(self):
        self.db.observe([self.Observation('42', 'v', 'pdf', 'Cours')], complete=True, now=10)
        row = self.db.get('42')
        saved = self.db.record_artifact('42', row['version'], row['revision'], '/private/cours.pdf',
                                        fingerprint='b' * 64)
        self.assertEqual(saved['state'], 'detected')
        self.assertEqual(saved['artifact_fingerprint'], 'b' * 64)
        self.assertEqual(self.map('42')['artifact'], '/private/cours.pdf')

    def setup_info(self, *, usable=None):
        self.db.observe([self.item(usable=usable), self.Observation('42', 'v', 'pdf', 'Cours')],
                        complete=True, now=10)
        self.map()
        return self.map('42')['tmp_id']

    def test_info_overlays_only_missing_types_then_restores_original(self):
        target = self.setup_info()
        both = self.db.plan_info(target, 'Info originale', missing_kinds={'pdf', 'video'}, now=11)
        self.assertEqual(both.action, 'write')
        self.assertNotIn('Info originale', both.value)
        self.assertIn('PDF et la vidéo', both.value)
        self.assertTrue(self.db.ack_info(target, both.token, both.value))
        self.transition('42', 'prepared')
        self.transition('42', 'verified', link='https://test.example/file.pdf', proof='read back',
                        fingerprint='a' * 64)
        one = self.db.plan_info(target, both.value, missing_kinds={'pdf', 'video'}, now=12)
        self.assertNotIn('PDF', one.value)
        self.assertTrue(self.db.ack_info(target, one.token, one.value))
        self.transition('61825', 'prepared')
        self.transition('61825', 'verified', link='https://vimeo.com/1', proof='read back')
        restore = self.db.plan_info(target, one.value, missing_kinds=set(), now=13)
        self.assertEqual((restore.action, restore.expected, restore.value),
                         ('write', one.value, 'Info originale'))
        self.assertTrue(self.db.ack_info(target, restore.token, restore.value))
        self.assertEqual(self.db.plan_info(target, restore.value, missing_kinds=set(), now=14).action, 'noop')

    def test_info_reconciles_unacknowledged_write_after_restart(self):
        target = self.setup_info()
        first = self.db.plan_info(target, None, missing_kinds={'video'}, now=11)
        with self.ledger_type(self.path) as reopened:
            still = reopened.plan_info(target, None, missing_kinds={'video'}, now=12)
            self.assertEqual(first, still)
            self.assertEqual(reopened.plan_info(target, first.value, missing_kinds={'video'}, now=13).action,
                             'noop')
            restore = reopened.plan_info(target, first.value, missing_kinds=set(), now=14)
            self.assertEqual((restore.action, restore.value), ('write', None))

    def test_info_preserves_manual_edit_during_unacknowledged_update(self):
        target = self.setup_info()
        first = self.db.plan_info(target, 'Original', missing_kinds={'pdf', 'video'}, now=11)
        self.assertTrue(self.db.ack_info(target, first.token, first.value))
        new = self.db.plan_info(target, first.value, missing_kinds={'video'}, now=12)
        self.assertFalse(self.db.ack_info(target, new.token, 'Retouche manuelle'))
        for when in (13, 14):
            plan = self.db.plan_info(target, 'Retouche manuelle', missing_kinds={'video'}, now=when)
            self.assertEqual(plan.action, 'conflict')

    def test_info_does_not_announce_unusable_video_or_absence_not_checked(self):
        target = self.setup_info(usable=False)
        self.assertEqual(self.db.plan_info(target, '', missing_kinds={'video'}, now=11).action, 'noop')
        self.assertEqual(self.db.plan_info(target, '', missing_kinds=set(), now=12).action, 'noop')
        self.db.observe(complete=False, now=13)
        self.assertEqual(self.db.plan_info(target, '', missing_kinds={'pdf'}, now=14).action, 'hold')

    def test_returning_verified_version_requires_readback_not_republication(self):
        self.db.observe([self.item()], complete=True, now=10)
        self.map()
        self.transition('61825', 'prepared', now=11)
        self.transition('61825', 'verified', link='https://vimeo.com/1', proof='read back', now=12)
        self.db.observe([], complete=True, now=13)
        self.db.observe([self.item()], complete=True, now=14)
        self.assertEqual(self.db.status(now=15)['state'], 'pending')
        self.assertTrue(self.db.due(now=15)[0]['verification_stale'])
        self.transition('61825', 'verified', link='https://vimeo.com/1', proof='checked again', now=15)
        self.assertEqual(self.db.status(now=16)['state'], 'up_to_date')

    def test_inactive_version_does_not_send_stale_retry_alert(self):
        self.db.observe([self.item()], complete=True, now=10)
        row = self.transition('61825', 'awaiting_match')
        failed = self.db.record_failure('61825', row['version'], row['revision'], 'model quota', now=20)
        self.assertEqual(len(self.db.pending_alerts()), 1)
        self.db.observe([self.item('v2')], complete=True, now=21)
        self.assertEqual(self.db.pending_alerts(), [])
        old = self.db.get('61825', failed['version'])
        self.assertEqual(old['last_exception'], 'model quota')

    def test_processing_history_keeps_prior_mapping_decisions(self):
        self.db.observe([self.item()], complete=True, now=10)
        self.map(now=11)
        self.transition('61825', 'prepared', now=12)
        self.transition('61825', 'verified', link='https://vimeo.com/1', proof='read back', now=13)
        self.map(tmp_id='S3_UE2.5_COURS4', now=14)
        events = self.db.history('61825')
        self.assertEqual([x['event'] for x in events], ['mapping', 'prepared', 'verified', 'mapping'])
        self.assertEqual(events[2]['link'], 'https://vimeo.com/1')
        self.assertEqual(events[2]['tmp_id'], 'S3_UE2.5_COURS3')

    def test_explicit_release_of_withdrawn_mapping_allows_new_owner(self):
        self.db.observe([self.item(), self.Observation('42', 'v', 'video', 'Other')],
                        complete=True, now=10)
        self.map()
        self.db.observe([self.Observation('42', 'v', 'video', 'Other')], complete=True, now=20)
        old = self.db.get('61825')
        with self.assertRaises(ValueError):
            self.map('42')
        self.db.release_withdrawn_mapping('61825', old['version'], old['revision'],
                                          reason='human approved the new SSU activity', now=21)
        self.assertEqual(self.map('42')['tmp_id'], 'S3_UE2.5_COURS3')
        self.assertEqual(self.db.history('61825')[-1]['event'], 'mapping_released')

    def test_existing_world_readable_database_is_refused(self):
        self.path.chmod(0o644)
        with self.assertRaises(PermissionError):
            self.ledger_type(self.path)

    def test_two_connections_cannot_acknowledge_the_same_revision(self):
        self.db.observe([self.item()], complete=True, now=10)
        row = self.map()
        with self.ledger_type(self.path) as peer:
            self.transition('61825', 'prepared')
            with self.assertRaises(ValueError):
                peer.transition('61825', row['version'], row['revision'], 'prepared')

    def test_signed_url_evidence_is_rejected(self):
        with self.assertRaises(ValueError):
            self.db.observe([self.item(proof='https://ssu.example/link?X-Amz-Signature=secret')],
                            complete=True, now=10)
        self.assertIsNone(self.db.get('61825'))


if __name__ == '__main__':
    unittest.main()
