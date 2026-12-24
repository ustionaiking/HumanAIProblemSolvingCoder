"""S1: in-process ASGI checks with a synthetic recording and a stubbed provider."""
import asyncio
import base64
import io
import json
import os
import subprocess
import sys
import tempfile
import uuid
from pathlib import Path
from unittest.mock import patch
from urllib.parse import urlsplit

from openpyxl import Workbook, load_workbook


async def request(app, method, url, body=None, request_id=None, *, byte_range=None):
    raw = isinstance(body, bytes)
    data = body if raw else json.dumps(body or {}).encode()
    parts = urlsplit(url)
    messages = []

    async def receive():
        nonlocal data
        if data is None:
            await asyncio.Future()
        value, data = data, None
        return {"type": "http.request", "body": value, "more_body": False}

    async def send(message):
        if byte_range is not None and message["type"] == "http.response.start":
            assert message["status"] == 206
            assert int(dict(message["headers"])[b"content-length"]) == byte_range[1]-byte_range[0]+1
        messages.append(message)

    headers = [(b"x-xingji", b"1"), (b"x-request-id", (request_id or uuid.uuid4().hex).encode()),
               (b"content-type", b"application/octet-stream" if raw else b"application/json"),
               (b"content-length", str(len(data)).encode()), (b"host", b"localhost")]
    if byte_range is not None:
        headers.append((b"range", b"bytes=%d-%d" % byte_range))
    await app({"type":"http", "asgi":{"version":"3.0"}, "method":method, "scheme":"http",
               "path":parts.path, "query_string":parts.query.encode(), "headers":headers,
               "client":("127.0.0.1",1), "server":("localhost",80), "http_version":"1.1"}, receive, send)
    payload = b"".join(m.get("body", b"") for m in messages)
    if b"application/json" in dict(messages[0]["headers"]).get(b"content-type", b""):
        payload = json.loads(payload)
    return messages[0]["status"], payload


def excel(parent=""):
    wb = Workbook()
    wb.active.append(["编号","指标名称","定义","父级编号","正例","反例"])
    wb.active.append(["X","陈述","说明方案",parent,"列出选择","无内容"])
    wb.active.append(["Y","比较","明确说明区别","X","比较两种方案","仅做选择"])
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


def check_qwen(call, providers, data_dir):
    """Exercise the actual HTTP adapter with synthetic credentials and no outbound requests."""
    from urllib.error import HTTPError

    route = "/api/v1/models/qwen/connect"
    secret = uuid.uuid4().hex
    body = {"api_key": secret, "save": True}
    reply = json.dumps({"choices": [{"message": {"content": "已连接"}}]}).encode()
    with patch.object(providers, "qwen_keychain") as keychain, \
            patch("urllib.request.OpenerDirector.open") as http:
        call("POST", route, {**body, "endpoint": "https://example.invalid"}, 422)
        call("POST", "/api/v1/models", {"provider":"qwen", "key_alias":"sk-"+secret}, 422)
        assert not http.called
        http.return_value = io.BytesIO(reply)
        assert not call("POST", route, {**body, "save": False})["saved"]
        req = http.call_args.args[0]
        assert req.full_url == "https://maas.qianwenaiapi.com/compatible-mode/v1/chat/completions"
        assert req.get_header("Authorization") == "Bearer " + secret and secret.encode() not in req.data
        payload = json.loads(req.data)
        assert payload["model"] == "qwen3.8-omni-flash" and payload["stream"] is False
        assert payload["reasoning_effort"] == "none" and payload["max_tokens"] == 64
        content = payload["messages"][0]["content"]
        assert len(content) == 2 and content[1] == providers._image_part()
        assert not keychain.called and not call("GET", "/api/v1/models")["models"]
        http.return_value = io.BytesIO(reply)
        keychain.side_effect = OSError("locked")
        assert call("POST", route, body, 503)["code"] == "KEYCHAIN_FAILED"
        assert not call("GET", "/api/v1/models")["models"]
        keychain.side_effect = None
        http.return_value = io.BytesIO(reply)
        saved = call("POST", route, body)
        config = call("GET", "/api/v1/models")["models"][0]
        assert saved["config_id"] == config["config_id"] and config["last_test_ok"] and not config["is_current"]
        assert keychain.call_args.args == (config["key_alias"], secret)
        keychain.reset_mock()
        http.side_effect = HTTPError(req.full_url, 401, "invalid", {}, io.BytesIO(secret.encode()))
        failure = call("POST", route, body, 502)
        assert "401" in failure["error"] and secret not in str(failure) and not keychain.called
        denied = json.dumps({"error":{"code":"Arrearage","message":secret}}).encode()
        http.side_effect = HTTPError(req.full_url, 400, "bad request", {}, io.BytesIO(denied))
        failure = call("POST", route, body, 502)
        assert "Arrearage" in failure["error"] and secret not in str(failure) and not keychain.called
        assert call("GET", "/api/v1/models")["models"] == [config]
        http.side_effect = None
        http.return_value = io.BytesIO(reply)
        assert call("POST", route, body)["config_id"] == saved["config_id"]
        assert len(call("GET", "/api/v1/models")["models"]) == 1
        keychain.return_value = secret
        http.return_value = io.BytesIO(reply)
        assert call("POST", "/api/v1/models/"+saved["config_id"]+"/test", {})["ok"]
        assert not providers.test_connection("qwen", "https://example.invalid", providers.QWEN_MODEL,
                                             config["key_alias"], True)[0]
        assert all(secret.encode() not in p.read_bytes() for p in data_dir.glob("*.sqlite3*"))
    with patch.object(providers, "resolve_key", return_value=secret), patch("urllib.request.OpenerDirector.open",return_value=io.BytesIO(reply)) as fake:
        endpoint = "https://dashscope.aliyuncs.com/compatible-mode/v1"
        providers.complete("qwen", endpoint, providers.QWEN_MODEL, "synthetic", "合成测试", video=b"test")
        outbound = fake.call_args.args[0]
        assert outbound.full_url == endpoint+"/chat/completions"
        assert json.loads(outbound.data)["messages"][0]["content"][0]["type"] == "video_url"
    print("A06: Qwen synthetic HTTP, test-only, save/update, redaction and failure isolation OK")


def check_compatible(call, providers, data_dir):
    base = "/api/v1/models"
    keys = {}
    def keychain(alias, value=None, *, delete=False):
        if delete:
            return keys.pop(alias)
        if value:
            keys[alias] = value
        return keys[alias]

    reply = {"choices": [{"message": {"content": "ok"}}]}
    with patch.object(providers, "qwen_keychain", keychain), patch.object(providers, "_post_json", return_value=reply) as post:
        secrets = [uuid.uuid4().hex for _ in range(2)]
        ids = []
        for i, secret in enumerate(secrets):
            body = {"provider": "compatible", "endpoint": "https://example.invalid/v1",
                    "model_id": str(i), "name": f"模拟模型{i}", "api_key": secret, "multimodal": bool(i)}
            ids.append(call("POST", base+"/connect", body)["config_id"])
        assert len(keys) == len(set(ids)) == 2
        for cid, secret in zip(ids, secrets):
            assert call("POST", base+"/"+cid+"/test")["ok"]
            assert post.call_args.args[1] == secret
            call("POST", base+"/"+cid+"/activate")
            assert call("GET", base)["current_model"] == cid
        body.update(config_id=ids[-1], api_key="", name="修改名称")
        assert call("POST", base+"/connect", body)["config_id"] == ids[-1]
        before = post.call_count
        call("POST", base+"/connect", {**body, "endpoint": "https://other.invalid"}, 422)
        assert post.call_count == before
        with patch.object(providers, "qwen_keychain", side_effect=RuntimeError()):
            call("POST", base+"/"+ids[0]+"/delete", {}, 503)
        assert len(keys) == 2
        call("POST", base+"/"+ids[0]+"/delete")
        assert len(keys) == 1 and call("GET", base)["current_model"] == ids[1]
        call("POST", base+"/"+ids[1]+"/delete")
        assert not keys and call("GET", base)["current_model"] == "offline"
        call("POST", base+"/offline")
        assert call("GET", base)["current_model"] == "offline"
        assert all(k.encode() not in f.read_bytes() for k in secrets for f in data_dir.glob("*.sqlite3*"))
    print("A06: compatible profiles, separate credentials, activation and endpoint isolation OK")


def check_projects(call):
    base = "/api/v1/projects"
    def create(name):
        return call("POST", base, {"name": name})["project_id"]

    a, b, empty = create("虚构甲"), create("虚构乙"), create("空项目")
    def root(pid):
        return base + "/" + pid
    def report(pid):
        return call("GET", root(pid) + "/analysis")
    def workbook(pid, rev):
        return load_workbook(io.BytesIO(call("GET", root(pid) + "/analysis.xlsx?revision=" + rev)))

    assert not report(empty)["students"] and report(empty)["summary"]["mean"] is None
    assert workbook(empty, report(empty)["revision"])["学生明细"].max_row == 1
    for pid, size, takes in ((a, 3, [2]), (b, 75, [1, 3])):
        entries = [{"alias": f"S{i:02}", "group_name": "样本组" if i == 1 else "未录制组"}
                   for i in range(1, size+1)]
        assert call("POST", root(pid)+"/students", {"items":entries})["added"] == size
        call("POST", root(pid)+"/students", {"items":[{"alias":"S99"},entries[0]]},409)
        assert report(pid)["summary"]["students"] == size
        for i in range(2, size + 1):
            call("POST", root(pid) + "/sessions", {"alias": f"S{i:02}", "reviewer_id": "A"})
        preview = call("POST", root(pid)+"/books/preview?name=test.xlsx", excel())
        book = call("POST", root(pid)+"/books", {"preview_id": preview["preview_id"]})
        for take, amount in enumerate(takes, start=1):
            st = call("POST", "/api/new", {"project_id": pid, "project": "虚构甲" if pid==a else "虚构乙",
                      "student":"S01", "group_name":"样本组", "take_no":take, "reviewer_id":"A",
                      "book_version":book["book_version"]})
            assert all(x["project_id"]==pid for x in st["sessions"])
            assert st["active_book"] == book["book_version"]
            for n in range(amount):
                events=call("POST","/api/add",{"text":f"合成行为{n}", "actor":"student","start":n,"end":n+1})["events"]
                event=next(e for e in events if e["status"]=="pending")
                call("POST","/api/review",{"id":event["id"],"revision":0,"actor":"student",
                     "codes":["X","Y"] if n==0 else ["X"], "status":"confirmed","note":"核对"})
        result=report(pid)
        assert result["summary"] == dict(students=size, included=1, confirmed=sum(takes), pending=0,
                                          mean=sum(takes), sessions=size+len(takes)-1), result["summary"]
        assert len(result["students"][0]["sessions"]) == len(takes)
        assert [m["count"] for m in result["metrics"]] == [sum(takes),len(takes)]
        assert result["groups"][0]["confirmed"] == sum(takes)
        wb=workbook(pid, result["revision"])
        assert wb["学生指标"]["F2"].value == sum(takes) and wb["学生指标"]["F3"].value == len(takes)
        assert wb["项目概览"]["B2"].value==pid and wb["学生明细"].max_row==size+1
        assert wb["学生明细"]["E3"].value is None and wb["编码明细"].max_row==sum(takes)+len(takes)+1
        assert set(row[1] for row in list(wb["编码明细"].values)[1:]) == {t["session_id"] for t in result["students"][0]["sessions"]}
    index = {p["project_id"]:p["student_count"] for p in call("GET", base)["items"]}
    assert [index[a],index[b],index[empty]] == [3,75,0]
    call("POST","/api/switch", {"project_id":a, "id":st["id"]},404)
    assert call("GET","/api/state")["id"]==st["id"]
    call("POST",root(a)+"/sessions",{"student_id":st["student_id"]},404)
    call("POST",root(a)+"/sessions",{"alias":"S99","book_version":book["book_version"]},404)
    assert report(a)["summary"]["students"]==3
    call("POST","/api/new",{"project_id":a,"project":"虚构乙","student":"S01"},404)
    call("GET",root(a)+"/analysis.xlsx?revision="+result["revision"],expected=409)
    call("POST",root(b)+"/sessions",{"alias":"S01","take_no":2},409)
    call("POST",root(b)+"/sessions",{"alias":"S01","take_no":3})
    call("GET",root(b)+"/analysis.xlsx?revision="+result["revision"],expected=409)
    assert report(a)["summary"]["confirmed"] == 2
    call("POST", root(empty)+"/students", {"items":[{"alias":"S00"}]})
    unused = report(empty)["students"][0]["student_id"]
    call("POST", root(empty)+"/students/"+unused+"/delete")
    assert not report(empty)["students"]
    call("POST", root(a)+"/students/"+report(a)["students"][0]["student_id"]+"/delete", {}, 409)
    blank = call("POST",root(empty)+"/sessions",{"alias":"S01"})
    manual=call("POST","/api/add",{"text":"虚构待判断","actor":"student","start":0,"end":1})["events"][0]
    assert report(empty)["summary"]["included"]==0 and report(empty)["summary"]["pending"]==1
    call("POST","/api/review",{"id":manual["id"],"revision":0,"actor":"student","codes":[],
          "status":"excluded","note":"排除"})
    assert report(empty)["summary"]["included"]==1 and report(empty)["summary"]["mean"]==0
    assert call("GET","/api/state")["id"]==blank["session_id"]
    call("POST", root(empty)+"/archive")
    assert call("GET","/api/state")["id"] != blank["session_id"]
    assert empty not in [p["project_id"] for p in call("GET",base)["items"]]
    assert empty in [p["project_id"] for p in call("GET",base+"?archived=true")["items"]]
    call("POST", root(empty)+"/restore")
    assert report(empty)["summary"]["included"] == 1
    print("A01/A11: empty, 3/75 students, repeated takes, multi-label, independent workbooks and stale results OK")


