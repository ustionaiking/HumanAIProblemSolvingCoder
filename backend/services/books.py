import csv,io,re,zipfile
from pathlib import Path
from backend.integrations.local_media import split
from backend.errors import ApiError
from openpyxl import load_workbook, Workbook
from openpyxl.styles import Font,PatternFill,Alignment
from openpyxl.utils import get_column_letter

FIELD_NAMES = {
    "id": ("id","编号","编码编号","指标编号","指标id","code_id","编码id","编码代号","代号"),
    "label": ("label","指标名称","指标名","二级指标","行为码","指标","名称","编码名称","code"),
    "definition": ("definition","定义","指标定义","操作性定义","说明"),
    "parent_id": ("parent_id","父级编号","父级代号"),
    "inclusion_guidance": ("inclusion_guidance","纳入条件","纳入标准","纳入规则","可观察行为"),
    "exclusion_guidance": ("exclusion_guidance","排除条件","排除标准","排除规则","区分规则"),
    "examples": ("examples","正例"), "counterexamples": ("counterexamples","反例"),
    "keywords": ("keywords","命中词","关键词"), "exclude": ("exclude","排除词"),
    "mode": ("mode","匹配方式"), "priority": ("priority","优先级"),
}


def read_table(data,name, *, strict_csv=False):
    if len(data)>4*1024**2: raise ValueError('文件不能超过 4 MB')
    if name.lower().endswith('.csv'):
        rows=[]
        for row in csv.reader(io.StringIO(data.decode('utf-8-sig')),strict=strict_csv):
            if len(rows)>=2001 or len(row)>100:
                raise ValueError("请将首张表限制在 2000 行、100 列以内")
            rows.append(row)
    elif name.lower().endswith('.xlsx'):
        try:
            with zipfile.ZipFile(io.BytesIO(data)) as z:
                if sum(r.file_size for r in z.infolist())>24*1024**2: raise ValueError
            wb=load_workbook(io.BytesIO(data),read_only=True,keep_links=False)
            try:
                sh=wb.worksheets[0]
                if (sh.max_column or 0)>100 or (sh.max_row or 0)>2001: raise ValueError
                rows=[]
                for n,line in enumerate(sh,1):
                    if any(c.data_type=='f' for c in line): raise ValueError(f'第 {n} 行含公式，请粘贴为值')
                    rows.append([c.value for c in line])
            finally:wb.close()
        except ValueError as exc:
            if str(exc).startswith('第 '): raise
            raise ValueError('请检查首张工作表的行列及文件大小') from exc
        except Exception:raise ValueError('请检查首张工作表，移除公式并限制在 2000 行、100 列内')
    else:raise ValueError('请选择 CSV 或 XLSX 格式编码表')
    if not rows:raise ValueError('缺少表头')
    return rows


def read_book(data,name, mapping=None, info=None):
    rows=read_table(data,name)
    fields=[str(c or '').strip().lower() for c in rows[0]]
    if len(set(k for k in fields if k))!=sum(bool(k) for k in fields):raise ValueError('表头存在重复列')
    if not fields or len(fields)>100 or len(rows)>2001:
        raise ValueError("请将首张表限制在 2000 行、100 列以内")
    selected = {key: next((fields.index(alias) for alias in aliases if alias in fields),-1)
                for key,aliases in FIELD_NAMES.items()}
    if mapping is not None:
        if not isinstance(mapping,dict) or any(k not in FIELD_NAMES or type(v) is not int or
                not -1 <= v < len(fields) for k,v in mapping.items()):
            raise ValueError("列映射无效，请重新选择")
        selected.update(mapping)
    if info is not None:
        info.update(headers=[str(v or "") for v in rows[0]], mapping=selected)
    indices = [i for i in selected.values() if i>=0]
    if len(indices)!=len(set(indices)):
        raise ValueError("同一列不能对应多个字段")
    if any(selected[k]<0 for k in ("id","label","definition")):
        raise ValueError("请将表头对应到编号、名称和定义")
    book=[];ids=set(); lines={}
    for n,row in enumerate(rows[1:],2):
        if not any(str(v or '').strip() for v in row):continue
        d={k:str(row[i]).strip() for k,i in selected.items() if 0<=i<len(row) and row[i] is not None}
        def f(*keys):return next((d[k] for k in keys if k in d),'')
        code=f('id','编号','编码编号','指标编号','指标id','code_id','编码id')
        label=f('label','指标名称','指标名','二级指标','行为码','指标','名称','编码名称','code')
        desc=f('definition','定义','指标定义','操作性定义','说明')
        if not code or not label or not desc or code in ids or '|' in code or len(code)>80:
            raise ValueError(f'第 {n} 行须有唯一编号、指标名称及定义，编号不含 |。可下载模板对照。')
        ids.add(code);lines[code]=n
        priority=f('priority','优先级') or '0'
        if not re.fullmatch(r'\d{1,6}',priority):raise ValueError(f'第 {n} 行优先级须为整数')
        book.append(dict(id=code,label=label,definition=desc,
          inclusion_guidance=f('inclusion_guidance','纳入条件','纳入标准'),exclusion_guidance=f('exclusion_guidance','排除条件','排除标准'),
          examples=f('examples','正例'),counterexamples=f('counterexamples','反例'),parent_id=f('parent_id','父级编号'),
          keywords=split(f('keywords','命中词','关键词')),exclude=split(f('exclude','排除词')),priority=int(priority),
          mode='全部' if f('mode','匹配方式') in ('all','全部','所有') else '任一'))
    if not 1<=len(book)<=500:raise ValueError('请提供 1–500 个指标')
    parent={b['id']:b['parent_id'] for b in book}
    for root in parent:
        x=root;seen=set()
        while x:
            if x in seen or x not in parent:raise ValueError(f'第 {lines[root]} 行：父指标不存在或层级循环（{x}）')
            seen.add(x);x=parent[x]
    return book

