"""Workspace-level settings (A02/A03/A13) with additive defaults.

Settings only affect future choices; they never move files or rewrite history.
"""
from __future__ import annotations

import json
from typing import Any

from backend.storage.db import canonical, now, remember_request, replay_request, reading, transaction
from backend.errors import ApiError

# 默认值与 REQUIREMENTS/UI_DESIGN 一致：材料默认引用、默认 10 分钟、全部复核、查漏默认关闭。
DEFAULTS: dict[str, Any] = {
    "media_save_mode": "reference",       # reference=引用原文件；copy=复制进项目
    "clip_default_minutes": 10,
    "review_default_scope": "all",        # all=全部复核；sample=抽样；custom=自定义
    "missed_check_enabled": False,        # 手动检查遗漏：默认关闭，仅手动触发
    "backup_include_media": False,        # 项目备份是否附带媒体副本
    "ui_density": "comfortable",          # 界面：常规密度
}

KEY_VALIDATORS: dict[str, Any] = {
    "media_save_mode": ("reference", "copy"),
    "clip_default_minutes": (1, 5, 10, 15, 20, 30, 60),
    "review_default_scope": ("all", "sample", "custom"),
    "missed_check_enabled": (True, False),
    "backup_include_media": (True, False),
    "ui_density": ("comfortable", "compact"),
}

REQUEST_SCOPE = "settings:PUT:/api/v1/settings"


def _settings_from_conn(conn) -> dict[str, Any]:
    merged = dict(DEFAULTS)
    for row in conn.execute("SELECT key, value_json FROM settings").fetchall():
        key = row["key"] if isinstance(row, dict) else row[0]
        value = row["value_json"] if isinstance(row, dict) else row[1]
        if key in DEFAULTS:
            merged[key] = json.loads(value)
    return merged


def get_settings() -> dict[str, Any]:
    with reading() as conn:
        return _settings_from_conn(conn)


def update_settings(body: dict[str, Any], request_id: str = "") -> dict[str, Any]:
    if not isinstance(body, dict) or not body:
        raise ApiError(422, "设置内容必须是包含至少一项的对象", "INVALID_SETTINGS")
    unknown = [k for k in body if k not in KEY_VALIDATORS]
    if unknown:
        raise ApiError(422, f"不支持的设置项: {', '.join(sorted(unknown))}", "INVALID_SETTINGS", ",".join(sorted(unknown)))
    invalid = {k: (v, allowed) for k, v in body.items()
               for allowed in [KEY_VALIDATORS[k]] if v not in allowed}
    if invalid:
        raise ApiError(422, f"设置值超出允许范围: {canonical({k: str(v) for k, (v, _a) in invalid.items()})}", "INVALID_SETTINGS")
    with transaction() as conn:
        if request_id:
            replay = replay_request(conn, request_id, REQUEST_SCOPE, body)
            if replay is not None:
                return replay
        ts = now()
        for key, value in body.items():
            conn.execute("""INSERT INTO settings(key, value_json, updated_at) VALUES(?,?,?)
                            ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at""",
                         (key, canonical(value), ts))
        # 必须在同一事务连接内读取，否则未提交的写入对独立只读连接不可见。
        result = {"updated": sorted(body), "settings": _settings_from_conn(conn), "updated_at": ts}
        if request_id:
            remember_request(conn, request_id, REQUEST_SCOPE, body, result)
        return result
