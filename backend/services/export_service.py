"""Consistent export snapshots, SQLite backups and non-destructive restore checks."""
from __future__ import annotations

import csv
import io
import json
import sqlite3
import shutil
import tempfile
import threading
from contextlib import ExitStack
import zipfile
from pathlib import Path
from typing import Any

from backend.services import books
from backend.storage.db import (DATA_DIR, SCHEMA_VERSION, audit, canonical, digest, new_id, now, one,
                 remember_request, replay_request, require_one, rows, transaction)
from backend.errors import ApiError
from backend.storage.repository import export_tables, phase_conflict_ids, session_context


def export_bounds(conn, session_id: str, body: dict[str, Any]) -> tuple[int, int] | None:
    start, end = body.get("start_ms"), body.get("end_ms")
    has_endpoint = start is not None or end is not None
    scope = body.get("scope", "selection" if has_endpoint else "session")
    if scope == "session":
        if has_endpoint:
            raise ApiError(422, "整次导出不能同时指定选段端点", "INVALID_RANGE")
        return None
    if scope != "selection":
        raise ApiError(422, "请选择整次或当前选段", "INVALID_SCOPE", "scope")
    if type(start) is not int or type(end) is not int or not 0 <= start < end:
        raise ApiError(422, "选段需使用非负整数毫秒，结束时间须晚于开始时间", "INVALID_RANGE")
    # 与工作台时间轴一致，优先使用未归档视频，其次使用音频。
    media = one(conn, """SELECT duration_ms FROM media WHERE session_id=?
        AND state!='archived' AND kind IN ('video','audio')
        ORDER BY kind='video' DESC, media_id LIMIT 1""", (session_id,))
    duration = (media or {}).get("duration_ms") or 0
    if duration > 0 and end > duration:
        raise ApiError(422, f"选段超过材料时长（{duration} 毫秒），请重新选择", "INVALID_RANGE", "end_ms")
    return start, end


def csv_bytes(rows: list[list[Any]]) -> bytes:
    out = io.StringIO()
    writer = csv.writer(out)
    for row in rows:
        writer.writerow([books.safe(x) if x is not None else "" for x in row])
    return out.getvalue().encode("utf-8-sig")


def export_content(tables: dict[str, list[list[Any]]], fmt: str) -> tuple[bytes, str, str]:
    if fmt == "xlsx":
        return books.sheetfile(tables), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "xlsx"
    if fmt == "csv":
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
            for name, rows in tables.items():
                zf.writestr(f"{name}.csv", csv_bytes(rows))
        return buf.getvalue(), "application/zip", "zip"
    if fmt == "json":
        return canonical({name: rows for name, rows in tables.items()}).encode("utf-8"), "application/json", "json"
    raise ApiError(422, "导出格式仅支持 xlsx、csv 或 json", "INVALID_FORMAT")


def publish_snapshot(session_id, reviewer_id, body, request_id, scope, *, content, ext,
                     manifest, result, action, delta):
    """Serialize publication and request recording, cleaning up even on commit failure."""
    snapshot_id = result["snapshot_id"]
    directory = DATA_DIR / "exports"
    path = directory / f"{snapshot_id}.{ext}"
    tmp = directory / f".{snapshot_id}.tmp"
    manifest["rel_path"] = str(path.relative_to(DATA_DIR))
    with ExitStack() as rollback:
        with transaction() as conn:
            ctx = session_context(conn, session_id, reviewer_id)
            if request_id:
                replay = replay_request(conn, request_id, scope, body)
                if replay is not None:
                    return replay
            directory.mkdir(parents=True, exist_ok=True)
            rollback.callback(tmp.unlink, missing_ok=True)
            tmp.write_bytes(content)
            tmp.replace(path)
            rollback.callback(path.unlink, missing_ok=True)
            conn.execute("INSERT INTO export_snapshots VALUES(?,?,?,?,?,?,?)",
                         (snapshot_id, session_id, reviewer_id, canonical(body), canonical(manifest),
                          result["sha256"], now()))
            if request_id:
                remember_request(conn, request_id, scope, body, result)
                audit(conn, request_id, action, snapshot_id, project_id=ctx["project_id"],
                      session_id=session_id, reviewer_id=reviewer_id, delta=delta)
        rollback.pop_all()
    return result


