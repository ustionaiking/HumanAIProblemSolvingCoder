"""Run in PyCharm. Only listens on loopback. Supports offline CLI too."""
import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib.util
import json
import mimetypes
import os
from pathlib import Path
import re
import shutil
import sqlite3
import uuid
import webbrowser
import pipeline as p
import base64
import codebook

ROOT=p.ROOT
WEB=ROOT/'static'
DATA=p.DATA
POOL=ThreadPoolExecutor(max_workers=1)
DEMO=ROOT/'demo/学习管家.mp4'


def db():
    return sqlite3.connect(DATA/'projects.sqlite3', timeout=10)


def init():
    DATA.mkdir(parents=True,exist_ok=True,mode=0o700)
    with closing(db()) as conn, conn:
        conn.execute("CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, title TEXT, state TEXT, msg TEXT, data TEXT)")
        conn.execute("UPDATE jobs SET state='error',msg='处理被中断，请重新导入' WHERE state='running'")


def dump(obj):
    return json.dumps(obj, ensure_ascii=False,allow_nan=False)


def update(key, msg, state="running", data=None):
    with closing(db()) as conn, conn:
        conn.execute("UPDATE jobs SET state=?,msg=?,data=? WHERE id=?",(state,msg,dump(data),key))


def run(key, meta):
    try:
        result=p.process(DATA/(key+'.mp4'),meta.get('srt',''),bool(meta.get('scan')),lambda s:update(key,s))
        result.update({k:str(meta.get(k,''))[:150] for k in ('title','student','group')})
        result['key']=key
        codebook.apply(result,meta.get("rules",[]),meta.get("book","内置四维十一项"))
        result['rev']=0
        update(key,"待复核","ready",result)
    except Exception as e:
        update(key,str(e)[:450] or '处理失败','error')


def add(meta,source,size,background=True):
    key=uuid.uuid4().hex
    path=DATA/(key+'.mp4')
    try:
        with path.open('xb') as f:
            while size:
                chunk=source.read(min(size,1024*1024))
                if not chunk:
                    raise ValueError("文件传输中断")
                f.write(chunk)
                size-=len(chunk)
        with closing(db()) as conn,conn:
            conn.execute('INSERT INTO jobs VALUES (?,?,?,?,?)',(key,str(meta.get('title','录屏'))[:150],'running','等待处理','null'))
    except Exception:
        path.unlink(missing_ok=True)
        raise
    if background:
        POOL.submit(run,key,meta)
    else:
        run(key,meta)
    return key


def demo(background=True,**extra):
    with DEMO.open('rb') as f:
        return add(dict(title='期末学习管家 · 虚构示例',student='DEMO',group='示例',srt=DEMO.with_suffix('.srt').read_text(encoding='utf8'),**extra),f,DEMO.stat().st_size,background)


def get(key,body=None):
    with closing(db()) as conn,conn:
        if body is not None:
            conn.execute('BEGIN IMMEDIATE')
        row=conn.execute("SELECT data FROM jobs WHERE id=? AND state='ready'",(key,)).fetchone()
        if not row:
            raise ValueError("项目未就绪")
        obj=json.loads(row[0])
        if body is not None:
            if obj['rev']!=body.get('rev'):
                raise ValueError("记录已被更新，请刷新页面再复核")
            p.review(obj,body)
            obj['rev']+=1
            conn.execute("UPDATE jobs SET data=? WHERE id=?",(dump(obj),key))
        return obj


def jobs():
    with closing(db()) as conn:
        return [dict(key=k,title=t,state=s,msg=m) for k,t,s,m in conn.execute("SELECT id,title,state,msg FROM jobs ORDER BY rowid DESC")]


def read_book(info):
    if not info.get("filename"):
        return dict(book="内置四维十一项",rules=[])
    return dict(book=info['filename'],rules=codebook.parse(info['filename'],base64.b64decode(info['b64'],validate=True)))