def check_video_replies(call, s, providers, options):
    from backend.services.model_coding import _validate

    route = s + "/model-coding/"
    row = dict(id="V", start_ms="0", end_ms="1000", actor="student", refs=[],
               description="模拟点击", codes=["X"], reason="模拟画面")
    plan = dict(native=True, frames=[], meta=dict(start_ms=10000, end_ms=14000),
                data={"E1": dict(start_ms=11000, end_ms=12000, actor="student")})
    numeric = json.dumps([row]).replace('"X"', '2.10')
    assert _validate(numeric, plan, {"2.10"})["V:10000-11000"]["codes"] == ["2.10"]
    for tag in ("", "json", "JSON"):
        assert _validate(f"```{tag}\n{numeric}\n```", plan, {"2.10"}) == _validate(numeric, plan, {"2.10"})
    assert not _validate("[]", plan, set())
    bare = {k: v for k, v in row.items() if k not in ("reason", "codes")}
    extract = {**plan, "meta": {**plan["meta"], "extract_only": True}}
    assert _validate(json.dumps([bare]), extract, set())["V:10000-11000"]["codes"] == []
    for raw, expected in [
        (numeric, "UNKNOWN_CODE"), ("[", "INVALID_JSON"), ("{}", "NOT_ARRAY"),
        ("说明\n[]", "INVALID_JSON"), ("[NaN]", "INVALID_JSON"),
        (json.dumps([bare]), "CODE_FORMAT"), (json.dumps([row, row]), "DUPLICATE"),
        (json.dumps([dict(row, refs=["E1"])]), "NO_OVERLAP"),
        (json.dumps([dict(row, refs=["E1","E1"])]), "DUPLICATE"),
        (json.dumps([dict(row, refs=["missing"])]), "INVALID_REFS"),
        (json.dumps([dict(row, actor="other")]), "ACTOR"),
        (json.dumps([dict(row, start_ms=False)]), "TIME_FORMAT"),
        (json.dumps([dict(row, start_ms=1.5)]), "TIME_FORMAT"),
        (json.dumps([dict(row, end_ms=4001)]), "TIME_RANGE"),
    ]:
        try:
            _validate(raw, plan, {"X", "2.1"})
        except providers.InvalidReply as exc:
            assert exc.code == expected, exc.code
        else:
            raise AssertionError(expected)

    def segment():
        return call("POST", route+"schedule", {**options, "ranges":[[10000,14000]]})["segments"][0]
    def preview():
        return call("POST", route+"preview", {**options, "video_range":[10000,14000],
                                             "segment_key":segment()["segment_key"]})
    before = call("GET", s+"/state")
    marker = uuid.uuid4().hex
    bad = json.dumps([row, dict(row, start_ms=1000, end_ms=2000, codes=[marker])])
    with patch.object(providers, "resolve_key", return_value=marker), patch.object(providers, "_post_json") as post:
        for finish, content, expected in [("length", "[]", "TRUNCATED"), ("stop", None, "EMPTY"),
                                          ("stop", bad, "UNKNOWN_CODE"), ("stop", [None], "CONTENT_TYPE")]:
            post.reset_mock()
            body = {"token":preview()["token"], "confirm":True}
            assert not post.called
            post.return_value = {"choices":[{"finish_reason":finish, "message":{"content":content}}]}
            failure = call("POST", route+"confirm", body, 502)
            assert failure["code"] == "INVALID_RESPONSE" and failure["reason_code"] == expected
            assert marker not in json.dumps(failure) and "10–14 秒" in failure["error"]
            if expected == "UNKNOWN_CODE":
                assert failure["item_index"] == 2 and "第 2 条" in failure["error"]
            call("POST", route+"confirm", body, 409)
            assert post.call_count == 1 and not segment()["done"]
            after = call("GET", s+"/state")
            assert all(before[k] == after[k] for k in ("events","evidence"))
        ticket = preview()
        assert '固定为 "V"' in ticket["prompt"]
        parts = [{"type":"text","text":piece} for piece in ("```JSON\n[", json.dumps(row), "]\n```")]
        post.return_value = {"choices":[{"finish_reason":"stop", "message":{"content":parts}}]}
        saved = call("POST", route+"confirm", {"confirm":True, "token":ticket["token"]})
        assert post.call_args.args[2]["messages"][0]["content"][-1]["text"] == ticket["prompt"]
        assert saved["added"] == 1 and saved["answers"][0]["V:10000-11000"]["codes"] == ["X"]
        assert segment()["done"]
    print("W12: video response parsing, exact codes, rejection, redaction, atomic retry and resume OK")


def check_workbench(call, video, providers, options):
    """W1–W5: synthetic recording, no model requests leave this process."""
    fresh = call("POST","/api/new",{"project":"工作台回归","student":"W01"})
    s = "/api/v1/sessions/"+fresh["id"]
    books = "/api/v1/projects/"+fresh["project_id"]+"/books"
    preview = call("POST",books+"/preview?name=w.xlsx",excel())
    book = call("POST",books,{"preview_id":preview["preview_id"]})
    call("PUT",s+"/book",{"book_version":book["book_version"],"expected_active_book":None})
    call("POST",s+"/media?name=w.mp4",video.read_bytes())
    call("POST","/api/clip",{"start":0,"end":10,"phase":"task"})
    route = s+"/model-coding/"
    def events():
        return call("GET",s+"/state")["events"]
    def table():
        snap = call("POST",s+"/coding-exports",{})
        return list(load_workbook(io.BytesIO(call("GET",snap["download"]))).worksheets[0].values)[1:]
    with patch.object(providers,"complete") as model:
        assert not events()
        call("POST","/api/add",{"start":8,"end":9,"actor":"student","text":"手工观察"})
        assert not model.called and events()[0]["origin"]=="manual"
        def generate(start, extract=False):
            ticket = call("POST",route+"preview",{**options,"extract_only":extract})
            assert "按实际行为划分事件" in ticket["prompt"] and "AI 生成的内容或分数不算学生判断" in ticket["prompt"]
            assert ("说明方案" in ticket["prompt"]) != extract
            model.return_value = json.dumps([dict(id="V",actor="student",start_ms=start,end_ms=start+2000,
                description="观察到操作",codes=["X"],reason="原判断")])
            return call("POST",route+"confirm",{"token":ticket["token"],"confirm":True})
        # Switching modes must invalidate the earlier preview before any model call.
        old = call("POST",route+"preview",options)
        replacement = call("POST",route+"preview",{**options,"extract_only":True})
        call("POST",route+"confirm",{"confirm":True,"token":old["token"]},409)
        call("POST",route+"cancel",{"token":replacement["token"]})
        assert not model.called
        generate(1000)
        e = next(x for x in events() if x["method"]=="model")
        detail = s+"/events/"+e["id"]
        draft = {"description":"人工修订","codes":["Y"],"actor":"student"}
        call("PUT",detail+"/draft",{"form":draft})
        assert call("GET",detail)["event"]["draft"]["form"]==draft
        assert generate(1000)["preserved"]==1
        body = {**draft,"id":e["id"],"revision":0,"draft_version":1,"note":"回看原片","status":"confirmed"}
        call("POST","/api/review",{**body,"independent":"false"},422)
        call("POST","/api/review",{**body,"actor":"researcher"},422)
        call("POST","/api/review",body)
        call("POST","/api/review",body,409)
        latest = call("GET",detail)["event"]
        assert latest["codes"]==["X"] and latest["final_codes"]==["Y"]
        assert latest["decision"]=="modified" and latest["description"]=="观察到操作"
        exported = table()
        assert len(exported)==1 and exported[0][11]=="人工修订" and exported[0][14]=="Y" and exported[0][16]=="X"
        assert generate(1000)["preserved"]==1
        generate(1200)
        other = next(x for x in events() if x["start"]==1200)
        assert other["overlaps"]==[e["id"]]
        concurrent = {**body,"id":other["id"],"draft_version":0,"description":"观察到操作","codes":["X"]}
        assert call("POST","/api/review",concurrent,422)["code"]=="OVERLAP_REVIEW"
        call("POST","/api/review",{**concurrent,"distinct_from":other["overlaps"]})
        assert len(table())==2
        assert call("GET",s+"/events/"+other["id"])["event"]["decision"]=="accepted"
        call("POST","/api/review",{**body,"revision":1,"draft_version":0,"description":""})
        assert next(row for row in table() if row[14]=="Y")[11] in ("",None)
        call("POST","/api/review",{**body,"revision":2,"draft_version":0,"status":"pending","codes":[]})
        assert len(table())==1
        assert [r["revision"] for r in call("GET",detail)["history"]]==[3,2,1]
        generate(5000,True)
        extracted = next(x for x in events() if x["method"]=="extract")
        assert not extracted["codes"] and "原判断" not in extracted["reason"]
        call("POST","/api/review",{**body,"id":extracted["id"],"draft_version":0,"independent":True})
        assert call("GET",s+"/events/"+extracted["id"])["event"]["decision"]=="independent"
        def segment_key(extract):
            plan = call("POST",route+"schedule",{**options,"ranges":[[0,4000]],"extract_only":extract})
            return plan["segments"][0]["segment_key"]
        assert segment_key(True)!=segment_key(False)
    print("A10 W1–W5: decisions, export, revisions, extraction, manual entry, draft and overlap protection OK")
    check_video_replies(call, s, providers, options)


