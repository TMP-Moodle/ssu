"""Private SQLite ledger for one surveillance scope (S3 / UE 2.5).

Use a separate DB file per environment and a Ledger per thread/process. Times
are UTC Unix seconds. No network calls. Supply only sanitized titles, stable
version keys, and non-secret evidence; never pass raw request/response data.

Ingest with observe(), take work from due(), and pass each row's
(ssu_id, version, revision) into mutations. Re-read on a stale-write error.
The caller still owns catalogue validation, external idempotency, and public
read-back. Never export private ledger/status dictionaries directly to students.
"""

from contextlib import contextmanager
from dataclasses import dataclass
import math
import os
import re
import sqlite3
import stat
import time
from urllib.parse import parse_qsl, urlsplit
from uuid import uuid4


KINDS = frozenset({'pdf', 'video', 'other'})
VERIFIED = frozenset({'verified', 'official_replacement'})
_MANUAL = frozenset({'needs_review', 'action_required'})
_TRANSITIONS = {
    'detected': {'awaiting_match', 'attached'},
    'awaiting_match': {'attached'},
    'attached': {'prepared', 'official_replacement'},
    'prepared': {'verified', 'official_replacement'},
    'verified': set(),
    'official_replacement': set(),
    'needs_review': {'awaiting_match', 'attached', 'prepared', 'official_replacement'},
    'action_required': {'awaiting_match', 'attached', 'prepared', 'official_replacement'},
}


@dataclass(frozen=True)
class Observation:
    ssu_id: str
    version: str
    kind: str
    title: str
    proof: str | None = None
    accessible: bool = True
    confirmed: bool = True
    usable: bool | None = None


@dataclass(frozen=True)
class InfoPlan:
    action: str   # noop, hold, conflict, or write (conditional)
    expected: str | None = None
    value: str | None = None
    token: str | None = None


_ANNOUNCEMENTS = {
    frozenset({'pdf'}): 'Le PDF vient d’être publié sur Moodle SSU et sera bientôt disponible ici.',
    frozenset({'video'}): 'La vidéo vient d’être publiée sur Moodle SSU et sera bientôt disponible ici.',
    frozenset({'pdf', 'video'}):
        'Le PDF et la vidéo viennent d’être publiés sur Moodle SSU et seront bientôt disponibles ici.',
}


_SCHEMA = (
    '''CREATE TABLE health (
        id INTEGER PRIMARY KEY CHECK(id = 1), last_attempt_at REAL,
        last_success_at REAL, last_error TEXT, paused INTEGER NOT NULL DEFAULT 0,
        pause_reason TEXT
    )''',
    'INSERT INTO health(id) VALUES (1)',
    '''CREATE TABLE activities (
        ssu_id TEXT PRIMARY KEY, version TEXT NOT NULL, kind TEXT NOT NULL,
        title TEXT NOT NULL, present INTEGER NOT NULL, first_seen_at REAL NOT NULL,
        last_seen_at REAL NOT NULL, withdrawn_at REAL, accessible INTEGER NOT NULL,
        confirmed INTEGER NOT NULL, usable INTEGER
    )''',
    '''CREATE TABLE versions (
        ssu_id TEXT NOT NULL REFERENCES activities(ssu_id), version TEXT NOT NULL,
        title TEXT NOT NULL, kind TEXT NOT NULL, proof TEXT, state TEXT NOT NULL,
        first_seen_at REAL NOT NULL, last_seen_at REAL NOT NULL,
        revision INTEGER NOT NULL DEFAULT 0, reason TEXT, artifact TEXT, artifact_fingerprint TEXT,
        link TEXT, fingerprint TEXT, verification_proof TEXT, verified_at REAL,
        published_tmp_id TEXT, verification_stale INTEGER NOT NULL DEFAULT 0,
        retry_count INTEGER NOT NULL DEFAULT 0,
        failure_count INTEGER NOT NULL DEFAULT 0, last_exception TEXT, next_retry_at REAL,
        retry_incident_id INTEGER REFERENCES incidents(incident_id),
        PRIMARY KEY(ssu_id, version)
    )''',
    '''CREATE TABLE mappings (
        ssu_id TEXT NOT NULL REFERENCES activities(ssu_id), kind TEXT NOT NULL,
        tmp_id TEXT NOT NULL, tmp_title TEXT NOT NULL, reason TEXT NOT NULL,
        source_title TEXT NOT NULL, decided_at REAL NOT NULL, review_reason TEXT,
        PRIMARY KEY(ssu_id, kind), UNIQUE(kind, tmp_id)
    )''',
    '''CREATE TABLE observation_events (
        seq INTEGER PRIMARY KEY, ssu_id TEXT NOT NULL, version TEXT NOT NULL,
        observed_at REAL NOT NULL, event TEXT NOT NULL, title TEXT NOT NULL
    )''',
    'CREATE INDEX observation_events_activity ON observation_events(ssu_id, seq)',
    '''CREATE TABLE processing_events (
        seq INTEGER PRIMARY KEY, ssu_id TEXT NOT NULL, version TEXT NOT NULL,
        recorded_at REAL NOT NULL, event TEXT NOT NULL, reason TEXT, tmp_id TEXT,
        tmp_title TEXT, link TEXT, fingerprint TEXT, proof TEXT,
        FOREIGN KEY(ssu_id, version) REFERENCES versions(ssu_id, version)
    )''',
    'CREATE INDEX processing_events_activity ON processing_events(ssu_id, version, seq)',
    '''CREATE TABLE incidents (
        incident_id INTEGER PRIMARY KEY, key TEXT NOT NULL, message TEXT NOT NULL,
        opened_at REAL NOT NULL, last_seen_at REAL NOT NULL, alerted_at REAL, resolved_at REAL
    )''',
    'CREATE UNIQUE INDEX one_open_incident ON incidents(key) WHERE resolved_at IS NULL',
    '''CREATE TABLE info_overlays (
        tmp_id TEXT PRIMARY KEY, original TEXT, applied TEXT,
        token TEXT, expected TEXT, target TEXT, conflict INTEGER NOT NULL DEFAULT 0
    )''',
)


