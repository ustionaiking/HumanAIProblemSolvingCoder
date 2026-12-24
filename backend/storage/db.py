"""SQLite schema-v12 connection and workspace paths.

Every business record lives in the new normalized database.  The old JSON store is
only read by legacy_import.py; it is never used by the unified application.
"""
from __future__ import annotations

import hashlib
import json
import os
import sqlite3
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator

from backend.errors import ApiError

PROJECT_ROOT = Path(__file__).resolve().parents[2]
DATA_DIR = Path(os.environ.get("XINGJI_DATA", str(PROJECT_ROOT / "data"))).expanduser().resolve()
DB_PATH = DATA_DIR / "xingji-v12.sqlite3"
SCHEMA_PATH = Path(__file__).resolve().with_name("schema.sql")
SCHEMA_VERSION = 12


def _build_id() -> str:
    # Same code must identify itself identically from the launcher and the API.
    root = PROJECT_ROOT / "backend"
    checksum = hashlib.sha256()
    for path in [SCHEMA_PATH, *sorted(root.rglob("*.py"))]:
        checksum.update(path.relative_to(root).as_posix().encode() + b"\0")
        checksum.update(hashlib.sha256(path.read_bytes()).digest())
    return f"local-{SCHEMA_VERSION}-{checksum.hexdigest()[:16]}"


BUILD_ID = _build_id()


def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def new_id(prefix: str) -> str:
    return f"{prefix}_{uuid.uuid4().hex[:20]}"