def check_w14(call, video):
    """Replay the W14-A findings against a separate synthetic project."""
    state = call("POST", "/api/new", {"project":"连续操作回归", "student":"S01"})
    session = "/api/v1/sessions/" + state["id"]
    project = "/api/v1/projects/" + state["project_id"]
    preview = call("POST", project+"/books/preview?name=a.xlsx", excel())
    book = call("POST", project+"/books", {"preview_id":preview["preview_id"]})
    call("PUT", session+"/book", {"book_version":book["book_version"], "expected_active_book":None})
    call("POST", session+"/media?name=w14.mp4", video.read_bytes())
    call("POST", session+"/media?name=w14.srt", "1\n00:00:01,000 --> 00:00:02,000\n学生：比较方案".encode())
    call("POST","/api/clip",{"start":0,"end":20,"phase":"task"})
    item = call("POST","/api/run")["events"][0]
    eid, ref = item["id"], item["refs"][0]
    detail = session+"/events/"+eid

    def add(a, b, **extra):
        return call("POST", session+"/events", {"start_ms":a,"end_ms":b,"actor":"student",
                                                "text":"虚构观察"+str(a), **extra})
    def edit(op, ids, expected=200, **kwargs):
        return call("POST", session+"/edits", {"op":op,"parent_ids":ids,"reason":"核对区间",**kwargs},expected)
    def child(a, b, row):
        return dict(start_ms=a, end_ms=b, evidence_ids=[row["evidence_id"]])

    edge = add(8000,9000)
    other = add(15000,16000)
    parents = [edge["event_id"]]
    call("POST","/api/clip",{"start":10,"end":14,"phase":"exclude"})
    rejected = edit("resize",parents,422,children=[child(8000,15000,edge)])
    assert rejected["intersections"] == [[10000,14000,"exclude"]]
    assert edit("merge",parents+[other["event_id"]],422)["code"]=="PHASE_CONFLICT"
    resized = edit("resize",parents,children=[child(8000,10000,edge)])["created"]
    assert edit("undo",resized)["created"]==parents
    call("POST","/api/clip",{"start":8.5,"end":9,"phase":"interview"})
    assert edit("split",parents,422,children=[child(8000,8500,edge),child(8500,9000,edge)])["code"]=="PHASE_CONFLICT"
    assert len(call("GET",session+"/events/"+parents[0])["lineage"]) == 1
    assert parents[0] in [e["id"] for e in call("GET",session+"/state")["events"]]
    print("W14 A1: excluded intersection, adjacent boundary, merge and split rollback OK")

    drafted = add(6000,7000)
    did = drafted["event_id"]
    draft_url = session+"/events/"+did+"/draft"
    form = {"form":{"note":"保留原草稿"}}
    saved = call("PUT",draft_url,form,request_id="draft-replay")
    assert saved["draft_version"]==1 and saved["updated_at"]
    assert call("PUT",draft_url,form,request_id="draft-replay")==saved
    assert call("PUT",draft_url,form,409)["code"]=="DRAFT_CONFLICT"
    assert call("PUT",draft_url,{"form":{}},409,"draft-replay")["code"]=="REQUEST_REUSE"
    children = [child(6000,6500,drafted),child(6500,7000,drafted)]
    for versions, code in [({}, "DRAFT_CONFLICT"), ({did:1}, "DRAFT_PENDING")]:
        assert edit("split",[did],409,revisions={did:0},draft_versions=versions,children=children)["code"]==code
    assert edit("merge",[other["event_id"],did],409)["code"]=="DRAFT_CONFLICT"
    call("PUT",draft_url,{**form,"expected_draft_version":1})
    assert edit("split",[did],409,draft_versions={did:1},children=children)["code"]=="DRAFT_CONFLICT"
    current = next(e for e in call("GET",session+"/state")["events"] if e["id"]==did)
    assert current["draft"]["form"]==form["form"] and current["draft"]["draft_version"]==2
    assert call("PUT",draft_url,form,request_id="draft-replay")==saved
    print("W14 A3/A5: replay, stale save, active draft and second merge parent OK")

    def confirm(event_id):
        call("POST","/api/review",{"id":event_id,"actor":"student","revision":0,
                                   "status":"confirmed","codes":["X","Y"],"note":"回看原片"})
    def correct(rev, status):
        return call("POST",session+"/evidence/"+ref+"/corrections",{"actor":"ai","corrected_text":"虚构校订",
                    "status":status,"expected_revision":rev,"note":"核对支持证据"})["affected_events"]
    def check_revision(conflict):
        from backend.services import export_service
        from backend.storage.db import reading
        with reading() as conn, patch.object(export_service, "digest", wraps=export_service.digest) as hashed:
            revision = export_service.coding_revision(conn, state["id"], state["reviewer_id"])
            parts = hashed.call_args.args[0]
        # The earlier interview marker intersects edge, even before evidence is excluded.
        phases = {"phase_conflicts":[edge["event_id"]]}
        assert parts[5:] == ([[{"event_id":eid}]] if conflict else []) + [phases]
        assert (revision != export_service.digest(parts[:5]+[phases])) == conflict

    confirm(eid)
    before = call("GET",detail)["history"]
    assert correct(0,"corrected")==[]
    assert call("GET",project+"/analysis")["summary"]["confirmed"]==1
    check_revision(False)
    transcript = session+"/transcript-exports"
    old = call("POST", transcript, {"format":"json", "scope":"session"})
    assert len(call("GET",old["download"])["会话记录"]) == old["rows"] + 1
    outside = call("POST", transcript, {"scope":"selection","start_ms":10000,"end_ms":14000})
    assert outside["rows"] == 0
    assert correct(1,"excluded")==[eid]
    for link in (old["download"], session+"/exports/"+old["snapshot_id"], outside["download"]):
        assert call("GET",link,expected=409)["code"] == "STALE_EXPORT"
    fresh = call("POST",transcript,{"format":"json"})
    assert fresh["rows"] == old["rows"] - 1
    assert ref not in [row[5] for row in call("GET",fresh["download"])["会话记录"][1:]]
    print("W15-06: stale transcript on both paths, out-of-range revision and fresh export OK")
    check_revision(True)
    blocked = call("POST",session+"/coding-exports",{"sheets":["01 编码结果"]},400)
    assert blocked["evidence_conflicts"]==[eid]
    alone = call("POST",session+"/coding-exports",{"format":"json"})
    assert alone["events"]==0 and alone["evidence_conflicts"]==[eid]
    assert any(row[:3]==[eid,"草稿","证据待核对"] for row in call("GET",alone["download"])["04 待复核记录"])
    multi = add(1100,1900,evidence_ids=[ref])
    confirm(multi["event_id"])
    conflict = call("GET",detail)
    assert conflict["history"]==before and conflict["event"]["evidence_conflict"]
    report = call("GET",project+"/analysis")
    assert report["summary"]["confirmed"]==1 and report["evidence_conflicts"][0]["event_id"]==eid
    assert [m["count"] for m in report["metrics"]]==[1,1]
    wb = load_workbook(io.BytesIO(call("GET",project+"/analysis.xlsx?revision="+report["revision"])))
    assert wb["证据待核对"]["C2"].value==eid
    snap = call("POST",session+"/coding-exports",{"format":"json"})
    data = call("GET",snap["download"])
    assert [r[4] for r in data["01 编码结果"][1:]]==[multi["event_id"]]*2
    assert [r[1:3] for r in data["04 待复核记录"] if r[0]==eid]==[["草稿","证据待核对"]]
    generic = session+"/exports/"+snap["snapshot_id"]
    assert call("GET",generic) == data
    assert {row[10] for row in data["01 编码结果"][1:]} == {"虚构观察1100"}
    links = data["02 原始证据"]
    assert links[0][-1] == "校订状态" and len(links) == 3
    assert links[1][1] == ref and links[1][8:] == ["比较方案","虚构校订","无关"], links[1]
    assert links[2][8:] == ["虚构观察1100","","待校对"]
    assert all(row[9] == links[2][7] for row in data["01 编码结果"][1:])
    assert correct(2,"corrected")==[]
    fixed = call("POST", session+"/coding-exports", {"format":"json"})
    restored_links = call("GET", fixed["download"])["02 原始证据"][1:]
    assert [row[-1] for row in restored_links if row[1]==ref] == ["已校对"]*2
    print("W15-04: usable excerpt, source, excluded originals and restored correction labels OK")
    assert call("GET",snap["download"],expected=409)["code"]=="STALE_EXPORT"
    assert call("GET",generic,expected=409)["code"]=="STALE_EXPORT"
    restored = call("GET",project+"/analysis")
    assert not restored["evidence_conflicts"] and restored["summary"]["confirmed"]==2
    assert restored["summary"]["pending"]==report["summary"]["pending"]-1
    assert call("GET",detail)["history"]==before
    print("W14 A2: speaker, excluded support, multi-label/alternate support, project and history OK")
    check_w15_validation(call, session)
    check_w15_exports(call, session)
    check_w14_files(call, state, session, project, add)


def check_w15_validation(call, session):
    from backend.storage.db import DATA_DIR, reading

    transcript, coding = session+"/transcript-exports", session+"/coding-exports"
    def inventory():
        with reading() as conn:
            return (conn.execute("SELECT COUNT(*) FROM export_snapshots").fetchone()[0],
                    set((DATA_DIR/"exports").iterdir()))

    before = inventory()
    for key, code in [("scope","INVALID_SCOPE"), ("status","INVALID_STATUS"),
                      ("include_untimed","INVALID_INCLUDE_UNTIMED")]:
        for bad in ("false", "", None, 1, [], {}):
            assert call("POST",transcript,{key:bad},422)["code"] == code
    assert call("POST",transcript,{"scope":"typo","start_ms":10000,"end_ms":14000},422)["code"]=="INVALID_SCOPE"
    for route in (transcript, coding):
        for a,b in [(-1,1),(2,1),(0,0),(True,2),(0,False),(0,1.5),("0",5),(0,600001),(0,None),(None,None)]:
            body = {"scope":"selection","start_ms":a,"end_ms":b}
            assert call("POST",route,body,422)["code"]=="INVALID_RANGE"
        assert call("POST",route,{"scope":"session","start_ms":1},422)["code"]=="INVALID_RANGE"
        assert call("POST",route,{"start_ms":1},422)["code"]=="INVALID_RANGE"
    for fields in (None, "原始内容", ["未知列"]):
        assert call("POST",coding,{"sheets":["04 待复核记录"],"fields":fields},422)["code"]=="INVALID_FIELDS"
    assert inventory() == before
    for route in (transcript, coding):
        snap = call("POST",route,{"scope":"selection","start_ms":0,"end_ms":600000,"format":"json"})
        assert call("GET",snap["download"])
    full = call("POST",transcript,{"scope":"session","start_ms":None,"end_ms":None,"status":"all"})
    corrected = call("POST",transcript,{"status":"corrected","format":"json"})
    assert full["rows"] > corrected["rows"] == 1
    assert call("GET",corrected["download"])["会话记录"][1][15] == "corrected"
    partial = call("POST",transcript,{"start_ms":1100,"end_ms":1899})
    assert partial["rows"] == 2
    for name in ("02 原始证据","03 编码体系","04 待复核记录","05 项目信息"):
        opts = {"format":"json","sheets":[name]}
        implicit = call("POST",coding,opts)
        empty = call("POST",coding,dict(opts,fields=[]))
        assert implicit["sheets"] == empty["sheets"] == [name]
        assert implicit["headers"] == empty["headers"] and implicit["rows"] == empty["rows"]
        assert list(call("GET",empty["download"])) == [name]
    print("W15-05/07/08: strict filters, no residue, range limits, overlap and auxiliary sheets OK")


