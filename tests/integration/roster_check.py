"""Synthetic A14 ASGI test. No real files or service ports."""
import asyncio,io,json,os,sys,tempfile,uuid,zipfile
from pathlib import Path
from openpyxl import Workbook
from s1_workflow import request
sys.path.insert(0,str(Path(__file__).resolve().parents[2]))

def roster(count=93,modify=None):
    book=Workbook()
    ws=book.active
    ws.title='汇总'
    ws.merge_cells('A1:E1')
    ws['A1']='仅供测试'
    ws.append(['序号','批次','姓名','学号','专业','匿名编号'])
    for i in range(count):
        ws.append(['=ROW()-2',f'批次{i%7}',f'虚构学生{i}',f'{i:010}',f'专业{i%50}',None])
    if modify: modify(ws)
    buf=io.BytesIO()
    book.save(buf)
    return buf.getvalue()

async def check():
    from backend.app import app
    from backend.storage.db import reading,init_db
    init_db()
    async def call(method,path,body=None,expect=200,token=None,rid=None):
        async def wrap(scope,receive,send):
            if token: scope['headers'].append((b'x-roster-preview',token.encode()))
            if rid: scope['headers'][1]=(b'x-request-id',rid.encode())
            await app(scope,receive,send)
        status,result=await request(wrap,method,path,body)
        assert status==expect,(status,path,str(result)[:200])
        return result
    async def project():
        p=await call('POST','/api/v1/projects',{'name':uuid.uuid4().hex},201)
        return '/api/v1/projects/'+p['project_id']
    a,b=await project(),await project()
    url=a+'/students/excel'
    data=roster()
    preview=await call('POST',url,data)
    assert preview['header']==2 and preview['add']==93 and preview['items'][0]['number']=='0000000000'
    assert not (await call('GET',a+'/catalog'))['students']
    token=preview['token']
    await call('POST',b+'/students/excel',data,409,token)
    for _ in range(2):
        assert (await call('POST',url,data,200,token,'request-a14'))['add']==93
    await call('POST',url,data,409,token)
    assert (await call('POST',url,data))['skip']==93
    assert (await call('POST',b+'/students/excel',data))['add']==93
    for key,value in [('C3','改名'),('D3',None),('D3','0000000001'),('D3','=1+2'),('F4','S001')]:
        await call('POST',url,roster(2,lambda w:w.__setitem__(key,value)),422)
    await call('POST',url,b'bad',422)
    report=await call('GET',a+'/analysis')
    assert report['summary']['students']==93 and report['summary']['included']==0
    assert all(not s['group'] for s in report['students'])
    details=await call('POST',a+'/students/identities')
    assert len(details)==93 and len({r['batch'] for r in details})==7
    assert not await call('POST',b+'/students/identities')
    export=await call('GET',a+'/analysis.xlsx?revision='+report['revision'])
    with zipfile.ZipFile(io.BytesIO(export)) as z:
        from openpyxl import load_workbook
        book=load_workbook(io.BytesIO(export),read_only=True)
        text=str([r for sh in book for r in sh.values])
        assert len(book.sheetnames)==6
    with reading() as db:
        assert not db.execute('PRAGMA foreign_key_check').fetchall()
        text+=str([tuple(r) for table in ('requests','audit_log') for r in db.execute('SELECT * FROM '+table)])
    text+=str(report)+str(await call('GET',a+'/catalog'))
    assert '虚构学生' not in text and '0000000019' not in text
    await call('POST',b+'/students',{'items':[{'alias':'S001'}]},201)
    linked=roster(1,lambda w:w.__setitem__('F3','S001'))
    preview=await call('POST',b+'/students/excel',linked)
    assert preview['bind']==1
    await call('POST',b+'/students/excel',linked,200,preview['token'])
    assert len((await call('GET',b+'/catalog'))['students'])==1
    print('PASS A14: synthetic 93 rows, preview, replay, rollback, isolation, binding, six-sheet export privacy')

    # Template edits retain the original session and reduce the picker to one row per template.
    async def publish(items,edit=None,expect=201,project=a):
        token=await call('POST',project+'/books/preview?name=test.json',json.dumps(items).encode())
        return await call('POST',project+'/books',dict(preview_id=token['preview_id'],version_name='测试模板',
            edit_version=edit),expect)
    code=dict(id='A',label='指标',definition='第一版',keywords=['保留'],priority=3)
    child=dict(id='B',parent_id='A',label='下级',definition='子项')
    await publish([],expect=422)
    await publish([code,code],expect=422)
    await publish([child],expect=422)
    await publish([child,dict(code,parent_id='B')],expect=422)
    first=(await publish([code]))['book_version']
    other=(await publish([dict(code,id='C')]))['book_version']
    session=await call('POST',a+'/sessions',dict(student='W28',book_version=first),201)
    second=(await publish([code,child],first))['book_version']
    await publish([code],first,409)
    await publish([code],second,404,b)
    third=(await publish([dict(code,definition='修改后')],second))['book_version']
    catalog=await call('GET',a+'/catalog')
    assert [x['book_version'] for x in catalog['books']]==[other,third]
    assert [x['book_version'] for x in catalog['books'][1]['history']]==[second,first]
    path='/books/'+third
    await call('POST',b+path+'/trash',expect=404)
    await call('POST',a+'/books/'+first+'/trash',expect=409)
    rid=uuid.uuid4().hex
    for _ in range(2):
        assert (await call('POST',a+path+'/trash',rid=rid))['deleted']
    await call('POST',a+'/books/'+other+'/trash')
    catalog=await call('GET',a+'/catalog')
    assert not catalog['books'] and len(catalog['deleted_books'])==2
    await call('POST',a+'/sessions',dict(student='S-X',book_version=first),409)
    await publish([code],expect=409)
    await publish([code],third,409)
    endpoint='/api/v1/sessions/'+session['session_id']+'/book'
    params=dict(book_version=third,expected_active_book=first,reviewer_id=session['reviewer_id'])
    await call('PUT',endpoint,params,409)
    with reading() as db:
        assert db.execute('select active_book from sessions where session_id=?',(session['session_id'],)).fetchone()[0]==first
        assert db.execute('select definition from codes where book_version=?',(first,)).fetchone()[0]=='第一版'
        assert db.execute('select priority from codes where book_version=?',(third,)).fetchone()[0]==3
        assert not db.execute('pragma foreign_key_check').fetchall()
    for key in (other,third):
        await call('POST',a+'/books/'+key+'/restore')
    assert len((await call('GET',a+'/catalog'))['books'])==2
    await call('PUT',endpoint,params)
    print('PASS W28: template history, order, stale writes, trash/restore, replay, existing bindings and isolation')

    # One save publishes and enables the edited template as a single transaction.
    from unittest.mock import patch
    from backend.errors import ApiError
    sid=session["session_id"]
    async def template_body(items,expected,edit=None,name='同一模板'):
        preview=await call('POST',a+'/books/preview?name=template.json',json.dumps(items).encode())
        return dict(preview_id=preview['preview_id'],version_name=name,manual_create=not edit,edit_version=edit,
                    session_id=sid,reviewer_id=session['reviewer_id'],expected_active_book=expected)
    save=a+'/books/save'
    body=await template_body([code,child],third,third)
    await call('POST',b+'/books/save',body,403)
    await call('POST',save,dict(body,reviewer_id='wrong'),403)
    await call('POST',save,dict(body,expected_active_book=first),409)
    with patch('backend.services.materials.activate_book',side_effect=ApiError(409,'模拟启用冲突','BOOK_CONFLICT')):
        await call('POST',save,body,409)
    catalog=(await call('GET',a+'/catalog'))['books']
    assert [i['book_version'] for i in catalog]==[other,third]
    request_id=uuid.uuid4().hex
    saved=await call('POST',save,body,201,rid=request_id)
    assert (await call('POST',save,body,201,rid=request_id))==saved
    current=saved['active_book']
    assert current!=third and not saved['reused']
    await call('POST',save,body,409)
    assert len((await call('GET',a+'/catalog'))['books'])==2
    for name in ['手动创建甲','手动创建乙']:
        new=await call('POST',save,await template_body([code],current,name=name),201)
        assert new['active_book']!=current and new['reused'] is False
        current=new['active_book']
    detail=await call('GET','/api/v1/sessions/'+sid+'/state')
    assert detail['active_book']==current and detail['policy']['name']=='手动创建乙'
    assert len((await call('GET',a+'/catalog'))['books'])==4
    print('PASS W28 atomic save, rollback, reviewer isolation, replay and same contents with distinct names')

    # Interrupt only a disposable worker in this test's temporary workspace.
    import subprocess,sqlite3
    sid=session["session_id"]
    event=await call('POST',f'/api/v1/sessions/{sid}/events',dict(text='测试',actor='student'),201)
    draft=f'/api/v1/sessions/{sid}/events/{event["event_id"]}/draft'
    form=dict(form=dict(note='已写入'),base_revision=0,expected_draft_version=0)
    request_id=uuid.uuid4().hex
    receipt=await call('PUT',draft,form,rid=request_id)
    assert await call('PUT',draft,form,rid=request_id)==receipt
    assert receipt["draft_version"]==1
    await call('PUT',draft,form,409)
    evidence=f'/api/v1/sessions/{sid}/evidence/{event["evidence_id"]}'
    corrected=dict(actor='student',corrected_text='已校对',status='corrected',note='')
    await call('PUT',evidence+'/draft',dict(form=corrected))
    await call('POST',evidence+'/corrections',dict(**corrected,draft_version=1,expected_revision=0))
    again=await call('PUT',evidence+'/draft',dict(form=corrected,base_revision=1,expected_draft_version=0))
    assert again['draft_version']==1 and again['base_revision']==1
    worker="""
import os,sys
from backend.storage.db import connect
from backend.services.review_service import save_draft
sid,eid,rid=sys.argv[1:]
save_draft(sid,eid,rid,dict(form=dict(note='saved'),base_revision=0,expected_draft_version=1))
db=connect()
assert db.execute('pragma synchronous').fetchone()[0]==2
db.execute('BEGIN IMMEDIATE')
db.execute("UPDATE drafts SET form_json='{}' WHERE session_id=? AND event_id=?",(sid,eid))
os._exit(72)
"""
    run=subprocess.run([sys.executable,'-B','-c',worker,sid,event['event_id'],session['reviewer_id']],
                       cwd=Path(__file__).resolve().parents[2])
    assert run.returncode==72
    def verify(db):
        assert db.execute('PRAGMA integrity_check').fetchone()[0]=='ok'
        row=db.execute('SELECT form_json,draft_version FROM drafts WHERE session_id=? AND event_id=?',(sid,event['event_id'])).fetchone()
        assert json.loads(row[0])['note']=='saved' and row[1]==2
        assert not db.execute('SELECT 1 FROM reviews WHERE session_id=?',(sid,)).fetchone()
    with reading() as db:
        verify(db)
    backup=await call('POST',a+'/backups',dict(include_media=False),201)
    with zipfile.ZipFile(backup['path']) as bundle, tempfile.TemporaryDirectory() as folder:
        with sqlite3.connect(bundle.extract('backup.sqlite3',folder)) as db:
            verify(db)
    print('PASS W29: committed draft survives abrupt exit, stale writes rejected, open transaction rolled back, backup verified')

if __name__=='__main__':
    with tempfile.TemporaryDirectory() as temp:
        os.environ['XINGJI_DATA']=temp
        asyncio.run(check())
