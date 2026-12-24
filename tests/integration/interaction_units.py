"""Offline ASGI regression for W37–41. No media, external services or user database."""
import asyncio
import json
import os
import sys
import tempfile
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from s1_workflow import request



from fractions import Fraction
from itertools import product
from math import isclose
import sqlite3

def verify_metrics(compare):
    def event(x):
        return [dict(codes=["A"])] if x else []
    undefined=0
    for p in product(list(product((0,1),(0,1,None))),repeat=4):
        human={str(i+1):event(a) for i,(a,b) in enumerate(p)}
        answers={str(i+1):event(b) for i,(a,b) in enumerate(p) if b is not None}
        score=compare(dict(book=[dict(id="A")],human=human),dict(sample=list(human),answers=answers))
        valid=[(a,b) for a,b in p if b is not None]
        n=len(valid)
        same=sum(a==b for a,b in valid)
        assert (score["paired"],score["exact"],score["overall"])==(n,same,same/4)
        assert score["agreement"]==(same/n if n else None)
        m=score["metrics"][0]
        tp,fp,fn,tn=[valid.count(pair) for pair in ((1,1),(0,1),(1,0),(0,0))]
        assert [m[k] for k in ("tp","fp","fn","tn")]==[tp,fp,fn,tn]
        gold,predicted=tp+fn,tp+fp
        expected=dict(precision=tp/predicted if predicted else None,recall=tp/gold if gold else None,
                      f1=2*tp/(gold+predicted) if gold+predicted else None,kappa=None)
        if n:
            chance=sum(Fraction(int(y==z),n*n) for y,_ in valid for _,z in valid)
            if chance!=1:
                expected["kappa"]=(Fraction(same,n)-chance)/(1-chance)
        undefined+=expected["kappa"] is None
        for k,v in expected.items():
            assert (m[k] is None if v is None else isclose(m[k],float(v))), (p,k)
    assert undefined==146
    print("PASS 1,296 组二元组合，含 146 组 Kappa 无定义")
    def codes(*labels):
        return [dict(codes=[label]) for label in labels]
    # 两个互不重叠的四单元样本。重复码只计一次。
    left=[codes("P","C","P"),codes("P"),[],[],codes("P"),codes("C"),[],codes("P","C")]
    right=[codes("C","P"),[],codes("P"),None,codes("P"),codes("C"),[],codes("C")]
    data=dict(book=[dict(id="P"),dict(id="C")],human={str(i+1):v for i,v in enumerate(left)})
    for offset,role,expected in [(0,"校准",(3,1,.25,1/3,-.5)),(4,"验证",(4,3,.75,.75,.5))]:
        ids=[str(i) for i in range(offset+1,offset+5)]
        run=dict(sample=ids,answers={k:right[int(k)-1] for k in ids if right[int(k)-1] is not None})
        s=compare(data,run)
        assert (s["paired"],s["exact"],s["overall"],s["agreement"],s["metrics"][0]["kappa"])==expected
        assert s["metrics"][1]["kappa"]==1
        print("PASS 模拟",role,"配对、完全匹配、全样本比率、配对比率、P 的 Kappa",expected)

def verify_usage(usage):
    db=sqlite3.connect(":memory:")
    try:
        db.executescript("""
        CREATE TABLE interaction_sets(session_id TEXT, set_id TEXT PRIMARY KEY, snapshot TEXT);
        CREATE TABLE interaction_units(set_id TEXT,ordinal INTEGER,start_ms INTEGER,end_ms INTEGER, UNIQUE(set_id,ordinal));
        """)
        def add(sid,key,bounds,runs):
            db.execute("INSERT INTO interaction_sets VALUES (?,?,?)",(sid,key,json.dumps(dict(runs=runs))))
            db.executemany("INSERT INTO interaction_units VALUES(?,?,?,?)",
                           [(key,i,a,b) for i,(a,b) in enumerate(zip(bounds,bounds[1:]),1)])
        def batch(p,a,b):
            return dict(purpose=p,sample=[str(i) for i in range(a+1,b+1)],answers={})
        def case(bounds,assisted=False):
            return dict(session_id="one",assisted=assisted,
                        units=[dict(id=str(i),start=a,end=b) for i,(a,b) in enumerate(zip(bounds,bounds[1:]),1)])
        bounds=[0,1000,2000,3000,4000]
        add("two","foreign",bounds,[batch("验证",0,4)])
        add("one","assisted",bounds,[batch("辅助",0,4)])
        add("one","v1",bounds,[batch("校准",0,2)])
        add("one","v2",bounds,[batch("验证",2,4)])
        assert usage(db,case([1999,2000,2001]))=={"校准":["1"],"验证":["2"]}
        assert usage(db,case([1999,2001]))=={"校准":["1"],"验证":["1"]}
        assert usage(db,case(bounds,True))=={"校准":[],"验证":[]}
        db.execute("DELETE FROM interaction_sets WHERE set_id='v2'")
        spans=[(a,b) for a in range(4) for b in range(a+1,5)]
        count=0
        for mask in range(1,1<<len(spans)):
            chosen=[s for j,s in enumerate(spans) if mask>>j&1]
            runs=[batch("校准",a,b) for a,b in chosen]
            db.execute("UPDATE interaction_sets SET snapshot=? WHERE set_id='v1'",(json.dumps(dict(runs=runs)),))
            for cut in range(1,4000,127):
                trial=case([0,cut,4000])
                oracle=[u["id"] for u in trial["units"] if any(max(u["start"],a*1000)<min(u["end"],b*1000) for a,b in chosen)]
                assert usage(db,trial)=={"校准":oracle,"验证":[]}, (mask,cut)
                count+=1
        assert count==32736
        print("PASS 32,736 组 SQLite 时段映射，另验 1 毫秒交叉、相邻区间、其他录制、辅助版本")
    finally:
        db.close()

