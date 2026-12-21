"""Model config CRUD, connection tests and prompt template versions (A06/A07).

Rules (REQUIREMENTS N01): no key ever enters the database, logs or exports;
testing sends a synthetic request only; the offline demo stays clearly
separate from real calls; a model becomes current only after a successful
connection test.
"""
from __future__ import annotations

import json
import threading
from typing import Any
from urllib.parse import urlsplit

from backend.integrations import providers
from backend.storage.db import canonical, new_id, now, one, reading, remember_request, replay_request, require_one, rows, transaction, workspace_id
from backend.errors import ApiError

PROVIDERS = {"compatible": "OpenAI 兼容", "qwen": "通义千问", "doubao": "豆包", "offline": "离线演示"}
_qwen_lock = threading.Lock()

# A07 内置首版提示词模板：修改永不覆盖，只能生成新版本。
DEFAULT_PROMPT_NAME = "默认编码模板"
DEFAULT_PROMPT_TEMPLATE = (
    "你是一名行为编码研究助手。下面是同一学生在一段任务录屏中的证据材料（口述转写、屏幕文字或对话摘录），"
    "以及当前编码体系的指标定义。请针对每条证据：\n"
    "1. 判断该证据是否支持某个行为指标；证据不足时明确说「证据不足，不编码」，不要猜测。\n"
    "2. 给出建议的编码代号、时间位置和判断理由；理由必须引用原文或画面中的具体内容。\n"
    "3. 主体归属存疑时标注「主体未知，需人工回看」。\n"
    "不要把屏幕上的 AI 输出推断为学生行为。输出为简洁的条目列表。"
)


def _config_row(config: dict[str, Any]) -> dict[str, Any]:
    """对外投影：绝不包含任何密钥内容，只保留别名。"""
    return {"config_id": config["config_id"], "provider": config["provider"],
            "provider_name": PROVIDERS.get(config["provider"], config["provider"]),
            "name": config["name"], "endpoint": config["endpoint"], "model_id": config["model_id"],
            "key_alias": config["key_alias"], "multimodal": bool(config["multimodal"]),
            "is_current": bool(config["is_current"]), "status": config["status"],
            "last_tested_at": config["last_tested_at"], "last_test_ok": None if config["last_test_ok"] is None else bool(config["last_test_ok"]),
            "last_test_note": config["last_test_note"], "created_at": config["created_at"],
            "updated_at": config["updated_at"]}


def list_models() -> dict[str, Any]:
    with reading() as conn:
        configs = rows(conn, "SELECT * FROM model_configs ORDER BY created_at, config_id")
        current = one(conn, "SELECT config_id FROM model_configs WHERE is_current=1")
        current_prompt = one(conn, "SELECT * FROM prompt_versions WHERE is_active=1")
        prompts = rows(conn, "SELECT * FROM prompt_versions ORDER BY name, version_no")
    return {"models": [_config_row(c) for c in configs],
            "current_model": current["config_id"] if current else "offline",
            "prompts": [{"prompt_id": p["prompt_id"], "name": p["name"], "version_no": p["version_no"],
                         "template": p["template"], "is_active": bool(p["is_active"]), "note": p["note"],
                         "created_at": p["created_at"]} for p in prompts],
            "current_prompt": current_prompt["prompt_id"] if current_prompt else None}


