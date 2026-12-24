import { Choice } from "../components/Choice";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, downloadFile, postJsonRaw } from "../api/client";
import { useApp } from "../store";
import { analysisPath, isUntimedEvent, confirmedStudentEvents, downloadBlob, fmtTime } from "../utils";
import { IconCheckCircle, IconAlert, IconDownload, IconRefresh, IconSliders, IconChevronDown, IconChart, IconFile, IconBook } from "../components/Icons";

type Format = "xlsx" | "csv" | "json";
interface TranscriptPreviewRow {
  evidence_id: string;
  start_ms: number | null;
  end_ms: number | null;
  source: string;
  actor: string;
  original_actor: string;
  raw_text: string;
  corrected_text: string | null;
  status: string;
  revision: number;
}
interface TranscriptSnapshot {
  snapshot_id: string;
  rows: number;
  untimed_rows: number;
  preview: TranscriptPreviewRow[];
  untimed_preview: TranscriptPreviewRow[];
  download: string;
}
interface CodingSnapshot {
  snapshot_id: string;
  sha256: string;
  headers:string[]; events:number; evidence_conflicts:string[]; phase_conflicts?:string[]; demo?:boolean;
  sheets: string[];
  rows: Record<string, number>;
  preview: (string | number | null)[][];
  format: Format;
  download: string;
}

const tables = ["01 编码结果","02 原始证据","03 编码体系","04 待复核记录","05 项目信息"];
const groups = [
  { name: "研究信息", fields: ["研究项目", "学生编号", "实验任务", "研究阶段"] },
  { name: "记录与时间", fields: ["记录编号", "开始时间(ms)", "结束时间(ms)", "持续时间(秒)"] },
  { name: "行为与证据", fields: ["行为主体", "信息来源", "原始内容", "行为描述"] },
  { name: "指标与建议", fields: ["一级指标", "二级指标", "编码代号", "AI 判断依据", "AI 推荐编码"] },
  { name: "人工复核", fields: ["人工最终编码", "复核状态", "编码者", "备注"] }
];
const columns = groups.flatMap(group => group.fields);
const sheetNotes = ["通过复核的学生行为和编码", "支持编码的原文和校订", "各级指标和编码定义", "草稿和未定稿原因", "研究项目和录制信息"];
const presets = [
  { label: "导出编码结果", icon: IconChart, note: "用于统计分析，每个通过复核的编码占一行", sheets: [tables[0]] },
  { label: "导出草稿清单", icon: IconFile, note: "查看待判断的行为、原因和证据位置", sheets: [tables[3]] },
  { label: "导出完整研究数据", icon: IconBook, note: "保存全部五张表，包含原始证据和编码体系", sheets: tables }
];

function selectItems(order: string[], selected: string[], items: string[], checked: boolean) {
  return order.filter(name => items.includes(name) ? checked : selected.includes(name));
}

type OptionsProps = {
  custom: boolean;
  sheets: string[];
  fields: string[];
  disabled: boolean;
  onChange: (sheets: string[], fields: string[]) => void;
};