async def verify():
    from backend.services.interaction_units import compare, sample_usage
    verify_metrics(compare)
    verify_usage(sample_usage)
    from backend.app import app
    from backend.storage.repository import create_demo
    from backend.storage.db import transaction, now
    from backend.services.interaction_units import parse_records
    sid = create_demo()
    url = f"/api/v1/sessions/{sid}/units"
    current = {}

    async def send(action, expected=200, **fields):
        body = dict(set_id=current.get("set_id"), revision=current.get("revision"), action=action)
        status, reply = await request(app, "POST", url, {**body, **fields})
        assert status == expected, (action, status, reply)
        return reply

    async def reload(key=""):
        status, result = await request(app, "GET", url+"?set_id="+key)
        assert status == 200
        current.clear()
        current.update(result["data"])
        return result

    async def save(action, **fields):
        saved = await send(action, **fields)
        return await reload(saved["set_id"])

    assert parse_records("time,role,content\n1,user,hello",500)[0]["t"] == 1500
    assert parse_records("[00:02:05.030] 学生 试验",0)[0]["t"] == 125030
    await send("preview",422,text="学生 没有时标",end=10000)
    base = dict(start=0, end=750000, include_chat=False, offset=1000,
                text=json.dumps([
                    dict(time=350,role="user",content="Plan"),
                    dict(time=350,role="学生",content="Follow up"),
                    dict(time=356,role="assistant",content="Reply"),
                    dict(time=570,role="学生",content="Check"),
                    dict(start_ms=598000,end_ms=615000,role="口述",content="Across"),
                    dict(time=610,role="学生",content="Again"),
                    dict(time=640,role="学生",content="No label"),
                    dict(time=700,role="学生",content="Reserve"),
                    dict(time=749,role="实验员",content="Interview")]))
    preview = await send("preview", **base)
    plan=preview["preview"]
    assert plan["cuts"] == [351000,571000,611000,641000,701000] and plan["repeated"] == 1
    assert plan["outside"] == 1 and plan["units"][-1]["end"] == 750000
    assert {x["kind"] for x in plan["units"][0]["records"]} == {"chat","screen","audio"}
    assert sum(x["cross"] for u in plan["units"] for x in u["records"]) == 2
    await send("preview",422,**base,cuts=[400,350])
    await send("freeze",422,**base,fingerprint="stale")
    changed={**base,"cuts":[351000,572000,611000,641000,701000]}
    preview=await send("preview",**changed)
    await send("freeze",422,**changed,fingerprint=preview["fingerprint"])
    await save("freeze",**changed,fingerprint=preview["fingerprint"],reason="修正第二轮")
    parent=current["set_id"]
    assert len(current["inputs"]) == 8 and "Interview" not in json.dumps(current)
    repeated=await send("preview",**{**changed,"text":json.dumps(current["inputs"])})
    assert repeated["preview"]["units"] == current["units"]
    assert (await request(app,"GET",url+"?reviewer_id=A&set_id="+parent))[0]==404
    print("W37–38 PASS timestamps, overlap, versions, roles, isolation and correction")

    def event(*codes):
        return [dict(codes=list(codes),note="private decision")]
    await send("lock",422)
    await send("import",422,model="fixture",answers={})
    await send("human",422,unit="1",events=event("INVALID"))
    await send("human",422,unit="1",events=[])
    await save("human",unit="1",events=event("C02"))
    await save("human",unit="1",events=event("C01","C02")+event("C01"))
    assert [j["events"] for j in current["history"]]==[event("C02"),event("C01","C02")+event("C01")]
    original_keys = current["unit_keys"]
    assert len({v["unit_id"] for v in original_keys.values()})==5
    await send("human",409,revision=1,unit="2",events=event("C01"))
    await save("human",unit="2",events=event("C01"))
    for key in ("3","4","5"):
        await save("human",unit=key,events=[],empty=True)
    await save("lock")
    await send("human",422,unit="1",events=event("C02"))
    for raw in ('{"1":[],"1":[]}', '{"1":[{"codes":[]}]}', '{"1":[{"codes":["C01"],"codes":["C02"]}]}',
                '{"1":[{"codes":["INVALID"]}]}', '{"1":null}'):
        await send("import",422,model="invalid",answers_json=raw,last=4)

    await send("import",422,model="fixture",last=4,answers={"5":[]})
    await save("import",model="fixture",last=4,answers={"1":event("C02","C01"),"2":[],"3":event("C01")})
    batch=current["runs"][0]
    stat=batch["stats"]
    assert (stat["exact"],stat["paired"],stat["total"],stat["overall"]) == (1,3,4,.25)
    a=stat["metrics"][0]
    assert a["tp"]==a["fp"]==a["fn"]==1 and a["tn"]==0 and a["kappa"]==-.5 and a["f1"]==.5
    assert stat["metrics"][-1]["kappa"] is None
    await send("review",422,run=batch["id"],unit="2",events=[],status="草稿",cause="无效")
    await save("review",run=batch["id"],unit="2",events=[],status="草稿",cause="材料缺失")
    assert current["runs"][0]["reviews"]["2"]["empty"] is False
    await send("review",422,run=batch["id"],unit="2",events=[],status="通过复核")
    await save("review",run=batch["id"],unit="2",events=event("C02"),status="通过复核",cause="模型判断差异")
    assert [x["cause"] for x in current["history"] if x["source"]=="复核"]==["材料缺失","模型判断差异"]
    assert current["runs"][0]["stats"]==stat
    assert current["runs"][0]["answers"]["2"]==[] and current["human"]["2"]==event("C01")
    await save("cost",run=batch["id"],cost=0.6)
    await send("cost",422,run=batch["id"],cost=1)
    await send("import",422,model="overlap",purpose="验证",answers={})
    print("W39–40 PASS independent, lock, multi-code, missing, Kappa, conflicts, expenses")

    with transaction() as conn:
        conn.execute("""INSERT INTO model_configs(config_id,provider,name,endpoint,model_id,key_alias,
            multimodal,status,last_tested_at,last_test_ok,last_test_note,created_at,updated_at)
            VALUES('unitmodel','compatible','fixture','https://example.invalid','test','stub',0,'tested',?,1,'',?,?)""",
            (now(),now(),now()))
    options=dict(config_id="unitmodel",first=5,last=5,prompt="Test",purpose="验证")
    with patch("backend.services.interaction_units.providers.complete",return_value='{"5":[]}') as mock:
        t=await send("model_preview",**options)
        assert "回复归属或先后顺序待核" in t["text"]
        assert "private decision" not in t["text"] and "S01" not in t["text"] and not mock.called
        await send("model_confirm",422,token=t["token"],confirm=True,**{**options,"prompt":"changed"})
        assert not mock.called
        t=await send("model_preview",**options)
        await save("model_confirm",token=t["token"],confirm=True,**options)
        await send("model_confirm",422,token=t["token"],confirm=True,**options)
        assert mock.call_count==1 and mock.call_args.args[-1]==t["text"]
        assert len(current["runs"])==2 and current["runs"][1]["stats"]["exact"]==1
        mock.return_value="invalid"
        t=await send("model_preview",**options)
        await send("model_confirm",502,token=t["token"],confirm=True,**options)
        mock.return_value='{"5":[],"5":[]}'
        t=await send("model_preview",**options)
        await send("model_confirm",502,token=t["token"],confirm=True,**options)
    assert current["usage"] == {"校准":["1","2","3","4"],"验证":["5"]}
    validation=current["runs"][1]
    await save("cost",run=validation["id"],cost=0)
    assert current["runs"][1]["cost"]==0 and current["runs"][1]["stats"]==validation["stats"]
    await send("cost",422,run=validation["id"],cost=0.01)
    await save("fork",assisted=True)
    assert len(current["lineage"])==5 and all(x["relation"]=="重编" for x in current["lineage"])
    for key,item in current["unit_keys"].items():
        assert item["unit_id"]!=original_keys[key]["unit_id"] and item["logical_id"]==original_keys[key]["logical_id"]
    assert current["parent"]==parent and not current["human"] and not current["runs"]
    await send("human",422,unit="1",events=event("C01"))
    await send("lock",422)
    await save("import",model="helper",answers={"1":[]})
    assert "stats" not in current["runs"][0]
    await reload(parent)
    assert current["locked"] and len(current["runs"])==2 and current["runs"][0]["cost"]==.6
    split={**changed,"cuts":[351000,400000,572000,611000,641000,701000]}
    pre=await send("preview",**split)
    await save("freeze",parent=parent,**split,fingerprint=pre["fingerprint"],reason="拆分")
    links=current["lineage"]
    assert len(links)==6 and all(x["relation"]=="待核" for x in links)
    assert sum(x["previous_id"]==original_keys["1"]["unit_id"] for x in links)==2
    from backend.storage.db import init_db, reading
    with transaction() as conn:
        conn.execute("""INSERT INTO interaction_sets SELECT 'old-set',session_id,reviewer_id,
            created_at,revision,snapshot FROM interaction_sets WHERE set_id=?""",(parent,))
    init_db()
    await reload("old-set")
    before=current["unit_keys"]
    assert len(current["history"])==10 and len(before)==5
    init_db()
    await reload("old-set")
    assert current["unit_keys"]==before and len(current["history"])==10
    with reading() as conn:
        assert not conn.execute("PRAGMA foreign_key_check").fetchall()
        assert conn.execute("PRAGMA integrity_check").fetchone()[0]=="ok"
    print("W43/W45 PASS edits, causes, lineage, immutable model results and repeat migration")
    print("W41 PASS mock provider, consent, token use, validation, reuse and assistance")
    await reload(parent)
    await save("fork",assisted=False)
    async def lock_empty():
        for unit in current["units"]:
            await save("human",unit=unit["id"],events=[],empty=True)
        await save("lock")
    await lock_empty()
    await send("import",422,first=5,last=5,model="conflict",answers={"5":[]})
    await send("model_preview",422,**dict(options,purpose="校准"))
    await save("import",model="fixture",last=4,answers_json='{"1":[],"2":[],"3":[]}')
    result=current["runs"][0]["stats"]
    assert (result["paired"],result["agreement"],result["overall"]) == (3,1,.75)
    window = {**changed,"cuts":[700999,701000],"start":700999}
    pre = await send("preview",**window)
    await save("freeze",parent=parent,**window,fingerprint=pre["fingerprint"],reason="1ms boundary")
    await lock_empty()
    assert current["usage"]=={"校准":["1"],"验证":["2"]}
    await send("import",422,model="overlap",purpose="验证",answers={})
    await save("import",model="adjacent",first=2,purpose="验证",answers={"2":[]})
    free = dict(start=0,end=100000,text="1 学生 A",include_chat=False)
    pre = await send("preview",**free)
    await save("freeze",**free,fingerprint=pre["fingerprint"])
    await lock_empty()
    key=current["set_id"]
    params=dict(config_id="unitmodel",first=1,last=1,purpose="验证")
    ticket=await send("model_preview",**params)
    await save("fork",assisted=False)
    await lock_empty()
    competing=dict(set_id=current["set_id"],revision=current["revision"],action="import",
                   model="other",purpose="校准",answers={"1":[]})
    await reload(key)
    from backend.services.interaction_units import execute
    from backend.storage.db import new_id
    with reading() as db:
        rid=db.execute("SELECT reviewer_id FROM interaction_sets WHERE set_id=?",(key,)).fetchone()[0]
    def competing_write(*args):
        execute(sid,rid,competing,new_id("request"))
        return '{"1":[]}'
    with patch("backend.services.interaction_units.providers.complete",side_effect=competing_write) as mock:
        second=await send("model_preview",**params)
        await send("model_confirm",422,token=ticket["token"],confirm=True,**params)
        await send("model_confirm",422,token=second["token"],confirm=True,**params)
        assert mock.call_count==1
    await reload(key)
    assert not current["runs"] and current["usage"]=={"校准":["1"],"验证":[]}
    print("W47 PASS strict JSON, draft, cross-version use, 1ms overlap, preflight and commit checks")