def canonical(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def digest(value: Any) -> str:
    raw = value if isinstance(value, bytes) else canonical(value).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def connect(*, readonly: bool = False) -> sqlite3.Connection:
    DATA_DIR.mkdir(parents=True, exist_ok=True, mode=0o700)
    if readonly and not DB_PATH.is_file():
        raise ApiError(503, "数据库尚未初始化", "DB_MISSING")
    uri = f"file:{DB_PATH}?mode=ro" if readonly else str(DB_PATH)
    conn = sqlite3.connect(uri, uri=readonly, timeout=5, isolation_level=None)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys=ON")
    conn.execute("PRAGMA busy_timeout=5000")
    if not readonly:
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA synchronous=FULL")
    version = int(conn.execute("PRAGMA user_version").fetchone()[0])
    if version > SCHEMA_VERSION:
        conn.close()
        raise ApiError(503, f"数据库版本 {version} 高于当前程序支持的 {SCHEMA_VERSION}，已按只读保护停止写入", "SCHEMA_TOO_NEW")
    return conn


def _migrate_v3(conn: sqlite3.Connection) -> None:
    """Independent, additive V3 migration; never replaces the V1.2 schema."""
    columns = {r[1] for r in conn.execute("PRAGMA table_info(workspace)")}
    conn.execute("BEGIN IMMEDIATE")
    try:
        if "evidence_id" not in columns:
            conn.execute("ALTER TABLE workspace ADD COLUMN evidence_id TEXT")
        conn.executescript("""
        CREATE TABLE IF NOT EXISTS evidence_corrections(
         session_id TEXT NOT NULL, evidence_id TEXT NOT NULL, reviewer_id TEXT NOT NULL,
         revision INTEGER NOT NULL CHECK(revision>0), corrected_text TEXT NOT NULL,
         actor TEXT NOT NULL CHECK(actor IN ('student','ai','researcher','unknown')),
         status TEXT NOT NULL CHECK(status IN ('pending','corrected','doubt','excluded')),
         note TEXT NOT NULL DEFAULT '', saved_at TEXT NOT NULL,
         PRIMARY KEY(session_id,evidence_id,reviewer_id,revision),
         FOREIGN KEY(session_id,evidence_id) REFERENCES evidence,
         FOREIGN KEY(session_id,reviewer_id) REFERENCES session_reviewers
        );
        -- Preserve the review itself. Only its inclusion in statistics changes.
        -- Only session-scoped previews may include fictional data.
        CREATE VIEW IF NOT EXISTS coding_reviews AS
        WITH candidates AS (
          SELECT * FROM eligible_reviews
          UNION ALL
          SELECT r.* FROM latest_reviews r JOIN events e USING(session_id,event_id)
          JOIN sessions s USING(session_id)
          WHERE s.demo=1 AND e.lifecycle='active' AND r.status='confirmed' AND r.actor='student'
            AND EXISTS (SELECT 1 FROM review_codes c WHERE c.session_id=r.session_id
              AND c.event_id=r.event_id AND c.reviewer_id=r.reviewer_id AND c.revision=r.revision)
        )
        SELECT r.*, NOT EXISTS (
          SELECT 1 FROM event_evidence j JOIN evidence x USING(session_id,evidence_id)
          JOIN events e ON e.session_id=j.session_id AND e.event_id=j.event_id
          WHERE j.session_id=r.session_id AND j.event_id=r.event_id AND j.relation='support'
            AND x.actor IN ('student','unknown')
            AND ((e.start_ms IS NULL AND x.start_ms IS NULL)
                 OR (e.start_ms<x.end_ms AND e.end_ms>x.start_ms))
            AND COALESCE((SELECT c.status FROM evidence_corrections c
              WHERE c.session_id=j.session_id AND c.evidence_id=j.evidence_id AND c.reviewer_id=r.reviewer_id
              ORDER BY c.revision DESC LIMIT 1), 'pending') <> 'excluded'
        ) AS evidence_conflict FROM candidates r;
        CREATE VIEW IF NOT EXISTS assessed_reviews AS
        SELECT r.* FROM coding_reviews r JOIN sessions s USING(session_id) WHERE s.demo=0;
        CREATE TABLE IF NOT EXISTS evidence_drafts(
         session_id TEXT NOT NULL, evidence_id TEXT NOT NULL, reviewer_id TEXT NOT NULL,
         base_revision INTEGER NOT NULL CHECK(base_revision>=0),
         draft_version INTEGER NOT NULL CHECK(draft_version>0),
         form_json TEXT NOT NULL, updated_at TEXT NOT NULL,
         PRIMARY KEY(session_id,evidence_id,reviewer_id),
         FOREIGN KEY(session_id,evidence_id) REFERENCES evidence,
         FOREIGN KEY(session_id,reviewer_id) REFERENCES session_reviewers
        );
        CREATE TABLE IF NOT EXISTS schema_migrations(
         name TEXT PRIMARY KEY, applied_at TEXT NOT NULL
        );
        CREATE TRIGGER IF NOT EXISTS immutable_evidence_corrections_update
        BEFORE UPDATE ON evidence_corrections BEGIN SELECT RAISE(ABORT,'immutable evidence corrections'); END;
        CREATE TRIGGER IF NOT EXISTS immutable_evidence_corrections_delete
        BEFORE DELETE ON evidence_corrections BEGIN SELECT RAISE(ABORT,'immutable evidence corrections'); END;
        """)
        conn.execute("INSERT OR IGNORE INTO schema_migrations(name,applied_at) VALUES('v3-evidence-corrections',?)", (now(),))
        conn.commit()
    except Exception:
        conn.rollback()
        raise


def _migrate_v3_batch1(conn: sqlite3.Connection) -> None:
    """First V3 feature batch: settings, model configs, prompt versions, external media."""
    media_columns = {r[1] for r in conn.execute("PRAGMA table_info(media)")}
    conn.execute("BEGIN IMMEDIATE")
    try:
        if "phase" not in {r[1] for r in conn.execute("PRAGMA table_info(events)")}:
            conn.execute("ALTER TABLE events ADD COLUMN phase TEXT NOT NULL DEFAULT 'task' CHECK(phase IN ('task','interview'))")
            conn.execute("INSERT OR IGNORE INTO schema_migrations VALUES('event-phase',?)", (now(),))
        # 旧版 CHECK 白名单无法直接扩展。仅首次升级在同一事务内复制原配置。
        schema = conn.execute("SELECT sql FROM sqlite_master WHERE type='table' AND name='model_configs'").fetchone()
        upgrade = schema and "'compatible'" not in schema[0]
        if upgrade:
            conn.execute("ALTER TABLE model_configs RENAME TO model_configs_previous")
        conn.execute("""CREATE TABLE IF NOT EXISTS model_configs(
         config_id TEXT PRIMARY KEY, provider TEXT NOT NULL CHECK(provider IN ('qwen','doubao','compatible','offline')),
         name TEXT NOT NULL, endpoint TEXT NOT NULL, model_id TEXT NOT NULL,
         key_alias TEXT NOT NULL DEFAULT '', multimodal INTEGER NOT NULL DEFAULT 0,
         is_current INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'draft',
         last_tested_at TEXT, last_test_ok INTEGER, last_test_note TEXT NOT NULL DEFAULT '',
         created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );""")
        if upgrade:
            conn.execute("INSERT INTO model_configs SELECT * FROM model_configs_previous")
            conn.execute("DROP TABLE model_configs_previous")
        conn.execute("INSERT OR IGNORE INTO schema_migrations VALUES('a06-compatible',?)", (now(),))
        if "previous_state" not in media_columns:
            conn.execute("ALTER TABLE media ADD COLUMN previous_state TEXT")
        if "archive_revision" not in media_columns:
            conn.execute("ALTER TABLE media ADD COLUMN archive_revision INTEGER NOT NULL DEFAULT 0")
        conn.execute("""CREATE VIEW IF NOT EXISTS active_evidence AS
            SELECT e.* FROM evidence e JOIN media m USING(session_id,media_id) WHERE m.state!='archived'""")
        conn.execute("INSERT OR IGNORE INTO schema_migrations VALUES('w16-media-trash',?)", (now(),))
        if "storage_mode" not in media_columns:
            conn.execute("ALTER TABLE media ADD COLUMN storage_mode TEXT NOT NULL DEFAULT 'project'")
        if "external_path" not in media_columns:
            conn.execute("ALTER TABLE media ADD COLUMN external_path TEXT")
        conn.executescript("""
        CREATE TABLE IF NOT EXISTS settings(
         key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS prompt_versions(
         prompt_id TEXT PRIMARY KEY, version_no INTEGER NOT NULL CHECK(version_no>0),
         name TEXT NOT NULL, template TEXT NOT NULL, is_active INTEGER NOT NULL DEFAULT 0,
         note TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL,
         UNIQUE(name, version_no)
        );
        """)
        conn.execute("INSERT OR IGNORE INTO schema_migrations(name,applied_at) VALUES('v3-batch1-settings-models-prompts',?)", (now(),))
        conn.commit()
    except Exception:
        conn.rollback()
        raise


def init_db() -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True, mode=0o700)
    conn = connect()
    try:
        version = int(conn.execute("PRAGMA user_version").fetchone()[0])
        tables = int(conn.execute("SELECT count(*) FROM sqlite_master WHERE type='table'").fetchone()[0])
        if version == 0 and tables == 0:
            conn.executescript(SCHEMA_PATH.read_text(encoding="utf-8"))
        elif version != SCHEMA_VERSION:
            raise ApiError(503, f"数据库版本为 {version}，需要先执行受控迁移", "SCHEMA_MISMATCH")
        _migrate_v3(conn)
        _migrate_v3_batch1(conn)
        with conn:
            conn.execute("""CREATE TABLE IF NOT EXISTS student_identities(
                project_id TEXT NOT NULL, student_id TEXT NOT NULL,
                number TEXT NOT NULL CHECK(length(number)>0), name TEXT NOT NULL,
                batch TEXT NOT NULL DEFAULT '', major TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL,
                PRIMARY KEY(project_id,student_id), UNIQUE(project_id,number),
                FOREIGN KEY(project_id,student_id) REFERENCES students(project_id,student_id))""")
            conn.execute("INSERT OR IGNORE INTO schema_migrations VALUES('a14-local-roster',?)",(now(),))
        conn.execute("""CREATE TABLE IF NOT EXISTS book_trash(
            book_version TEXT PRIMARY KEY NOT NULL REFERENCES book_versions(book_version),
            deleted_at TEXT NOT NULL)""")
        conn.execute("INSERT OR IGNORE INTO schema_migrations VALUES('w28-book-trash',?)",(now(),))
        conn.execute("""CREATE TABLE IF NOT EXISTS review_details(
            session_id TEXT NOT NULL, event_id TEXT NOT NULL, reviewer_id TEXT NOT NULL,
            revision INTEGER NOT NULL, description TEXT, decision TEXT NOT NULL,
            error_type TEXT NOT NULL DEFAULT '', distinct_json TEXT NOT NULL DEFAULT '[]',
            PRIMARY KEY(session_id,event_id,reviewer_id,revision),
            FOREIGN KEY(session_id,event_id,reviewer_id,revision)
                REFERENCES reviews(session_id,event_id,reviewer_id,revision))""")
        conn.execute("INSERT OR IGNORE INTO schema_migrations VALUES('a10-review-details',?)",(now(),))
        conn.execute("""CREATE TABLE IF NOT EXISTS interaction_sets(
            set_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, reviewer_id TEXT NOT NULL,
            created_at TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>0),
            snapshot TEXT NOT NULL, FOREIGN KEY(session_id,reviewer_id) REFERENCES session_reviewers)""")
        conn.execute("CREATE INDEX IF NOT EXISTS unit_owner ON interaction_sets(session_id,reviewer_id,created_at)")
        conn.execute("INSERT OR IGNORE INTO schema_migrations VALUES('w37-interaction-sets',?)",(now(),))
        from backend.storage.unit_history import migrate
        migrate(conn)
        result = conn.execute("PRAGMA foreign_key_check").fetchall()
        if result:
            raise ApiError(503, "数据库外键检查失败，已停止写入", "DB_INTEGRITY")
    finally:
        conn.close()
    if not (DATA_DIR / ".workspace_id").exists():
        (DATA_DIR / ".workspace_id").write_text(new_id("w"), encoding="utf-8")