function ExportOptions({ custom, sheets, fields, disabled, onChange }: OptionsProps) {
  const main = sheets.includes(tables[0]);
  const changeFields = (items: string[], checked: boolean) =>
    onChange(sheets, selectItems(columns, fields, items, checked));
  const warning = !sheets.length ? "请至少选择一张表格。"
    : main && !fields.length ? "请为编码结果保留至少一列，或取消选择这张表。"
    : main && !fields.includes("记录编号") ? "未选择记录编号，导出后无法按编号关联原始证据。" : "";
  return <>
    <details className="export-options">
      <summary>
        <IconSliders size={17} />
        <strong>高级设置</strong>
        {custom && <span className="export-selection" aria-live="polite">
          自定义 · {sheets.length} 张表{main && " · 编码结果 "+fields.length+" 列"}
        </span>}
        <IconChevronDown size={17} className="export-chevron" />
      </summary>
      <div className="export-options-body">
        <div className="export-option-head">
          <h3>选择需要的表格 <small>{sheets.length} / {tables.length}</small></h3>
          <button type="button" className="link-btn" disabled={disabled || sheets.length===tables.length}
            onClick={()=>onChange(tables, fields)}>全选表格</button>
        </div>
        <div className="export-sheets" role="group" aria-label="选择需要的表格">
          {tables.map((sheet, index) => <label key={sheet}>
            <input type="checkbox" aria-label={sheet} checked={sheets.includes(sheet)} disabled={disabled}
              onChange={e=>onChange(selectItems(tables, sheets, [sheet], e.target.checked), fields)}/>
            <span>{sheet.slice(3)}<small>{sheetNotes[index]}</small></span>
          </label>)}
        </div>
        {main && <details className="export-columns">
          <summary>
            <strong>选择导出的列</strong>
            <span className="export-selection">仅影响「编码结果」 · 已选 {fields.length} / {columns.length} 列</span>
            <IconChevronDown size={17} className="export-chevron" />
          </summary>
          <div className="export-option-head">
            <button type="button" className="link-btn" disabled={disabled || fields.length===columns.length}
              onClick={()=>onChange(sheets, columns)}>全选列</button>
            <button type="button" className="link-btn" disabled={disabled || !fields.length}
              onClick={()=>onChange(sheets, [])}>清空列</button>
          </div>
          <div className="export-groups">
            {groups.map(group => {
              const count = group.fields.filter(name=>fields.includes(name)).length;
              const all = count===group.fields.length;
              return <div key={group.name} role="group" aria-label={group.name}>
                <label className="export-group-title">
                  <input type="checkbox" aria-label={"整组选择"+group.name} disabled={disabled}
                    ref={el=>{if(el) el.indeterminate = count>0 && !all}}
                    checked={all} onChange={e=>changeFields(group.fields, e.target.checked)} />
                  {group.name}<small>{count}/{group.fields.length}</small>
                </label>
                {group.fields.map(name=><label key={name}>
                  <input type="checkbox" checked={fields.includes(name)} disabled={disabled}
                    onChange={e=>changeFields([name], e.target.checked)} />
                  {name}
                </label>)}
              </div>;
            })}
          </div>
        </details>}
      </div>
    </details>
    {warning && <p role="alert" className="export-warning"><IconAlert size={16}/>{warning}</p>}
  </>;
}