async def verify_student(*, preview=True):
    from backend.app import app
    from backend.storage.repository import create_demo, create_session, set_pointer
    from backend.storage.db import transaction, new_id
    from backend.services.interaction_units import execute, load
    from backend.errors import ApiError
    create_demo()
    def create(take, **extra):
        args=dict(student="模拟学生甲",book_version="B1",take_no=take)
        return create_session("P1",{**args,**extra})["session_id"]
    a,b=create(1),create(2)
    other=create(1,student="模拟学生乙")
    hidden=create(3,reviewer_alias="A")
    gone=create(4)
    transfer=create(1,task="迁移任务")
    with transaction() as conn:
        conn.execute("UPDATE sessions SET archived_at='2026' WHERE session_id=?",(gone,))
        for key in (a,b):
            conn.execute("""INSERT INTO media(session_id,media_id,kind,filename,sha256,duration_ms,state)
                            VALUES(?, 'v', 'video','模拟录屏.mp4',?,120000,'ready')""",(key,key))
        conn.execute("""INSERT INTO media(session_id,media_id,kind,filename,sha256,duration_ms,state)
                        VALUES(?, 'a', 'audio','未校时.m4a','sound',90000,'unaligned')""",(b,))
    text="\n".join(f"[00:00:{i:02}] 学生 {name}\n[00:00:{i+1:02}] AI 已收到" for i,name in zip(
        [1,11,21,31,41],["明确要求","比较方案","测试功能","修改方案","再测一次"]))
    def send(key,action,**kw):
        return execute(key,"R",dict(action=action,**kw),new_id("test"))
    def save(key,action,**kw):
        data=load(key,"R")["data"]
        return send(key,action,set_id=data["set_id"],revision=data["revision"],**kw)
    def freeze(key,offset,**extra):
        spec=dict(end=55000+offset,offset=offset,text=text,include_audio=False,include_chat=False,**extra)
        return send(key,"freeze",**spec,fingerprint=send(key,"preview",**spec)["fingerprint"])
    def lock(key):
        for i in range(1,6):
            save(key,"human",unit=str(i),events=[dict(codes=["C01"],note="模拟")])
        save(key,"lock")
    # A segmentation can be inspected before any codebook or coding decision.
    trial=create(1,student="划分流程样例")
    spec=dict(end=55000,text=text,observations="00:00:00 操作 查看资料",segmentation_only=True)
    with transaction() as conn:
        conn.execute("UPDATE sessions SET active_book=NULL WHERE session_id=?",(trial,))
    whole=send(trial,"preview",cuts=[0],**spec)["preview"]
    assert len(whole["units"])==1 and len(whole["units"][0]["records"])==11
    assert whole["units"][0]["records"][0]["t"]==0 and not load(trial,"R")["data"]
    split=send(trial,"preview",**spec)
    assert len(split["preview"]["units"])==5 and not split["preview"]["book"]
    def blocked(action,**fields):
        try:
            save(trial,action,**fields)
        except ApiError as exc:
            assert exc.status==422,(action,exc)
        else:
            raise AssertionError(action)
    key=send(trial,"freeze",**spec,fingerprint=split["fingerprint"])["set_id"]
    raw=load(trial,"R")["data"]
    assert raw["segmentation_only"] and not raw["book_version"] and not raw["history"] and not raw["runs"]
    status,summary=await request(app,"GET",f"/api/v1/sessions/{trial}/student-analysis?reviewer_id=R")
    rounds=summary["tasks"][0]["units"]
    assert status==200 and len(rounds)==5 and all(r["refs"][0]["status"]=="已划分" and len(r["records"])==2 for r in rounds)
    blocked("begin",book_version="B1",assisted=False)
    with transaction() as conn:
        conn.execute("UPDATE sessions SET active_book='B1' WHERE session_id=?",(trial,))
    assert send(trial,"preview",**spec)["fingerprint"]==split["fingerprint"]
    for action in ("human","lock","fork","model_preview","model_confirm","import","review"):
        blocked(action,unit="1",events=[],empty=True)
    blocked("begin",book_version="B2",assisted=False)
    blocked("begin",book_version="B1")
    save(trial,"begin",book_version="B1",assisted=False)
    active=load(trial,"R")["data"]
    assert active["book_version"]=="B1" and not active["assisted"] and not active["segmentation_only"]
    assert active["unit_keys"]==raw["unit_keys"] and active["units"]==raw["units"] and active["revision"]==2
    blocked("begin",book_version="B1",assisted=True)
    try:
        send(trial,"begin",set_id=key,revision=1,book_version="B1",assisted=True)
    except ApiError as exc:
        assert exc.status==409
    else:
        raise AssertionError("accepted stale begin")
    save(trial,"human",unit="1",events=[],empty=True)
    new={**spec,"cuts":[1000,21000,31000,41000]}
    send(trial,"freeze",parent=key,**new,reason="合并前两轮",fingerprint=send(trial,"preview",**new)["fingerprint"])
    save(trial,"begin",book_version="B1",assisted=True)
    assisted=load(trial,"R")["data"]
    assert len(assisted["units"])==4 and assisted["assisted"] and not assisted["human"]
    assert load(trial,"R",key)["data"]["human"]=={"1":[]}
    blocked("human",unit="1",events=[],empty=True)
    print("W61 PASS unsplit evidence, no-book save, student view, activation, stable IDs, stale revision and resegmentation")
    # W62. Exercise both source types in one session without replacing its latest timeline.
    import base64, io
    from openpyxl import Workbook
    def spec_for(fmt, raw):
        content=raw.encode() if isinstance(raw,str) else raw
        return dict(format=fmt,file=base64.b64encode(content).decode(),book_version="B1")
    def workbook(value):
        out=io.BytesIO()
        book=Workbook()
        book.active.append(["材料","人工编码"])
        book.active.append([value,"C01"])
        book.save(out)
        return spec_for("xlsx",out.getvalue())
    def refuse(action,**payload):
        try:
            send(trial,action,**payload)
        except ApiError as exc:
            assert exc.status==422
        else:
            raise AssertionError(action)
    for bad in (spec_for("txt","  "),spec_for("md","x\n\n"*2001),spec_for("txt",b"a"*4194305),
                spec_for("csv",'材料\n"未闭合'),spec_for("csv","材料\nx,y"),
                spec_for("csv","原文\nx"),spec_for("csv","材料,人工编码\nx,Z999"),workbook("=2+2")):
        refuse("trial_preview",**bad)
    for fmt in ("txt","md"):
        assert len(send(trial,"trial_preview",**spec_for(fmt,"甲\n乙\n\n丙"))["preview"]["units"])==2
    assert send(trial,"trial_preview",**workbook("示例"))["preview"]["human"]["1"][0]["codes"]==["C01"]
    file=spec_for("csv","材料,人工编码\n样例一,C01\n样例二,无编码\n样例三,")
    view=send(trial,"trial_preview",**file)
    assert not load(trial,"R")["uploads"]
    refuse("trial_start",**file,fingerprint="stale")
    refuse("trial_start",**dict(file,book_version="B2"),fingerprint=view["fingerprint"])
    body=dict(action="trial_start",**file,fingerprint=view["fingerprint"])
    try:
        send(other,**body)
    except ApiError as exc:
        assert exc.status==422 and "重新预览" in exc.message
    else:
        raise AssertionError("cross-session upload")
    token=new_id("test")
    entry=execute(trial,"R",body,token)["set_id"]
    assert execute(trial,"R",body,token)["set_id"]==entry
    def snapshot():
        return load(trial,"R",entry)["data"]
    def change(action,**fields):
        return send(trial,action,set_id=entry,revision=snapshot()["revision"],**fields)
    assert len(snapshot()["history"])==2 and "start_ms" not in snapshot()["unit_keys"]["1"]
    refuse("lock",set_id=entry,revision=1)
    change("human",unit="3",events=[],empty=True)
    change("lock")
    options=dict(first=1,last=3,purpose="校准")
    with patch("backend.services.interaction_units.providers.complete") as provider:
        prompt=change("model_preview",**options,config_id="unitmodel")["text"]
        assert "样例二" in prompt and '"human"' not in prompt and '"t":' not in prompt and not provider.called
    change("import",**options,model="fixture",answers={"1":[dict(codes=["C01"])],"2":[dict(codes=["C01"])]})
    run=snapshot()["runs"][0]
    assert run["stats"]["overall"]==1/3 and run["stats"]["paired"]==2
    change("review",unit="2",run=run["id"],events=[],empty=True,status="通过复核")
    assert snapshot()["runs"][0]["stats"]==run["stats"]
    copy=change("fork",assisted=False)["set_id"]
    assert load(trial,"R",copy)["data"]["usage"]["校准"]==["1","2","3"]
    another=spec_for("txt","样例三\n\n全新条目")
    second=send(trial,"trial_start",**another,fingerprint=send(trial,"trial_preview",**another)["fingerprint"])["set_id"]
    assert load(trial,"R",second)["data"]["usage"]["校准"]==["1"]
    for i in (1,2):
        send(trial,"human",set_id=second,revision=i,unit=str(i),events=[],empty=True)
    send(trial,"lock",set_id=second,revision=3)
    validation=dict(set_id=second,revision=4,purpose="验证",model="fixture")
    refuse("import",**validation,answers={"1":[]})
    send(trial,"import",**validation,first=2,last=2,answers={"2":[]})
    assert load(trial,"R",second)["data"]["runs"][0]["stats"]["overall"]==1
    original=load(trial,"R")
    assert len(original["uploads"])==3 and original["data"]==assisted
    assert not load(trial,"R",key)["data"]["usage"]["校准"]
    status,summary=await request(app,"GET",f"/api/v1/sessions/{trial}/student-analysis?reviewer_id=R")
    assert status==200 and len(summary["tasks"][0]["units"])==4
    print("W62 PASS untimed preview, upload, manual import, lock, replay, AI comparison, calibration and source isolation")
    freeze(a,0)
    freeze(a,0)
    freeze(b,5000)
    freeze(transfer,0)
    lock(a)
    lock(b)
    lock(transfer)
    answers={str(i):[dict(codes=["C01"],note="模拟")] for i in range(1,5)}
    save(a,"import",purpose="验证",model="模拟模型",answers=answers)
    assert load(b,"R")["data"]["usage"]["验证"]==list("12345")
    assert load(transfer,"R")["data"]["usage"]["验证"]==[]
    try:
        save(b,"import",purpose="校准",model="模拟模型",answers={})
    except ApiError as e:
        assert e.status==422
    else:
        raise AssertionError("same conversation used for calibration and verification")
    route=f"/api/v1/sessions/{a}/student-analysis?reviewer_id=R"
    status,report=await request(app,"GET",route)
    assert status==200,report
    assert len(report["tasks"])==2
    main,second=report["tasks"]
    assert [s["session_id"] for s in main["sources"]]==[a,b]
    assert [s["session_id"] for s in second["sources"]]==[transfer]
    assert not second["sources"][0]["files"] and len(second["units"])==5
    assert len(main["units"])==5 and all(len(u["refs"])==2 and len(u["records"])==2 for u in main["units"])
    assert [r["video"]["start"] for r in main["units"][0]["refs"]]==[1000,6000]
    assert not main["sources"][1]["files"][1]["linked"]
    assert not any(k in str(report) for k in ("external_path","rel_path","sha256","sent_prompt","answers",other,hidden,gone))
    ref=main["units"][0]["refs"][0]
    status,_=await request(app,"POST",f"/api/v1/sessions/{a}/units?reviewer_id=R",
       dict(action="review",set_id=ref["set_id"],revision=ref["revision"],unit=ref["unit"],
            run=ref["run"],status="通过复核",events=[dict(codes=["C02"],note="依据")]))
    assert status==200
    checked=load(a,"R")["data"]["runs"][0]
    assert checked["stats"]["overall"]==.8 and checked["answers"]==answers
    status,report=await request(app,"GET",route)
    assert report["tasks"][0]["units"][0]["refs"][0]["status"]=="通过复核"
    assert (await request(app,"GET",f"/api/v1/sessions/{hidden}/student-analysis?reviewer_id=R"))[0]==403
    assert main["units"][1]["refs"][0]["status"]=="一致"
    assert main["units"][4]["refs"][0]["status"]=="待复核"
    freeze(b,5000,observations="00:00:08 操作 作品修订甲")
    # Use a separate synthetic pair for an assisted-only text preview.
    if preview:
        c=create(1,student="模拟学生丙")
        d=create(2,student="模拟学生丙")
        freeze(c,0,assisted=True)
        freeze(d,5000,observations="00:00:08 操作 作品修订丙")
        record=load(c,"R")["data"]
        args=dict(set_id=record["set_id"],revision=record["revision"],config_id="unitmodel",
                  student_scope=True,first=1,last=1)
        with patch("backend.services.interaction_units.providers.complete") as provider:
            ticket=send(c,"model_preview",**args)
            assert "作品修订丙" in ticket["text"] and "作品修订甲" not in ticket["text"]
            assert "模拟学生丙" not in ticket["text"] and ticket["text"].count("明确要求")==1
            assert "再测一次" not in ticket["text"] and '"t":2000' in ticket["text"]
            freeze(d,5000,observations="00:00:08 操作 新证据")
            try:
                send(c,"model_confirm",token=ticket["token"],confirm=True,**args)
            except ApiError as e:
                assert e.status==422
            else:
                raise AssertionError("stale preview accepted")
            assert not provider.called
        print("W59 PASS linked evidence preview, scoped one round only, stale consent blocked")
    set_pointer(a,"R")
    print("W58–59 PASS student, tasks, reviewer, archival, no video, shared timestamps, latest versions, isolation, immutable 4/5")


