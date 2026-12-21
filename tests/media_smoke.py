"""仅生成临时合成片，前后红蓝，中间五分钟绿；不用真实媒体或模型。"""
import json, pathlib, subprocess as sp, tempfile, sys
sys.path.insert(0,str(pathlib.Path(__file__).resolve().parent))
from reference.contract import selection,at
def run(*args):
    return sp.check_output([str(a) for a in args])
def probe(f):
    return float(json.loads(run("ffprobe","-v","error","-show_entries","format=duration","-of","json",f))["format"]["duration"])
def pixel(f,t):
    return list(run("ffmpeg","-v","error","-ss",t,"-i",f,"-frames:v",1,"-vf","scale=1:1","-pix_fmt","rgb24","-f","rawvideo","-"))
with tempfile.TemporaryDirectory() as d:
    a,b=[pathlib.Path(d)/p for p in ("src.mp4","clip.mp4")]
    run("ffmpeg","-v","error","-f","lavfi","-i","color=red:s=96x64:r=2:d=300[a];color=lime:s=96x64:r=2:d=300[b];color=blue:s=96x64:r=2:d=5[c];[a][b][c]concat=n=3:v=1:a=0","-c:v","libx264","-bf",0,a)
    s=selection(300000,600000,605000)[0]
    run("ffmpeg","-v","error","-ss",s["start_time"],"-i",a,"-t",s["duration"],"-c:v","libx264","-bf",0,b)
    print("synthetic source / selected duration (s)",probe(a),probe(b))
    if abs(probe(b)-300)>0.01:raise RuntimeError("duration")
    for f,t,k in [(a,299,0),(a,600,2),(b,0,1),(b,72,1),(b,299.5,1)]:
        rgb=pixel(f,t)
        print(f.name,t,rgb)
        if rgb[k]<220 or max(v for i,v in enumerate(rgb) if i!=k)>20:raise RuntimeError("range")
    if at(72000,300000,600000)!=372000:raise RuntimeError("mapping")
    print("PASS   01:12 -> 06:12")