def check_w15_exports(call, session):
    """Compare every nonempty sheet subset to the actual download, not just the manifest."""
    import csv
    from zipfile import ZipFile

    route = session + "/coding-exports"
    names = ["01 编码结果", "02 原始证据", "03 编码体系", "04 待复核记录", "05 项目信息"]
    fields = ["记录编号", "开始时间(ms)", "编码代号", "人工最终编码"]
    # Two confirmed events with X and Y each, one shared support, three pending events.
    for fmt in ("json", "csv", "xlsx"):
        for mask in range(1, 32):
            selected = [name for i, name in enumerate(names) if mask & (1 << i)]
            snap = call("POST", route, {"format":fmt, "sheets":selected[::-1], "fields":fields[::-1]})
            raw = call("GET", snap["download"])
            if fmt == "xlsx":
                wb = load_workbook(io.BytesIO(raw))
                tables = {ws.title:list(ws.values) for ws in wb}
            elif fmt == "csv":
                with ZipFile(io.BytesIO(raw)) as z:
                    tables = {name[:-4]:list(csv.reader(io.StringIO(z.read(name).decode("utf-8-sig"))))
                              for name in z.namelist()}
            else:
                tables = raw
            assert list(tables)==snap["sheets"]==selected, (fmt,mask)
            assert {k:len(v)-1 for k,v in tables.items()}==snap["rows"]
            first = tables[selected[0]]
            assert list(first[0])==snap["headers"]
            def values(rows):
                return [["" if cell is None else str(cell) for cell in row] for row in rows]
            assert values(first[1:11])==values(snap["preview"]), (fmt,mask)
            if mask & 1:
                main = tables[names[0]]
                assert list(main[0])==fields and len(main)==5
                assert len({row[0] for row in main[1:]})==snap["events"]==2
            if mask & 2:
                links = tables[names[1]][1:]
                assert len({tuple(row[:2]) for row in links})==len(links)==3
            if mask & 8:
                assert len(tables[names[3]])==4
    for start, end, expected in [(1000,2000,2),(1100,1900,1),(1100,1899,0),(2000,6000,0)]:
        snap = call("POST",route,{"scope":"selection","start_ms":start,"end_ms":end,
                                 "format":"json","sheets":names[:1] if expected else names[1:2]})
        assert snap["events"]==expected
    for field, value, code in [("fields",[],"INVALID_FIELDS"), ("fields",["不存在"],"INVALID_FIELDS"),
                               ("sheets",[],"INVALID_SHEETS"), ("sheets",["不存在"],"INVALID_SHEETS")]:
        assert call("POST",route,{field:value},422)["code"]==code
    print("W15: 31 sheet subsets x 3 formats, preview/download, exact boundaries and invalid choices OK")


def check_w14_files(call, state, session, project, add):
    from concurrent.futures import ThreadPoolExecutor
    from zipfile import ZipFile
    from backend.errors import ApiError
    from backend.services import export_service, coding_export
    from backend.storage.db import DATA_DIR, reading

    long_text = "甲"*33000+"尾"
    def content(fmt, text=long_text):
        return export_service.export_content({"测试表":[["原文"],[text]]},fmt)[0]
    assert load_workbook(io.BytesIO(content("xlsx",long_text[:32767]))).active["A2"].value==long_text[:32767]
    try:
        content("xlsx")
        raise AssertionError("Excel silently shortened text")
    except ApiError as exc:
        assert exc.code=="EXCEL_TEXT_TOO_LONG" and exc.details==dict(sheet="测试表",row=2,column="原文")
    assert json.loads(content("json"))["测试表"][1][0]==long_text
    with ZipFile(io.BytesIO(content("csv"))) as z:
        assert long_text in z.read("测试表.csv").decode("utf-8-sig")
    add(20000,21000,text=long_text)
    assert call("POST",session+"/transcript-exports",{},422)["column"]=="原文"
    print("W14 A4: 32767 character boundary, long JSON and CSV, explicit XLSX error OK")

    def replay(path, body, key):
        def run(_):
            return call("POST", path, body, 201, key)
        with ThreadPoolExecutor(max_workers=2) as pool:
            first, second = pool.map(run, range(2))
        assert first==second==run(3)
        assert call("POST",path,{**body,"changed":True},409,key)["code"]=="REQUEST_REUSE"
        return first

    exports, backups = DATA_DIR/"exports", DATA_DIR/"backups"
    def snapshots():
        with reading() as conn:
            return {r[0] for r in conn.execute("SELECT snapshot_id FROM export_snapshots")}
    assert call("POST",session+"/coding-exports",{},422)["sheet"]=="04 待复核记录"
    selection = {"format":"xlsx","scope":"selection","start_ms":0,"end_ms":20000}
    for kind in ("transcript-exports","exports","coding-exports"):
        old, files = snapshots(), set(exports.iterdir())
        body = selection if kind=="coding-exports" else {"format":"json"}
        result = replay(session+"/"+kind, body, "retry-"+kind)
        assert snapshots()-old=={result["snapshot_id"]} and len(set(exports.iterdir())-files)==1
        if kind=="transcript-exports":
            assert any(r[13]==long_text for r in call("GET",result["download"])["会话记录"][1:])
    packages = set(backups.iterdir())
    backup = replay(project+"/backups",{"include_media":False},"retry-backup")
    assert len(set(backups.iterdir())-packages)==2  # one directory and its ZIP
    again = call("POST",project+"/backups",{"include_media":True})
    assert again["backup_id"]!=backup["backup_id"]
    files, packages, old = set(exports.iterdir()), set(backups.iterdir()), snapshots()
    for fn, args in [(coding_export.create_coding_export,(state["id"],state["reviewer_id"],selection,"fail-export")),
                     (export_service.create_backup,(state["project_id"],"L",{},"fail-backup"))]:
        with patch.object(export_service,"audit",side_effect=OSError("simulated failure")):
            try:
                fn(*args)
                raise AssertionError("failure injection missed")
            except OSError:
                pass
        assert files==set(exports.iterdir()) and packages==set(backups.iterdir()) and old==snapshots()
    print("W14 A6/A7: sequential and concurrent replay, request mismatch, new backup, failure cleanup OK")

    preview = call("POST","/api/v1/restore/preview",Path(again["path"]).read_bytes())
    restored = call("POST","/api/v1/restore",{"token":preview["token"]})
    assert sorted(old)==preview["missing_exports"]==restored["missing_exports"]
    assert call("GET",result["download"]).startswith(b"PK")
    root = Path(restored["new_path"]).parent
    assert any((root/"files").rglob("*.mp4"))
    # Start an independent Python process so all workspace paths point to the restored copy.
    subprocess.run([sys.executable,"-c", """
import sys
from backend.storage.db import init_db
from backend.errors import ApiError
from backend.services.coding_export import coding_export_file
init_db()
try:
    coding_export_file(*sys.argv[1:])
except ApiError as exc:
    assert exc.code=='EXPORT_MISSING' and '重新导出' in exc.message
else:
    raise AssertionError('missing snapshot unexpectedly readable')
""", state["id"], result["snapshot_id"], state["reviewer_id"]], check=True,
                   cwd=Path(__file__).resolve().parents[2],env=dict(os.environ,XINGJI_DATA=str(root)))
    print("W14 A8: backup inventory, restored workspace missing-file guidance and original download OK")


def check_w16(call, video):
    """Synthetic material trash, batch safeguards, personal drafts and book assignment."""
    from backend.storage.db import transaction, now
    from backend.storage.repository import ensure_reviewer
    current = call("POST", "/api/new", {"project":"材料管理回归","student":"S01"})
    sid, pid = current["id"], current["project_id"]
    root = "/api/v1/sessions/"
    project = "/api/v1/projects/" + pid
    s = root + sid
    def new_take(alias):
        return call("POST", project+"/sessions", {"alias":alias, "keep_current":True})["session_id"]
    target, busy = new_take("S02"), new_take("S03")
    assert call("GET","/api/state")["id"] == sid
    preview = call("POST", project+"/books/preview?name=test.xlsx", excel())
    version = call("POST", project+"/books", {"preview_id":preview["preview_id"]})["book_version"]
    body = {"book_version":version, "expected_active_book":None}
    call("PUT", s+"/book", body)
    batch = {**body,"batch":True,"source_session_id":sid}
    with transaction() as conn:
        reviewer = ensure_reviewer(conn, pid, sid, "B", lane="b")
        conn.execute("INSERT INTO runs VALUES(?,?,?,?,?,?,?,?,?)",
                     (busy,"paused-test",pid,version,"test","{}","paused",now(),None))
    candidates = call("GET",project+"/catalog")["sessions"]
    assert [x["session_id"] for x in candidates if x["can_apply_book"]] == [target]
    assert call("PUT",root+target+"/book",batch)["active_book"] == version
    call("PUT",root+target+"/book",batch,409)
    call("PUT",root+busy+"/book",batch,409)
    other = call("POST","/api/new",{"project":"另一个虚构项目","student":"S01"})
    call("PUT",root+other["id"]+"/book",batch,404)
    call("POST","/api/switch",{"id":sid})
    raw = b"1\n00:00:01,000 --> 00:00:02,000\nhello\n"
    url = s+"/media?name=note.srt"
    mid = call("POST",url,raw)["media_id"]
    media = s+"/media/"+mid
    eid = call("GET",s+"/evidence")["items"][0]["id"]
    ev = s+"/evidence/"+eid
    mark = {"batch":True,"status":"doubt","note":"需核对","expected_revision":0,"actor":"unknown","corrected_text":""}
    call("POST",ev+"/corrections",{**mark,"note":""},422)
    call("POST",ev+"/corrections",mark)
    call("POST",ev+"/corrections",mark,409)
    snap = call("POST",s+"/transcript-exports",{"scope":"session","format":"json"})
    revision = {"archive_revision":0}
    call("POST",root+target+"/media/"+mid+"/delete",revision,404)
    call("POST",media+"/delete",revision)
    call("GET",media,expected=404)
    assert not call("GET",s+"/evidence")["items"]
    assert call("GET",s+"/state")["deleted_files"][0]["media_id"] == mid
    call("GET",snap["download"],expected=409)
    call("POST",ev+"/corrections",mark,404)
    assert call("POST",url,raw,409)["code"] == "MEDIA_ARCHIVED"
    call("POST",media+"/restore",revision,409)
    call("POST",media+"/restore",{"archive_revision":1})
    call("POST",media+"/delete",revision,409)
    row = call("GET",s+"/evidence")["items"][0]
    assert row["note"] == "需核对" and row["revision"] == 1
    ref = call("POST",s+"/media/reference",{"path":str(video)})["media_id"]
    link = s+"/media/"+ref
    original = video.read_bytes()
    call("POST",link+"/delete",revision)
    assert video.read_bytes() == original
    call("GET",link,expected=404)
    replacement = call("POST",s+"/media?name=second.mp4",original+b"\x00")["media_id"]
    assert call("POST",link+"/restore",{"archive_revision":1},409)["code"] == "MEDIA_OCCUPIED"
    call("POST",s+"/media/"+replacement+"/delete",revision)
    call("POST",link+"/restore",{"archive_revision":1})
    assert call("GET",link) == original
    busy_id = call("POST",root+busy+"/media?name=test.srt",raw)["media_id"]
    assert call("POST",root+busy+"/media/"+busy_id+"/delete",revision,409)["code"] == "MEDIA_BUSY"
    print("W16-01/02: trash, original, reference, revision, correction, stale export, keep_current and busy guard OK")
    manual = {"actor":"student","text":"虚构补录","start_ms":1000,"end_ms":2000,"evidence_ids":[eid]}
    item = call("POST",s+"/events",manual)
    files = call("GET",s+"/state")["files"]
    assert next(f for f in files if f["media_id"]==mid)["linked_to_event"]
    manual_id = next(f for f in files if f["kind"]=="manual")["media_id"]
    manual_url = s+"/media/"+manual_id
    assert not next(f for f in files if f["media_id"]==manual_id)["delete_reason"]
    before = call("GET",s+"/state")
    result = call("POST",manual_url+"/delete",revision,request_id="manual-remove")
    assert result["event_id"] == item["event_id"]
    assert call("POST",manual_url+"/delete",revision,request_id="manual-remove") == result
    removed = call("GET",s+"/state")
    assert not removed["events"] and removed["counts"]["pending"]==0
    assert [e["id"] for e in removed["evidence"]] == [eid]
    call("PUT",s+"/events/"+item["event_id"]+"/draft",{"form":{}},404)
    call("PUT",s+"/evidence/"+item["evidence_id"]+"/draft",{"form":{}},404)
    call("POST",manual_url+"/restore",{"archive_revision":1})
    after = call("GET",s+"/state")
    assert before["evidence"] == after["evidence"] and after["counts"]==before["counts"]
    assert after["events"][0]["id"]==item["event_id"] and after["events"][0]["generation"]==3
    call("POST",manual_url+"/delete",revision,409)
    legacy = call("POST","/api/add?session="+sid,{"text":"误补回归","actor":"student","start":3,"end":4})
    other_id = next(f["media_id"] for f in legacy["files"] if f["kind"]=="manual" and f["media_id"]!=manual_id)
    other_event = next(e for e in legacy["events"] if e["id"]!=item["event_id"])
    other_url = s+"/media/"+other_id
    call("POST",other_url+"/delete",revision)
    assert len(call("GET",s+"/state")["events"])==1
    call("POST",other_url+"/restore",{"archive_revision":1})
    call("PUT",s+"/events/"+other_event["id"]+"/draft",{"form":{"note":"草稿"},"reviewer_id":reviewer})
    assert call("POST",other_url+"/delete",{"archive_revision":2},409)["code"]=="PROTECTED_MEDIA"
    assert next(f for f in call("GET",s+"/state")["files"] if f["media_id"]==other_id)["delete_reason"]=="有复核草稿"
    assert call("POST",media+"/delete",{"archive_revision":2},409)["code"] == "MEDIA_IN_USE"
    detail = s+"/events/"+item["event_id"]
    defer = {"actor":"student","status":"deferred","expected_revision":0,"draft_version":0,
             "generation":1,"book_version":version,"codes":[],"note":"待核对"}
    call("POST",detail+"/reviews",defer,409)
    defer["generation"]=3
    call("POST",detail+"/reviews",defer)
    call("POST",detail+"/reviews",defer,409)
    assert call("POST",manual_url+"/delete",{"archive_revision":2},409)["code"]=="PROTECTED_MEDIA"
    print("W16-09: both manual routes, retire and restore, retained external evidence, review and draft protection OK")
    for idx, path in enumerate((ev,detail)):
        form = {"base_revision":1,"form":{"note":"未提交"}}
        draft = call("PUT",path+"/draft",form)
        delete = path+"/draft/delete"
        token = {"expected_draft_version":1,"updated_at":draft["updated_at"]}
        call("POST",delete,{**token,"reviewer_id":reviewer},409)
        call("POST",delete.replace(s+"/",root+target+"/"),token,404)
        call("POST",delete,{**token,"updated_at":"stale"},409)
        if idx:
            call("POST",path+"/reviews",{**defer,"expected_revision":1},409)
        else:
            call("POST",path+"/corrections",{**mark,"expected_revision":1},409)
        key = "discard-"+str(idx)
        assert call("POST",delete,token,request_id=key)["deleted"]
        assert call("POST",delete,token,request_id=key)["deleted"]
        call("POST",delete,token,409)
    row = call("GET",s+"/evidence")["items"][0]
    event = call("GET",detail)["event"]
    assert not row.get("draft") and row["note"] == "需核对"
    assert not event.get("draft") and event["revision"] == 1 and event["status"] == "deferred"
    used, blank = new_take("S04"), new_take("S05")
    call("POST", root+used+"/events", {**manual,"evidence_ids":[],"book_version":version})
    call("PUT", root+used+"/book", batch,409)
    from backend.services.books import template
    preview = call("POST", project+"/books/preview?name=template.xlsx", template())
    example = call("POST", project+"/books", {"preview_id":preview["preview_id"]})["book_version"]
    call("PUT",root+target+"/book",{"book_version":example,"expected_active_book":version})
    assert call("PUT",root+blank+"/book",{**batch,"source_session_id":target,"book_version":example},409)["code"]=="BOOK_TEMPLATE"
    call("PUT",root+blank+"/book",{**batch,"source_session_id":target},409)
    assert not call("GET",root+blank+"/state")["active_book"]
    blind = call("POST",root+target+"/events", {**manual,"evidence_ids":[]})
    blind_file = next(f for f in call("GET",root+target+"/state")["files"] if f["kind"]=="manual")
    call("POST",root+target+"/rounds",{"a":"A1","b":"B1"})
    assert call("POST",root+target+"/media/"+blind_file["media_id"]+"/delete",revision,409)["code"]=="PROTECTED_MEDIA"
    assert call("GET",root+target+"/state")["events"][0]["id"]==blind["event_id"]
    print("W16-03/06/07: batch status, draft stale/other session/reviewer/replay, retained history, book isolation OK")