def check_markdown(experiment):
    from backend.storage.repository import create_project, create_session
    from backend.storage.db import transaction, new_id, reading
    from backend.services.interaction_units import parse_records, execute, load, student_analysis
    from backend.errors import ApiError
    pid=create_project("隔离核验")["project_id"]

    def session(number):
        ref=create_session(pid,dict(student=f"test-{number}"))
        return ref["session_id"],ref["reviewer_id"]

    def reject(fn):
        try:
            fn()
        except ApiError as exc:
            assert exc.status==422
        else:
            raise AssertionError("invalid input accepted")

    raw=("## 👤 用户 · 23:59:58\n\nA\n---\nB\n---\n"
         "## 👤 用户 · 00:00:04\nC\n---\n## 🤖 助手 · 00:00:02\nD\n---\n")
    # W55: actual material/units endpoints with generated text and metadata only.
    from backend.app import app
    from backend.storage.repository import state_payload
    group, reviewer = session(500)
    def api(method, path, body=None, status=200, request_id=None):
        code, result = asyncio.run(request(app,method,"/api/v1/sessions/"+group+path,body,request_id))
        assert code == status, (path,code,result.get("code"))
        return result
    md = api("POST","/media?name=chat.md",raw.encode(),201)["media_id"]
    txt = api("POST","/media?name=second.txt","[00:01] 学生：A\n[00:02] 学生：B".encode(),201)["media_id"]
    api("POST","/media?name=bad.md",b"# index",422)
    def track(kind,length):
        with transaction() as conn:
            conn.execute("""INSERT INTO media(session_id,media_id,kind,filename,sha256,duration_ms,state)
                            VALUES(?,?,?,?,?,?,'ready')""",(group,kind,kind,kind,kind,length))
    track("audio",6500)
    fields=dict(action="preview",chat_id=md,offset=2000,end=12000)
    api("POST","/units",fields,422)
    only = api("POST","/units",dict(fields,end=6500,offset=0))["preview"]
    assert only["units"][1]["audio"]["end"] == 6500 and not only["video"]
    alignment="/media/audio/alignment"
    def anchors(delay):
        return dict(offset_ms=delay,reason="test",
                    anchors=[dict(audio_ms=x,video_ms=x+delay) for x in (2000,5000)])
    api("PATCH",alignment,anchors(3000),422)
    track("video",14000)
    for a,b in ((2100,2000),(2100,1900),(1999,2100),(6501,6501)):
        invalid=anchors(0)
        invalid["anchors"][1]=dict(audio_ms=a,video_ms=b)
        api("PATCH",alignment,invalid,422)
    drift=anchors(0)
    drift["anchors"][1]["video_ms"]+=501
    assert api("PATCH",alignment,drift)["state"]=="unaligned"
    api("POST","/units",fields,422)
    silent = api("POST","/units",dict(fields,include_audio=False))["preview"]
    assert not silent["audio"] and len(silent["units"])==2
    replay_id=new_id("request")
    initial=api("PATCH",alignment,anchors(3000),request_id=replay_id)
    assert initial["state"]=="ready"
    api("PATCH",alignment,anchors(0),409,replay_id)
    with reading() as conn:
        assert next(f for f in state_payload(conn,group,reviewer)["files"] if f["kind"]=="audio")["aligned"]
    api("POST","/units",dict(fields,chat_id=None),422)
    api("POST","/units",dict(fields,chat_id="other"),422)
    second = api("POST","/units",dict(fields,chat_id=txt))["preview"]["units"]
    assert [u["start"] for u in second]==[3000,4000] and [len(u["records"]) for u in second]==[1,1]
    manual = api("POST","/units",dict(fields,text="2 学生 自填",include_chat=False))["preview"]
    assert not manual["chat"] and [r["text"] for u in manual["units"] for r in u["records"]]==["自填"]
    result = api("POST","/units",fields)
    chat=result["preview"]["chat"]
    assert chat["media_id"]==md and len(chat["sha256"])==64
    first,last = result["preview"]["units"]
    assert [first["start"],last["start"],last["end"]]==[2000,8000,12000]
    assert first["video"]["start"]==2000 and first["audio"]==dict(media_id="audio",start=0,end=5000)
    assert last["audio"]==dict(media_id="audio",start=5000,end=6500)
    assert [r["t"] for u in [first,last] for r in u["records"]]==[2000,6000,8000]
    assert result["preview"]["sync"]["reversed"]==2
    changed=dict(fields,cuts=[2000,6000,8000,10000])
    split=api("POST","/units",changed)
    pieces=split["preview"]["units"]
    assert [len(u["records"]) for u in pieces]==[1,1,1,0] and "audio" not in pieces[-1]
    assert len(api("POST","/units",dict(fields,cuts=[2000]))["preview"]["units"][0]["records"])==3
    freeze=dict(changed,action="freeze",reason="test",fingerprint=split["fingerprint"])
    api("POST","/units",freeze,422)
    key=api("POST","/units",dict(freeze,aligned=True))["set_id"]
    with transaction() as conn:
        conn.execute("UPDATE media SET sha256=? WHERE session_id=? AND media_id=?",("0"*64,group,md))
    api("POST","/units",dict(freeze,aligned=True),422)
    with transaction() as conn:
        conn.execute("UPDATE media SET sha256=? WHERE session_id=? AND media_id=?",(chat["sha256"],group,md))
    api("PATCH",alignment,anchors(-1000))
    assert api("PATCH",alignment,anchors(3000),request_id=replay_id)==initial
    assert load(group,reviewer,key)["data"]["chat"]==chat
    api("POST","/units",dict(freeze,aligned=True),422)
    assert api("POST","/units",fields)["preview"]["units"][0]["audio"]["start"]==3000
    assert load(group,reviewer,key)["data"]["units"]==pieces
    print("W55 PASS two chat uploads, select, audio-only, calibration, trim, split, merge, freeze and replay")
    lines=parse_records(raw,2000)
    assert [x["t"] for x in lines]==[2000,8000,6000]
    assert lines[0]["text"]=="A\n---\nB" and lines[2]["uncertain"] and lines[1]["reversed"]
    reject(lambda:parse_records(raw.replace("23:59:58","25:00:00"),0))
    reject(lambda:parse_records(raw.replace("23:59:58",""),0))
    sid,rid=session(0)
    with transaction() as conn:
        # Metadata only. No substitute media files are generated.
        conn.execute("""INSERT INTO media(session_id,media_id,kind,filename,sha256,duration_ms,state)
                        VALUES(?,'check','video','check','metadata',60000,'ready')""",(sid,))
    notes="3 操作 打开\n4 口述 检查\n5 实验员 提问\n9 待核口述 回答\n10 口述 访谈"
    body=dict(text=raw,offset=2000,end=10000,observations=notes)
    reject(lambda:execute(sid,rid,dict(body,action="preview",observations="1 学生 提问"),new_id("request")))
    preview=execute(sid,rid,dict(body,action="preview"),new_id("request"))
    assert preview["preview"]["sync"]["reversed"]==2
    frozen=dict(body,action="freeze",fingerprint=preview["fingerprint"])
    reject(lambda:execute(sid,rid,frozen,new_id("request")))
    retry=new_id("request")
    frozen["aligned"]=True
    result=execute(sid,rid,frozen,retry)
    assert execute(sid,rid,frozen,retry)==result
    data=load(sid,rid,result["set_id"])["data"]
    assert data["aligned"] and data["cuts"]==[2000,8000]
    records=data["units"][0]["records"]
    assert [x["order"] for x in records if x["kind"]=="chat"]==[1,3]
    assert [x["t"] for x in records]==[2000,3000,4000,5000,6000]
    assert [x["actor"] for x in records]==["student","student","student","researcher","ai"]
    assert data["units"][1]["records"][-1]["actor"]=="unknown"
    assert data["observations_outside"]==1 and "访谈" not in json.dumps(data,ensure_ascii=False)
    again=execute(sid,rid,dict(body,text=json.dumps(data["inputs"]),observations=data["observations"],action="preview"),new_id("request"))
    assert again["preview"]["units"]==data["units"]
    print("W44 PASS midnight, reversal, multiline, missing clocks, alignment, replay and reload")

    def preview_of(fields):
        return execute(sid,rid,dict(fields,action="preview"),new_id("request"))

    def flagged_units(snapshot):
        return [[r["order"] for r in u["records"] if r.get("reversed") or r.get("uncertain")]
                for u in snapshot["units"]]

    assert flagged_units(data)==[[3],[2]]
    clipped=preview_of(dict(body,end=5500))["preview"]
    assert clipped["sync"]["reversed"]==2 and flagged_units(clipped)==[[]]

    def freeze(fields, **extra):
        version = execute(sid,rid,dict(fields,action="freeze",fingerprint=preview_of(fields)["fingerprint"],
                                       **extra),new_id("request"))
        return load(sid,rid,version["set_id"])["data"]

    # Only the reply survives. Its reversed neighbour and the original zero are outside.
    excerpt = dict(body, start=5500, end=7500, cuts=[5500])
    reply = freeze(excerpt, aligned=True, reason="回看片段")
    assert not reply["auto"] and len(reply["inputs"]) == 1
    replay = dict(excerpt,text=json.dumps(reply["inputs"]))
    check = preview_of(replay)["preview"]
    assert check["units"] == reply["units"] and not check["auto"]
    assert check["anchor"] == "23:59:58" and check["sync"]["first"] == 2000
    assert check["sync"]["reversed"] == check["sync"]["uncertain"] == 1
    assert flagged_units(check)==[[3]]
    reject(lambda:freeze(replay,reason="回看片段"))
    reject(lambda:preview_of(dict(excerpt,text="## 🤖 助手 · 00:00:02\nD")))
    inverse = dict(body,text="## 👤 用户 · 10:00:00\nA\n## 🤖 助手 · 10:00:04\nB\n## 👤 用户 · 10:00:03\nC")
    first_pass = preview_of(inverse)["preview"]
    assert first_pass["sync"]["reversed"] == 2 and first_pass["sync"]["uncertain"] == 0
    assert preview_of(dict(inverse,text=json.dumps(first_pass["inputs"])))["preview"]["units"] == first_pass["units"]
    gap = dict(body,text="## 👤 用户 · 10:00:00\nA\n## 🤖 助手 · 10:00:12\nB\n"
                         "## 👤 用户 · 10:00:03\nC\n## 🤖 助手 · 10:00:04\nD")
    partial = preview_of(gap)["preview"]
    assert [r["order"] for r in partial["inputs"]] == [1,3,4]
    recheck = preview_of(dict(gap,text=json.dumps(partial["inputs"])))["preview"]
    assert recheck["sync"]["uncertain"] == 0 and recheck["units"] == partial["units"]

    questions = ("## 👤 用户 · 10:00:00\nexcluded question\n## 👤 用户 · 10:00:03\nB\n"
                 "## 🤖 助手 · 10:00:04\nC")
    segment = dict(text=questions, offset=1000, start=3000, end=9000, observations="7 操作 检查")
    parent = freeze(segment,aligned=True)
    assert "excluded question" not in json.dumps(parent)
    assert parent["cuts"] == [4000] and parent["sync"]["uncertain"] == 1
    reloaded = dict(segment, text=json.dumps(parent["inputs"]), parent=parent["set_id"])
    child = freeze(reloaded,aligned=True)
    assert child["parent"] == parent["set_id"] and child["set_id"] != parent["set_id"]
    assert child["units"] == parent["units"] and child["sync"] == parent["sync"]
    assert child["anchor"] == "10:00:00" and child["sync"]["first"] == 1000
    assert [r["id"] for r in child["units"][0]["records"]] == ["input-2","input-3","observation-1"]
    shifted = preview_of(dict(reloaded,offset=2000))["preview"]
    assert [r["t"] for r in shifted["units"][0]["records"]] == [5000,6000,7000]
    assert load(sid,rid,parent["set_id"])["data"] == parent
    for bad in (dict(anchor_clock="10:00:01"),dict(order=2),dict(start_ms=3900)):
        invalid = [parent["inputs"][0], {**parent["inputs"][1],**bad}]
        reject(lambda:preview_of(dict(segment,text=json.dumps(invalid))))

    # Emulate an older snapshot that stored warnings only on its timeline.
    with transaction() as conn:
        raw_snapshot = conn.execute("SELECT snapshot FROM interaction_sets WHERE set_id=?",
                                    (parent["set_id"],)).fetchone()[0]
        old = json.loads(raw_snapshot)
        old["anchor"] = "10:00:03"
        old["sync"]["first"] = 4000
        for item in old["inputs"]:
            for name in ("anchor_clock","reversed","uncertain"):
                item.pop(name,None)
        saved = json.dumps(old)
        conn.execute("UPDATE interaction_sets SET snapshot=? WHERE set_id=?", (saved,parent["set_id"]))
    restored = load(sid,rid,parent["set_id"])["data"]
    assert restored["inputs"] == parent["inputs"]
    assert preview_of(dict(segment,text=json.dumps(restored["inputs"])))["preview"]["units"] == parent["units"]
    with reading() as conn:
        assert conn.execute("SELECT snapshot FROM interaction_sets WHERE set_id=?",
                            (parent["set_id"],)).fetchone()[0] == saved
    print("W46 PASS excerpt, unchanged reference, stable sources, flags, offset, consent and legacy read")
    if not experiment:
        return
    import re
    root=Path(__file__).resolve().parents[2]/"测试材料"
    docs={p.read_bytes() for p in root.rglob("*.md") if p.is_file() and not p.is_symlink()}
    assert docs, "测试材料目录没有会话文件"
    accepted=skipped=students=assistants=units=reverse=uncertain=flagged=affected=0
    for content in docs:
        raw=content.decode("utf-8-sig")
        heads=re.findall(r"^## (?:👤|🤖) (用户|助手) · (\d\d:\d\d:\d\d)",raw,re.M)
        if not heads:
            reject(lambda:parse_records(raw,0))
            skipped+=1
            continue
        accepted+=1
        sid,rid=session(accepted)
        lines=parse_records(raw,0)
        assert len(heads)==len(lines)
        # Read-only reference, never copy original student files into the project.
        from backend.services.materials import parse_text
        stored = parse_text(raw,"md")
        assert len(stored)==len(lines) and all(x["workbuddy"]["clock"]==y["clock"] for x,y in zip(stored,lines))
        # A test window only, never a claim about the student's task completion time.
        end=max(x["t"] for x in lines)+1000
        body=dict(text=raw,end=end,include_chat=False,segmentation_only=True)
        whole=execute(sid,rid,dict(body,action="preview",cuts=[0]),new_id("request"))["preview"]
        assert len(whole["units"])==1 and len(whole["units"][0]["records"])==len(heads)
        assert not load(sid,rid)["versions"]
        preview=execute(sid,rid,dict(body,action="preview"),new_id("request"))
        key=execute(sid,rid,dict(body,action="freeze",fingerprint=preview["fingerprint"]),new_id("request"))
        data=load(sid,rid,key["set_id"])["data"]
        assert not data["video"] and not data["human"] and not data["runs"]
        assert data["segmentation_only"] and not data["book_version"] and not data["history"]
        report=student_analysis(sid,rid)
        rounds=next(t["units"] for t in report["tasks"] if t["task_id"]==data["task_id"])
        assert len(rounds)==len(data["units"])
        for row,unit in zip(rounds,data["units"]):
            ref,=row["refs"]
            assert (ref["status"],ref["set_id"],ref["unit"])==("已划分",data["set_id"],unit["id"])
            assert [x["order"] for x in row["records"]]==[x["order"] for x in unit["records"]]
        repeat = preview_of(dict(body,text=json.dumps(data["inputs"],ensure_ascii=False)))["preview"]
        assert repeat["units"] == data["units"] and repeat["sync"] == data["sync"]
        flags=flagged_units(data)
        assert flags==flagged_units(repeat)
        flagged+=sum(map(len,flags))
        affected+=sum(map(bool,flags))
        records=[x for u in data["units"] for x in u["records"]]
        assert len(records)==len(heads) and len(set(x["order"] for x in records))==len(heads)
        assert data["cuts"]==sorted(set(x["t"] for x in lines if x["actor"]=="student"))
        for u in data["units"]:
            assert all(u["start"]<=x["t"]<u["end"] for x in u["records"])
        for x in records:
            role,clock=heads[x["order"]-1]
            assert x["actor"]==("student" if role=="用户" else "ai") and x["clock"]==clock
            assert x["text"]==lines[x["order"]-1]["text"] and x["text"].strip()
            assert not re.search(r"^> \d\d:\d\d:\d\d · （",x["text"],re.M)
        students+=sum(x["actor"]=="student" for x in records)
        assistants+=sum(x["actor"]=="ai" for x in records)
        units+=len(data["units"])
        reverse+=data["sync"]["reversed"]
        uncertain+=data["sync"]["uncertain"]
    assert accepted
    print("W52 local only:",dict(flagged_messages=flagged,affected_units=affected))
    print("W44 local only:",dict(sessions=accepted,skipped=skipped,students=students,assistants=assistants,
                                 units=units,reversed_records=reverse,check_reply=uncertain))


if __name__=="__main__":
    with tempfile.TemporaryDirectory(prefix="unit-test-") as root:
        os.environ["XINGJI_DATA"]=root
        asyncio.run(verify())
        check_markdown("--experiment" in sys.argv)
        asyncio.run(verify_student())
