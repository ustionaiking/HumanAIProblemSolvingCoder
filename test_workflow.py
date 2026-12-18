import base64
import io
import json
import shutil
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
import main
import codebook
import pipeline as p

class Client:
    def __init__(self,req):
        self.req=io.BytesIO(req)
        self.res=io.BytesIO()
    def makefile(self,*args):
        return self.req
    def sendall(self,buf):
        self.res.write(buf)


def req(path,body=None,headers=''):
    method='GET' if body is None else 'POST'
    body=body or b''
    head=f'{method} /{path} HTTP/1.0\r\nHost: 127.0.0.1:18769\r\nX-Lab: 1\r\nContent-Length: {len(body)}\r\n{headers}\r\n'
    c=Client(head.encode()+body)
    main.Handler(c,('127.0.0.1',32465),SimpleNamespace(server_port=18769))
    h,data=c.res.getvalue().split(b'\r\n\r\n',1)
    return int(h.split()[1]), data


class Tests(unittest.TestCase):
    def setUp(self):
        t=tempfile.TemporaryDirectory()
        self.addCleanup(t.cleanup)
        old=main.DATA
        self.addCleanup(setattr,main,'DATA',old)
        main.DATA=Path(t.name)
        main.init()
        self.template=main.WEB/'编码体系模板.xlsx'
        self.info=dict(filename='自定义.xlsx',b64=base64.b64encode(self.template.read_bytes()).decode())
    def test_custom(self):
        csv=codebook.parse('test.csv',(main.WEB/'template.csv').read_bytes())
        if main.importlib.util.find_spec('openpyxl'):
            self.assertEqual(csv,main.read_book(self.info)['rules'])
        a=main.demo(False,**main.read_book({}))
        b=main.demo(False,rules=csv,book='新表')
        self.assertEqual(main.get(a)['segments'][1]['code'],'任务分配')
        self.assertEqual(main.get(b)['segments'][1]['code'],'明确分工')
        self.assertEqual([r['code'] for r in main.get(b)['segments']],['澄清目标','明确分工','自查遗漏','对照要求','更换方法'])
        self.assertEqual(main.get(b)['changes'],[0,4,8,12,16])
        record=dict(id='E00002',role='学生',humanCode='明确分工',text='你负责，我来',rev=0)
        out=main.get(b,record)
        self.assertEqual(p.stats(out)['明确分工'],1)
        with self.assertRaises(ValueError):main.get(b,record)
        self.assertFalse(p.stats(main.get(a)))
        if main.importlib.util.find_spec('openpyxl'):
            import openpyxl
            b= openpyxl.load_workbook(io.BytesIO(p.export(out,'xlsx')))
            self.assertEqual(b.worksheets[1]['C3'].value,1)
            self.assertEqual(b.worksheets[2]['B3'].value,'明确分工')
    def test_match(self):
        rules=codebook.parse('x.json',json.dumps([dict(group='A',code='X',keywords=['a','b'],exclude=['c'],mode='全部'),dict(group='A',code='Y',keywords=['b']),dict(group='A',code='Z',definition='无词')]).encode())
        self.assertEqual(codebook.match('ab',rules)[0],'')
        self.assertEqual(codebook.match('abc',rules)[0],'Y')
        self.assertEqual(codebook.match('a',rules)[0],'')
        rules[0]['priority']=3
        self.assertEqual(codebook.match('a b',rules)[0],'X')
        with self.assertRaises(ValueError):codebook.parse('x.csv',b'group,code,keywords\nA,x,x\nA,x,y')
    def test_http(self):
        for path in ('','desk.css','desk.js','review/coding-core.js','template.xlsx','jobs'):
            self.assertEqual(req(path)[0],200)
        self.assertEqual(req('../main.py')[0],404)
        self.assertEqual(req('jobs',headers='Origin: https://example.invalid\r\n')[0],403)
        info={'filename':'test.csv','b64':base64.b64encode((main.WEB/'template.csv').read_bytes()).decode()}
        self.assertEqual(req('book',json.dumps(info).encode())[0],200)
        info.update(srt=main.DEMO.with_suffix('.srt').read_text(),title='demo')
        meta=json.dumps(info).encode()
        with patch.object(main.POOL,'submit',side_effect=lambda f,*args:f(*args)):
            _,res=req('upload',meta+main.DEMO.read_bytes(),f'X-Meta: {len(meta)}\r\n')
        k=json.loads(res)['key']
        self.assertEqual(json.loads(req('data/'+k)[1])['segments'][0]['code'],'澄清目标')
        self.assertEqual(req('video/'+k,headers='Range: bytes=0-99\r\n'),(206,main.DEMO.read_bytes()[:100]))
        self.assertEqual(req('review/'+k,json.dumps(dict(id='E00001',role='学生',humanCode='澄清目标',text='任务要求',rev=0)).encode())[0],200)
        self.assertIn('澄清目标',req('csv/'+k)[1].decode())
        self.assertEqual(req('json/'+k)[0],200)
    def test_video_only(self):
        obj=p.process(main.DEMO,progress=lambda s:None)
        self.assertEqual(len(obj['segments']),5)
        self.assertFalse(any(r['code'] for r in obj['segments']))
        with self.assertRaises(ValueError):p.process(main.DEMO,'abc')
        with self.assertRaises(ValueError):p.process(main.WEB/'template.csv',progress=lambda s:None)
