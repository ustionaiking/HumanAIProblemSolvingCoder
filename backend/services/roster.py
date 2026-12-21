"""Project-scoped roster preview. Only explicit confirmation writes identities."""
from __future__ import annotations
import io
import re
import unicodedata
import zipfile
from openpyxl import load_workbook
from backend.errors import ApiError
from backend.storage.db import (audit, digest, new_id, now, reading, remember_request,
                                replay_request, require_one, rows, transaction)

LIMIT = 5 * 1024 * 1024
FIELDS = {"姓名": "name", "学生姓名": "name", "学号": "number", "学生学号": "number",
          "专业": "major", "专业名称": "major", "批次": "batch", "实验批次": "batch",
          "分组": "group_name", "实验组别": "group_name", "匿名编号": "alias", "学生编号": "alias"}


def fail(msg):
    raise ApiError(422, msg, "INVALID_ROSTER")


def parse(data):
    if len(data) > LIMIT:
        fail("名单文件不能超过 5 MB")
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            if len(archive.filelist) > 1500 or sum(f.file_size for f in archive.filelist) > 30*1024**2:
                fail("工作簿过大，请仅保留名单工作表")
            if any(n.endswith("vbaProject.bin") for n in archive.namelist()):
                fail("请使用不含宏的 xlsx 文件")
        book = load_workbook(io.BytesIO(data), read_only=True, data_only=False, keep_links=False)
        try:
            sheet = book["汇总"] if "汇总" in book.sheetnames else book.worksheets[0]
            if (sheet.max_row or 0)>5010 or (sheet.max_column or 0)>100:
                fail("请将工作表限制在 5010 行、100 列以内")
            columns, result = {}, []
            for line, cells in enumerate(sheet.iter_rows(max_col=100), 1):
                if line > 5010:
                    fail("名单过长")
                if not columns:
                    labels = [(i,FIELDS.get(str(c.value or "").strip())) for i,c in enumerate(cells)]
                    found = {v:i for i,v in labels if v}
                    if {"name","number"} <= found.keys():
                        if len(found)!=sum(bool(v) for _,v in labels):
                            fail("表头存在重复字段")
                        columns, header = found, line
                    elif line>=10:
                        break
                    continue
                item = {"line":line}
                for key, index in columns.items():
                    cell = cells[index]
                    v = cell.value
                    if cell.data_type in ("f","e","b","d") or isinstance(v,float):
                        fail(f"第 {line} 行含公式或无效值，请把相关字段改为文本")
                    if key=="number" and isinstance(v,int):
                        if v<0 or len(str(v))>15:
                            fail(f"第 {line} 行学号精度不可靠，请使用原始文本")
                        fmt = cell.number_format
                        if fmt not in ("General","@") and not re.fullmatch("0{1,40}",fmt):
                            fail(f"第 {line} 行学号格式不明确，请改为文本")
                        v = str(v).zfill(len(fmt) if fmt.startswith("0") else 0)
                    val = "" if v is None else str(v).strip()
                    if len(val) > (40 if key in ("alias","group_name") else 120):
                        fail(f"第 {line} 行内容过长")
                    item[key] = val
                if not any(item[k] for k in columns):
                    continue
                if not item["name"] or not item["number"]:
                    fail(f"第 {line} 行缺少姓名或学号")
                item["number"] = unicodedata.normalize("NFKC",item["number"])
                if not re.fullmatch(r"[A-Za-z0-9_-]{1,48}",item["number"]):
                    fail(f"第 {line} 行学号格式异常，请核对原始文本")
                if item.get("alias") in (item["name"],item["number"]):
                    fail(f"第 {line} 行匿名编号不得使用真实姓名或学号")
                result.append(item)
            if not columns:
                fail("请在汇总表或第一张表的前 10 行提供姓名、学号")
            if not result or len(result)>5000:
                fail("每次请导入 1 至 5000 名学生")
            return sheet.title, header, result
        finally:
            book.close()
    except ApiError:
        raise
    except Exception as exc:
        raise ApiError(422,"无法读取工作簿，请使用未加密的 xlsx 文件","INVALID_ROSTER") from exc


def roster(conn, pid):
    require_one(conn,"SELECT 1 FROM projects WHERE project_id=? AND archived_at IS NULL",(pid,),"项目不存在或已归档")
    return rows(conn, """SELECT s.student_id,s.alias,s.group_name,i.name,i.number,i.batch,i.major
        FROM students s LEFT JOIN student_identities i USING(project_id,student_id)
        WHERE s.project_id=? ORDER BY s.alias""",(pid,))


def process(pid, data, rid, token=None):
    sheet, header, items = parse(data)
    with (transaction() if token else reading()) as conn:
        current = roster(conn,pid)
        scope = f"roster:{pid}"
        body = {"token":token,"hash":digest(items)}
        if token:
            old = replay_request(conn,rid,scope,body)
            if old is not None:
                return old
        revision = digest([pid,current,items])
        if token and token != revision:
            raise ApiError(409,"名单已变化，请重新预览","STALE_ROSTER")
        by_num = {x["number"]:x for x in current if x["number"]}
        aliases = {x["alias"]:x for x in current}
        reserved = set(aliases) | {x.get("alias") for x in items}
        counter, seen, used, plan = 1, {}, set(), []
        for item in items:
            line, number = item["line"], item["number"]
            if number in seen:
                fail(f"第 {line} 行与第 {seen[number]} 行学号重复")
            seen[number] = line
            prev = by_num.get(number)
            alias = item.get("alias") or (prev and prev["alias"])
            if not alias:
                while f"S{counter:03}" in reserved:
                    counter += 1
                alias = f"S{counter:03}"
                reserved.add(alias)
            if alias in used:
                fail(f"第 {line} 行匿名编号重复")
            used.add(alias)
            target = aliases.get(alias)
            if prev and (prev["alias"]!=alias or any(item.get(k) and item[k]!=prev[k] for k in ("name","major","batch","group_name"))):
                fail(f"第 {line} 行与现有学号资料冲突，未覆盖原记录")
            if target and not prev and (target["number"] or (item.get("group_name") and item["group_name"]!=target["group_name"])):
                fail(f"第 {line} 行匿名编号已绑定其他资料或分组不同")
            action = "skip" if prev else "bind" if target else "add"
            plan.append(dict(item,alias=alias,action=action))
        stats = {key:sum(x["action"]==key for x in plan) for key in ("add","bind","skip")}
        if not token:
            return dict(stats,sheet=sheet,header=header,token=revision,items=plan,
                        unbound=sum(not x["number"] for x in current))
        for item in plan:
            if item["action"]=="skip":
                continue
            if item["action"]=="bind":
                uid = aliases[item["alias"]]["student_id"]
            else:
                uid = new_id("U")
                conn.execute("INSERT INTO students(student_id,project_id,alias,group_name) VALUES(?,?,?,?)",
                             (uid,pid,item["alias"],item.get("group_name") or None))
            conn.execute("INSERT INTO student_identities(project_id,student_id,number,name,batch,major,created_at) VALUES(?,?,?,?,?,?,?)",
                         (pid,uid,item["number"],item["name"],item.get("batch",""),item.get("major",""),now()))
        remember_request(conn,rid,scope,body,stats)
        audit(conn,rid,"roster.import",pid,project_id=pid,delta=stats)
        return stats