def create_export(session_id: str, reviewer_id: str, body: dict[str, Any], request_id: str = "") -> dict[str, Any]:
    fmt = str(body.get("format") or "xlsx").lower()
    scope = f"reviewer:{reviewer_id}:POST:/api/v1/sessions/{session_id}/exports"
    with transaction(immediate=False) as conn:
        session_context(conn, session_id, reviewer_id)
        if request_id:
            replay = replay_request(conn, request_id, scope, body)
            if replay is not None:
                return replay
        phases = sorted(phase_conflict_ids(conn, session_id, reviewer_id))
        tables = export_tables(conn, session_id, reviewer_id, include_history=bool(body.get("include_history")))
        revisions = rows(conn, """SELECT event_id,reviewer_id,revision FROM latest_reviews WHERE session_id=? AND reviewer_id=?""",
                         (session_id, reviewer_id))
    content, mime, ext = export_content(tables, fmt)
    checksum = digest(content)
    snapshot_id = new_id("X")
    manifest = {"format": fmt, "mime": mime,
                "rows": {name: max(0, len(rows) - 1) for name, rows in tables.items()},
                "revisions": revisions, "phase_conflicts": phases, "session_id": session_id, "reviewer_id": reviewer_id}
    result = {"snapshot_id": snapshot_id, "sha256": checksum, "rows": manifest["rows"],
              "download": f"/api/v1/sessions/{session_id}/exports/{snapshot_id}"}
    return publish_snapshot(session_id, reviewer_id, body, request_id, scope, content=content, ext=ext,
                            manifest=manifest, result=result, action="export.created",
                            delta={"format": fmt, "sha256": checksum})


def coding_revision(conn, sid: str, reviewer_id: str, *, include_drafts: bool = True) -> str:
    parts = [
        one(conn, "SELECT active_book FROM sessions WHERE session_id=?", (sid,)),
        rows(conn, "SELECT event_id,lifecycle,generation FROM events WHERE session_id=? ORDER BY event_id", (sid,)),
        rows(conn, "SELECT event_id,reviewer_id,revision FROM latest_reviews WHERE session_id=? ORDER BY event_id,reviewer_id", (sid,)),
        one(conn, "SELECT COUNT(*) AS n FROM evidence_corrections WHERE session_id=?", (sid,)),
        one(conn, "SELECT COUNT(*) AS n FROM media WHERE session_id=? AND state!='archived'", (sid,)),
    ]
    # Preserve existing snapshots unless they used the old inclusion rule on a conflict.
    conflicts = rows(conn, """SELECT event_id FROM coding_reviews WHERE session_id=?
        AND reviewer_id=? AND evidence_conflict ORDER BY event_id""", (sid, reviewer_id))
    if conflicts:
        parts.append(conflicts)
    if include_drafts:
        drafts = rows(conn, """SELECT d.event_id,d.form_json FROM drafts d
            JOIN events e USING(session_id,event_id)
            LEFT JOIN latest_reviews r USING(session_id,event_id,reviewer_id)
            WHERE d.session_id=? AND d.reviewer_id=? AND e.lifecycle='active'
              AND d.base_revision=COALESCE(r.revision,0) AND COALESCE(r.status,'pending') IN ('pending','deferred')
            ORDER BY d.event_id""", (sid, reviewer_id))
        if drafts:
            parts.append({"drafts":digest([(d["event_id"], json.loads(d["form_json"]).get("draft_reason")) for d in drafts])})
    phases = phase_conflict_ids(conn, sid, reviewer_id)
    if phases:
        parts.append({"phase_conflicts": sorted(phases)})
    changes = rows(conn, """SELECT media_id, archive_revision FROM media
        WHERE session_id=? AND archive_revision>0 ORDER BY media_id""", (sid,))
    if changes:
        parts.append(changes)
    return digest(parts)


def export_file(session_id: str, snapshot_id: str, reviewer_id: str) -> tuple[bytes, str, str]:
    with transaction(immediate=False) as conn:
        session_context(conn, session_id, reviewer_id)
        row = require_one(conn, "SELECT * FROM export_snapshots WHERE snapshot_id=? AND session_id=?",
                          (snapshot_id, session_id), "导出快照不存在")
        if row["reviewer_id"] != reviewer_id:
            raise ApiError(403, "不能下载其他复核者的快照", "FORBIDDEN")
        manifest = json.loads(row["manifest_json"])
        if manifest.get("kind") == "coding" and manifest.get("revision"):
            if manifest["revision"] != coding_revision(conn, session_id, reviewer_id,
                                                      include_drafts="04 待复核记录" in manifest["rows"]):
                raise ApiError(409, "预览后材料或复核记录已有变化，请重新生成预览后下载", "STALE_EXPORT")
        elif manifest.get("kind") == "transcript":
            revisions = rows(conn, """SELECT e.evidence_id, COALESCE((
                SELECT MAX(c.revision) FROM evidence_corrections c
                WHERE c.session_id=e.session_id AND c.evidence_id=e.evidence_id AND c.reviewer_id=?
            ), 0) AS revision FROM active_evidence e WHERE e.session_id=? ORDER BY e.ordinal,e.evidence_id""",
                (reviewer_id, session_id))
            if revisions != manifest.get("revisions"):
                raise ApiError(409, "会话记录或校订已变化，请重新生成预览后下载", "STALE_EXPORT")
        elif manifest.get("phase_conflicts", []) != sorted(phase_conflict_ids(conn, session_id, reviewer_id)):
            raise ApiError(409, "阶段标记已变化，请重新导出", "STALE_EXPORT")
    path = (DATA_DIR / manifest["rel_path"]).resolve()
    path.relative_to(DATA_DIR)
    try:
        content = path.read_bytes()
    except FileNotFoundError as exc:
        raise ApiError(404, "快照文件不在当前工作区，请重新导出。原定稿请从另存位置取回。",
                       "EXPORT_MISSING", snapshot_id=snapshot_id) from exc
    if digest(content) != row["sha256"]:
        raise ApiError(409, "导出文件摘要已变化，请重新生成", "EXPORT_CORRUPT")
    return content, manifest["mime"], ("DEMO-" if manifest.get("demo") else "") + path.name