def workspace_id() -> str:
    init_db()
    return (DATA_DIR / ".workspace_id").read_text(encoding="utf-8").strip()


@contextmanager
def transaction(*, immediate: bool = True) -> Iterator[sqlite3.Connection]:
    conn = connect()
    try:
        conn.execute("BEGIN IMMEDIATE" if immediate else "BEGIN")
        yield conn
        conn.commit()
    except sqlite3.OperationalError as exc:
        conn.rollback()
        if "locked" in str(exc).lower() or "busy" in str(exc).lower():
            raise ApiError(503, "数据库正忙，请使用原请求编号重试", "DB_BUSY") from exc
        raise
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@contextmanager
def reading() -> Iterator[sqlite3.Connection]:
    conn = connect()
    try:
        conn.execute("BEGIN")
        yield conn
        conn.commit()
    finally:
        conn.close()


def rows(conn: sqlite3.Connection, sql: str, params: tuple[Any, ...] = ()) -> list[dict[str, Any]]:
    return [dict(r) for r in conn.execute(sql, params).fetchall()]


def one(conn: sqlite3.Connection, sql: str, params: tuple[Any, ...] = ()) -> dict[str, Any] | None:
    row = conn.execute(sql, params).fetchone()
    return dict(row) if row else None


def require_one(conn: sqlite3.Connection, sql: str, params: tuple[Any, ...], message: str = "记录不存在") -> dict[str, Any]:
    row = one(conn, sql, params)
    if not row:
        raise ApiError(404, message, "NOT_FOUND")
    return row