class Handler(BaseHTTPRequestHandler):
    def reply(self,data,mime='application/json',status=200):
        if not isinstance(data,bytes):
            data=dump(data).encode()
        self.send_response(status)
        self.send_header('Content-Type',mime)
        self.send_header('Content-Length',str(len(data)))
        self.send_header('Cache-Control','no-store')
        self.send_header('X-Content-Type-Options','nosniff')
        self.send_header('X-Frame-Options','DENY')
        self.end_headers()
        if self.command!='HEAD':
            self.wfile.write(data)

    def stream(self,path):
        size=path.stat().st_size
        lo,hi=0,size-1
        part=self.headers.get('Range','')
        if part:
            m=re.fullmatch(r'bytes=(\d*)-(\d*)',part)
            if not m or not any(m.groups()):
                return self.reply({},status=416)
            a,b=m.groups()
            if a:
                lo=int(a)
                hi=min(int(b),hi) if b else hi
            else:
                lo=max(size-int(b),0)
            if lo>hi:
                return self.reply({},status=416)
        self.send_response(206 if part else 200)
        self.send_header('Content-Type','video/mp4')
        self.send_header('Accept-Ranges','bytes')
        if part:
            self.send_header('Content-Range',f'bytes {lo}-{hi}/{size}')
        self.send_header('Cache-Control','no-store')
        self.send_header('Content-Length',str(hi-lo+1))
        self.end_headers()
        if self.command=='HEAD':
            return
        with path.open('rb') as f:
            f.seek(lo)
            while lo<=hi:
                chunk=f.read(min(hi-lo+1,524288))
                if not chunk:
                    break
                self.wfile.write(chunk)
                lo+=len(chunk)

    def dispatch(self):
        host=f"127.0.0.1:{self.server.server_port}"
        if self.headers.get('Host')!=host or self.headers.get('Origin','http://'+host)!='http://'+host:
            return self.reply({},status=403)
        path=self.path.split('?')[0]
        route=re.fullmatch(r'/(data|video|csv|xlsx|json|review)/([a-f0-9]{32})',path)
        if self.command=='POST':
            if self.headers.get('X-Lab')!='1':
                return self.reply({},status=403)
            size=int(self.headers.get('Content-Length',0))
            if size<0 or size>64*1024**3:
                raise ValueError('单个文件最大 64 GB')
            if path in ('/book','/demo') and size<=5000000:
                info=json.loads(self.rfile.read(size) or b'{}')
                book=read_book(info)
                if path=='/book':
                    return self.reply(book)
                return self.reply(dict(key=demo(**book)))
            if path=='/upload':
                n=int(self.headers['X-Meta'] or '0')
                if not 0<n<=min(size-1,16*1024**2):
                    raise ValueError('请检查视频与字幕大小')
                meta=json.loads(self.rfile.read(n))
                meta.update(read_book(meta))
                return self.reply(dict(key=add(meta,self.rfile,size-n)))
            if route and route[1]=='review' and size<1024**2:
                return self.reply(get(route[2],json.loads(self.rfile.read(size))))
            return self.reply({},status=404)
        if path=='/jobs':
            return self.reply(dict(items=jobs(),asr=bool(p.model_path()),excel=bool(importlib.util.find_spec("openpyxl"))))
        if route:
            kind,key=route.groups()
            if kind=='video':
                return self.stream(DATA/(key+'.mp4'))
            obj=get(key)
            if kind=='data':
                return self.reply(obj)
            return self.reply(p.export(obj,kind),'application/octet-stream')
        if path=='/template.xlsx':
            return self.reply((WEB/'编码体系模板.xlsx').read_bytes(),'application/octet-stream')
        if path=='/favicon.ico':
            return self.reply(b'','image/x-icon',204)
        f=(WEB/('index.html' if path=='/' else path[1:])).resolve()
        if WEB in f.parents and f.is_file() and f.suffix in ('.html','.css','.js'):
            return self.reply(f.read_bytes(),mimetypes.guess_type(str(f))[0])
        return self.reply({},status=404)

    def handle_request(self):
        try:
            self.dispatch()
        except (ConnectionResetError,BrokenPipeError):
            pass
        except Exception as exc:
            self.reply({'error':str(exc)[:400]},status=400)

    do_GET=do_HEAD=do_POST=handle_request


def cli():
    opts=argparse.ArgumentParser(description="录屏自动编码与人工复核")
    opts.add_argument('--video',type=Path)
    opts.add_argument('--srt',type=Path)
    opts.add_argument('--book',type=Path)
    opts.add_argument('--ocr',action='store_true')
    opts.add_argument('--no-browser',action='store_true')
    args=opts.parse_args()
    if args.video:
        sub=args.srt or args.video.with_suffix('.srt')
        text=sub.read_text(encoding="utf-8-sig") if sub.is_file() else ""
        result=p.process(args.video,text,args.ocr)
        if args.book:
            codebook.apply(result,codebook.parse(args.book.name,args.book.read_bytes()),args.book.name)
        result.update(title=args.video.stem,student='',group='')
        out=DATA/('export-'+uuid.uuid4().hex[:10])
        out.mkdir(parents=True)
        for ext in ['csv','json']+(['xlsx'] if importlib.util.find_spec('openpyxl') else []):
            (out/('分析结果.'+ext)).write_bytes(p.export(result,ext))
        print("已保存",out)
        return
    init()
    try:
        server=ThreadingHTTPServer(('127.0.0.1',18769),Handler)
    except OSError:
        server=ThreadingHTTPServer(('127.0.0.1',0),Handler)
    url=f'http://127.0.0.1:{server.server_port}/'
    print('录屏分析与编码台',url,flush=True)
    if not args.no_browser:
        webbrowser.open(url)
    with server:
        server.serve_forever()


if __name__=='__main__':
    cli()