# Serialize expensive packaging in this process without blocking unrelated database writes.
_backup_lock = threading.Lock()


def create_backup(project_id: str, reviewer_id: str, body: dict[str, Any], request_id: str = "") -> dict[str, Any]:
    scope = f"reviewer:{reviewer_id}:POST:/api/v1/projects/{project_id}/backups"
    with _backup_lock:
        with transaction(immediate=False) as conn:
            require_one(conn, "SELECT project_id FROM projects WHERE project_id=?", (project_id,), "项目不存在")
            if request_id:
                replay = replay_request(conn, request_id, scope, body)
                if replay is not None:
                    return replay
        root = DATA_DIR / "backups"
        root.mkdir(parents=True, exist_ok=True)
        backup_id = new_id("backup")
        archive = root / f"{backup_id}.zip"
        with tempfile.TemporaryDirectory(dir=root) as work, ExitStack() as rollback:
            directory = Path(work) / backup_id
            directory.mkdir()
            manifest = _prepare_backup(directory, project_id, backup_id, bool(body.get("include_media")))
            staged = Path(work) / archive.name
            with zipfile.ZipFile(staged, "w", zipfile.ZIP_DEFLATED) as zf:
                for path in directory.rglob("*"):
                    if path.is_file():
                        zf.write(path, path.relative_to(directory))
            result = {"backup_id": backup_id, "manifest": manifest, "path": str(archive),
                      "sha256": digest(staged.read_bytes())}
            with transaction() as conn:
                require_one(conn, "SELECT project_id FROM projects WHERE project_id=?", (project_id,), "项目不存在")
                if request_id:
                    replay = replay_request(conn, request_id, scope, body)
                    if replay is not None:
                        return replay
                    remember_request(conn, request_id, scope, body, result)
                    audit(conn, request_id, "backup.created", backup_id, project_id=project_id,
                          delta={"include_media": manifest["include_media"]})
                directory.rename(root / backup_id)
                rollback.callback(shutil.rmtree, root / backup_id)
                staged.rename(archive)
                rollback.callback(archive.unlink, missing_ok=True)
            rollback.pop_all()
            return result


def _prepare_backup(directory: Path, project_id: str, backup_id: str, include_media: bool):
    from backend.storage.db import connect
    db_target = directory / "backup.sqlite3"
    source = connect(readonly=True)
    try:
        target = sqlite3.connect(str(db_target))
        try:
            source.backup(target)
        finally:
            target.close()
    finally:
        source.close()
    media_manifest = []
    if include_media:
        files_root = DATA_DIR / "files"
        if files_root.is_dir():
            for path in files_root.rglob("*"):
                if path.is_file():
                    rel = path.relative_to(DATA_DIR)
                    dest = directory / rel
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copy2(path, dest)
                    media_manifest.append({"path": str(rel), "sha256": digest(dest.read_bytes())})
    manifest = {"backup_id": backup_id, "project_id": project_id, "schema_version": SCHEMA_VERSION,
                "database": "backup.sqlite3", "database_sha256": digest(db_target.read_bytes()),
                "include_media": include_media, "media": media_manifest, "created_at": now()}
    (directory / "manifest.json").write_text(canonical(manifest), encoding="utf-8")
    return manifest


