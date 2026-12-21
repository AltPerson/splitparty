"""Read-only query-shape comparison over two disposable, populated SQLite rooms."""
import json
import sqlite3
import time
from pathlib import Path

now = int(time.time())
db = sqlite3.connect(':memory:', cached_statements=0)
db.execute('PRAGMA foreign_keys=ON')
db.create_function('unixepoch', 0, lambda: now)
for migration in sorted((Path(__file__).resolve().parents[2] / 'migrations').glob('*.sql')):
    if migration.name == '0021_drop_full_expense_creation_index.sql':
        continue
    db.executescript(migration.read_text(encoding='utf8'))

for room in ('dense', 'sparse'):
    guest = room + '-guest'
    db.execute('INSERT INTO guests(id,created_at) VALUES (?,?)', (guest, now))
    db.execute('INSERT INTO rooms(id,organizer_guest_id,name,created_at) VALUES (?,?,?,?)', (room, guest, room, now))
    profiles = [f'{room}-{n:02}' for n in range(15)]
    for n, profile in enumerate(profiles):
        db.execute('''INSERT INTO participants(id,room_id,guest_id,display_name,normalized_name,created_at,claimed_at)
            VALUES (?,?,?,?,?,?,?)''', (profile, room, guest if n == 0 else None, profile, profile, now, now if n == 0 else None))
    for n in range(50):
        consumers = profiles if room == 'dense' else [profiles[1] if n % 10 == 0 else profiles[2]]
        db.execute("""INSERT INTO expenses(id,room_id,description,amount,payer_id,consumer_ids,creator_id,last_actor_id,
            created_at,updated_at,revision,allocation_policy) VALUES (?,?,?,?,?,?,?,?,?,?,1,'payer_remainder_v1')""",
            (f'{room}-expense-{n:03}', room, 'Expense', 1500, profiles[0], json.dumps(consumers), profiles[0], profiles[0], now, now))

def probe(sql, values):
    plan = [row[-1] for row in db.execute('EXPLAIN QUERY PLAN ' + sql, values)]
    steps = 0

    def count():
        nonlocal steps
        steps += 1
        return 0

    db.set_progress_handler(count, 1)
    try:
        rows = db.execute(sql, values).fetchall()
    finally:
        db.set_progress_handler(None, 0)
    return rows, {'rowsReturned': len(rows), 'sqliteVmSteps': steps, 'plan': plan}

result = {'sqlite': sqlite3.sqlite_version, 'rooms': {}}
for room in ('dense', 'sparse'):
    profile = room + '-01'
    statements = {
        'indexed': ('''SELECT e.id FROM expense_participant_refs x
            JOIN expenses e ON e.room_id=x.room_id AND e.id=x.expense_id
            WHERE x.room_id=? AND x.participant_id=? ORDER BY e.id''', (room, profile)),
        'jsonScan': ('''SELECT e.id FROM expenses e WHERE e.room_id=? AND
            (e.payer_id=? OR EXISTS (SELECT 1 FROM json_each(e.consumer_ids) WHERE value=?)) ORDER BY e.id''',
                     (room, profile, profile)),
    }
    found = {name: probe(sql, values) for name, (sql, values) in statements.items()}
    expected = range(50) if room == 'dense' else range(0, 50, 10)
    assert found['indexed'][0] == found['jsonScan'][0] == [(f'{room}-expense-{i:03}',) for i in expected]
    result['rooms'][room] = {
        name: value for name, (_, value) in found.items()
    }
    result['rooms'][room]['referenceRows'] = db.execute(
        'SELECT count(*) FROM expense_participant_refs WHERE room_id=?', (room,)
    ).fetchone()[0]

sql = 'SELECT id FROM expenses WHERE room_id=? AND deleted_at IS NULL ORDER BY created_at DESC,id DESC'
before, result['creationIndexCurrent'] = probe(sql, ('dense',))
db.execute('DROP INDEX expenses_by_room_and_creation')
after, result['creationIndexWithoutFull'] = probe(sql, ('dense',))
assert before == after and len(before) == 50
print(json.dumps(result, indent=2))