def _time(value):
    value = time.time() if value is None else value
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise ValueError('expected finite Unix seconds')
    return value


_SECRET = re.compile(r'(?i)\b(?:authorization\s*:|bearer\s+|\bcookie\s*:|'
                     r'moodlesession=|(?:access[_-]?token|password|signature|api[_-]?key)\s*=)')
_URL = re.compile(r'https?://[^\s<>"\']+', re.IGNORECASE)


def _text(value, label, *, optional=False, limit=4000):
    if value is None and optional:
        return None
    if not isinstance(value, str) or not value.strip() or len(value) > limit or '\x00' in value:
        raise ValueError(f'invalid {label}')
    if _SECRET.search(value):
        raise ValueError(f'potential credential in {label}')
    for match in _URL.finditer(value):
        url = urlsplit(match.group())
        if (url.username is not None or url.password is not None or url.fragment or
                any(k != 'id' or not v.isascii() or not v.isdecimal()
                    for k, v in parse_qsl(url.query, keep_blank_values=True)) or
                (url.query and not parse_qsl(url.query, keep_blank_values=True))):
            raise ValueError(f'use only stable, non-secret URLs in {label}')
    return value


def _row(row):
    data = dict(row)
    for key in ('present', 'current', 'accessible', 'confirmed', 'usable', 'paused',
                'mapping_needs_review', 'verification_stale'):
        if key in data and data[key] is not None:
            data[key] = bool(data[key])
    return data


def _sha256(value):
    if not isinstance(value, str) or re.fullmatch(r'[0-9a-f]{64}', value) is None:
        raise ValueError('expected lowercase SHA-256 fingerprint')


def _covered(row):
    return (row['state'] in VERIFIED and row['tmp_id'] is not None
            and row['published_tmp_id'] == row['tmp_id'] and not row['mapping_needs_review']
            and not row['verification_stale']
            and not (row['state'] == 'verified' and row['usable'] is False))


def _info_value(value):
    if not isinstance(value, str) or value.strip():
        _text(value, 'Info text', optional=True, limit=65536)
    elif len(value) > 65536:
        raise ValueError('invalid Info text')