def check_review_range(call, tmp):
    state = call("POST", "/api/new", {"project":"选段边界回归","student":"S01"})
    root = "/api/v1/sessions/" + state["id"]
    books = "/api/v1/projects/" + state["project_id"] + "/books"
    preview = call("POST", books+"/preview?name=sample.xlsx", excel())
    version = call("POST", books, {"preview_id":preview["preview_id"]})["book_version"]
    call("PUT", root+"/book", {"book_version":version, "expected_active_book":None})
    legacy = "/api/add?session="+state["id"]
    base = {"text":"虚构观察", "actor":"student"}
    untimed = call("POST", legacy, {**base, "review_scope":{"kind":"full"}})
    assert untimed["events"][-1]["start"] == untimed["events"][-1]["end"] == 0
    video = tmp/"review-range.mp4"
    subprocess.run(["ffmpeg","-nostdin","-v","error","-f","lavfi","-i","color=size=96x64:rate=1:duration=1200",
                    "-c:v","libx264","-preset","ultrafast",str(video)], check=True)
    call("POST", root+"/media?name=range.mp4", video.read_bytes())
    call("POST","/api/clip",{"start":0,"end":600,"phase":"task"})
    clip = {"kind":"clip","start_ms":0,"end_ms":600000}
    full = {"kind":"full"}

    def counts():
        current = call("GET", root+"/state")
        return tuple(len(current[k]) for k in ("files","evidence","events"))

    for url in (legacy,root+"/events"):
        def submit(a,b,scope=clip,expected=None):
            times = ({"start":a,"end":b} if url == legacy else
                     {"start_ms":round(a*1000),"end_ms":round(b*1000)})
            return call("POST",url,{**base,**times,"review_scope":scope},expected)
        before = counts()
        for a,b in ((598,603),(600,605),(678,683),(718,723)):
            assert submit(a,b,expected=422)["code"] == "OUTSIDE_CLIP"
        for a,b in ((-1,1),(10,10),(1199,1201),(0,601)):
            assert submit(a,b,full,422)["code"] == "INVALID_TIME"
        assert submit(1,2,{**clip,"end_ms":599999},409)["code"] == "STALE_CLIP"
        assert counts() == before
        submit(595,600)
        result = submit(718,723,full)
        if url == legacy:
            created = next(e for e in result["events"] if e["id"] == result["created_event_id"])
            assert (created["origin"],created["status"],created["start"]) == ("manual","pending",718000)
        assert counts() == tuple(n+2 for n in before)
    call("POST", legacy, {**base, "start":598, "end":603})  # legacy, crosses the clip boundary
    for scope, expected in (({}, 6), ({"scope":"selection","start_ms":0,"end_ms":600000}, 2)):
        snap = call("POST",root+"/coding-exports",{**scope,"sheets":["04 待复核记录"]})
        assert snap["rows"]["04 待复核记录"] == expected
        data = list(load_workbook(io.BytesIO(call("GET",snap["download"]))).active.values)
        assert len(data) == expected + 1
        assert ("718000" in str(data)) == (expected == 6)
    call("POST","/api/clip",{"start":10,"end":15,"phase":"exclude"})
    before = counts()
    assert submit(1,2,clip,409)["code"] == "STALE_CLIP"
    assert submit(11,12,full,422)["code"] == "PHASE_CONFLICT"
    assert counts() == before
    print("W20: both manual routes, 10:00 edge, 11:18/11:58, stale scope, untimed, excluded and atomic rejection OK")


def check_running_service(app, health):
    from contextlib import redirect_stderr, redirect_stdout
    import main as launcher

    with patch.object(sys, "argv", ["main.py", "--no-browser"]), \
         patch.object(launcher, "_port_in_use", return_value=True), \
         patch.object(launcher, "_health") as lookup, \
         redirect_stderr(io.StringIO()), redirect_stdout(io.StringIO()):
        lookup.return_value = health
        assert launcher.main() == 0
        for key in ("build_id", "workspace_id", "app_id", "database", "schema_version"):
            lookup.return_value = {**health, key: "different"}
            assert launcher.main() == 1, key

    async def without_write_header(scope, receive, send):
        scope["headers"] = [h for h in scope["headers"] if h[0] != b"x-xingji"]
        await app(scope, receive, send)

    for action in ("media/m/delete", "media/m/restore", "evidence/e/draft/delete"):
        status, response = asyncio.run(request(without_write_header, "POST", "/api/v1/sessions/s/"+action))
        assert status == 400 and response["code"] == "WRITE_HEADER_REQUIRED", (status,response)
    print("W18: matching build and workspace, stale service refusal and three write routes OK")


def check_continuation(call, root):
    """Exercise two real local clips with deterministic replies and no network."""
    from backend.integrations import providers

    def state():
        return call("GET", root+"/state")

    def select(a, b):
        return call("POST", "/api/clip/range", {"start":a/1000, "end":b/1000, "range_only":True})

    def review(eid, code):
        call("POST","/api/review",{"id":eid, "revision":0, "draft_version":0, "actor":"student",
            "codes":[code], "description":"人工核对", "note":"测试", "status":"confirmed"})

    api = root+"/model-coding/"
    with patch.object(providers,"qwen_keychain"), patch("urllib.request.OpenerDirector.open") as http:
        http.return_value = io.BytesIO(json.dumps({"choices":[{"message":{"content":"OK"}}]}).encode())
        config = call("POST","/api/v1/models/qwen/connect",{"api_key":uuid.uuid4().hex,"save":True})
        http.side_effect = AssertionError("network disabled")
        opts = {"sources":["video"], "models":[config["config_id"]], "include_audio":False,
                "bind_phases":True, "extract_only":False}

        def part(bounds, repeat=False):
            return call("POST",api+"schedule",{**opts,"ranges":[bounds],"repeat":repeat})["segments"][0]

        def run(bounds, repeat=False):
            segment = part(bounds, repeat)
            assert not segment["done"]
            ticket = call("POST",api+"preview",{**opts,"video_range":bounds, "repeat":repeat,
                "phase_version":segment["phase_version"], "segment_key":segment["segment_key"]})
            probe = subprocess.run(["ffprobe","-v","error","-show_entries","format=duration:stream=codec_type",
                "-of","json","pipe:0"],input=base64.b64decode(ticket.pop("clip")),capture_output=True,check=True)
            video = json.loads(probe.stdout)
            duration = float(video["format"]["duration"])
            assert abs(duration-600)<0.3 and [s["codec_type"] for s in video["streams"]]==["video"]
            reply = [dict(id="V",actor="student",start_ms=10000,end_ms=14000,
                          description="测试候选",codes=["X"],reason="模拟判断")]
            with patch.object(providers,"complete",return_value=json.dumps(reply)) as mock:
                result = call("POST",api+"confirm",{"token":ticket["token"],"confirm":True})
                assert mock.call_count == 1
            assert part(bounds)["done"]
            print("W23: local silent clip",bounds,duration,"repeat",repeat,flush=True)
            return result

        assert state()["duration_ms"] >= 1200000
        select(0,600000)
        assert run([0,600000])["added"] == 1
        event, = state()["events"]
        assert event["start"] == 10000
        review(event["id"],"Y")
        manual = call("POST","/api/add",{"start":564,"end":578,"actor":"student","text":"本机补录测试",
            "review_scope":{"kind":"clip","start_ms":0,"end_ms":600000}})
        mid = next(f["media_id"] for f in state()["files"] if f["kind"]=="manual")
        path = root+"/media/"+mid
        call("POST",path+"/delete",{"archive_revision":0})
        assert len(state()["events"]) == 1
        call("POST",path+"/restore",{"archive_revision":1})
        review(manual["created_event_id"],"X")
        assert call("POST",path+"/delete",{"archive_revision":2},409)["code"]=="PROTECTED_MEDIA"
        assert run([0,600000],True)["preserved"] == 1
        start = state()["end_ms"]
        assert start == 600000
        select(start,start+600000)
        assert run([start,start+600000])["added"] == 1
        assert len(state()["events"]) == 3
        assert any(e["start"]==610000 and e["status"]=="pending" for e in state()["events"])
        spans = call("POST",api+"coverage",{**opts,"video_range":[0,600000]})["spans"]
        assert {tuple(s) for s in spans} == {(0,600000,"task"),(600000,1200000,"task")}
        snap = call("POST",root+"/coding-exports",{})
        assert snap["events"]==2 and snap["rows"]["04 待复核记录"]==1
        workbook = load_workbook(io.BytesIO(call("GET",snap["download"])))
        assert len(workbook.worksheets)==5
        rows = list(workbook.worksheets[0].values)[1:]
        assert len(rows)==2 and rows[0][14]=="Y" and rows[0][16]=="X" and rows[1][14]=="X"
        assert http.call_count==1
        print("W23: resume, review, delete/restore, protection, pending and five sheets OK",flush=True)