def audit(conn: sqlite3.Connection, request_id: str, action: str, entity_key: str,
          *, project_id: str | None = None, session_id: str | None = None,
          reviewer_id: str | None = None, delta: Any = None) -> None:
    conn.execute(
        "INSERT INTO audit_log(request_id,project_id,session_id,reviewer_id,action,entity_key,delta_json,created_at) VALUES(?,?,?,?,?,?,?,?)",
        (request_id, project_id, session_id, reviewer_id, action, entity_key, canonical(delta or {}), now()),
    )


def remember_request(conn: sqlite3.Connection, request_id: str, scope: str, body: Any, response: Any) -> None:
    conn.execute(
        "INSERT INTO requests(request_id,scope,body_hash,response_json,created_at) VALUES(?,?,?,?,?)",
        (request_id, scope, digest(body), canonical(response), now()),
    )


def replay_request(conn: sqlite3.Connection, request_id: str, scope: str, body: Any) -> dict[str, Any] | None:
    row = one(conn, "SELECT * FROM requests WHERE request_id=?", (request_id,))
    if not row:
        return None
    if row["scope"] != scope or row["body_hash"] != digest(body):
        raise ApiError(409, "同一请求编号不能用于不同身份、路径或内容", "REQUEST_REUSE")
    return json.loads(row["response_json"])