class Ledger:
    def __init__(self, path):
        path = os.fspath(path)
        if not path:
            raise ValueError('ledger path is required')
        if path not in (':memory:', b':memory:'):
            # Use a private parent directory; never let SQLite create a public DB.
            try:
                fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            except FileExistsError:
                mode = os.lstat(path).st_mode
                if not stat.S_ISREG(mode) or mode & 0o077:
                    raise PermissionError('ledger file must be regular and private (0600)') from None
            else:
                os.close(fd)
        self._db = sqlite3.connect(path, timeout=10, isolation_level=None)
        self._db.row_factory = sqlite3.Row
        try:
            self._db.execute('PRAGMA foreign_keys=ON')
            self._db.execute('PRAGMA synchronous=FULL')
            with self._transaction():
                version = self._db.execute('PRAGMA user_version').fetchone()[0]
                if version == 0:
                    for sql in _SCHEMA:
                        self._db.execute(sql)
                    self._db.execute('PRAGMA user_version=1')
                elif version != 1:
                    raise RuntimeError('unsupported ledger schema version')
        except BaseException:
            self.close()
            raise

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()

    def close(self):
        self._db.close()

    @contextmanager
    def _transaction(self, *, write=True):
        self._db.execute('BEGIN IMMEDIATE' if write else 'BEGIN')
        try:
            yield
            self._db.commit()
        except BaseException:
            self._db.rollback()
            raise

    def health(self):
        data = _row(self._db.execute('SELECT * FROM health').fetchone())
        data.pop('id')
        return data

    def get(self, ssu_id, version=None):
        """Current version by default; old versions remain inspectable."""
        row = self._db.execute(_RESOURCE_SQL + ''' WHERE a.ssu_id = ?
            AND v.version = COALESCE(?, a.version)''', (ssu_id, version)).fetchone()
        return _row(row) if row is not None else None

    def resources(self):
        """All current versions, including withdrawn activities."""
        return [_row(row) for row in self._db.execute(_RESOURCE_SQL +
                    ' WHERE v.version = a.version ORDER BY a.ssu_id')]

    def events(self, ssu_id):
        return [dict(row) for row in self._db.execute(
            'SELECT * FROM observation_events WHERE ssu_id=? ORDER BY seq', (ssu_id,))]

    def history(self, ssu_id, version=None):
        """Append-only checkpoint and mapping history, oldest audit entry first."""
        sql = 'SELECT * FROM processing_events WHERE ssu_id=?'
        args = (ssu_id,) if version is None else (ssu_id, version)
        if version is not None:
            sql += ' AND version=?'
        return [dict(row) for row in self._db.execute(sql + ' ORDER BY seq', args)]

    def set_paused(self, paused, *, reason=None):
        if type(paused) is not bool:
            raise ValueError('paused must be a bool')
        _text(reason, 'pause reason', optional=True)
        with self._transaction():
            self._db.execute('UPDATE health SET paused=?, pause_reason=?',
                             (paused, reason if paused else None))

    def status(self, *, now=None, max_age=1800):
        """Consistent read for the S3 / UE 2.5 banner and reports.

        Report confirmed non-PDF/video activities separately via resources().
        The status never describes the entire student site.
        """
        when, age_limit = _time(now), _time(max_age)
        if max_age is None or age_limit <= 0:
            raise ValueError('max_age must be positive seconds')
        with self._transaction(write=False):
            return self._status(self.resources(), when, age_limit)

    def _status(self, resources, when, age_limit):
        health = self.health()
        active = [r for r in resources if r['present'] and (r['kind'] != 'other' or not r['confirmed'])]
        unverifiable = [r for r in active if not r['accessible'] or not r['confirmed']]
        pending = [r for r in active if not _covered(r)]
        success = health['last_success_at']
        age = None if success is None else when - success
        if health['paused']:
            state = 'paused'
        elif age is None or age < 0 or health['last_error'] is not None or unverifiable:
            state = 'unavailable'
        elif age > age_limit:
            state = 'stale'
        elif pending:
            state = 'pending'
        else:
            state = 'up_to_date'
        return {**health, 'scope': 'S3 / UE 2.5', 'state': state,
                'pending': pending, 'unverifiable': unverifiable, 'age_seconds': age}

    def due(self, *, now=None):
        """List runnable work, independent of the latest source diff (not a lease)."""
        when = _time(now)
        with self._transaction(write=False):
            if self.health()['paused']:
                return []
            return [r for r in self.resources() if r['present'] and r['accessible']
                    and (r['kind'] != 'other' or not r['confirmed'])
                    and r['state'] not in _MANUAL and not _covered(r)
                    and (r['next_retry_at'] is None or r['next_retry_at'] <= when)]

    def plan_info(self, tmp_id, current_info, *, missing_kinds, now=None, max_age=1800):
        """Plan (do not execute) a conditional Info write from fresh public read-back.

        missing_kinds must come from the caller's independent TMP field check.
        If action='write', condition the external update on its read revision,
        compare expected, then acknowledge only a successful read-back. Serialize
        this workflow per target. None represents no Info in the caller's schema.
        """
        _text(tmp_id, 'TMP ID', limit=128)
        _info_value(current_info)
        kinds = frozenset(missing_kinds)
        if not kinds <= {'pdf', 'video'}:
            raise ValueError('missing_kinds must contain only pdf and/or video')
        when, age_limit = _time(now), _time(max_age)
        if max_age is None or age_limit <= 0:
            raise ValueError('max_age must be positive seconds')
        with self._transaction():
            health = self._status(self.resources(), when, age_limit)
            desired = _ANNOUNCEMENTS.get(frozenset(
                r['kind'] for r in health['pending']
                if r['kind'] in kinds and r['tmp_id'] == tmp_id and not r['mapping_needs_review']
                and r['accessible'] and r['confirmed'] and r['usable'] is not False))
            row = self._info_row(tmp_id)
            if row and row['conflict']:
                return InfoPlan('conflict')
            if row and row['token'] is not None and current_info == row['target']:
                # The remote write made it, but the caller died before ack.
                self._accept_info(row)
                row = self._info_row(tmp_id)
            if row:
                expected = row['expected'] if row['token'] is not None else row['applied']
                if current_info != expected:
                    self._db.execute('''UPDATE info_overlays SET conflict=1, token=NULL,
                        expected=NULL, target=NULL WHERE tmp_id=?''', (tmp_id,))
                    return InfoPlan('conflict')
            if health['state'] in {'paused', 'stale', 'unavailable'}:
                return InfoPlan('hold')
            if not row:
                if desired is None or current_info == desired:
                    return InfoPlan('noop')  # don't claim ownership of identical manual text
                self._db.execute('INSERT INTO info_overlays(tmp_id, original) VALUES (?,?)',
                                 (tmp_id, current_info))
                target = desired
            else:
                target = desired if desired is not None else row['original']
                if target == current_info:
                    if desired is None or row['applied'] is None:
                        self._db.execute('DELETE FROM info_overlays WHERE tmp_id=?', (tmp_id,))
                    else:
                        self._db.execute('''UPDATE info_overlays SET token=NULL, expected=NULL,
                            target=NULL WHERE tmp_id=?''', (tmp_id,))
                    return InfoPlan('noop')
                if row['token'] is not None and row['target'] == target:
                    return InfoPlan('write', current_info, target, row['token'])
            token = uuid4().hex
            self._db.execute('UPDATE info_overlays SET token=?, expected=?, target=? WHERE tmp_id=?',
                             (token, current_info, target, tmp_id))
            return InfoPlan('write', current_info, target, token)

    def _info_row(self, tmp_id):
        return self._db.execute('SELECT * FROM info_overlays WHERE tmp_id=?', (tmp_id,)).fetchone()

    def _accept_info(self, row):
        if row['target'] == row['original']:
            self._db.execute('DELETE FROM info_overlays WHERE tmp_id=?', (row['tmp_id'],))
        else:
            self._db.execute('''UPDATE info_overlays SET applied=target, token=NULL,
                expected=NULL, target=NULL WHERE tmp_id=?''', (row['tmp_id'],))

    def ack_info(self, tmp_id, token, observed_info):
        """Acknowledge this exact planned write after public read-back."""
        _info_value(observed_info)
        with self._transaction():
            row = self._info_row(tmp_id)
            if (not row or token is None or row['token'] != token or
                    observed_info != row['target']):
                return False
            self._accept_info(row)
            return True

    def observe(self, observations=(), *, complete, now=None, error=None):
        """Record one ordered poll. Only complete snapshots change inventory.

        Return (ssu_id, event) pairs. A re-observation does not acknowledge work,
        and restoring an old version does not erase its processing history.
        """
        when = _time(now)
        if type(complete) is not bool or (complete and error is not None):
            raise ValueError('complete poll cannot have an error')
        error = _text(error, 'poll error', optional=True)
        items = {}
        if complete:
            for item in observations:
                _text(item.ssu_id, 'SSU ID', limit=128)
                _text(item.version, 'version key', limit=512)
                _text(item.title, 'SSU title')
                _text(item.proof, 'version proof', optional=True)
                if (item.kind not in KINDS or type(item.accessible) is not bool or
                        type(item.confirmed) is not bool or
                        (item.usable is not None and type(item.usable) is not bool)):
                    raise ValueError('invalid observation type or availability')
                if item.ssu_id in items:
                    raise ValueError('duplicate activity in snapshot')
                items[item.ssu_id] = item
        events = []
        with self._transaction():
            last = self.health()['last_attempt_at']
            if last is not None and when <= last:
                raise ValueError('poll timestamp must be newer than last attempt')
            if not complete:
                self._db.execute('UPDATE health SET last_attempt_at=?, last_error=?',
                                 (when, error or 'incomplete observation'))
                return []
            prev = {row['ssu_id']: row for row in self.resources()}
            for key, item in sorted(items.items()):
                old = prev.get(key)
                change = self._observe_item(item, old, when)
                for event in change:
                    events.append((key, event))
                    self._event(key, item.version, when, event, item.title)
            for key in sorted(prev.keys() - items.keys()):
                old = prev[key]
                if old['present']:
                    self._db.execute('UPDATE activities SET present=0, withdrawn_at=? WHERE ssu_id=?',
                                     (when, key))
                    self._bump(key, old['version'])
                    self._clear_retry(old, when)
                    events.append((key, 'withdrawn'))
                    self._event(key, old['version'], when, 'withdrawn', old['title'])
            self._db.execute('UPDATE health SET last_attempt_at=?, last_success_at=?, last_error=NULL',
                             (when, when))
        return events

    def _event(self, ssu_id, version, when, event, title):
        self._db.execute('''INSERT INTO observation_events(ssu_id, version, observed_at, event, title)
                            VALUES (?,?,?,?,?)''', (ssu_id, version, when, event, title))

    def _audit(self, row, when, event, *, reason=None, link=None, fingerprint=None, proof=None):
        self._db.execute('''INSERT INTO processing_events(ssu_id, version, recorded_at, event,
            reason, tmp_id, tmp_title, link, fingerprint, proof) VALUES (?,?,?,?,?,?,?,?,?,?)''',
            (row['ssu_id'], row['version'], when, event, reason, row['tmp_id'], row['tmp_title'],
             link, fingerprint, proof))

    def _bump(self, ssu_id, version):
        self._db.execute('UPDATE versions SET revision=revision+1 WHERE ssu_id=? AND version=?',
                         (ssu_id, version))

    def _active(self, ssu_id, version, revision):
        row = self.get(ssu_id, version)
        if (row is None or not row['current'] or not row['present'] or
                type(revision) is not int or row['revision'] != revision):
            raise ValueError('stale or inactive work item; read the ledger again')
        return row

    def _updated(self, ssu_id, version):
        row = self.get(ssu_id, version)
        if row is None:
            raise RuntimeError('missing updated version')
        return row

    def report_incident(self, key, message, *, now=None):
        """Create or refresh an open episode; key identifies the action/incident."""
        _text(key, 'incident key')
        _text(message, 'incident message')
        when = _time(now)
        with self._transaction():
            return self._report_incident(key, message, when)

    def _report_incident(self, key, message, when):
        row = self._db.execute('''SELECT incident_id FROM incidents
            WHERE key=? AND resolved_at IS NULL''', (key,)).fetchone()
        if row:
            incident = row['incident_id']
            self._db.execute('''UPDATE incidents SET message=?, last_seen_at=MAX(last_seen_at, ?)
                WHERE incident_id=?''', (message, when, incident))
            return incident
        return self._db.execute('''INSERT INTO incidents(key, message, opened_at, last_seen_at)
            VALUES (?,?,?,?)''', (key, message, when, when)).lastrowid

    def pending_alerts(self):
        """Unacknowledged open episodes; use incident_id as delivery dedup key."""
        return [dict(row) for row in self._db.execute('''SELECT * FROM incidents
            WHERE resolved_at IS NULL AND alerted_at IS NULL ORDER BY incident_id''')]

    def mark_alerted(self, incident_id, *, now=None):
        """Acknowledge an alert only after delivery. Returns whether it changed."""
        with self._transaction():
            return bool(self._db.execute('''UPDATE incidents SET alerted_at=?
                WHERE incident_id=? AND resolved_at IS NULL AND alerted_at IS NULL''',
                (_time(now), incident_id)).rowcount)

    def resolve_incident(self, incident_id, *, now=None):
        with self._transaction():
            return self._resolve_incident(incident_id, _time(now))

    def _resolve_incident(self, incident_id, when):
        return bool(self._db.execute('''UPDATE incidents SET resolved_at=?
            WHERE incident_id=? AND resolved_at IS NULL''', (when, incident_id)).rowcount)

    def _clear_retry(self, row, when):
        if row['retry_incident_id'] is not None:
            self._resolve_incident(row['retry_incident_id'], when)
        self._db.execute('''UPDATE versions SET retry_count=0, next_retry_at=NULL,
            retry_incident_id=NULL WHERE ssu_id=? AND version=?''', (row['ssu_id'], row['version']))

    def record_failure(self, ssu_id, version, revision, error, *, code='retry', now=None,
                       base_delay=600, max_delay=21600):
        """Keep the last checkpoint, preserve the exception and schedule capped backoff."""
        _text(error, 'exception')
        _text(code, 'failure code', limit=128)
        when, base, cap = _time(now), _time(base_delay), _time(max_delay)
        if base_delay is None or max_delay is None or not 0 < base <= cap:
            raise ValueError('expected positive base_delay <= max_delay')
        with self._transaction():
            row = self._active(ssu_id, version, revision)
            if row['state'] in _MANUAL or _covered(row):
                raise ValueError('work is not runnable')
            key = repr(('retry', ssu_id, version, code))
            label = f"{row['kind']} — {row['title']}"
            if row['tmp_id'] is not None:
                label += f" ({row['tmp_id']})"
            incident = self._report_incident(key, f'{label} : {error}', when)
            previous = row['retry_incident_id']
            if previous is not None and previous != incident:
                self._resolve_incident(previous, when)
            n = row['retry_count'] if previous == incident else 0
            try:
                delay = min(cap, math.ldexp(base, n))
            except OverflowError:
                delay = cap
            self._db.execute('''UPDATE versions SET revision=revision+1, retry_count=?,
                failure_count=failure_count+1, last_exception=?, next_retry_at=?, retry_incident_id=?
                WHERE ssu_id=? AND version=?''', (n+1, error, _time(when+delay), incident, ssu_id, version))
            return self._updated(ssu_id, version)

    def record_artifact(self, ssu_id, version, revision, path, *, fingerprint):
        """Record already checked private bytes, even before mapping. Does not publish."""
        _text(path, 'private artifact path')
        if not os.path.isabs(path):
            raise ValueError('private artifact path must be absolute')
        _sha256(fingerprint)
        with self._transaction():
            self._active(ssu_id, version, revision)
            self._db.execute('''UPDATE versions SET artifact=?, artifact_fingerprint=?,
                revision=revision+1 WHERE ssu_id=? AND version=?''', (path, fingerprint, ssu_id, version))
            return self._updated(ssu_id, version)

    def set_mapping(self, ssu_id, version, revision, tmp_id, tmp_title, *, reason, now=None):
        """Accept a caller-validated catalogue match (one owner per TMP ID and kind)."""
        _text(tmp_id, 'TMP ID', limit=128)
        _text(tmp_title, 'TMP title')
        _text(reason, 'mapping reason')
        when = _time(now)
        with self._transaction():
            row = self._active(ssu_id, version, revision)
            if row['kind'] == 'other' or not row['confirmed']:
                raise ValueError('only confirmed PDF or video activities can be mapped')
            other = self._db.execute('SELECT ssu_id FROM mappings WHERE kind=? AND tmp_id=?',
                                     (row['kind'], tmp_id)).fetchone()
            if other and other['ssu_id'] != ssu_id:
                raise ValueError('TMP target already mapped to another activity of the same kind')
            self._db.execute('''INSERT INTO mappings(ssu_id, kind, tmp_id, tmp_title, reason,
                source_title, decided_at) VALUES (?,?,?,?,?,?,?)
                ON CONFLICT(ssu_id, kind) DO UPDATE SET tmp_id=excluded.tmp_id,
                tmp_title=excluded.tmp_title, reason=excluded.reason,
                source_title=excluded.source_title, decided_at=excluded.decided_at, review_reason=NULL''',
                (ssu_id, row['kind'], tmp_id, tmp_title, reason, row['title'], when))
            self._db.execute('''UPDATE versions SET revision=revision+1,
                state=CASE WHEN ? OR state IN ('detected','awaiting_match') THEN 'attached' ELSE state END
                WHERE ssu_id=? AND version=?''', (row['tmp_id'] != tmp_id, ssu_id, version))
            self._clear_retry(row, when)
            result = self._updated(ssu_id, version)
            self._audit(result, when, 'mapping', reason=reason)
            return result

    def invalidate_mapping(self, ssu_id, version, revision, *, reason, now=None):
        """Flag an obsolete catalogue decision without dropping its prior evidence."""
        _text(reason, 'mapping review reason')
        with self._transaction():
            row = self._active(ssu_id, version, revision)
            if row['tmp_id'] is None:
                raise ValueError('no mapping to invalidate')
            self._db.execute('UPDATE mappings SET review_reason=? WHERE ssu_id=? AND kind=?',
                             (reason, ssu_id, row['kind']))
            self._db.execute('''UPDATE versions SET revision=revision+1,
                verification_stale=(verified_at IS NOT NULL) WHERE ssu_id=? AND version=?''',
                (ssu_id, version))
            self._audit(row, _time(now), 'mapping_invalidated', reason=reason)
            return self._updated(ssu_id, version)

    def release_withdrawn_mapping(self, ssu_id, version, revision, *, reason, now=None):
        """Record an explicitly authorized release; never change public content."""
        _text(reason, 'mapping release reason')
        with self._transaction():
            row = self.get(ssu_id, version)
            if (row is None or not row['current'] or row['present'] or row['tmp_id'] is None
                    or type(revision) is not int or row['revision'] != revision):
                raise ValueError('requires the current revision of a withdrawn mapped activity')
            self._db.execute('DELETE FROM mappings WHERE ssu_id=? AND kind=?', (ssu_id, row['kind']))
            self._bump(ssu_id, version)
            self._audit(row, _time(now), 'mapping_released', reason=reason)
            return self._updated(ssu_id, version)

    def transition(self, ssu_id, version, revision, state, *, reason=None, artifact=None,
                   link=None, fingerprint=None, proof=None, now=None):
        """CAS a processing checkpoint. Terminal publication requires caller read-back proof.

        A failed external call must not use this API to advance the checkpoint.
        """
        when = _time(now)
        _text(reason, 'reason', optional=True)
        _text(artifact, 'artifact', optional=True)
        with self._transaction():
            row = self._active(ssu_id, version, revision)
            recheck = state in VERIFIED and state == row['state'] and row['verification_stale']
            if not recheck and state not in _MANUAL and state not in _TRANSITIONS[row['state']]:
                raise ValueError('invalid state transition')
            if (state in _MANUAL or state == 'official_replacement') and reason is None:
                raise ValueError('decision reason required')
            if state in VERIFIED or state in {'attached', 'prepared'}:
                if row['tmp_id'] is None or row['mapping_needs_review']:
                    raise ValueError('valid TMP mapping required')
            if state in VERIFIED:
                self._verify_fields(row, state, link, fingerprint, proof)
                self._db.execute('''UPDATE versions SET link=?, fingerprint=?, verification_proof=?,
                    verified_at=?, published_tmp_id=?, verification_stale=0 WHERE ssu_id=? AND version=?''',
                    (link, fingerprint, proof, when, row['tmp_id'], ssu_id, version))
            elif any(value is not None for value in (link, fingerprint, proof)):
                raise ValueError('verification fields require a verified transition')
            if artifact is not None and row['artifact_fingerprint'] is not None and artifact != row['artifact']:
                raise ValueError('use record_artifact to retain the correct fingerprint')
            self._db.execute('''UPDATE versions SET state=?, reason=?,
                artifact=COALESCE(?, artifact), revision=revision+1 WHERE ssu_id=? AND version=?''',
                (state, reason, artifact, ssu_id, version))
            self._clear_retry(row, when)
            self._audit(row, when, state, reason=reason, link=link, fingerprint=fingerprint, proof=proof)
            return self._updated(ssu_id, version)

    @staticmethod
    def _verify_fields(row, state, link, fingerprint, proof):
        _text(link, 'public link')
        _text(proof, 'public read-back proof')
        url = urlsplit(link)
        if (url.scheme not in {'http', 'https'} or not url.hostname or url.username is not None
                or any(c.isspace() for c in link) or url.fragment
                or (row['kind'] == 'pdf' and url.query)):
            raise ValueError('expected a stable, public resource URL')
        if not row['confirmed'] or (state == 'verified' and row['usable'] is False):
            raise ValueError('resource is unconfirmed or unusable')
        if fingerprint is not None or row['kind'] == 'pdf':
            _sha256(fingerprint)

    def _observe_item(self, item, old, when):
        key = item.ssu_id
        historical = self.get(key, item.version) if old else None
        if historical and historical['kind'] != item.kind:
            raise ValueError('type change requires a distinct version key')
        change = []
        if old is None:
            change.append('new')
        else:
            if not old['present']:
                change.append('reappeared')
            if old['version'] != item.version:
                change.append('version_returned' if historical else 'new_version')
                self._bump(key, old['version'])
                self._clear_retry(old, when)
            if old['title'] != item.title:
                change.append('renamed')
            if any(old[k] != getattr(item, k) for k in ('accessible', 'confirmed', 'usable')):
                change.append('availability_changed')
        self._db.execute('''INSERT INTO activities(ssu_id, version, kind, title, present,
            first_seen_at, last_seen_at, accessible, confirmed, usable) VALUES (?,?,?,?,1,?,?,?,?,?)
            ON CONFLICT(ssu_id) DO UPDATE SET version=excluded.version, kind=excluded.kind,
            title=excluded.title, present=1, last_seen_at=excluded.last_seen_at,
            withdrawn_at=NULL, accessible=excluded.accessible, confirmed=excluded.confirmed,
            usable=excluded.usable''',
            (key, item.version, item.kind, item.title, when, when, item.accessible,
             item.confirmed, item.usable))
        self._db.execute('''INSERT INTO versions(ssu_id, version, title, kind, proof, state,
            first_seen_at, last_seen_at) VALUES (?,?,?,?,?,'detected',?,?)
            ON CONFLICT(ssu_id, version) DO UPDATE SET title=excluded.title,
            proof=COALESCE(excluded.proof, versions.proof), last_seen_at=excluded.last_seen_at,
            revision=versions.revision+?''',
            (key, item.version, item.title, item.kind, item.proof, when, when, bool(change)))
        if historical and (any(e in change for e in ('reappeared', 'version_returned')) or
                           (old and any(old[k] is False and getattr(item, k) is True
                                        for k in ('accessible', 'confirmed', 'usable')))):
            self._db.execute('''UPDATE versions SET verification_stale=1
                WHERE ssu_id=? AND version=? AND verified_at IS NOT NULL''', (key, item.version))
        self._db.execute('''UPDATE mappings SET review_reason=COALESCE(review_reason, 'SSU title changed')
                            WHERE ssu_id=? AND kind=? AND source_title<>?''',
                         (key, item.kind, item.title))
        return change


_RESOURCE_SQL = '''SELECT v.*, a.present, a.accessible, a.confirmed, a.usable,
    a.withdrawn_at, (a.version = v.version) AS current,
    m.tmp_id, m.tmp_title, m.reason AS mapping_reason, m.decided_at AS mapped_at,
    m.review_reason AS mapping_review_reason, (m.review_reason IS NOT NULL) AS mapping_needs_review
    FROM versions v JOIN activities a ON a.ssu_id = v.ssu_id
    LEFT JOIN mappings m ON m.ssu_id = v.ssu_id AND m.kind = v.kind'''
