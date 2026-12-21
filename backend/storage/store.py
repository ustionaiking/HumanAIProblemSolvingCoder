"""SQLite 持久化与本地数据目录管理（仅使用项目内 data/ 目录）。"""
from __future__ import annotations

import json
import os
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any

PROJECT_ROOT = Path(__file__).resolve().parents[2]
DATA_DIR = Path(os.getenv("XINGJI_DATA", str(PROJECT_ROOT / "data")))
DB_PATH = DATA_DIR / "xingji.db"
SESSIONS_DIR = DATA_DIR / "sessions"
LOCK = threading.RLock()


def _connect() -> sqlite3.Connection:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    SESSIONS_DIR.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(str(DB_PATH), timeout=20)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA journal_mode=WAL")
    db.execute("PRAGMA synchronous=NORMAL")
    return db


def init_db() -> None:
    with LOCK:
        db = _connect()
        try:
            db.executescript(
                """
                CREATE TABLE IF NOT EXISTS sessions (
                    id TEXT PRIMARY KEY,
                    project TEXT NOT NULL,
                    student TEXT NOT NULL,
                    demo INTEGER NOT NULL DEFAULT 0,
                    data TEXT NOT NULL,
                    created_at REAL NOT NULL,
                    updated_at REAL NOT NULL
                );
                CREATE TABLE IF NOT EXISTS meta (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project, student);
                """
            )
            db.commit()
        finally:
            db.close()


def session_dir(session_id: str) -> Path:
    path = SESSIONS_DIR / session_id
    path.mkdir(parents=True, exist_ok=True)
    return path


def save_session(sess: dict[str, Any]) -> None:
    now = time.time()
    sess.setdefault("created_at", now)
    sess["updated_at"] = now
    payload = json.dumps(sess, ensure_ascii=False)
    with LOCK:
        db = _connect()
        try:
            db.execute(
                """
                INSERT INTO sessions(id, project, student, demo, data, created_at, updated_at)
                VALUES(?,?,?,?,?,?,?)
                ON CONFLICT(id) DO UPDATE SET
                    project=excluded.project,
                    student=excluded.student,
                    demo=excluded.demo,
                    data=excluded.data,
                    updated_at=excluded.updated_at
                """,
                (
                    sess["id"],
                    sess.get("project", ""),
                    sess.get("student", ""),
                    bool(sess.get("demo")),
                    payload,
                    sess.get("created_at", now),
                    now,
                ),
            )
            db.commit()
        finally:
            db.close()


def load_session(session_id: str) -> dict[str, Any] | None:
    if not session_id:
        return None
    with LOCK:
        db = _connect()
        try:
            row = db.execute("SELECT data FROM sessions WHERE id=?", (session_id,)).fetchone()
        finally:
            db.close()
    if not row:
        return None
    try:
        return json.loads(row["data"])
    except Exception:
        return None


def delete_session(session_id: str) -> None:
    with LOCK:
        db = _connect()
        try:
            db.execute("DELETE FROM sessions WHERE id=?", (session_id,))
            db.commit()
        finally:
            db.close()


def list_sessions() -> list[dict[str, Any]]:
    """按创建顺序返回会话摘要；只暴露 id / project / student。"""
    with LOCK:
        db = _connect()
        try:
            rows = db.execute(
                "SELECT id, project, student FROM sessions ORDER BY created_at ASC, rowid ASC"
            ).fetchall()
        finally:
            db.close()
    return [{"id": r["id"], "project": r["project"], "student": r["student"]} for r in rows]


def get_meta(key: str, default: str | None = None) -> str | None:
    with LOCK:
        db = _connect()
        try:
            row = db.execute("SELECT value FROM meta WHERE key=?", (key,)).fetchone()
        finally:
            db.close()
    return row["value"] if row else default


def set_meta(key: str, value: str) -> None:
    with LOCK:
        db = _connect()
        try:
            db.execute(
                "INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                (key, value),
            )
            db.commit()
        finally:
            db.close()
