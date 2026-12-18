"""按项目保存用户编码体系。关键词是字面量，用户输入不作为表达式执行。"""
from pathlib import Path
import io
import csv
import json
import re
import zipfile

FIELDS = ['一级指标','二级指标','指标定义','命中词','排除词','匹配方式','优先级','正例','反例']
ALIASES = [
    ('维度','一级维度','group'), ('指标','行为码','编码','二级编码','code'), ('说明','定义','definition'),
    ('关键词','判定词','keywords'), ('排除','exclude'), ('模式','mode'),('priority',),('positive',),('negative',)
]


def split(value):
    if isinstance(value,list):
        return [str(x).strip() for x in value if str(x).strip()]
    return [x.strip() for x in re.split(r'[|｜,，、；;\n]',str(value)) if x.strip()]


def parse(name,data):
    if not data or len(data)>3*1024*1024:
        raise ValueError("编码表为空或超过 3 MB")
    ext=Path(name).suffix.lower()
    if ext=='.json':
        rows=json.loads(data.decode('utf-8-sig'))
        if isinstance(rows,dict):
            rows=rows.get('rules',rows.get('指标'))
    elif ext=='.csv':
        rows=list(csv.DictReader(io.StringIO(data.decode('utf-8-sig'))))
    elif ext=='.xlsx':
        import openpyxl
        with zipfile.ZipFile(io.BytesIO(data)) as z:
            if sum(i.file_size for i in z.infolist())>20*1024**2:
                raise ValueError("工作簿过大，请仅保留编码表")
        book=openpyxl.load_workbook(io.BytesIO(data),read_only=True,data_only=True)
        try:
            sheet=book.worksheets[0]
            if (sheet.max_row or 0)>2000 or (sheet.max_column or 0)>80:
                raise ValueError("请精简第一张工作表")
            lines=iter(sheet.values)
            head=next(lines,[])
            rows=[dict(zip(head,r)) for r in lines]
        finally:
            book.close()
    else:
        raise ValueError("请使用 .xlsx、UTF-8 CSV 或 JSON 编码表")
    if not isinstance(rows,list):
        raise ValueError("请在 JSON 中提供指标列表")
    result=[]
    seen=set()
    parent=''
    for num,row in enumerate(rows,2):
        if not isinstance(row,dict):
            raise ValueError(f"第 {num} 行应为指标对象")
        row={str(k).strip():v for k,v in row.items() if v is not None and str(v).strip()}
        if not row:
            continue
        vals=[next((row[k] for k in (f,)+aliases if k in row),'') for f,aliases in zip(FIELDS,ALIASES)]
        group,code,definition,inc,exc,mode,priority,positive,negative=[str(v).strip() for v in vals]
        parent=group or parent
        if not code or not parent or code in seen or code in ('无法判断','无关'):
            raise ValueError(f"第 {num} 行缺少一级或二级指标，或二级名称重复、使用保留名")
        if len(code)>100 or len(parent)>100:
            raise ValueError(f"第 {num} 行指标名过长")
        if mode in ('','任一','任意','any'):
            mode='任一'
        elif mode in ('全部','所有','all'):
            mode='全部'
        else:
            raise ValueError(f"第 {num} 行匹配方式应为任一或全部")
        if priority and not re.fullmatch(r'\d{1,6}',priority):
            raise ValueError(f"第 {num} 行优先级请填非负整数")
        keywords=split(vals[3])
        if not keywords and not definition:
            raise ValueError(f"第 {num} 行需要指标定义或命中词")
        seen.add(code)
        result.append(dict(group=parent,code=code,definition=definition,keywords=keywords,
                           exclude=split(vals[4]),mode=mode,priority=int(priority or 0),
                           positive=positive,negative=negative))
    if not result or len(result)>500:
        raise ValueError("第一张表应含 1 至 500 个指标，请检查表头")
    return result


def match(text,rules):
    hits=[]
    for rule in rules:
        keys=rule['keywords']
        if not keys or any(word in text for word in rule['exclude']):
            continue
        found=[word for word in keys if word in text]
        if found and (rule['mode']=='任一' or len(found)==len(keys)):
            start=min(text.index(w) for w in found)
            end=max(text.index(w)+len(w) for w in found)
            hits.append((rule['priority'],rule['code'],text[start:end],found))
    hits.sort(key=lambda h:-h[0])
    if not hits:
        return '', '', '未命中可执行规则，请结合指标定义人工判断'
    best=[h for h in hits if h[0]==hits[0][0]]
    if len(best)>1:
        return '', '', '同优先级冲突，待复核 · '+'、'.join(h[1] for h in best)
    _,code,quote,words=best[0]
    return code,quote,'命中 '+'、'.join(words)


def apply(result,rules,name):
    if any(r.get('status')=='reviewed' for r in result['segments']):
        raise ValueError('请创建新的编码副本，保留旧版复核')
    result.update(rules=rules,book=name)
    for row in result['segments']:
        if rules:
            row['code'],row['evidence'],row['reason']=match(row['text'],rules)
        else:
            row['reason']='内置关键词规则' if row['code'] else '未命中规则'
    return result
