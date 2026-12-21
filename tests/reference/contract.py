"""可执行的最小验收样例。仅处理离线虚构结构，不能替代生产校验或模型。"""
def selection(start, end, duration):
    if not all(type(x) is int for x in (start, end, duration)):
        raise ValueError("ms_integer")
    if not 0 <= start < end <= duration or end - start > 600000:
        raise ValueError("invalid_window")
    return [{"shot_id": 1, "start_time": start/1000, "end_time": end/1000, "duration": (end-start)/1000}]

def at(local_ms, start, end):
    if type(local_ms) is not int or not 0 <= local_ms < end-start:
        raise ValueError("out_of_window")
    return start + local_ms

def unique(text, quote):
    if not quote.strip() or text.find(quote) == -1 or text.find(quote) != text.rfind(quote):
        return None
    return text.index(quote), text.index(quote)+len(quote)

def safe_cell(value):
    if isinstance(value, str) and value.lstrip(" \t\r\n\ufeff").startswith(("=", "+", "-", "@")):
        return "'" + value
    return value

def index(rows):
    result = {r["id"]:r for r in rows}
    if len(result) != len(rows):
        raise ValueError("duplicate_id")
    return result

def main_rows(data):
    lo, hi = data["selection"]
    ev = index(data["evidence"])
    events = index(data["events"])
    latest = {}
    for d in data["reviews"]:
        key = d["id"]
        if key not in events or d["status"] not in ("confirmed","deferred","excluded"):
            raise ValueError("invalid_review")
        if d["revision"] != latest.get(key,{}).get("revision",0)+1:
            raise ValueError("stale_revision")
        latest[key] = d
    out=[]
    for key,item in events.items():
        d=latest.get(key)
        if not d or d["status"]!="confirmed" or d["actor"]!="student":
            continue
        a,b=item["start"],item["end"]
        refs=item["refs"]
        if not lo<=a<b<=hi or not refs or len(refs)!=len(set(refs)):
            raise ValueError("bad_bounds_or_refs")
        if any(k not in ev or not a<=ev[k]["t"]<b for k in refs):
            raise ValueError("unbound_evidence")
        if item["conflict"] or not any(ev[k]["actor"]=="student" for k in refs):
            raise ValueError("needs_review")
        if not d["codes"] or not set(d["codes"])<=set(data["allowed"]):
            raise ValueError("bad_code")
        out.append([key,data["session"],a,b,d["actor"],"|".join(dict.fromkeys(d["codes"])),len(refs)])
    return sorted(out,key=lambda r:(r[2],r[0]))