def safe(x):
    if not isinstance(x,str):return x
    x=re.sub(r'[\x00-\x08\x0b\x0c\x0e-\x1f]','',x)
    return "'"+x if x.lstrip(' \r\n\t\ufeff').startswith(('=','+','-','@')) else x

def sheetfile(tables):
    buf=io.BytesIO();wb=Workbook();wb.remove(wb.active)
    for name,rows in tables.items():
        sh=wb.create_sheet(name)
        for number, row in enumerate(rows, 1):
            cells = [safe(x) for x in row]
            for i, value in enumerate(cells):
                if isinstance(value, str) and len(value) > 32767:
                    field = rows[0][i] if number > 1 and i < len(rows[0]) else get_column_letter(i + 1)
                    raise ApiError(422, f"工作表「{name}」第 {number} 行「{field}」超过 Excel 的 32767 字限制，"
                                   "请改用 JSON 导出以保留全文", "EXCEL_TEXT_TOO_LONG",
                                   sheet=name, row=number, column=field)
            sh.append(cells)
        for i,c in enumerate(sh[1],1):
            c.fill=PatternFill('solid',fgColor='245ADA')
            c.font=Font(color='FFFFFF',bold=True)
            c.alignment=Alignment(vertical='center')
            sh.column_dimensions[get_column_letter(i)].width=min(58,max(17,2+max(len(str(r[i-1]))*1.6 for r in rows)))
        sh.freeze_panes='A2';sh.auto_filter.ref=sh.dimensions;sh.row_dimensions[1].height=28
    wb.save(buf);return buf.getvalue()

def template():
    return sheetfile({'编码表':[['编号','指标名称','定义','纳入条件','排除条件','正例','反例','关键词','排除词','匹配方式','优先级','父级编号'],
      ['C02','方案比较','示例，使用前请替换。学生对照两种方案并说明理由','说明差异与选择依据','仅 AI 提出选项','列表要逐条翻，日历更直观','选第一个','列表|日历','随便','全部',1,'']]})

def export(s,fmt):
    headings=['event_id','student_alias','start_ms','end_ms','actor','final_codes','evidence_count','session_id','book_version','source','revision','message_id','initial_codes','reviewer_alias']
    rows=[headings];details=[['event_id','code_id','label']];refs=[['event_id','evidence_id','channel','time_ms','message_id']]
    ev={e['id']:e for e in s['evidence']};book={b['id']:b['label'] for b in s['book']}
    for e in sorted(s['events'],key=lambda x:(x['start'],x['id'])):
        if e['status']!='confirmed' or e['final_actor']!='student':continue
        untimed=e.get('untimed')
        rows.append([e['id'],s['student'],None if untimed else e['start'],None if untimed else e['end'],'student',
            '|'.join(e['final_codes']),len(e['refs']),s['id'],s['version'],s['model'],e['revision'],e.get('msg',''),'|'.join(e['codes']),'A'])
        details.extend([[e['id'],k,book[k]] for k in e['final_codes']])
        for ref in e['refs']:
            z=ev[ref];refs.append([e['id'],ref,z['kind'],None if untimed else z['t'],z.get('msg','')])
    if len(rows)==1:raise ValueError('还没有已确认的学生行为')
    if fmt=='csv':
        out=io.StringIO();csv.writer(out).writerows([[safe(c) for c in r] for r in rows]);return out.getvalue().encode('utf-8-sig')
    return sheetfile({'学生事件表':rows,'编码明细':details,'证据索引':refs})

