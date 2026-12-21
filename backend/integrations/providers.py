"""Model provider adapters (A06).

Only outbound HTTP lives here.  Keys are resolved from local credentials
(environment variable or macOS Keychain) and never touch the database, logs or
exports.  A connection test always sends a tiny synthetic request that carries
no student material.
"""
from __future__ import annotations

import base64
import ctypes
import hashlib
import json
import os
import subprocess
import sys
import urllib.error
import urllib.request
from typing import Any

QWEN_ENDPOINT = "https://maas.qianwenaiapi.com/compatible-mode/v1"
QWEN_MODEL = "qwen3.8-omni-flash"
QWEN_ALIAS_PREFIX = "qwen-omni:"

# 64×64 合成纯色图，避免小图低于视觉模型的尺寸要求。
_SYNTHETIC_PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAeklEQVR4nO3PUQkAIBTAwBfLTKYyqiH8OITBAtxm7fN1wwUNaEEDWtCAFjSgBQ1oQQNa0IAWNKAFDWhBA1rQgBY0oAUNaEEDWtCAFjSgBQ1oQQNa0IAWNKAFDWhBA1rQgBY0oAUNaEEDWtCAFjSgBQ1oQQNa0IAWPHYBJEYhLZSYZ7QAAAAASUVORK5CYII="
)

TIMEOUT_SECONDS = 60


def managed_alias(config_id: str, endpoint: str) -> str:
    return f"model:{config_id}:{hashlib.sha256(endpoint.encode()).hexdigest()}"