def connect_qwen(key: str, save: bool, request_id: str) -> dict[str, Any]:
    """仅在合成测试通过后保存。业务库和请求回放表都不接收密钥。"""
    if not isinstance(key, str) or type(save) is not bool:
        raise ApiError(422, "请填写千问 API Key", "INVALID_KEY")
    key = key.strip()
    if not (8 <= len(key) <= 512 and key.isascii() and key.isprintable() and " " not in key):
        raise ApiError(422, "请粘贴完整的千问 API Key，不要包含空格或换行。", "INVALID_KEY")
    scope, options = "model:qwen:connect", {"save": save}
    with _qwen_lock:
        with reading() as conn:
            replay = replay_request(conn, request_id, scope, options)
            if replay is not None:
                return replay
        ok, note = providers.probe(providers.QWEN_ENDPOINT, providers.QWEN_MODEL, key, True)
        if not ok:
            raise ApiError(502, note, "QWEN_TEST_FAILED")
        result = {"ok": True, "saved": save, "note": note}
        if save:
            alias = providers.QWEN_ALIAS_PREFIX + workspace_id()
            try:
                providers.qwen_keychain(alias, key)
            except (RuntimeError, OSError):
                raise ApiError(503, "测试通过，但未能写入 macOS 钥匙串。请解锁钥匙串并允许访问后重试。", "KEYCHAIN_FAILED") from None
        with transaction() as conn:
            if save:
                ts = now()
                existing = one(conn, "SELECT config_id FROM model_configs WHERE key_alias=?", (alias,))
                config_id = existing["config_id"] if existing else new_id("MC")
                conn.execute("""INSERT INTO model_configs(config_id,provider,name,endpoint,model_id,key_alias,
                    multimodal,status,last_tested_at,last_test_ok,last_test_note,created_at,updated_at)
                    VALUES(?, 'qwen', '千问 Omni · 音视频', ?, ?, ?, 1, 'tested', ?, 1, ?, ?, ?)
                    ON CONFLICT(config_id) DO UPDATE SET last_tested_at=excluded.last_tested_at,
                    last_test_ok=1, last_test_note=excluded.last_test_note, status='tested', updated_at=excluded.updated_at""",
                    (config_id, providers.QWEN_ENDPOINT, providers.QWEN_MODEL, alias, ts, note, ts, ts))
                result["config_id"] = config_id
            remember_request(conn, request_id, scope, options, result)
        return result


def connect_model(body: dict[str, Any], request_id: str) -> dict[str, Any]:
    """测试成功才修改配置。回放只使用公开字段，已存凭据不能跨地址复用。"""
    fields = ("config_id", "provider", "name", "endpoint", "model_id")
    options = {k: str(body.get(k) or "").strip() for k in fields}
    cid, provider, name, endpoint, model = (options[k] for k in fields)
    multi = options["multimodal"] = bool(body.get("multimodal"))
    key = str(body.get("api_key") or "").strip()
    if provider not in PROVIDERS or provider == "offline" or not name or not model:
        raise ApiError(422, "请填写配置名称、接口类型和模型 ID。", "INVALID_MODEL")
    try:
        url = urlsplit(endpoint)
        valid = (url.hostname and not url.username and not url.password and not url.query and
                 not url.fragment and not any(c.isspace() for c in endpoint) and
                 (url.port is None or url.port > 0) and (url.scheme == "https" or
                 (url.scheme == "http" and url.hostname in ("localhost", "127.0.0.1", "::1"))))
    except ValueError:
        valid = False
    if not valid:
        raise ApiError(422, "请输入不含账号或查询参数的 HTTPS 地址，本机可使用 HTTP。", "INVALID_ENDPOINT")
    if key and (not key.isascii() or not key.isprintable() or " " in key or len(key) > 2048):
        raise ApiError(422, "请检查 API Key 是否含空格或换行。", "INVALID_KEY")
    scope = "model:connect"
    with _qwen_lock:
        with reading() as conn:
            replay = replay_request(conn, request_id, scope, options)
            if replay is not None:
                return replay
            old = require_one(conn, "SELECT * FROM model_configs WHERE config_id=?", (cid,)) if cid else None
        cid = cid or new_id("MC")
        if key:
            alias = providers.managed_alias(cid, endpoint)
            ok, note = providers.probe(endpoint, model, key, multi)
        elif old and old["endpoint"] == endpoint and old["provider"] == provider:
            alias = old["key_alias"]
            ok, note = providers.test_connection(provider, endpoint, model, alias, multi)
        else:
            raise ApiError(422, "新增配置或更换服务地址、接口类型后，请填写 API Key。", "KEY_REQUIRED")
        if not ok:
            raise ApiError(502, note, "MODEL_TEST_FAILED")
        with transaction() as conn:
            ts = now()
            conn.execute("""INSERT INTO model_configs(config_id,provider,name,endpoint,model_id,key_alias,
                multimodal,status,last_tested_at,last_test_ok,last_test_note,created_at,updated_at)
                VALUES(?,?,?,?,?,?,?,'tested',?,1,?,?,?)
                ON CONFLICT(config_id) DO UPDATE SET provider=excluded.provider,name=excluded.name,
                endpoint=excluded.endpoint,model_id=excluded.model_id,key_alias=excluded.key_alias,
                multimodal=excluded.multimodal,status='tested',last_tested_at=excluded.last_tested_at,
                last_test_ok=1,last_test_note=excluded.last_test_note,updated_at=excluded.updated_at""",
                (cid, provider, name, endpoint, model, alias, int(multi), ts, note, ts, ts))
            result = {"config_id": cid, "note": note}
            remember_request(conn, request_id, scope, options, result)
            if key:
                try:
                    providers.qwen_keychain(alias, key)
                except (RuntimeError, OSError):
                    raise ApiError(503, "测试通过，但无法写入 macOS 钥匙串，请解锁后重试。", "KEYCHAIN_FAILED") from None
        return result


