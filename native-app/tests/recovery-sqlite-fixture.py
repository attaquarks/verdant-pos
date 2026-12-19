#!/usr/bin/env python3
"""PLAIN-TEXT SYNTHETIC TEST ONLY. This is NOT secure application storage."""
import json, sqlite3, sys
from pathlib import Path

if len(sys.argv) != 4:
    raise SystemExit('Expected fixture database, operation, and JSON arguments')
db_path, operation, raw = sys.argv[1:]
if not Path(db_path).is_absolute():
    raise SystemExit('Fixture database path must be absolute')
args = json.loads(raw)
with sqlite3.connect(db_path, timeout=10, isolation_level=None) as db:
    db.execute('PRAGMA journal_mode=DELETE')
    db.execute('PRAGMA synchronous=FULL')
    db.execute('CREATE TABLE IF NOT EXISTS markers(scope TEXT PRIMARY KEY, request_id TEXT NOT NULL, operation TEXT NOT NULL)')
    db.execute('BEGIN IMMEDIATE')
    if operation == 'read':
        row = db.execute('SELECT request_id,operation FROM markers WHERE scope=?', (args['scope'],)).fetchone()
        result = None if row is None else {'requestId':row[0], 'operation':row[1]}
    elif operation == 'reserve':
        cursor = db.execute('INSERT OR IGNORE INTO markers VALUES(?,?,?)', (args['scope'],args['marker']['requestId'],args['marker']['operation']))
        result = cursor.rowcount == 1
    elif operation == 'release':
        cursor = db.execute('DELETE FROM markers WHERE scope=? AND request_id=? AND operation=?', (args['scope'],args['marker']['requestId'],args['marker']['operation']))
        result = cursor.rowcount == 1
    else:
        raise SystemExit('Unknown fixture operation')
    db.execute('COMMIT')
    print(json.dumps(result))