def experiment_source(root):
    folder = root / "测试材料"
    if not folder.exists() and not folder.is_symlink():
        folder = root / "实验视频"
    if not folder.is_dir() or folder.is_symlink():
        raise RuntimeError("请核对现场测试材料目录")
    sources = [file for file in folder.iterdir() if file.suffix.lower() == ".mp4"
               and not file.is_symlink() and file.is_file() and not file.name.startswith(".")]
    if len(sources) != 1:
        raise RuntimeError("请核对测试材料目录，需唯一指定原片")
    return sources[0]


def check_experiment(call, source, continuation=False):
    """Read the designated recording locally. Never send a preview or log its contents."""
    from backend.integrations import providers
    from backend.storage.db import reading

    state = call("POST", "/api/new", {"project":"范围验收", "student":"S01"})
    root = "/api/v1/sessions/" + state["id"]
    project = "/api/v1/projects/" + state["project_id"]
    preview = call("POST", project+"/books/preview?name=sample.xlsx", excel())
    version = call("POST", project+"/books", {"preview_id":preview["preview_id"]})["book_version"]
    call("PUT", root+"/book", {"book_version":version, "expected_active_book":None})
    call("POST", root+"/media/reference", {"path":str(source), "name":"sample.mp4"})
    state = call("GET", root+"/state")
    assert state["files"][0]["external"]
    assert (state["start_ms"],state["end_ms"])==(0,600000)
    if continuation:
        return check_continuation(call, root)
    assert state["duration_ms"] >= 1800000
    # Manual test boundaries only. Do not infer conversation alignment from the source.
    from backend.app import app
    cuts = [1250, 18250, 572375]
    preview = call("POST", root+"/units", dict(action="preview", cuts=cuts, end=600000))["preview"]
    assert [(u["start"], u["end"]) for u in preview["units"]] == list(zip(cuts, cuts[1:]+[600000]))
    assert all(not u["records"] for u in preview["units"])
    media_id = preview["video"]["media_id"]
    assert media_id == state["files"][0]["media_id"]
    with source.open("rb") as stream:
        for begin in (0, 262144):
            code, payload = asyncio.run(request(app, "GET", root+"/media/"+media_id,
                                                byte_range=(begin, begin+4095)))
            stream.seek(begin)
            assert code == 206 and len(payload) == 4096 and payload == stream.read(4096)
    print("W52: original media reference, three manual intervals and two byte ranges OK")

    def mark(a, b, phase="task"):
        return call("POST", "/api/clip", {"start":a, "end":b, "phase":phase})

    labels = mark(10,20,"interview")["workspace"]["filters"]["segments"]
    moved = call("POST","/api/clip/range",{"range_only":True,"start":9.024,"end":25})
    assert moved["workspace"]["filters"]["segments"] == labels
    assert moved["workspace"]["filters"]["phase"] == "mixed" and moved["start_ms"] == 9024
    mark(0,600)
    clip = {"kind":"clip","start_ms":0,"end_ms":600000}
    selection = {"scope":"selection","start_ms":0,"end_ms":600000}
    base = {"text":"范围测试", "actor":"student", "review_scope":clip}
    for a,b in [(598,603),(678,683),(718,723)]:
        assert call("POST","/api/add",{**base,"start":a,"end":b},422)["code"] == "OUTSIDE_CLIP"
        assert call("POST",root+"/events",{**base,"start_ms":a*1000,"end_ms":b*1000},422)["code"] == "OUTSIDE_CLIP"
    assert not call("GET",root+"/state")["events"]
    call("POST","/api/add",{**base,"start":595,"end":600})
    call("POST","/api/add",{**base,"start":678,"end":683,"review_scope":{"kind":"full"}})
    created = call("POST","/api/add",{**base,"start":10,"end":14})
    eid = created["created_event_id"]
    decision = {"id":eid,"actor":"student","status":"confirmed","codes":["Y","X"],"note":"边界检查"}
    call("POST","/api/review",decision)
    route = root+"/coding-exports"
    analysis = project+"/analysis"
    snap = call("POST",route,selection)
    assert snap["events"] == 1 and snap["rows"]["04 待复核记录"] == 1
    assert call("POST",route,{})["rows"]["04 待复核记录"] == 2
    previous = call("POST",root+"/exports",{})
    assert previous["rows"]["Events"] == 1
    original = call("GET",analysis)
    assert original["summary"]["confirmed"] == 1
    for a,b,phase in [(9,15,"exclude"),(9,15,"interview"),(13,15,"interview")]:
        current = mark(a,b,phase)
        event = next(e for e in current["events"] if e["id"] == eid)
        assert event["phase_conflict"] and event["revision"] == 1 and event["status"] == "confirmed"
        assert call("POST","/api/review",{**decision,"revision":1},422)["code"] == "PHASE_CONFLICT"
        assert call("GET",snap["download"],expected=409)["code"] == "STALE_EXPORT"
        assert call("GET",previous["download"],expected=409)["code"] == "STALE_EXPORT"
        assert call("POST",root+"/exports",{})["rows"]["Events"] == 0
        for scope in (selection,{}):
            out = call("POST",route,scope)
            assert out["events"] == 0 and out["phase_conflicts"] == [eid]
            wb = load_workbook(io.BytesIO(call("GET",out["download"])))
            assert wb["01 编码结果"].max_row == wb["02 原始证据"].max_row == 1
            assert [r[1:3] for r in wb["04 待复核记录"].values if r[0]==eid] == [("草稿","阶段待核对")]
        assert call("POST",route,{"sheets":["01 编码结果"]},400)["phase_conflicts"] == [eid]
        result = call("GET",analysis)
        assert not result["metrics"] and result["summary"]["confirmed"] == 0
        assert [e["event_id"] for e in result["phase_conflicts"]] == [eid]
        call("GET",analysis+".xlsx?revision="+original["revision"],expected=409)
        wb = load_workbook(io.BytesIO(call("GET",analysis+".xlsx?revision="+result["revision"])))
        assert wb["阶段待核对"].max_row == 2 and wb["编码明细"].max_row == 1
        mark(0,600)
        assert call("GET",analysis)["summary"]["confirmed"] == 1
    ref = next(e for e in created["events"] if e["id"] == eid)["refs"][0]
    correction = root+"/evidence/"+ref+"/corrections"
    note = {"actor":"student","corrected_text":"范围测试","note":"证据条件检查"}
    call("POST",correction,{**note,"status":"excluded","expected_revision":0})
    mark(9,15,"exclude")
    both = call("POST",route,selection)
    assert both["evidence_conflicts"] == both["phase_conflicts"] == [eid]
    assert both["events"] == 0 and both["rows"]["04 待复核记录"] == 2
    mark(0,600)
    assert call("GET",analysis)["summary"]["confirmed"] == 0
    call("POST",correction,{**note,"status":"corrected","expected_revision":1})
    mark(14,15,"exclude")
    assert call("POST",route,selection)["events"] == 1
    mark(0,600)
    print("W21: 10-minute bounds, 11:18 full only, phase changes, restoration, snapshots, project OK",flush=True)

    # W26 · 构造判断，原片只作定位，不模拟模型准确率。
    def sheet4():
        out = call("POST",route,selection)
        wb = load_workbook(io.BytesIO(call("GET",out["download"])))
        return out, {r[0]:r[1:3] for r in list(wb["04 待复核记录"].values)[1:]}

    formal_only = call("POST",route,{**selection,"sheets":["01 编码结果"]})
    first, unresolved = sheet4()
    pending_id, = unresolved
    assert unresolved[pending_id] == ("草稿","手工补录")
    saved = {"expected_draft_version":0,"base_revision":0,
             "form":{"actor":"student","codes":["Y"],"note":"回看","draft_reason":"证据不足"}}
    path = root+"/events/"+pending_id
    call("PUT",path+"/draft",saved)
    assert call("GET",first["download"],expected=409)["code"]=="STALE_EXPORT"
    assert call("GET",formal_only["download"])
    assert sheet4()[1][pending_id]==("草稿","证据不足")
    call("PUT",root+"/events/"+eid+"/draft",{**saved,"base_revision":1})
    out, unresolved = sheet4()
    assert out["events"]==1 and eid not in unresolved
    assert call("GET",analysis)["summary"]["confirmed"]==1
    drop = {"id":pending_id,"revision":0,"status":"excluded","actor":"student","codes":[],"draft_version":1}
    assert call("POST","/api/review",drop,422)["code"]=="REASON_REQUIRED"
    assert call("GET",path)["event"]["draft"]["form"] == saved["form"]
    call("POST","/api/review",{**drop,"note":"重复记录"})
    assert not sheet4()[1]
    call("POST","/api/review",{**drop,"revision":1,"draft_version":0,"status":"pending","note":"重新检查"})
    assert sheet4()[1][pending_id]==("草稿","退回重审 · 重新检查")
    call("POST","/api/review",{**drop,"revision":2,"draft_version":0,"status":"deferred","note":"旧版备注"})
    assert sheet4()[1][pending_id]==("草稿","稍后再看 · 旧版备注")
    assert call("GET",root+"/state")["counts"]["pending"]==2
    call("POST","/api/review",{**decision,"id":pending_id,"revision":3})
    assert sheet4()[0]["events"]==2 and len(call("GET",path)["history"])==4
    print("W26: draft reasons, stale download, retained decision, exclusion, undo, legacy reason and history OK",flush=True)

    demo = call("POST","/api/demo",{})
    demo_root = "/api/v1/sessions/"+demo["id"]
    for record, actor, codes in [("E01","ai",[]),("E02","student",["C02"]),("E03","student",["C03"])]:
        call("POST","/api/review",{"id":record,"actor":actor,"codes":codes,"note":"示例复核",
                                   "status":"confirmed" if codes else "excluded"})
    for scope in ({},{**selection,"start_ms":300000}):
        out = call("POST",demo_root+"/coding-exports",scope)
        assert out["demo"] and out["events"] == 2 and len(out["sheets"]) == 5
        wb = load_workbook(io.BytesIO(call("GET",out["download"])))
        assert all("虚构示例" in row[0] for row in list(wb["01 编码结果"].values)[1:])
        assert "虚构示例" in wb["05 项目信息"]["A2"].value
    with reading() as conn:
        assert not conn.execute("SELECT 1 FROM assessed_reviews WHERE session_id=?", (demo["id"],)).fetchone()
    assert call("GET",analysis)["summary"]["confirmed"] == 2
    print("W21: demo five-sheet download and isolation OK",flush=True)

    # Only the provider setup reply is simulated. The application reads and clips the actual local file.
    with patch.object(providers, "qwen_keychain"), patch("urllib.request.OpenerDirector.open") as http:
        http.return_value = io.BytesIO(json.dumps({"choices":[{"message":{"content":"OK"}}]}).encode())
        config = call("POST","/api/v1/models/qwen/connect",{"api_key":uuid.uuid4().hex,"save":True})
        http.side_effect = AssertionError("unexpected network request")
        opts = {"sources":["video"], "models":[config["config_id"]]}
        ranges = [[a,a+600000] for a in range(0,1800000,600000)]
        api = root+"/model-coding/"
        segments = call("POST",api+"schedule",{**opts,"ranges":ranges})["segments"]
        assert [[s["start_ms"],s["end_ms"]] for s in segments] == ranges
        for bounds,segment in zip(ranges,segments):
            data = call("POST",api+"preview",{**opts,"video_range":bounds,"segment_key":segment["segment_key"]})
            try:
                media = base64.b64decode(data["clip"])
                probe = subprocess.run(["ffprobe","-v","error","-show_entries","format=duration",
                    "-of","default=nw=1:nk=1","pipe:0"],input=media,capture_output=True,check=True)
                assert abs(float(probe.stdout)-600) < 0.3
                print("W21: local preview",bounds,"duration",float(probe.stdout),flush=True)
            finally:
                call("POST",api+"cancel",{"token":data["token"]})
        # No outbound requests. A local empty reply must count as completed video coverage.
        span = {**opts,"video_range":[564000,578000],"bind_phases":True}
        assert not call("POST",api+"coverage",span)["spans"]
        with patch.object(providers,"complete",return_value="[]") as stub:
            def schedule_one(repeat):
                return call("POST",api+"schedule",{**opts,"ranges":[span["video_range"]],
                    "bind_phases":True,"repeat":repeat})["segments"][0]
            def ticket(repeat):
                part = schedule_one(repeat)
                return {**span,"segment_key":part["segment_key"],"phase_version":part["phase_version"],"repeat":repeat}
            first = call("POST",api+"preview",ticket(False))
            assert not stub.called
            confirm = {"token":first["token"],"confirm":True}
            assert call("POST",api+"confirm",confirm)["added"] == 0
            call("POST",api+"confirm",confirm,409)
            assert call("POST",api+"coverage",span)["spans"] == [[564000,578000,"task"]]
            assert not call("POST",api+"coverage",{**span,"include_audio":True})["spans"]
            assert not call("POST",api+"coverage",{**span,"extract_only":True})["spans"]
            assert schedule_one(False)["done"] and not schedule_one(True)["done"]
            call("POST",api+"preview",ticket(False),409)
            retry = call("POST",api+"preview",ticket(True))
            call("POST",api+"cancel",{"token":retry["token"]})
            call("POST",api+"confirm",{"token":retry["token"],"confirm":True},409)
            assert stub.call_count == 1

            # W36: fabricated proposals, the real local review, version and edit services.
            stub.return_value = json.dumps([dict(id="V",actor="student",start_ms=t,end_ms=t+2000,
                description="观察操作",codes=["X"],reason="测试") for t in (1000,5000)])
            probe = call("POST",api+"preview",ticket(True))
            assert call("POST",api+"confirm",{"token":probe["token"],"confirm":True})["added"] == 2
            proposals = sorted((e for e in call("GET",root+"/state")["events"] if e["method"]=="model"),
                               key=lambda e:e["start"])
            assert len(proposals)==2
            for e,independent in zip(proposals,(True,False)):
                detail = root+"/events/"+e["id"]
                form = dict(actor="student",codes=["Y"],description="手填",independent=not independent)
                call("PUT",detail+"/draft",dict(form=form,base_revision=0,expected_draft_version=0))
                call("POST","/api/review?session="+state["id"],dict(form,id=e["id"],revision=0,
                     draft_version=1,independent=independent,status="confirmed",note="重新核对"))
                result = call("GET",detail)["event"]
                assert result["decision"]==("independent" if independent else "modified")
                assert result["final_codes"]==["Y"] and not result.get("draft")
            child = dict(actor="student",start_ms=e["start"]+700,end_ms=e["end"],evidence_ids=e["refs"])
            edit = call("POST", root+"/edits",dict(op="resize",parent_ids=[e["id"]],revisions={e["id"]:1},
                        draft_versions={e["id"]:0},reason="调整起点",children=[child]))
            reloaded = call("GET",root+"/events/"+edit["created"][0])["event"]
            assert (reloaded["start"],reloaded["end"])==(child["start_ms"],child["end_ms"])
            print("W36: isolated decisions and 700ms resize reload OK",flush=True)
        assert http.call_count == 1
        print("W22: phase-safe ranges, no-event coverage, settings isolation and repeat consent OK",flush=True)