def save_model(body: dict[str, Any], request_id: str = "") -> dict[str, Any]:
    config_id = str(body.get("config_id") or "").strip()
    provider = str(body.get("provider") or "").strip()
    name = str(body.get("name") or "").strip()
    endpoint = str(body.get("endpoint") or "").strip()
    model_id = str(body.get("model_id") or "").strip()
    key_alias = str(body.get("key_alias") or "").strip()
    multimodal = bool(body.get("multimodal"))
    if "api_key" in body or key_alias.lower().startswith(("sk-", "bearer ", providers.QWEN_ALIAS_PREFIX, "model:")):
        raise ApiError(422, "这里只能填写普通别名。请在模型编辑窗口填写 API Key。", "INVALID_KEY_ALIAS")
    if provider not in PROVIDERS or provider == "offline":
        raise ApiError(422, "请选择支持的接口类型", "INVALID_PROVIDER")
    if not name:
        raise ApiError(422, "请填写配置名称", "NAME_REQUIRED")
    if not endpoint.startswith(("http://", "https://")):
        raise ApiError(422, "服务地址必须以 http(s):// 开头", "INVALID_ENDPOINT")
    if not model_id:
        raise ApiError(422, "请填写模型 ID 或接入点", "MODEL_ID_REQUIRED")
    if not key_alias:
        raise ApiError(422, "请填写密钥别名（本机环境变量或钥匙串中的名字，不是密钥本身）", "KEY_ALIAS_REQUIRED")
    with transaction() as conn:
        scope = f"model:POST:/api/v1/models:{config_id or 'new'}"
        if request_id:
            replay = replay_request(conn, request_id, scope, body)
            if replay is not None:
                return replay
        ts = now()
        if config_id:
            old = require_one(conn, "SELECT * FROM model_configs WHERE config_id=?", (config_id,), "模型配置不存在")
            if old["key_alias"].startswith((providers.QWEN_ALIAS_PREFIX, "model:")):
                raise ApiError(422, "请通过模型编辑窗口更新配置。", "QWEN_MANAGED")
            conn.execute("""UPDATE model_configs SET provider=?,name=?,endpoint=?,model_id=?,key_alias=?,
                            multimodal=?,status='draft',is_current=0,last_test_ok=NULL,last_tested_at=NULL,last_test_note='',updated_at=? WHERE config_id=?""",
                         (provider, name, endpoint, model_id, key_alias, int(multimodal), ts, config_id))
        else:
            config_id = new_id("MC")
            conn.execute("""INSERT INTO model_configs(config_id,provider,name,endpoint,model_id,key_alias,
                            multimodal,is_current,status,last_tested_at,last_test_ok,last_test_note,created_at,updated_at)
                            VALUES(?,?,?,?,?,?,?,0,'draft',NULL,NULL,'',?,?)""",
                         (config_id, provider, name, endpoint, model_id, key_alias, int(multimodal), ts, ts))
        row = one(conn, "SELECT * FROM model_configs WHERE config_id=?", (config_id,))
        result = {"config": _config_row(row)}
        if request_id:
            remember_request(conn, request_id, scope, body, result)
        return result