def inspect_restore(data: bytes) -> dict[str, Any]:
    token = new_id("restore")
    directory = DATA_DIR / "restores" / token
    directory.mkdir(parents=True, exist_ok=False)
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as zf:
            manifest = json.loads(zf.read("manifest.json"))
            db_data = zf.read("backup.sqlite3")
            if manifest.get("include_media"):
                for entry in manifest.get("media", []):
                    rel = Path(entry["path"])
                    if rel.is_absolute() or ".." in rel.parts or len(rel.parts)!=3 or rel.parts[0]!="files":
                        raise ApiError(422, "备份中的媒体路径无效", "INVALID_BACKUP_PATH")
                    content = zf.read(str(rel))
                    if digest(content) != entry.get("sha256"):
                        raise ApiError(422, "媒体校验失败", "BACKUP_CHECKSUM")
                    destination = directory/rel
                    destination.parent.mkdir(parents=True, exist_ok=True)
                    destination.write_bytes(content)
            if digest(db_data) != manifest.get("database_sha256"):
                raise ApiError(422, "备份数据库摘要不一致，已拒绝恢复", "BACKUP_CHECKSUM")
    except ApiError:
        raise
    except Exception:
        # Raw SQLite copies are accepted only after structural validation below.
        manifest = {"schema_version": SCHEMA_VERSION, "database_sha256": digest(data)}
        db_data = data
    db_path = directory / "restored.sqlite3"
    db_path.write_bytes(db_data)
    conn = sqlite3.connect(str(db_path))
    try:
        version = int(conn.execute("PRAGMA user_version").fetchone()[0])
        integrity = conn.execute("PRAGMA integrity_check").fetchone()[0]
        foreign = conn.execute("PRAGMA foreign_key_check").fetchall()
        tables = int(conn.execute("SELECT count(*) FROM sqlite_master WHERE type='table'").fetchone()[0])
        # Backup archives contain the snapshot index but never the exports directory.
        missing_exports = [r[0] for r in conn.execute("SELECT snapshot_id FROM export_snapshots ORDER BY snapshot_id")]
        projects = [r[0] for r in conn.execute("SELECT name FROM projects ORDER BY name")]
        materials = [r[0] for r in conn.execute("SELECT filename FROM media WHERE state!='archived' ORDER BY filename")]
        counts = {name: conn.execute(f"SELECT count(*) FROM {name}").fetchone()[0]
                  for name in ("projects", "sessions", "events", "evidence", "reviews")}
    except sqlite3.DatabaseError as exc:
        raise ApiError(422, "备份不是有效的 SQLite 数据库", "BACKUP_INVALID") from exc
    finally:
        conn.close()
    # 表数与当前运行库动态对比（新表随增量迁移增加，不再硬编码数字）。
    from backend.storage.db import connect as _connect
    _conn = _connect()
    try:
        expected_tables = int(_conn.execute("SELECT count(*) FROM sqlite_master WHERE type='table'").fetchone()[0])
    finally:
        _conn.close()
    if version != SCHEMA_VERSION or integrity != "ok" or foreign or tables != expected_tables:
        raise ApiError(422, "备份版本、完整性或外键校验失败，未改动现用库", "BACKUP_INVALID",
                       details={"schema_version": version, "integrity": integrity, "foreign_keys": len(foreign),
                                "tables": tables, "expected_tables": expected_tables})
    (directory/"manifest.json").write_text(canonical(manifest),encoding="utf-8")
    return {"missing_exports": missing_exports, "projects":projects, "materials":materials,"include_media":bool(manifest.get("include_media")),
            "token": token, "valid": True, "schema_version": version, "counts": counts,
            "sha256": digest(db_data), "path": str(db_path)}


def restore_copy(token: str) -> dict[str, Any]:
    if not token.startswith("restore_") or not token.replace("_","").isalnum():
        raise ApiError(422,"无效的恢复编号","INVALID_RESTORE")
    directory = (DATA_DIR / "restores" / token).resolve()
    directory.relative_to(DATA_DIR)
    path = directory / "restored.sqlite3"
    if not path.is_file():
        raise ApiError(404, "恢复预检已过期，请重新上传副本", "RESTORE_MISSING")
    # Revalidate at confirmation time; the running DB is never replaced.
    manifest = json.loads((directory/"manifest.json").read_text(encoding="utf-8"))
    if digest(path.read_bytes())!=manifest["database_sha256"]:
        raise ApiError(409,"预检后备份发生变化，请重新预检","BACKUP_CHANGED")
    preview = inspect_restore(path.read_bytes())
    root = Path(preview["path"]).parent
    for entry in manifest.get("media",[]):
        rel = Path(entry["path"])
        if rel.is_absolute() or ".." in rel.parts or len(rel.parts)!=3 or rel.parts[0]!="files":
            raise ApiError(422,"媒体路径无效","INVALID_BACKUP_PATH")
        if digest((directory/rel).read_bytes()) != entry["sha256"]:
            raise ApiError(409,"预检后媒体发生变化","BACKUP_CHANGED")
        (root/rel).parent.mkdir(parents=True,exist_ok=True)
        shutil.copy2(directory/rel,root/rel)
    target = root / "xingji-v12.sqlite3"
    Path(preview["path"]).rename(target)
    preview["path"] = str(target)
    return {"restored": True, "new_path": preview["path"], "schema_version": preview["schema_version"],
            "counts": preview["counts"], "missing_exports": preview["missing_exports"], "current_database_unchanged": True}