export function ExportPage() {
  const { state, toast, route, navigate } = useApp();
  const [tab, setTab] = useState<"transcript" | "behavior">(route.params.get("tab")==="transcript"?"transcript":"behavior");
  const [format, setFormat] = useState<Format>("xlsx");
  const [preferredScope, setScope] = useState<"selection" | "session">("selection");
  const [status, setStatus] = useState<"all" | "corrected">("all");
  const [includeUntimed, setIncludeUntimed] = useState(true);
  const [snapshot, setSnapshot] = useState<TranscriptSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [behaviorExporting, setBehaviorExporting] = useState(false);
  const [behaviorFormat, setBehaviorFormat] = useState<Format>("xlsx");
  const [codingSnap, setCodingSnap] = useState<CodingSnapshot | null>(null);
  const [codingLoading, setCodingLoading] = useState(false);
  const [behaviorError, setBehaviorError] = useState("");
  const seqRef = useRef(0);
  const [sheets,setSheets] = useState<string[]>([tables[0]]);
  const [fields,setFields] = useState(columns);
  const [optionsKey, setOptionsKey] = useState(0);
  const [downloading, setDownloading] = useState(false);
  const busy = behaviorExporting || downloading;
  const changeOptions = (nextSheets: string[], nextFields: string[]) => {
    setSheets(nextSheets);
    setFields(nextFields);
    setCodingSnap(null);
    setBehaviorError("");
  };
  const choosePreset = (preset: typeof presets[number]) => {
    changeOptions(preset.sheets, columns);
    setOptionsKey(key => key + 1);
  };
  const clearTranscript = () => {
    seqRef.current++;
    setSnapshot(null);
    setLoading(false);
    setError("");
  };

  const startMs = Math.round((state?.start || 0) * 1000);
  const endMs = Math.round((state?.end || 0) * 1000);
  const textOnly = !state?.media && startMs === 0 && endMs === 0;
  const scope = textOnly ? "session" : preferredScope;
  const clip = !!state?.id && endMs>startMs && route.params.get("clip")===state.id;
  const limit=clip;
  const from=startMs, to=endMs;
  const withMs = from % 1000 !== 0 || to % 1000 !== 0;
  const selectionLabel = fmtTime(from, withMs)+" – "+fmtTime(to, withMs);
  const rangeLabel = clip ? selectionLabel : "整次录制";
  const requestSeq=useRef(0);
  useEffect(() => {
    setCodingSnap(null);setBehaviorError("");setCodingLoading(false);setBehaviorExporting(false);
    return ()=>{requestSeq.current++};
  },[clip,startMs,endMs,state?.id,tab]);
  const behaviorRows=useMemo(()=>state?confirmedStudentEvents(state).filter(e=>
    !limit||(!isUntimedEvent(e)&&e.start>=from&&e.start<to&&e.end<=to)):[],[state,from,to,limit]);
  const conflicts=codingSnap?.evidence_conflicts ?? state?.events.filter(e=>e.evidence_conflict &&
    (!limit||(!isUntimedEvent(e)&&e.start>=from&&e.end<=to))).map(e=>e.id) ?? [];
  const phases=codingSnap?.phase_conflicts ?? state?.events.filter(e=>e.phase_conflict &&
    (!limit||(!isUntimedEvent(e)&&e.start>=from&&e.end<=to))).map(e=>e.id) ?? [];
  const main = sheets.includes(tables[0]);
  const activePreset = presets.find(preset => sheets.length === preset.sheets.length &&
    preset.sheets.every(name => sheets.includes(name)) && (!main || fields.length === columns.length));
  const confirmedCount = codingSnap?.events ?? behaviorRows.length;
  const noResults = main && !behaviorRows.length && !((phases.length || conflicts.length) && sheets.includes(tables[3]));
  const canPreview = !!state?.id && sheets.length>0 && (!main || fields.length>0) && !noResults;
  const loadPreview = useCallback(async () => {
    if (!state?.id) return;
    const seq = ++seqRef.current;
    setSnapshot(null);
    setLoading(true);
    setError("");
    try {
      const result = await postJsonRaw<TranscriptSnapshot>(`/api/v1/sessions/${state.id}/transcript-exports`, {
        scope, start_ms: scope === "selection" ? startMs : null, end_ms: scope === "selection" ? endMs : null,
        status, include_untimed: includeUntimed, format,
      });
      if (seq === seqRef.current) setSnapshot(result);
    } catch (err) {
      if (seq === seqRef.current) setError(err instanceof Error ? err.message : "生成会话记录预览失败");
    } finally {
      if (seq === seqRef.current) setLoading(false);
    }
  }, [state?.id, scope, startMs, endMs, status, includeUntimed, format]);

  useEffect(() => {
    clearTranscript();
    setDownloading(false);
    if(tab==="transcript") void loadPreview();
    return () => { seqRef.current += 1; };
  }, [state?.id, tab, startMs, endMs, textOnly]);

  const downloadTranscript = async () => {
    if (!snapshot || busy) return;
    const seq = seqRef.current;
    setDownloading(true);
    setError("");
    try {
      const fallback = `行迹_${state?.student || "S01"}_会话记录.${format === "csv" ? "zip" : format}`;
      const { blob, filename } = await downloadFile(snapshot.download, fallback);
      if (seq !== seqRef.current) return;
      downloadBlob(blob, filename || fallback);
      toast("已下载与预览同版的会话记录");
    } catch (err) {
      if (seq !== seqRef.current) return;
      if (err instanceof ApiError && err.details.code === "STALE_EXPORT") setSnapshot(null);
      setError(err instanceof Error ? err.message : "下载失败");
    } finally {
      if (seq === seqRef.current) setDownloading(false);
    }
  };

  const generateCodingExport = async () => {
    if (!canPreview || codingLoading || busy) return;
    const seq=++requestSeq.current;
    setCodingSnap(null);
    setCodingLoading(true);
    setBehaviorError("");
    try {
      const result = await postJsonRaw<CodingSnapshot>(`/api/v1/sessions/${state.id}/coding-exports`, {
        ...(limit ? {scope:"selection",start_ms:from,end_ms:to} : {}),
        format: behaviorFormat, sheets, ...(main ? { fields } : {}),
      });
      if(seq!==requestSeq.current)return;
      setCodingSnap(result);
      toast(`已预览结果（${result.sheets.length} 张表）`);
    } catch (err) {
      if(seq!==requestSeq.current)return;
      setCodingSnap(null);
      setBehaviorError(err instanceof Error ? err.message : "行为编码导出失败");
    } finally {
      if(seq===requestSeq.current)setCodingLoading(false);
    }
  };

  const downloadBehavior = async () => {
    if (!codingSnap || busy || codingLoading) return;
    const seq = requestSeq.current;
    setBehaviorExporting(true);
    setBehaviorError("");
    try {
      const ext = codingSnap.format === "xlsx" ? "xlsx" : codingSnap.format === "csv" ? "zip" : "json";
      const fallback = `${codingSnap.demo?"虚构示例_":""}行迹_${state?.student || "S01"}_行为编码结果.${ext}`;
      const { blob, filename } = await downloadFile(codingSnap.download, fallback);
      if (seq !== requestSeq.current) return;
      downloadBlob(blob, filename || fallback);
      toast("已下载编码结果");
    } catch (err) {
      if (seq !== requestSeq.current) return;
      if (err instanceof ApiError && err.details.code === "STALE_EXPORT") setCodingSnap(null);
      setBehaviorError(err instanceof Error ? err.message : "行为编码导出失败");
    } finally {
      if (seq === requestSeq.current) setBehaviorExporting(false);
    }
  };

  if (!state) return null;
  return (
    <div className="page export-page">
      <div className="page-head">
        <div><h1 className="page-title">数据导出</h1>
          {tab==="behavior" && <p className="page-desc">{rangeLabel}{main && " · 编码结果仅含通过复核的学生行为"}</p>}
        </div>
        <div className="head-actions">
          <div className="format-toggle" role="group" aria-label="导出类型">
            <button type="button" className={`format-btn${tab === "behavior" ? " is-active" : ""}`} disabled={busy} aria-pressed={tab==="behavior"} onClick={() => setTab("behavior")}>行为编码结果</button>
            <button type="button" className={`format-btn${tab === "transcript" ? " is-active" : ""}`} disabled={busy} aria-pressed={tab==="transcript"} onClick={() => setTab("transcript")}>会话记录</button>
          </div>
        </div>
      </div>

      {tab==="transcript" && error ? <div className="inline-error" role="alert"><IconAlert size={16} /><span>{error}</span></div> : null}

      {tab === "transcript" && <section className="card export-settings">
        <div className="export-row-top export-row-three">
          <label className="field"><span className="field-label">文件格式</span><Choice className="input" disabled={downloading} value={format} onChange={nextValue=> { setFormat(nextValue as Format); clearTranscript(); }}><option value="xlsx">Excel .xlsx</option><option value="csv">CSV 分表 .zip</option><option value="json">JSON .json</option></Choice></label>
          <label className="field"><span className="field-label">导出范围</span>
            <Choice className="input" disabled={downloading || textOnly} value={scope}
              onChange={nextValue=> { setScope(nextValue as typeof preferredScope); clearTranscript(); }}>
              {!textOnly && <option value="selection">当前选段 {fmtTime(startMs, true)}–{fmtTime(endMs, true)}</option>}
              <option value="session">当前会话全部已整理记录{textOnly ? "（纯文字）" : ""}</option>
            </Choice>
          </label>
            <label className="field"><span className="field-label">记录状态</span><Choice className="input" disabled={downloading} value={status} onChange={nextValue=> { setStatus(nextValue as typeof status); clearTranscript(); }}><option value="all">已校对、待校对、存疑</option><option value="corrected">仅已校对</option></Choice></label>
        </div>
          <div className="export-settings-bar">
            <label className="transcript-export-check"><input type="checkbox" disabled={downloading} checked={includeUntimed} onChange={(e) => { setIncludeUntimed(e.target.checked); clearTranscript(); }} />附表导出未标注时间的消息</label>
            <button type="button" className="btn btn-primary" disabled={loading || busy || !state.id} onClick={() => void loadPreview()}><IconRefresh size={15} />{loading ? "正在生成预览…" : snapshot ? "重新预览" : "生成预览"}</button>
          </div>
      </section>}

      {tab === "transcript" ? (
        <section className="card export-preview">
          <div className="export-preview-head">
            <div><h2 className="card-title">会话记录预览</h2><p className="muted-note">修改记录后，请重新预览。</p></div>
            {snapshot ? <span className="badge badge-blue">主表 {snapshot.rows} 行 · 未标注时间 {snapshot.untimed_rows} 行</span> : null}
          </div>
          <div className="table-wrap">
            <table className="table export-table">
              <thead><tr><th>原片时间</th><th>来源</th><th>发言者</th><th>原文</th><th>校订文本</th><th>状态</th></tr></thead>
              <tbody>
                {!loading && (!snapshot || snapshot.preview.length === 0) ? <tr><td colSpan={6} className="td-empty">{snapshot ? "没有符合条件的带时间记录。" : "请先生成预览。"}</td></tr> : null}
                {loading ? <tr><td colSpan={6} className="td-empty">正在读取证据与校订版本…</td></tr> : null}
                {snapshot?.preview.map((row) => <tr key={row.evidence_id}><td>{row.start_ms === null ? "无时间" : fmtTime(row.start_ms, true)}</td><td>{row.source}</td><td>{row.actor}{row.original_actor !== row.actor ? `（原：${row.original_actor}）` : ""}</td><td>{row.raw_text}</td><td>{row.corrected_text || "—"}</td><td>{({pending:"待校对",corrected:"已校对",doubt:"存疑"} as Record<string, string>)[row.status] || row.status}</td></tr>)}
              </tbody>
            </table>
          </div>
          {snapshot && snapshot.untimed_rows > 0 ? <div className="transcript-untimed-preview"><strong>未标注时间的文字（附表）</strong>{snapshot.untimed_preview.map((row) => <div key={row.evidence_id} className="transcript-untimed-line"><span>{row.actor} · {row.source}</span><span>{row.corrected_text || row.raw_text}</span></div>)}</div> : null}
          <div className="export-foot">
            <p className="export-foot-note">导出不含原始视频和本机路径。</p>
            <button type="button" className="btn btn-primary btn-lg" disabled={!snapshot || loading || busy} onClick={() => void downloadTranscript()}><IconDownload size={16} />下载会话记录</button>
          </div>
        </section>
      ) : (
        <section className="card export-preview">
          <div className="export-preview-head"><h2 className="card-title">选择导出内容</h2>
            {main && confirmedCount > 0 && <span className="badge badge-green">通过复核 {confirmedCount} 条学生行为</span>}
          </div>
          {state?.demo && <p className="review-notice">虚构示例 · 仅供演示导出流程，不计入正式项目统计。</p>}
          {phases.length>0 && <details className="page-desc">
            <summary>阶段待核对 · {phases.length} 条暂未计入编码结果</summary>
            <p>请在选段页核对阶段标记。原判断已保留，阶段匹配后重新计入。</p>
            <p>{phases.join("、")}</p>
          </details>}
          {conflicts.length>0 && <details className="page-desc">
            <summary>证据待核对 · {conflicts.length} 条暂未计入编码结果</summary>
            <p>全部有效支持证据已标为无关。请查看草稿清单，回到文字校对核对原文。</p>
            <p>{conflicts.join("、")}</p>
          </details>}
          <div className="xj-exports" role="group" aria-label="常用导出方案">
            {presets.map(preset => {
              const {label, icon: Icon, note} = preset;
              return <button key={label} type="button" disabled={codingLoading || busy}
                aria-pressed={activePreset === preset} onClick={()=>choosePreset(preset)}>
                <strong><Icon size={18}/>{label}{activePreset === preset && <IconCheckCircle size={18}/>}</strong>
                <span>{note}</span>
              </button>;
            })}
          </div>
          <div className="run-line"><span>导出范围</span>
            <div className="xj-switch" role="group" aria-label="导出范围">
              {[["","整次录制"],...(endMs>startMs?[["clip","当前选段 "+selectionLabel]]:[])].map(([k,n])=>
                <button type="button" key={k} disabled={codingLoading||behaviorExporting} aria-pressed={k===(clip?"clip":"")}
                  onClick={()=>{if(!!k===clip)return;setCodingSnap(null);navigate(k?"export?"+k+"="+encodeURIComponent(state.id):"export")}}>{n}</button>)}
            </div>
          </div>
          {limit && <p className="muted-note">只导出完整落在选段内的行为。要包含跨界或无时间记录，请选“整次录制”。</p>}
          {noResults && <div className="export-empty">
            <strong role="status"><IconAlert size={18}/>{clip ? "当前选段" : "整次录制"}没有可导出的通过复核的学生行为</strong>
            <button type="button" className="link-btn" disabled={codingLoading || busy}
              onClick={()=>choosePreset(presets[1])}>切换到草稿清单</button>
            <button type="button" className="link-btn" onClick={()=>navigate(analysisPath(state,"review",!clip))}>前往编码工作台</button>
          </div>}
          <ExportOptions key={optionsKey} custom={!activePreset} sheets={sheets} fields={fields}
            disabled={codingLoading || busy} onChange={changeOptions} />
          {behaviorError && <div className="inline-error" role="alert"><IconAlert size={16} /><span>{behaviorError}</span></div>}
          <div className="export-controls">
            <label>文件格式
              <Choice className="input" disabled={codingLoading || busy} value={behaviorFormat}
                onChange={nextValue=>{setBehaviorFormat(nextValue as Format);changeOptions(sheets, fields)}}>
                <option value="xlsx">Excel .xlsx</option>
                <option value="csv">CSV 分表 .zip</option>
                <option value="json">JSON .json</option>
              </Choice>
            </label>
            <button type="button" className="btn" disabled={codingLoading || busy || !canPreview}
              onClick={generateCodingExport}><IconRefresh size={15} />{codingLoading ? "正在生成预览…" : codingSnap ? "更新预览" : "预览结果"}</button>
            <button type="button" className="btn btn-primary" disabled={!codingSnap || busy || codingLoading}
              onClick={downloadBehavior}><IconDownload size={16} />{behaviorExporting ? "正在下载…" : "下载文件"}</button>
          </div>
          {codingSnap ? (
            <div className="coding-snapshot">
              <div className="coding-snapshot-meta">
                <strong>预览 {codingSnap.sheets[0]} · {codingSnap.rows[codingSnap.sheets[0]]>10 ? "前 10 行" : "全部行"}</strong>
                {codingSnap.sheets.map((name) => <span key={name} className="badge badge-blue">{name} · {codingSnap.rows[name] ?? 0} 行</span>)}
                <details className="muted-note"><summary>导出校验信息</summary>快照 {codingSnap.snapshot_id} · SHA-256 {codingSnap.sha256}</details>
              </div>
              <div className="table-wrap">
                <table className="table export-table">
                  <thead><tr>{codingSnap.headers.map(name=><th key={name}>{name}</th>)}</tr></thead>
                  <tbody>
                    {codingSnap.preview.length === 0 ? <tr><td colSpan={codingSnap.headers.length} className="td-empty">该表暂无记录。</td></tr> : codingSnap.preview.map((row, i) => <tr key={i}>{row.map((cell, j) => <td key={j}>{cell === null || cell === "" ? "—" : String(cell)}</td>)}</tr>)}
                  </tbody>
                </table>
              </div>
            </div>
          ) : null}
        </section>
      )}
    </div>
  );
}