def test_model(config_id: str, request_id: str = "") -> dict[str, Any]:
    with transaction() as conn:
        scope = f"model:POST:/api/v1/models/{config_id}/test"
        if request_id:
            replay = replay_request(conn, request_id, scope, {})
            if replay is not None:
                return replay
        config = require_one(conn, "SELECT * FROM model_configs WHERE config_id=?", (config_id,), "模型配置不存在")
        # 测试连接只发送合成请求，绝不携带学生材料（REQUIREMENTS N01）。
        ok, note = providers.test_connection(config["provider"], config["endpoint"],
                                             config["model_id"], config["key_alias"], bool(config["multimodal"]))
        conn.execute("""UPDATE model_configs SET last_tested_at=?,last_test_ok=?,last_test_note=?,
                        status=? WHERE config_id=?""",
                     (now(), int(ok), note, "tested" if ok else "draft", config_id))
        result = {"ok": ok, "note": note, "tested_at": now()}
        if request_id:
            remember_request(conn, request_id, scope, {}, result)
        return result


def activate_model(config_id: str, request_id: str = "") -> dict[str, Any]:
    with transaction() as conn:
        scope = f"model:POST:/api/v1/models/{config_id}/activate"
        if request_id:
            replay = replay_request(conn, request_id, scope, {})
            if replay is not None:
                return replay
        config = require_one(conn, "SELECT * FROM model_configs WHERE config_id=?", (config_id,), "模型配置不存在")
        if not config["last_test_ok"]:
            raise ApiError(422, "连接测试通过后才能设为当前模型", "TEST_REQUIRED")
        if config["provider"] == "offline":
            raise ApiError(422, "离线演示无需激活", "OFFLINE_NO_ACTIVATE")
        conn.execute("UPDATE model_configs SET is_current=0 WHERE is_current=1")
        conn.execute("UPDATE model_configs SET is_current=1,updated_at=? WHERE config_id=?", (now(), config_id))
        result = {"config_id": config_id, "is_current": True, "note": "已设为当前模型。后续智能编码将使用该配置，并在运行记录中标注模型标识与外发范围。"}
        if request_id:
            remember_request(conn, request_id, scope, {}, result)
        return result


def delete_model(config_id: str, request_id: str) -> dict[str, Any]:
    scope = f"model:delete:{config_id}"
    with _qwen_lock, transaction() as conn:
        old = replay_request(conn, request_id, scope, {})
        if old is not None:
            return old
        config = require_one(conn, "SELECT * FROM model_configs WHERE config_id=?", (config_id,), "模型配置不存在")
        alias = config["key_alias"]
        conn.execute("DELETE FROM model_configs WHERE config_id=?", (config_id,))
        result = {"deleted": True, "offline": bool(config["is_current"])}
        remember_request(conn, request_id, scope, {}, result)
        if alias.startswith((providers.QWEN_ALIAS_PREFIX, "model:")) and not one(
                conn, "SELECT 1 FROM model_configs WHERE key_alias=?", (alias,)):
            try:
                providers.qwen_keychain(alias, delete=True)
            except (RuntimeError, OSError):
                raise ApiError(503, "无法移除本机密钥，配置已保留。请解锁钥匙串后重试。", "KEYCHAIN_FAILED") from None
        return result


def use_offline(request_id: str = "") -> dict[str, Any]:
    with transaction() as conn:
        scope = "model:POST:/api/v1/models/offline"
        if request_id:
            replay = replay_request(conn, request_id, scope, {})
            if replay is not None:
                return replay
        conn.execute("UPDATE model_configs SET is_current=0 WHERE is_current=1")
        result = {"config_id": "offline", "is_current": True, "note": "已切回离线模式（本机文字规则，不外发任何材料）。"}
        if request_id:
            remember_request(conn, request_id, scope, {}, result)
        return result