def qwen_keychain(alias: str, new_key: str | None = None, *, delete: bool = False) -> str | None:
    """使用系统 API 读写专用凭据，不把密钥作为进程参数或临时文件传递。"""
    if sys.platform != "darwin":
        raise RuntimeError("保存密钥需要 macOS 钥匙串，可改用环境变量配置。")
    security = ctypes.CDLL("/System/Library/Frameworks/Security.framework/Security")
    core = ctypes.CDLL("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
    service = b"xingji.models" if alias.startswith("model:") else b"xingji.qwen"
    account = alias.encode()
    chain = ctypes.c_void_p()
    # 部分 macOS 环境无法枚举默认搜索列表。读写始终使用同一把默认钥匙串。
    if security.SecKeychainCopyDefault(ctypes.byref(chain)) != 0 or not chain.value:
        raise RuntimeError("没有可用的默认钥匙串。")
    args = (chain, len(service), service, len(account), account)
    length, data, item = ctypes.c_uint32(), ctypes.c_void_p(), ctypes.c_void_p()
    try:
        status = security.SecKeychainFindGenericPassword(
            *args, ctypes.byref(length) if new_key is None and not delete else None,
            ctypes.byref(data) if new_key is None and not delete else None, ctypes.byref(item))
        if delete:
            if status == -25300 or (status == 0 and security.SecKeychainItemDelete(item) == 0):
                return None
            raise RuntimeError("无法移除本机凭据")
        if new_key is None:
            if status == -25300:  # errSecItemNotFound
                return None
            if status == 0:
                return ctypes.string_at(data, length.value).decode()
        else:
            raw = new_key.encode()
            if status == -25300:
                status = security.SecKeychainAddGenericPassword(*args, len(raw), raw, None)
            elif status == 0:
                status = security.SecKeychainItemModifyAttributesAndData(item, None, len(raw), raw)
            if status == 0:
                return None
        raise RuntimeError(f"无法访问 macOS 钥匙串（{status}），请解锁并允许行迹访问。")
    finally:
        if data.value:
            security.SecKeychainItemFreeContent(None, data)
        if item.value:
            core.CFRelease(item)
        core.CFRelease(chain)


def resolve_key(alias: str, endpoint: str = "") -> str | None:
    """密钥只从本机凭据读取：优先环境变量 XINGJI_KEY_<别名>，其次 macOS 钥匙串。"""
    alias = (alias or "").strip()
    if not alias:
        return None
    if alias.startswith("model:"):
        if alias != managed_alias(alias.split(":")[1], endpoint):
            raise RuntimeError("服务地址已变化，请重新填写密钥。")
        return qwen_keychain(alias)
    if alias.startswith(QWEN_ALIAS_PREFIX):
        if endpoint != QWEN_ENDPOINT:
            raise RuntimeError("界面保存的千问密钥仅可用于千问官方接口。")
        return qwen_keychain(alias)
    env_name = "XINGJI_KEY_" + "".join(c.upper() if c.isalnum() else "_" for c in alias)
    value = os.environ.get(env_name, "").strip()
    if value:
        return value
    if sys.platform == "darwin":
        try:
            proc = subprocess.run(
                ["security", "find-generic-password", "-s", "xingji", "-a", alias, "-w"],
                capture_output=True, text=True, timeout=10,
            )
            if proc.returncode == 0 and proc.stdout.strip():
                return proc.stdout.strip()
        except (OSError, subprocess.TimeoutExpired):
            return None
    return None


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


class AccountArrearage(RuntimeError):
    """Only expose a fixed local explanation, never a provider response body."""

    def __init__(self):
        super().__init__("千问返回 Arrearage，请检查 API Key 所属账号的欠费和余额，恢复后重新测试连接。")


def _post_json(endpoint: str, api_key: str, payload: dict[str, Any]) -> dict[str, Any]:
    url = endpoint if endpoint.endswith("/chat/completions") else endpoint.rstrip("/") + "/chat/completions"
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(url, data=body, method="POST", headers={
        "Content-Type": "application/json",
        "Authorization": f"Bearer {api_key}",
    })
    try:
        timeout = 300 if payload.get("model") == QWEN_MODEL and "max_tokens" not in payload else TIMEOUT_SECONDS
        with urllib.request.build_opener(_NoRedirect).open(req, timeout=timeout) as response:
            result = json.loads(response.read())
            if not isinstance(result, dict):
                raise RuntimeError("模型服务返回格式异常")
            return result
    except urllib.error.HTTPError as exc:
        try:
            if payload.get("model") == QWEN_MODEL and exc.code in (400, 402, 403):
                data = json.loads(exc.read(8192))
                error = data.get("error", data) if isinstance(data, dict) else None
                if isinstance(error, dict) and "Arrearage" in (error.get("code"), error.get("type")):
                    raise AccountArrearage() from None
        except (OSError, ValueError):
            pass
        finally:
            exc.close()
        hint = {400:"请求参数有误，请检查模型和输入类型", 401:"API Key 无效或与服务地址不匹配",
                403:"当前账号无模型权限，请检查开通状态", 404:"请检查服务地址和模型 ID",
                429:"请求受限，请检查配额或稍后重试"}.get(exc.code,"模型服务请求失败")
        raise RuntimeError(f"HTTP {exc.code} · {hint}") from None
    except TimeoutError:
        raise RuntimeError("请求超时，请检查服务地址与网络") from None
    except OSError:
        raise RuntimeError("无法连接模型服务，请检查网络、域名和代理设置") from None
    except ValueError:
        raise RuntimeError("模型服务未返回有效 JSON，请检查服务地址") from None


def _text_part(prompt: str) -> dict[str, Any]:
    return {"type": "text", "text": prompt}


def _image_part() -> dict[str, str]:
    return {"type": "image_url", "image_url": {"url": "data:image/png;base64," + base64.b64encode(_SYNTHETIC_PNG).decode()}}


def test_connection(provider: str, endpoint: str, model_id: str, key_alias: str,
                    multimodal: bool) -> tuple[bool, str]:
    """连接测试只用固定合成内容。"""
    if provider not in ("qwen", "doubao", "compatible"):
        return False, "不支持该模型接口"
    if not endpoint.strip() or not model_id.strip():
        return False, "请先填写服务地址与模型 ID"
    try:
        api_key = resolve_key(key_alias, endpoint)
    except (RuntimeError, OSError):
        return False, "无法读取本机凭据，请检查钥匙串权限和服务地址"
    if not api_key:
        if key_alias.startswith((QWEN_ALIAS_PREFIX, "model:")):
            return False, "未在本机钥匙串找到密钥，请在「编辑」中重新填写。"
        return False, (f"未在本机找到密钥别名「{key_alias}」。可设置环境变量 XINGJI_KEY_{key_alias.upper()}，"
                       "或存入钥匙串（服务名 xingji）。密钥不会写入项目。")
    return probe(endpoint, model_id, api_key, multimodal)


def probe(endpoint: str, model_id: str, api_key: str, multimodal: bool) -> tuple[bool, str]:
    content = [_text_part("这是一次连接测试，请只回复：已连接。")]
    if multimodal:
        content.append(_image_part())
    try:
        result = _post_json(endpoint.strip(), api_key, {
            "model": model_id.strip(),
            "messages": [{"role": "user", "content": content if multimodal else content[0]["text"]}],
            "max_tokens": 64,
            **({"reasoning_effort": "none", "stream": False} if model_id == QWEN_MODEL else {}),
        })
        text = result["choices"][0]["message"]["content"]
        if not isinstance(text, str) or not text.strip():
            return False, "服务已连通，但返回内容为空；请检查模型标识是否正确"
        return True, "图文连接测试通过" if multimodal else "文字连接测试通过"
    except (KeyError, IndexError, TypeError):
        return False, "模型服务返回格式异常，未收到有效回复"
    except RuntimeError as exc:
        return False, str(exc)


class InvalidReply(ValueError):
    """Only fixed local messages may be surfaced to the researcher."""

    def __init__(self, code: str, message: str, index: int | None = None):
        super().__init__(message)
        self.code = code
        self.index = index


def _reply_text(result: dict[str, Any]) -> str:
    choices = result.get("choices")
    if not isinstance(choices, list) or not choices or not isinstance(choices[0], dict):
        raise InvalidReply("NO_CHOICE", "模型服务没有返回可用的分析结果")
    choice = choices[0]
    finish = choice.get("finish_reason")
    if finish in ("length", "max_tokens"):
        raise InvalidReply("TRUNCATED", "模型输出达到长度上限，请缩短选段后重新预览")
    if finish == "content_filter":
        raise InvalidReply("FILTERED", "模型服务拦截了本次输出")
    if finish not in (None, "stop"):
        raise InvalidReply("INCOMPLETE", "模型未正常结束输出")
    message = choice.get("message")
    content = message.get("content") if isinstance(message, dict) else None
    if isinstance(content, list):
        if not all(isinstance(part, dict) and part.get("type") == "text"
                   and isinstance(part.get("text"), str) for part in content):
            raise InvalidReply("CONTENT_TYPE", "模型返回的内容包含无法解析的非文本部分")
        content = "".join(part["text"] for part in content)
    if not isinstance(content, str) or not content.strip():
        raise InvalidReply("EMPTY", "模型没有返回分析文本")
    return content.strip()


def complete(provider: str, endpoint: str, model_id: str, key_alias: str,
             prompt: str, images: list[bytes] | None = None, *, video: bytes | None = None) -> str:
    """真实调用：发送提示词及预览确认的截图或音视频。调用前必须已由人工确认外发范围。"""
    if provider not in ("qwen", "doubao", "compatible"):
        raise RuntimeError("不支持该模型接口")
    api_key = resolve_key(key_alias, endpoint)
    if not api_key:
        raise RuntimeError(f"未找到密钥别名「{key_alias}」对应的本机凭据")
    content: list[dict[str, Any]] = [_text_part(prompt)]
    for image in images or []:
        content.append({"type": "image_url",
                        "image_url": {"url": "data:image/png;base64," + base64.b64encode(image).decode()}})
    if video:
        if provider != "qwen" or model_id != QWEN_MODEL or images:
            raise ValueError("不支持此音视频配置")
        content.insert(0, {"type": "video_url", "video_url": {
            "url": "data:video/mp4;base64," + base64.b64encode(video).decode("ascii")}})
    result = _post_json(endpoint.strip(), api_key, {
        "model": model_id.strip(),
        **({"reasoning_effort": "none", "stream": False} if model_id == QWEN_MODEL else {}),
        "messages": [{"role": "user", "content": content if images or video else prompt}],
    })
    return _reply_text(result)
