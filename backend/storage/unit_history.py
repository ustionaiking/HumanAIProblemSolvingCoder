"""Relational index of immutable boundaries and append-only decisions."""
import json
from backend.storage.db import canonical, new_id, now, rows

DDL = (
    """CREATE TABLE IF NOT EXISTS interaction_units(
       unit_id TEXT PRIMARY KEY NOT NULL, set_id TEXT NOT NULL REFERENCES interaction_sets,
       ordinal INTEGER NOT NULL CHECK(ordinal>0), logical_id TEXT NOT NULL,
       start_ms INTEGER NOT NULL, end_ms INTEGER NOT NULL CHECK(end_ms>start_ms),
       UNIQUE(set_id,ordinal))""",
    """CREATE TABLE IF NOT EXISTS unit_evidence(
       unit_id TEXT NOT NULL REFERENCES interaction_units, position INTEGER NOT NULL,
       source_id TEXT NOT NULL, origin TEXT NOT NULL, original_ms INTEGER, clock TEXT,
       PRIMARY KEY(unit_id,position))""",
    """CREATE TABLE IF NOT EXISTS unit_lineage(
       unit_id TEXT NOT NULL REFERENCES interaction_units, previous_id TEXT NOT NULL REFERENCES interaction_units,
       relation TEXT NOT NULL CHECK(relation IN ('重编','待核')), PRIMARY KEY(unit_id,previous_id))""",
    """CREATE TABLE IF NOT EXISTS unit_judgments(
       judgment_id TEXT PRIMARY KEY NOT NULL, unit_id TEXT NOT NULL REFERENCES interaction_units,
       book_version TEXT, source TEXT NOT NULL, reviewer_id TEXT NOT NULL, batch_id TEXT NOT NULL,
       revision INTEGER NOT NULL, status TEXT NOT NULL, recorded_at TEXT NOT NULL, events_json TEXT NOT NULL, cause TEXT NOT NULL,
       UNIQUE(unit_id,source,batch_id,revision))""",
    """CREATE TABLE IF NOT EXISTS judgment_codes(
       judgment_id TEXT NOT NULL REFERENCES unit_judgments, event_no INTEGER NOT NULL,
       code_id TEXT NOT NULL, PRIMARY KEY(judgment_id,event_no,code_id))"""
)


def register(conn, key, data, fork):
    parent = rows(conn, """SELECT u.* FROM interaction_units u JOIN interaction_sets s USING(set_id)
        JOIN interaction_sets child ON s.session_id=child.session_id AND s.reviewer_id=child.reviewer_id
        WHERE u.set_id=? AND child.set_id=? ORDER BY ordinal""", (data.get("parent"), key))
    ids = {}
    cursor = 0
    for unit in data["units"]:
        # Untimed trial items use ordinal slots only inside this relational index.
        if data.get("self_supplied"):
            b = int(unit["id"])
            a = b - 1
        else:
            a, b = unit["start"], unit["end"]
        while cursor < len(parent) and parent[cursor]["end_ms"] <= a:
            cursor += 1
        previous = []
        for i in range(cursor, len(parent)):
            if parent[i]["start_ms"] >= b:
                break
            previous.append(parent[i])
        same = (fork and len(previous)==1 and (previous[0]["start_ms"],previous[0]["end_ms"])==(a,b))
        uid = ids[unit["id"]] = new_id("unit")
        logical = previous[0]["logical_id"] if same else uid
        conn.execute("INSERT INTO interaction_units VALUES(?,?,?,?,?,?)", (uid,key,int(unit["id"]),logical,a,b))
        conn.executemany("INSERT INTO unit_lineage VALUES(?,?,?)",
                         ((uid,p["unit_id"],"重编" if same else "待核") for p in previous))
        conn.executemany("INSERT INTO unit_evidence VALUES(?,?,?,?,?,?)",
                         ((uid,i,x["id"],x["source"],x.get("original_ms",x.get("t")),x.get("clock"))
                          for i,x in enumerate(unit["records"],1)))
    return ids


def append(conn, key, data, reviewer, revision, body=None, ids=None):
    if ids is None:
        ids = {str(i):uid for i,uid in conn.execute("SELECT ordinal,unit_id FROM interaction_units WHERE set_id=?",(key,))}
    action = body["action"] if body else "migration"

    def add(k, source, events, batch="", status="", at=None, cause=""):
        jid = new_id("judgment")
        conn.execute("INSERT INTO unit_judgments VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                     (jid,ids[k],data["book_version"],source,reviewer,batch,revision,status,
                      at or (now() if body else "旧版时间未知"),canonical(events),cause))
        conn.executemany("INSERT INTO judgment_codes VALUES(?,?,?)",
                         ((jid,i,code) for i,e in enumerate(events,1) for code in set(e["codes"])))

    if action in ("human","migration","trial_start"):
        for k in ([body["unit"]] if action=="human" else data["human"]):
            add(k,"人工",data["human"][k])
    if action in ("model_confirm","import","migration"):
        for run in (data["runs"][-1:] if body else data["runs"]):
            for k, events in run["answers"].items():
                add(k,"模型",events,run["id"],at=run["at"])
    if action in ("review","migration"):
        for run in data["runs"]:
            if body and body["run"] != run["id"]:
                continue
            for k in ([body["unit"]] if body else run["reviews"]):
                review = run["reviews"][k]
                add(k,"复核",review["events"],run["id"],review["status"],review["at"],review.get("cause",""))


def enrich(conn, data):
    key = data["set_id"]
    data["unit_keys"] = {str(row["ordinal"]):row for row in rows(conn,
        "SELECT * FROM interaction_units WHERE set_id=? ORDER BY ordinal",(key,))}
    if data.get("self_supplied"):
        for item in data["unit_keys"].values():
            item.pop("start_ms")
            item.pop("end_ms")
    data["lineage"] = rows(conn, """SELECT l.* FROM unit_lineage l JOIN interaction_units USING(unit_id)
                                  WHERE set_id=?""",(key,))
    data["history"] = rows(conn, """SELECT j.*,u.ordinal FROM unit_judgments j JOIN interaction_units u USING(unit_id)
                                  WHERE u.set_id=? ORDER BY j.revision,j.rowid""",(key,))
    for item in data["history"]:
        item["events"] = json.loads(item.pop("events_json"))


def migrate(conn):
    with conn:
        conn.execute("BEGIN IMMEDIATE")
        for sql in DDL:
            conn.execute(sql)
        for row in conn.execute("""SELECT * FROM interaction_sets s WHERE NOT EXISTS
              (SELECT 1 FROM interaction_units u WHERE u.set_id=s.set_id) ORDER BY s.rowid""").fetchall():
            data = json.loads(row["snapshot"])
            ids = register(conn,row["set_id"],data,data.get("relation","fork")=="fork")
            append(conn,row["set_id"],data,row["reviewer_id"],row["revision"],ids=ids)
        conn.execute("INSERT OR IGNORE INTO schema_migrations VALUES('w43-unit-history',?)",(now(),))