def current_model() -> dict[str, Any]:
    """供运行链路查询：当前模型配置与提示词版本。离线时返回 offline。"""
    with reading() as conn:
        config = one(conn, "SELECT * FROM model_configs WHERE is_current=1")
        prompt = one(conn, "SELECT * FROM prompt_versions WHERE is_active=1")
    if not config:
        return {"model": "offline", "prompt_id": prompt["prompt_id"] if prompt else None,
                "prompt_version": prompt["version_no"] if prompt else None}
    return {"model": config["provider"], "config_id": config["config_id"],
            "endpoint": config["endpoint"], "model_id": config["model_id"],
            "key_alias": config["key_alias"], "multimodal": bool(config["multimodal"]),
            "prompt_id": prompt["prompt_id"] if prompt else None,
            "prompt_version": prompt["version_no"] if prompt else None}


def ensure_default_prompt() -> None:
    """初始化内置模板 v1（幂等）。"""
    with transaction() as conn:
        existing = one(conn, "SELECT * FROM prompt_versions WHERE name=? AND version_no=1", (DEFAULT_PROMPT_NAME,))
        if not existing:
            conn.execute("""INSERT INTO prompt_versions(prompt_id,version_no,name,template,is_active,note,created_at)
                            VALUES(?,?,?,?,1,'内置首版，可复制修改生成新版本',?)""",
                         (new_id("PT"), 1, DEFAULT_PROMPT_NAME, DEFAULT_PROMPT_TEMPLATE, now()))


def save_prompt(body: dict[str, Any], request_id: str = "") -> dict[str, Any]:
    """A07：修改模板永不覆盖旧版，总是生成 version_no+1 的新版本。"""
    base_prompt_id = str(body.get("base_prompt_id") or "").strip()
    template = str(body.get("template") or "").strip()
    name = str(body.get("name") or DEFAULT_PROMPT_NAME).strip() or DEFAULT_PROMPT_NAME
    note = str(body.get("note") or "").strip()
    activate = bool(body.get("activate", True))
    if not template or len(template) < 10:
        raise ApiError(422, "提示词模板不能为空（至少 10 个字符）", "INVALID_TEMPLATE")
    with transaction() as conn:
        scope = f"prompt:POST:/api/v1/prompts:{base_prompt_id or 'new'}"
        if request_id:
            replay = replay_request(conn, request_id, scope, body)
            if replay is not None:
                return replay
        ts = now()
        if base_prompt_id:
            base = require_one(conn, "SELECT * FROM prompt_versions WHERE prompt_id=?", (base_prompt_id,), "基础版本不存在")
            name = base["name"]
            next_version = int(conn.execute("SELECT COALESCE(MAX(version_no),0)+1 FROM prompt_versions WHERE name=?",
                                            (name,)).fetchone()[0])
        else:
            next_version = int(conn.execute("SELECT COALESCE(MAX(version_no),0)+1 FROM prompt_versions WHERE name=?",
                                            (name,)).fetchone()[0])
        prompt_id = new_id("PT")
        if activate:
            conn.execute("UPDATE prompt_versions SET is_active=0")
        conn.execute("""INSERT INTO prompt_versions(prompt_id,version_no,name,template,is_active,note,created_at)
                        VALUES(?,?,?,?,?,?,?)""",
                     (prompt_id, next_version, name, template, int(activate), note or f"基于既有版本修改生成 v{next_version}", ts))
        result = {"prompt_id": prompt_id, "version_no": next_version, "name": name, "is_active": activate}
        if request_id:
            remember_request(conn, request_id, scope, body, result)
        return result


def activate_prompt(prompt_id: str, request_id: str = "") -> dict[str, Any]:
    """A07：允许重新选用旧版本；运行记录会标注实际使用的版本。"""
    with transaction() as conn:
        scope = f"prompt:POST:/api/v1/prompts/{prompt_id}/activate"
        if request_id:
            replay = replay_request(conn, request_id, scope, {})
            if replay is not None:
                return replay
        prompt = require_one(conn, "SELECT * FROM prompt_versions WHERE prompt_id=?", (prompt_id,), "提示词版本不存在")
        conn.execute("UPDATE prompt_versions SET is_active=0")
        conn.execute("UPDATE prompt_versions SET is_active=1 WHERE prompt_id=?", (prompt_id,))
        result = {"prompt_id": prompt_id, "version_no": prompt["version_no"], "is_active": True}
        if request_id:
            remember_request(conn, request_id, scope, {}, result)
        return result