def main(tmp):
    os.environ["XINGJI_DATA"] = str(tmp/"data")
    continuation = sys.argv[1:] == ["--experiment","--20min"]
    experiment = continuation or sys.argv[1:] == ["--experiment"]
    if not experiment:
        os.environ["XINGJI_RECOGNIZE_STUB"] = "1"
    sys.path.insert(0,str(Path(__file__).resolve().parents[2]))
    from backend.app import app
    from backend.integrations import providers
    from backend.storage.db import DATA_DIR
    assert DATA_DIR == (tmp/"data").resolve()

    def call(method, path, body=None, expected=None, request_id=None):
        code, value = asyncio.run(request(app,method,path,body,request_id))
        assert code == expected if expected else 200 <= code < 300, (method,path,code,value)
        return value

    if experiment:
        source = experiment_source(Path(__file__).resolve().parents[2])
        with patch("urllib.request.OpenerDirector.open",side_effect=AssertionError("network disabled")):
            check_experiment(call, source, continuation)
        return
    check_running_service(app, call("GET", "/api/health"))
    empty = call("GET", "/api/state", expected=200)
    assert empty["empty"] and not empty["sessions"] and not empty["ready"]
    assert empty["review_default_scope"] == "all"
    call("PUT", "/api/v1/settings", {"review_default_scope": "sample"})
    assert call("GET", "/api/state", expected=200)["review_default_scope"] == "sample"
    state = call("POST","/api/new",{"project":"虚构研究","student":"S01"})
    assert not state["empty"] and state["review_default_scope"] == "sample"
    assert call("GET", "/api/state", expected=200)["id"] == state["id"]
    print("A01/A02: empty startup, saved review scope and first session OK")
    check_qwen(call, providers, DATA_DIR)
    check_compatible(call, providers, DATA_DIR)
    s = "/api/v1/sessions/"+state["id"]
    p = "/api/v1/projects/"+state["project_id"]+"/books"
    video = tmp/"s1.mp4"
    subprocess.run(["ffmpeg","-nostdin","-v","error","-f","lavfi","-i","testsrc=size=120x80:rate=1:duration=600",
                    "-f","lavfi","-i","sine=frequency=440:duration=600:sample_rate=16000","-c:a","aac",
                    "-c:v","libx264","-preset","ultrafast","-pix_fmt","yuv420p",str(video)], check=True)
    call("POST",s+"/media?name=s1.mp4",video.read_bytes())
    text = "\n\n".join(f"{i}\n00:00:{i:02},000 --> 00:00:{i+1:02},000\n学生：比较方案{i}" for i in range(1,10))
    text += "\n\n10\n00:04:58,000 --> 00:05:03,000\n学生：比较两个方案\n\n11\n00:05:00,000 --> 00:05:04,000\nAI：建议日历\n"
    assert "第 2 行" in call("POST",p+"/preview?name=a.xlsx",excel("Y"),422)["error"]
    preview = call("POST",p+"/preview?name=a.xlsx",excel())
    book = call("POST",p,{"preview_id":preview["preview_id"]})
    call("PUT",s+"/book",{"book_version":book["book_version"], "expected_active_book":None})
    def get():
        return call("GET",s+"/state")
    def clip(a,b,phase="task"):
        return call("POST","/api/clip",{"start":a,"end":b,"phase":phase})
    assert get()["end"] == 300
    assert not get()["evidence"]
    clip(0,5,"exclude")
    call("POST","/api/clip",{"start":0,"end":10},422)
    clip(5,10,"interview")
    assert call("POST","/api/clip",{"start":5,"end":10})["workspace"]["filters"]["phase"]=="interview"
    removed = call("POST","/api/clip/delete",{"segment":[5000,10000,"interview"]})["workspace"]["filters"]
    assert removed["segments"] == [[0,5000,"exclude"]] and removed["phase"]=="task"
    call("POST","/api/clip/delete",{"segment":[5000,10000,"interview"]},409)
    clip(0,10)
    clip(10,14)
    route = s+"/model-coding/"
    options = {"models":[call("GET","/api/v1/models")["models"][0]["config_id"]],"sources":["video"]}
    with patch.object(providers,"complete",return_value="[]") as fake:
        schedule = {**options,"ranges":[[0,4000],[10000,14000]]}
        call("POST",route+"schedule",{**schedule,"ranges":[[0,4000],[3000,5000]]},422)
        segments = call("POST",route+"schedule",schedule)["segments"]
        assert not any(x["done"] for x in segments)
        item = {**options,"video_range":[0,4000],"segment_key":segments[0]["segment_key"]}
        call("POST",route+"preview",{**item,"include_audio":True},409)
        call("POST",route+"preview",{**item,"models":["missing"]},404)
        clip(4,5,"exclude")
        call("POST",route+"schedule",{**options,"ranges":[[0,5000]]},422)
        clip(4,5)
        clip(10,14)
        call("POST",route+"preview",{**item,"video_range":[10000,14000]},409)
        token = call("POST",route+"preview",item)["token"]
        assert not fake.called
        call("POST",route+"confirm",{"confirm":True,"token":token})
        assert fake.call_count == 1
        assert [x["done"] for x in call("POST",route+"schedule",schedule)["segments"]] == [True,False]
        call("POST",route+"preview",item,409)
        from backend.services import model_coding
        with patch.object(model_coding, "VIDEO_FORMAT", ""):
            w8_key = call("POST",route+"schedule",schedule)["segments"][0]["segment_key"]
            with patch.object(model_coding, "VIDEO_OBSERVATION", ""):
                old_key = call("POST",route+"schedule",schedule)["segments"][0]["segment_key"]
        assert len({old_key, w8_key, item["segment_key"]}) == 3
        for key in (old_key, w8_key):
            with patch.object(model_coding, "_completed", return_value={key}):
                assert [x["done"] for x in call("POST",route+"schedule",schedule)["segments"]] == [True,False]
                assert not call("POST",route+"schedule",{**schedule,"extract_only":True})["segments"][0]["done"]
                call("POST",route+"preview",item,409)
        print("W8: previous prompt completion respected; other modes remain independent")
        print("A08: video schedule, range binding, no implicit send and resume OK")
    for invalid in [{"include_audio":"false"},{"include_audio":True,"sources":["frame"]},{"sources":["frame","video"]}]:
        call("POST",route+"preview",{**options,**invalid},422)
    with patch.object(providers,"complete") as complete:
        for sound in (False,True):
            ticket = call("POST",route+"preview",{**options,**({"include_audio":True} if sound else {})})
            assert ticket["include_audio"] is sound and not ticket["images"] and not complete.called
            media = base64.b64decode(ticket["clip"])
            info = json.loads(subprocess.check_output(["ffprobe","-v","error","-show_entries",
                "stream=codec_type,duration","-of","json","-i","pipe:0"],input=media))
            streams = info["streams"]
            assert {r["codec_type"] for r in streams} == ({"video","audio"} if sound else {"video"})
            assert all(float(r["duration"]) == 4 for r in streams)
            body = {"token":ticket["token"],"confirm":True}
            if not sound:
                call("POST",route+"cancel",body)
                call("POST",route+"confirm",body,409)
                assert not complete.called
            else:
                complete.side_effect = providers.AccountArrearage()
                assert call("POST",route+"confirm",body,502)["code"] == "ACCOUNT_ARREARAGE"
                assert complete.call_args.kwargs["video"] == media and not get()["events"]
                call("POST",route+"confirm",body,409)
                assert complete.call_count == 1
    call("POST",s+"/media?name=S01.srt",text.encode())
    print("A08: video-only default, explicit audio, preview bytes, cancel, billing error and token reuse OK")
    clip(0,300)
    events = call("POST","/api/run")["events"]
    assert len(events)==10, len(events)
    def review(e,status,codes):
        return call("POST","/api/review",{"id":e["id"],"revision":0,"actor":"student","codes":codes,
                                      "status":status,"note":"人工核对原片"})
    review(events[0],"confirmed",["X","Y"])
    review(events[1],"confirmed",["Y"])
    review(events[2],"excluded",[])
    review(events[3],"deferred",[])
    call("PUT",s+"/events/"+events[4]["id"]+"/draft",{"form":{"note":"人工修改"}})
    call("POST","/api/add",{"start":22,"end":23,"actor":"student","text":"手工记录"})
    manual = next(e for e in get()["events"] if e["origin"]=="manual")
    review(manual,"confirmed",["X"])
    cross = next(e for e in events if e["start"]==298000)
    assert cross["end"] == 303000
    clip(300,600,"interview")
    after = call("POST","/api/run")["events"]
    assert len(after)==12 and sum(e["id"]==cross["id"] for e in after)==1
    ai = next(e for e in after if e["start"]==300000)
    assert ai["actor"]=="ai" and ai["phase"]=="interview"
    clip(0,300)
    again = call("POST","/api/run")["events"]
    assert {e["id"] for e in events[:5]+[manual,ai]} <= {e["id"] for e in again}
    assert len(again)==12
    print("A04/A05/N03/N09: Excel, 10 candidates, boundary, isolated rerun and human decisions OK")
    snap = call("POST",s+"/coding-exports",{})
    assert snap["events"]==3 and snap["rows"]["04 待复核记录"]==8, snap
    wb = load_workbook(io.BytesIO(call("GET",snap["download"])))
    main_rows = list(wb.worksheets[0].values)
    assert len(wb.sheetnames)==5 and len(main_rows)==5 and len(main_rows[0])==21
    assert all(row[14]==row[17] for row in main_rows[1:])
    scoped = call("POST",s+"/coding-exports",{"scope":"selection","start_ms":0,"end_ms":22000})
    assert scoped["events"] == 2 and scoped["rows"]["02 原始证据"] == 2
    call("POST",s+"/coding-exports",{"scope":"selection","start_ms":1,"end_ms":1},422)
    partial = call("POST",s+"/coding-exports",{"format":"json","sheets":["01 编码结果"],"fields":["记录编号","编码代号"]})
    assert len(partial["headers"])==2 and len(partial["sheets"])==1
    print("A11: 3 confirmed events, 4 rows, 8 unresolved, 1 excluded, selected fields OK")
    target = next(e for e in again if e["start"]==6000)
    children = [{"start_ms":a,"end_ms":b,"evidence_ids":target["refs"]} for a,b in [(6000,6500),(6500,7000)]]
    def edit(op,parents,children=None):
        return call("POST",s+"/edits",{"op":op,"parent_ids":parents,"reason":"虚构测试","children":children})["created"]
    split = edit("split",[target["id"]],children)
    merged = edit("merge",split)
    assert set(edit("undo",merged))==set(split)
    assert edit("undo",split[:1])==[target["id"]]
    print("B03: split, merge, undo OK")
    with patch.object(providers,"test_connection",return_value=(True,"虚构连接")):
        cfg = call("POST","/api/v1/models",{"name":"虚构模型","provider":"qwen","endpoint":"https://example.invalid",
                   "model_id":"synthetic","key_alias":"stub","multimodal":True})["config"]["config_id"]
        call("POST","/api/v1/models/"+cfg+"/test",{})
    def plan():
        return call("POST",s+"/model-coding/preview",{"models":[cfg],"sources":["srt","frame"]})
    def send(token,expected=200):
        return call("POST",s+"/model-coding/confirm",{"token":token,"confirm":True},expected)
    with patch.object(providers,"complete") as mock:
        ticket = plan()
        assert len(ticket["images"])==8 and "建议日历" not in ticket["prompt"]
        clip(300,600,"interview")
        send(ticket["token"],409)
        assert not mock.called
        mock.return_value = '[{"id":"F1","codes":["Z"],"reason":"无效指标"}]'
        send(plan()["token"],502)
        assert len(get()["events"])==12
        mock.return_value = '[{"id":"F1","codes":[],"reason":"画面证据不足"}]'
        token = plan()["token"]
        assert send(token)["added"]==1
        send(token,409)
        assert mock.call_count==2 and any(e["reason"]=="画面证据不足" for e in get()["events"])
    print("A06/A08: stub model, eight frames, stale preview, invalid reply, one-use consent OK")
    import time
    import threading
    from backend.integrations import recognize
    from backend.services import analysis_service
    import zipfile
    package = call("POST",s+"/coding-exports",{"format":"csv"})
    zipped = zipfile.ZipFile(io.BytesIO(call("GET",package["download"])))
    assert len(zipped.namelist())==5
    clip(0,10,"exclude")
    call("POST","/api/run",{},422)
    clip(0,300)
    call("POST",s+"/missed-check",{"start_ms":0,"end_ms":300000},422)
    call("PUT","/api/v1/settings",{"missed_check_enabled":True})
    call("POST",s+"/media?name=chat.txt","[00:50] 学生：补充一条".encode())
    for n in (1,0):
        assert call("POST",s+"/missed-check",{"start_ms":0,"end_ms":300000})["added"]==n
    print("A13: excluded range, default off, one addition and idempotent repeat OK")
    audio = tmp/"a.wav"
    subprocess.run(["ffmpeg","-v","error","-f","lavfi","-i","sine=frequency=500:duration=12",str(audio)],check=True)
    audio_id=call("POST",s+"/media?name=clip.wav",audio.read_bytes())["media_id"]
    alignment = {"anchors":[{"video_ms":2000,"audio_ms":0},{"video_ms":7000,"audio_ms":5000}],
                 "offset_ms":2000,"reason":"合成音源校时"}
    assert call("PATCH",s+"/media/"+audio_id+"/alignment",alignment)["state"]=="ready"
    entered,release=threading.Event(),threading.Event()
    original=recognize.transcribe
    def hold(*args):
        entered.set()
        assert release.wait(8)
        return original(*args)
    def wait(job, condition):
        for _ in range(240):
            status=call("GET",job)
            if condition(status):
                return status
            time.sleep(.05)
        raise AssertionError(status)
    os.environ["XINGJI_RECOGNIZE_STUB"]="ocr-fail-once"
    with patch.object(recognize,"transcribe",side_effect=hold):
        job=s+"/runs/"+call("POST",s+"/runs",{"start_ms":0,"end_ms":10000,"branches":["asr","ocr"],"audio_id":audio_id})["run_id"]
        assert entered.wait(8)
        assert call("POST",job+"/actions",{"action":"pause"})["state"]=="paused"
        release.set()
        paused=wait(job,lambda v:v["done_branches"]==1)
        assert paused["state"]=="paused" and next(c for c in paused["chunks"] if c["branch"]=="ocr")["attempts"]==0
        call("POST",job+"/actions",{"action":"resume"})
        wait(job,lambda v:v["state"]=="partial")
        call("POST",job+"/actions",{"action":"retry","branches":["ocr"],"chunks":[0]})
        done=wait(job,lambda v:v["state"]=="done")
        assert {c["branch"]:c["attempts"] for c in done["chunks"]}=={"asr":1,"ocr":2}
    assert min(e["t"] for e in get()["evidence"] if e["media_id"]==audio_id)==2000
    assert not any((tmp/"data"/"clips").rglob("*.wav"))
    print("A09/B02: audio +2000 ms, pause before OCR, resume, failed OCR only, no duplicate ASR OK")
    new_book = call("POST",p,{"preview_id":preview["preview_id"],"label_mode":"single"})
    call("PUT",s+"/book",{"expected_active_book":book["book_version"],"book_version":new_book["book_version"]})
    call("POST","/api/add",{"start":25,"end":27,"actor":"student","text":"核对单选"})
    last=get()["events"][-1]
    call("POST","/api/review",{"id":last["id"],"status":"confirmed","codes":["X","Y"],"actor":"student","note":"测试"},422)
    assert get()["counts"]["confirmed"]==3
    print("A04: single-code policy, prior confirmed records retained OK")
    log_id=call("POST",s+"/media?name=actions.csv",b"start_ms,action,actor\n0,open,student\n")["media_id"]
    first=next(e for e in get()["evidence"] if e["media_id"]==log_id)
    assert first["origin"]=="log" and first["start_ms"]==0 and first["end_ms"]==1
    call("GET",snap["download"],expected=409)
    backup=call("POST","/api/v1/projects/"+state["project_id"]+"/backups",{"include_media":True})
    checked=call("POST","/api/v1/restore/preview",Path(backup["path"]).read_bytes())
    assert "actions.csv" in checked["materials"]
    restored=call("POST","/api/v1/restore",{"token":checked["token"]})
    assert restored["current_database_unchanged"] and Path(restored["new_path"]).is_file()
    assert next((Path(restored["new_path"]).parent/"files").rglob("*.mp4")).stat().st_size==video.stat().st_size
    second=call("POST","/api/new",{"project":"虚构研究","student":"S01","take_no":2})
    assert not second["events"] and not second["evidence"] and len(call("GET","/api/v1/sessions")["items"])==2
    assert call("POST","/api/switch",{"id":state["id"]})["counts"]["confirmed"]==3
    manual_route = "/api/v1/sessions/"+second["id"]+"/events"
    call("PUT","/api/v1/sessions/"+second["id"]+"/book",{"book_version":book["book_version"],"expected_active_book":None})
    body = {"start_ms":100,"end_ms":200,"actor":"student","text":"虚构补录"}
    with patch("uuid.uuid4",return_value=uuid.uuid4()):
        created = call("POST",manual_route,body)
        assert call("POST",manual_route,body)==created
    assert len(call("GET","/api/v1/sessions/"+second["id"]+"/state")["events"])==1
    text_session = "/api/v1/sessions/"+second["id"]
    text_route = text_session+"/transcript-exports"
    initial = call("POST",text_route,{"start_ms":100,"end_ms":200})
    assert initial["rows"] == 1
    call("POST",text_session+"/media?name=chat.txt","学生：无定位消息".encode())
    assert call("GET",initial["download"],expected=409)["code"]=="STALE_EXPORT"
    for include in (True,False):
        snap = call("POST",text_route,{"scope":"session","format":"json","include_untimed":include})
        assert snap["untimed_rows"] == int(include)
        assert len(call("GET",snap["download"])["未定位文字"]) == 1+int(include)
    print("W15-05/06/07: unknown duration, added evidence and untimed text switch OK")
    check_projects(call)
    check_workbench(call,video,providers,options)
    check_w14(call, video)
    check_w16(call, video)
    check_review_range(call, tmp)
    print("A01/A02/B02/A11: instant operation, stale export, restore with media, second take isolation OK")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="xingji-s1-") as work:
        main(Path(work))
