-- Xingji reference schema v1.2 for a NEW empty SQLite database only.
-- This is not an in-place migration. Enable FK enforcement on EVERY connection.
PRAGMA foreign_keys=ON;
BEGIN IMMEDIATE;
CREATE TABLE projects(
 project_id TEXT PRIMARY KEY NOT NULL,
 name TEXT NOT NULL CHECK(length(trim(name))>0),
 created_at TEXT NOT NULL,
 archived_at TEXT
);
CREATE TABLE students(
 student_id TEXT PRIMARY KEY NOT NULL,
 project_id TEXT NOT NULL REFERENCES projects,
 alias TEXT NOT NULL CHECK(length(trim(alias))>0),
 group_name TEXT,
 UNIQUE(project_id,alias), UNIQUE(project_id,student_id)
);
CREATE TABLE tasks(
 task_id TEXT PRIMARY KEY NOT NULL,
 project_id TEXT NOT NULL REFERENCES projects,
 name TEXT NOT NULL,
 UNIQUE(project_id,name), UNIQUE(project_id,task_id)
);
CREATE TABLE reviewers(
 reviewer_id TEXT PRIMARY KEY NOT NULL,
 project_id TEXT NOT NULL REFERENCES projects,
 alias TEXT NOT NULL,
 role TEXT NOT NULL CHECK(role IN ('coder','lead')),
 UNIQUE(project_id,alias), UNIQUE(project_id,reviewer_id)
);
CREATE TABLE book_versions(
 book_version TEXT PRIMARY KEY NOT NULL,
 project_id TEXT NOT NULL REFERENCES projects,
 version_no INTEGER NOT NULL CHECK(version_no>0),
 checksum TEXT NOT NULL,
 mapping_json TEXT NOT NULL,
 created_at TEXT NOT NULL,
 UNIQUE(project_id,version_no), UNIQUE(project_id,checksum), UNIQUE(project_id,book_version)
);
CREATE TABLE codes(
 book_version TEXT NOT NULL REFERENCES book_versions,
 code_id TEXT NOT NULL CHECK(length(trim(code_id)) BETWEEN 1 AND 80 AND instr(code_id,'|')=0),
 parent_id TEXT,
 label TEXT NOT NULL CHECK(length(trim(label))>0),
 definition TEXT NOT NULL CHECK(length(trim(definition))>0),
 inclusion TEXT, exclusion TEXT, examples TEXT, counterexamples TEXT,
 keywords_json TEXT NOT NULL DEFAULT '[]', exclude_json TEXT NOT NULL DEFAULT '[]',
 match_mode TEXT NOT NULL DEFAULT 'any' CHECK(match_mode IN ('any','all')),
 priority INTEGER NOT NULL DEFAULT 0 CHECK(priority BETWEEN 0 AND 999999),
 PRIMARY KEY(book_version,code_id),
 CHECK(parent_id IS NULL OR parent_id<>code_id),
 FOREIGN KEY(book_version,parent_id) REFERENCES codes(book_version,code_id) DEFERRABLE INITIALLY DEFERRED
);
CREATE TABLE sessions(
 session_id TEXT PRIMARY KEY NOT NULL,
 project_id TEXT NOT NULL REFERENCES projects,
 student_id TEXT NOT NULL, task_id TEXT NOT NULL,
 take_no INTEGER NOT NULL CHECK(take_no>0),
 active_book TEXT, demo INTEGER NOT NULL DEFAULT 0 CHECK(demo IN (0,1)),
 created_at TEXT NOT NULL, archived_at TEXT,
 UNIQUE(student_id,task_id,take_no), UNIQUE(session_id,project_id),
 FOREIGN KEY(project_id,student_id) REFERENCES students(project_id,student_id),
 FOREIGN KEY(project_id,task_id) REFERENCES tasks(project_id,task_id),
 FOREIGN KEY(project_id,active_book) REFERENCES book_versions(project_id,book_version)
);
CREATE TABLE session_reviewers(
 session_id TEXT NOT NULL, project_id TEXT NOT NULL, reviewer_id TEXT NOT NULL,
 lane TEXT NOT NULL CHECK(lane IN ('single','a','b','consensus')),
 PRIMARY KEY(session_id,reviewer_id), UNIQUE(session_id,lane),
 FOREIGN KEY(session_id,project_id) REFERENCES sessions(session_id,project_id),
 FOREIGN KEY(project_id,reviewer_id) REFERENCES reviewers(project_id,reviewer_id)
);
CREATE TABLE media(
 session_id TEXT NOT NULL REFERENCES sessions, media_id TEXT NOT NULL,
 kind TEXT NOT NULL CHECK(kind IN ('video','audio','subtitle','chat','manual','frame','legacy')),
 filename TEXT NOT NULL, rel_path TEXT, sha256 TEXT NOT NULL,
 duration_ms INTEGER CHECK(duration_ms>0), offset_ms INTEGER NOT NULL DEFAULT 0,
 state TEXT NOT NULL CHECK(state IN ('ready','missing','unaligned','archived')),
 PRIMARY KEY(session_id,media_id), UNIQUE(session_id,kind,sha256)
);
CREATE UNIQUE INDEX one_video ON media(session_id) WHERE kind='video' AND state<>'archived';
CREATE UNIQUE INDEX one_audio ON media(session_id) WHERE kind='audio' AND state<>'archived';
CREATE TABLE runs(
 session_id TEXT NOT NULL, run_id TEXT NOT NULL, project_id TEXT NOT NULL,
 book_version TEXT NOT NULL, input_hash TEXT NOT NULL,
 config_json TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('queued','running','paused','failed','partial','done','cancelled')),
 created_at TEXT NOT NULL, finished_at TEXT,
 PRIMARY KEY(session_id,run_id), UNIQUE(session_id,run_id,book_version),
 FOREIGN KEY(session_id,project_id) REFERENCES sessions(session_id,project_id),
 FOREIGN KEY(project_id,book_version) REFERENCES book_versions(project_id,book_version)
);
CREATE UNIQUE INDEX one_busy ON runs(session_id) WHERE state IN ('queued','running','paused');
CREATE TABLE chunks(
 session_id TEXT NOT NULL, run_id TEXT NOT NULL, chunk_no INTEGER NOT NULL CHECK(chunk_no>=0),
 start_ms INTEGER, end_ms INTEGER, branch TEXT NOT NULL CHECK(branch IN ('asr','ocr','text','rules')),
 state TEXT NOT NULL CHECK(state IN ('queued','running','failed','done','skipped')),
 attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts>=0), error_code TEXT, output_hash TEXT,
 PRIMARY KEY(session_id,run_id,chunk_no,branch),
 CHECK((start_ms IS NULL AND end_ms IS NULL) OR (start_ms IS NOT NULL AND end_ms IS NOT NULL AND start_ms>=0 AND end_ms>start_ms)),
 FOREIGN KEY(session_id,run_id) REFERENCES runs
);
CREATE TABLE evidence(
 session_id TEXT NOT NULL, evidence_id TEXT NOT NULL, media_id TEXT NOT NULL, run_id TEXT,
 source_type TEXT NOT NULL CHECK(source_type IN ('srt','txt','whisper','ocr','manual','frame','legacy')),
 source_ref TEXT NOT NULL, source_key TEXT NOT NULL,
 actor TEXT NOT NULL CHECK(actor IN ('student','ai','researcher','unknown')),
 start_ms INTEGER, end_ms INTEGER, ordinal INTEGER NOT NULL CHECK(ordinal>=0),
 raw_text TEXT NOT NULL, anchor_json TEXT, created_at TEXT NOT NULL,
 PRIMARY KEY(session_id,evidence_id), UNIQUE(session_id,source_key),
 CHECK((start_ms IS NULL AND end_ms IS NULL) OR (start_ms IS NOT NULL AND end_ms IS NOT NULL AND start_ms>=0 AND end_ms>start_ms)),
 FOREIGN KEY(session_id,media_id) REFERENCES media,
 FOREIGN KEY(session_id,run_id) REFERENCES runs
);
CREATE INDEX evidence_time ON evidence(session_id,start_ms,ordinal);
CREATE TABLE events(
 session_id TEXT NOT NULL, event_id TEXT NOT NULL, project_id TEXT NOT NULL,
 book_version TEXT NOT NULL, run_id TEXT,
 origin TEXT NOT NULL CHECK(origin IN ('auto','manual','merge','split','legacy')),
 actor TEXT NOT NULL CHECK(actor IN ('student','ai','researcher','unknown')),
 start_ms INTEGER, end_ms INTEGER, ordinal INTEGER NOT NULL CHECK(ordinal>=0),
 lifecycle TEXT NOT NULL DEFAULT 'active' CHECK(lifecycle IN ('active','superseded','retired')),
 generation INTEGER NOT NULL DEFAULT 1 CHECK(generation>0), candidate_key TEXT,
 created_at TEXT NOT NULL,
 PRIMARY KEY(session_id,event_id), UNIQUE(session_id,event_id,book_version),
 CHECK((start_ms IS NULL AND end_ms IS NULL) OR (start_ms IS NOT NULL AND end_ms IS NOT NULL AND start_ms>=0 AND end_ms>start_ms)),
 FOREIGN KEY(session_id,project_id) REFERENCES sessions(session_id,project_id),
 FOREIGN KEY(project_id,book_version) REFERENCES book_versions(project_id,book_version),
 FOREIGN KEY(session_id,run_id,book_version) REFERENCES runs(session_id,run_id,book_version)
);
CREATE UNIQUE INDEX candidate_once ON events(session_id,candidate_key) WHERE lifecycle='active' AND candidate_key IS NOT NULL;
CREATE INDEX event_range ON events(session_id,lifecycle,start_ms,event_id);
CREATE TABLE event_evidence(
 session_id TEXT NOT NULL, event_id TEXT NOT NULL, evidence_id TEXT NOT NULL,
 relation TEXT NOT NULL CHECK(relation IN ('support','context')),
 PRIMARY KEY(session_id,event_id,evidence_id),
 FOREIGN KEY(session_id,event_id) REFERENCES events,
 FOREIGN KEY(session_id,evidence_id) REFERENCES evidence
);
CREATE INDEX reverse_links ON event_evidence(session_id,evidence_id);
CREATE TABLE lineage(
 session_id TEXT NOT NULL, parent_id TEXT NOT NULL, child_id TEXT NOT NULL,
 op TEXT NOT NULL CHECK(op IN ('merge','split','recode')), reason TEXT NOT NULL,
 PRIMARY KEY(session_id,parent_id,child_id), CHECK(parent_id<>child_id),
 FOREIGN KEY(session_id,parent_id) REFERENCES events,
 FOREIGN KEY(session_id,child_id) REFERENCES events
);
CREATE TABLE proposals(
 session_id TEXT NOT NULL, proposal_id TEXT NOT NULL, event_id TEXT NOT NULL,
 book_version TEXT NOT NULL, run_id TEXT NOT NULL,
 method TEXT NOT NULL CHECK(method IN ('rule','model','legacy')),
 reason TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL,
 PRIMARY KEY(session_id,proposal_id),
 FOREIGN KEY(session_id,event_id,book_version) REFERENCES events(session_id,event_id,book_version),
 FOREIGN KEY(session_id,run_id,book_version) REFERENCES runs(session_id,run_id,book_version)
);
CREATE INDEX proposal_event ON proposals(session_id,event_id,created_at);
CREATE TABLE reviews(
 session_id TEXT NOT NULL, event_id TEXT NOT NULL, reviewer_id TEXT NOT NULL,
 revision INTEGER NOT NULL CHECK(revision>0), book_version TEXT NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('pending','confirmed','excluded','deferred')),
 actor TEXT NOT NULL CHECK(actor IN ('student','ai','researcher','unknown')),
 note TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL,
 PRIMARY KEY(session_id,event_id,reviewer_id,revision),
 UNIQUE(session_id,event_id,reviewer_id,revision,book_version),
 CHECK(status<>'confirmed' OR actor='student'),
 CHECK(status<>'excluded' OR length(trim(note))>0),
 FOREIGN KEY(session_id,event_id,book_version) REFERENCES events(session_id,event_id,book_version),
 FOREIGN KEY(session_id,reviewer_id) REFERENCES session_reviewers
);
CREATE TABLE review_codes(
 session_id TEXT NOT NULL, event_id TEXT NOT NULL, reviewer_id TEXT NOT NULL,
 revision INTEGER NOT NULL, book_version TEXT NOT NULL, code_id TEXT NOT NULL,
 PRIMARY KEY(session_id,event_id,reviewer_id,revision,code_id),
 FOREIGN KEY(session_id,event_id,reviewer_id,revision,book_version)
 REFERENCES reviews(session_id,event_id,reviewer_id,revision,book_version),
 FOREIGN KEY(book_version,code_id) REFERENCES codes
);
CREATE TABLE submissions(
 session_id TEXT NOT NULL, reviewer_id TEXT NOT NULL, round_no INTEGER NOT NULL CHECK(round_no>0),
 event_hash TEXT NOT NULL, decisions_json TEXT NOT NULL, submitted_at TEXT NOT NULL,
 PRIMARY KEY(session_id,reviewer_id,round_no),
 FOREIGN KEY(session_id,reviewer_id) REFERENCES session_reviewers
);
CREATE TABLE workspace(
 session_id TEXT NOT NULL, reviewer_id TEXT NOT NULL, route TEXT NOT NULL,
 event_id TEXT, media_id TEXT, cursor_ms INTEGER CHECK(cursor_ms>=0),
 filters_json TEXT NOT NULL, updated_at TEXT NOT NULL,
 PRIMARY KEY(session_id,reviewer_id),
 FOREIGN KEY(session_id,reviewer_id) REFERENCES session_reviewers,
 FOREIGN KEY(session_id,event_id) REFERENCES events,
 FOREIGN KEY(session_id,media_id) REFERENCES media
);
CREATE TABLE drafts(
 session_id TEXT NOT NULL, event_id TEXT NOT NULL, reviewer_id TEXT NOT NULL,
 base_revision INTEGER NOT NULL CHECK(base_revision>=0), draft_version INTEGER NOT NULL CHECK(draft_version>0),
 form_json TEXT NOT NULL, updated_at TEXT NOT NULL,
 PRIMARY KEY(session_id,event_id,reviewer_id),
 FOREIGN KEY(session_id,event_id) REFERENCES events,
 FOREIGN KEY(session_id,reviewer_id) REFERENCES session_reviewers
);
CREATE TABLE export_snapshots(
 snapshot_id TEXT PRIMARY KEY NOT NULL, session_id TEXT NOT NULL,
 reviewer_id TEXT NOT NULL, filter_json TEXT NOT NULL, manifest_json TEXT NOT NULL,
 sha256 TEXT NOT NULL, created_at TEXT NOT NULL,
 FOREIGN KEY(session_id,reviewer_id) REFERENCES session_reviewers
);
CREATE TABLE import_batches(
 batch_id TEXT PRIMARY KEY NOT NULL, project_id TEXT NOT NULL REFERENCES projects,
 source_type TEXT NOT NULL CHECK(source_type IN ('lab','v3','blind','backup')),
 checksum TEXT NOT NULL, namespace TEXT NOT NULL, summary_json TEXT NOT NULL,
 created_at TEXT NOT NULL, UNIQUE(project_id,source_type,checksum)
);
CREATE TABLE import_map(
 batch_id TEXT NOT NULL REFERENCES import_batches,
 source_kind TEXT NOT NULL, source_id TEXT NOT NULL, session_id TEXT REFERENCES sessions,
 target_id TEXT, result TEXT NOT NULL CHECK(result IN ('created','matched','conflict','skipped')),
 detail_json TEXT NOT NULL,
 PRIMARY KEY(batch_id,source_kind,source_id)
);
CREATE TABLE requests(
 request_id TEXT PRIMARY KEY NOT NULL, scope TEXT NOT NULL, body_hash TEXT NOT NULL,
 response_json TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE audit_log(
 audit_id INTEGER PRIMARY KEY, request_id TEXT NOT NULL REFERENCES requests,
 project_id TEXT REFERENCES projects, session_id TEXT, reviewer_id TEXT,
 action TEXT NOT NULL, entity_key TEXT NOT NULL, delta_json TEXT NOT NULL, created_at TEXT NOT NULL,
 CHECK(session_id IS NULL OR project_id IS NOT NULL),
 CHECK(reviewer_id IS NULL OR session_id IS NOT NULL),
 FOREIGN KEY(session_id,project_id) REFERENCES sessions(session_id,project_id),
 FOREIGN KEY(session_id,reviewer_id) REFERENCES session_reviewers
);
CREATE INDEX audit_entity ON audit_log(session_id,entity_key,audit_id);
CREATE VIEW latest_reviews AS
 SELECT r.* FROM reviews r WHERE NOT EXISTS (
 SELECT 1 FROM reviews n WHERE n.session_id=r.session_id AND n.event_id=r.event_id
 AND n.reviewer_id=r.reviewer_id AND n.revision>r.revision);
CREATE VIEW eligible_reviews AS
 SELECT r.* FROM latest_reviews r JOIN events e USING(session_id,event_id)
 JOIN sessions s USING(session_id)
 WHERE e.lifecycle='active' AND s.demo=0 AND r.status='confirmed' AND r.actor='student'
 AND EXISTS(SELECT 1 FROM review_codes c WHERE c.session_id=r.session_id AND c.event_id=r.event_id
 AND c.reviewer_id=r.reviewer_id AND c.revision=r.revision)
 AND EXISTS(SELECT 1 FROM event_evidence j JOIN evidence x USING(session_id,evidence_id)
 WHERE j.session_id=r.session_id AND j.event_id=r.event_id AND j.relation='support'
 AND x.actor IN ('student','unknown') AND
 ((e.start_ms IS NULL AND x.start_ms IS NULL) OR
 (e.start_ms<x.end_ms AND e.end_ms>x.start_ms)));
CREATE TRIGGER block_update_reviews BEFORE UPDATE ON reviews BEGIN SELECT RAISE(ABORT,'immutable reviews'); END;
CREATE TRIGGER block_delete_reviews BEFORE DELETE ON reviews BEGIN SELECT RAISE(ABORT,'immutable reviews'); END;
CREATE TRIGGER block_update_review_codes BEFORE UPDATE ON review_codes BEGIN SELECT RAISE(ABORT,'immutable review_codes'); END;
CREATE TRIGGER block_delete_review_codes BEFORE DELETE ON review_codes BEGIN SELECT RAISE(ABORT,'immutable review_codes'); END;
CREATE TRIGGER block_update_submissions BEFORE UPDATE ON submissions BEGIN SELECT RAISE(ABORT,'immutable submissions'); END;
CREATE TRIGGER block_delete_submissions BEFORE DELETE ON submissions BEGIN SELECT RAISE(ABORT,'immutable submissions'); END;
CREATE TRIGGER block_update_proposals BEFORE UPDATE ON proposals BEGIN SELECT RAISE(ABORT,'immutable proposals'); END;
CREATE TRIGGER block_delete_proposals BEFORE DELETE ON proposals BEGIN SELECT RAISE(ABORT,'immutable proposals'); END;
CREATE TRIGGER block_update_audit_log BEFORE UPDATE ON audit_log BEGIN SELECT RAISE(ABORT,'immutable audit_log'); END;
CREATE TRIGGER block_delete_audit_log BEFORE DELETE ON audit_log BEGIN SELECT RAISE(ABORT,'immutable audit_log'); END;
CREATE TRIGGER block_update_book_versions BEFORE UPDATE ON book_versions BEGIN SELECT RAISE(ABORT,'immutable book_versions'); END;
CREATE TRIGGER block_delete_book_versions BEFORE DELETE ON book_versions BEGIN SELECT RAISE(ABORT,'immutable book_versions'); END;
CREATE TRIGGER block_update_codes BEFORE UPDATE ON codes BEGIN SELECT RAISE(ABORT,'immutable codes'); END;
CREATE TRIGGER block_delete_codes BEFORE DELETE ON codes BEGIN SELECT RAISE(ABORT,'immutable codes'); END;
CREATE TRIGGER block_update_evidence BEFORE UPDATE ON evidence BEGIN SELECT RAISE(ABORT,'immutable evidence'); END;
CREATE TRIGGER block_delete_evidence BEFORE DELETE ON evidence BEGIN SELECT RAISE(ABORT,'immutable evidence'); END;
CREATE TRIGGER block_update_lineage BEFORE UPDATE ON lineage BEGIN SELECT RAISE(ABORT,'immutable lineage'); END;
CREATE TRIGGER block_delete_lineage BEFORE DELETE ON lineage BEGIN SELECT RAISE(ABORT,'immutable lineage'); END;
CREATE TRIGGER block_update_export_snapshots BEFORE UPDATE ON export_snapshots BEGIN SELECT RAISE(ABORT,'immutable export_snapshots'); END;
CREATE TRIGGER block_delete_export_snapshots BEFORE DELETE ON export_snapshots BEGIN SELECT RAISE(ABORT,'immutable export_snapshots'); END;
CREATE TRIGGER block_update_requests BEFORE UPDATE ON requests BEGIN SELECT RAISE(ABORT,'immutable requests'); END;
CREATE TRIGGER block_delete_requests BEFORE DELETE ON requests BEGIN SELECT RAISE(ABORT,'immutable requests'); END;
CREATE TRIGGER review_next BEFORE INSERT ON reviews BEGIN
 SELECT CASE WHEN NEW.revision <> 1+COALESCE((SELECT MAX(revision) FROM reviews
 WHERE session_id=NEW.session_id AND event_id=NEW.event_id AND reviewer_id=NEW.reviewer_id),0)
 THEN RAISE(ABORT,'revision conflict') END;
 SELECT CASE WHEN EXISTS (SELECT 1 FROM events WHERE session_id=NEW.session_id AND event_id=NEW.event_id
 AND lifecycle<>'active') THEN RAISE(ABORT,'inactive event') END;
END;
CREATE TRIGGER only_confirmed_codes BEFORE INSERT ON review_codes BEGIN
 SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM latest_reviews WHERE session_id=NEW.session_id
 AND event_id=NEW.event_id AND reviewer_id=NEW.reviewer_id AND revision=NEW.revision AND status='confirmed')
 THEN RAISE(ABORT,'not a confirmed current review') END;
END;
PRAGMA user_version=12;
COMMIT;
