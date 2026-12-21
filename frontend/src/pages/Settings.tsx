import { Choice } from "../components/Choice";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getJson, postJsonRaw, uploadPreview } from "../api/client";
import { useApp } from "../store";
import type { WorkspaceSettings } from "../types";
import { IconAlert, IconDownload } from "../components/Icons";
import { applyTheme } from "../components/AppShell";

type SettingsTab = "general" | "storage" | "interface";

const TABS: { id: SettingsTab; label: string }[] = [
  { id: "general", label: "常规" },
  { id: "storage", label: "存储与备份" },
  { id: "interface", label: "界面" },
];

interface BackupResult {
  backup_id: string;
  sha256: string;
  manifest: { include_media: boolean; schema_version: number; created_at: string };
}

export function SettingsPage() {
  const { state, toast, setGuard } = useApp();
  const [tab, setTab] = useState<SettingsTab>("general");
  const [theme, setTheme] = useState<"light" | "dark">(() =>
    typeof document !== "undefined" && document.documentElement.dataset.theme === "dark" ? "dark" : "light",
  );
  const [settings, setSettings] = useState<WorkspaceSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [savedAt, setSavedAt] = useState("");
  const [backing, setBacking] = useState(false);
  const [restore,setRestore]=useState<{token:string;projects:string[];materials:string[];include_media:boolean;missing_exports:string[]}|null>(null);
  const recover=async(file?:File)=>{
    setBacking(true);setBackupNote("");
    try{
      if(file){
        setRestore(null);
        setRestore(await uploadPreview<NonNullable<typeof restore>>("/api/v1/restore/preview",file));
      }else if(restore){
        const result=await postJsonRaw<{new_path:string;missing_exports:string[]}>("/api/v1/restore",{token:restore.token});
        setRestore(null);setBackupNote("已恢复到独立副本，现用库未改动。副本位置 "+result.new_path+
          (result.missing_exports.length?"。"+result.missing_exports.length+" 份快照未随包恢复，请在副本中重新导出。":""));
      }
    }catch(e){setBackupNote(e instanceof Error?e.message:"恢复失败")}
    finally{setBacking(false)}
  };
  const [backupNote, setBackupNote] = useState("");
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    getJson<WorkspaceSettings>("/api/v1/settings")
      .then((next) => {
        if (!cancelled) setSettings(next);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : "读取设置失败");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const [pending,setPending]=useState(false);
  const unsaved=useRef<WorkspaceSettings|null>(null);
  const activeSave=useRef<Promise<boolean>|null>(null);
  const save=useCallback(()=>{
    if(timerRef.current)window.clearTimeout(timerRef.current);
    if(activeSave.current)return activeSave.current;
    const write=async()=>{
      setSaving(true);setError("");
      try{
        while(unsaved.current){
          const snapshot=unsaved.current;
          await putSettings(snapshot);
          if(unsaved.current===snapshot)unsaved.current=null;
        }
        setPending(false);
        setSavedAt(new Date().toLocaleTimeString("zh-CN",{hour12:false}));
        return true;
      }catch(err){
        setError(err instanceof Error?err.message:"保存设置失败");
        return false;
      }finally{activeSave.current=null;setSaving(false)}
    };
    if(!unsaved.current)return Promise.resolve(true);
    return activeSave.current=write();
  },[]);
  const update=(patch:Partial<WorkspaceSettings>)=>{
    if(!settings)return;
    const next={...(unsaved.current||settings),...patch};
    unsaved.current=next;setSettings(next);setPending(true);setSavedAt("");setError("");
    document.documentElement.dataset.density=next.ui_density;
    if(timerRef.current)window.clearTimeout(timerRef.current);
    timerRef.current=window.setTimeout(()=>void save(),800);
  };
  useEffect(()=>{
    if(!pending)return;
    setGuard({message:"设置尚未保存。",saveLabel:"保存并离开",onSave:save});
    return ()=>{setGuard(null);if(timerRef.current)window.clearTimeout(timerRef.current)};
  },[pending,save,setGuard]);

  const createBackup = useCallback(async () => {
    if (backing || !state?.project_id) return;
    setBacking(true);
    setBackupNote("");
    try {
      const result = await postJsonRaw<BackupResult>(`/api/v1/projects/${state.project_id}/backups`, {
        include_media: settings?.backup_include_media ?? false,
      });
      setBackupNote(
        `备份完成：${result.backup_id}（${result.manifest.include_media ? "含媒体副本" : "仅数据库"}，schema ${result.manifest.schema_version}）`,
      );
      toast("工作区备份已创建");
    } catch (err) {
      setBackupNote(err instanceof Error ? `备份失败，可重试：${err.message}` : "备份失败，请重试");
    } finally {
      setBacking(false);
    }
  }, [backing, state?.project_id, settings?.backup_include_media, toast]);

  const saveStateText = useMemo(() => {
    if (saving) return "保存中…";
    if (pending) return error?"保存失败":"待保存";
    if (savedAt) return `已保存 ${savedAt}`;
    return "";
  }, [saving, savedAt,pending,error]);

  if (loading) {
    return (
      <div className="page settings-page">
        <div className="page-head">
          <div>
            <h1 className="page-title">系统设置</h1>
            <p className="page-desc">正在读取本机设置…</p>
          </div>
        </div>
      </div>
    );
  }

  if (!settings) {
    return (
      <div className="page settings-page">
        <div className="page-head">
          <div>
            <h1 className="page-title">系统设置</h1>
            <p className="page-desc">设置读取失败</p>
          </div>
        </div>
        <div className="inline-error" role="alert">
          <IconAlert size={15} />
          <span>{error || "未知错误"}</span>
        </div>
      </div>
    );
  }

  return (
    <div className="page settings-page">
      <div className="page-head">
        <div>
          <h1 className="page-title">系统设置</h1>
        </div>
        <div className="head-actions">
          {pending&&<button className="btn btn-sm" disabled={saving} onClick={()=>void save()}>立即保存</button>}
          {saveStateText && <span role="status" className={`save-state is-${saving ? "saving" : savedAt ? "saved" : "idle"}`}>{saveStateText}</span>}
        </div>
      </div>

      {error ? (
        <div className="inline-error" role="alert">
          <IconAlert size={15} />
          <span>{error}</span>
        </div>
      ) : null}

      <div className="settings-tabs" role="tablist">
        {TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={tab === t.id}
            className={`settings-tab${tab === t.id ? " is-active" : ""}`}
            onClick={() => setTab(t.id)}
          >
            {t.label}
          </button>
        ))}
      </div>

      {tab === "general" ? (
        <section className="card settings-card">
          <h2 className="card-title">材料保存方式</h2>
          <p className="muted-note">仅影响新导入的材料。</p>
          <div className="settings-radio-group">
            <label className={`settings-radio${settings.media_save_mode === "reference" ? " is-checked" : ""}`}>
              <input
                type="radio"
                name="media-save-mode"
                checked={settings.media_save_mode === "reference"}
                onChange={() => update({ media_save_mode: "reference" })}
              />
              <span className="settings-radio-main">
                <span className="settings-radio-title">引用原文件</span>
                <span className="settings-radio-desc">保留原位置，节省空间。移动后需在研究材料页重新关联。</span>
              </span>
            </label>
            <label className={`settings-radio${settings.media_save_mode === "copy" ? " is-checked" : ""}`}>
              <input
                type="radio"
                name="media-save-mode"
                checked={settings.media_save_mode === "copy"}
                onChange={() => update({ media_save_mode: "copy" })}
              />
              <span className="settings-radio-main">
                <span className="settings-radio-title">复制到项目</span>
                <span className="settings-radio-desc">复制一份进本机数据目录，占额外空间；原片不受影响。</span>
              </span>
            </label>
          </div>
        </section>
      ) : null}

      {tab === "general" ? (
        <section className="card settings-card">
          <h2 className="card-title">编码偏好</h2>
          <div className="settings-rows">
            <div className="settings-row">
              <span className="settings-key">默认片段长度</span>
              <div className="select-wrap">
                <Choice
                  className="input"
                  value={String(settings.clip_default_minutes)}
                  onChange={nextValue=> update({ clip_default_minutes: Number(nextValue) })}
                  aria-label="默认片段长度"
                >
                  {[1, 5, 10, 15, 20, 30, 60].map((m) => (
                    <option key={m} value={m}>
                      {m} 分钟
                    </option>
                  ))}
                </Choice>
              </div>
            </div>
            <div className="settings-row">
              <span className="settings-key">默认复核范围</span>
              <div className="select-wrap">
                <Choice
                  className="input"
                  value={settings.review_default_scope}
                  onChange={nextValue=> update({ review_default_scope: nextValue as WorkspaceSettings["review_default_scope"] })}
                  aria-label="默认复核范围"
                >
                  <option value="all">全部复核</option>
                  <option value="sample">抽样复核</option>
                  <option value="custom">自定义</option>
                </Choice>
              </div>
              {settings.review_default_scope==="sample" && <span className="settings-hint">未抽中的记录不会自动确认。</span>}
            </div>
            <div className="settings-row">
              <span className="settings-key">检查遗漏</span>
              <button
                type="button"
                className={`switch${settings.missed_check_enabled ? " is-on" : ""}`}
                role="switch"
                aria-checked={settings.missed_check_enabled}
                aria-label="检查遗漏"
                onClick={() => update({ missed_check_enabled: !settings.missed_check_enabled })}
              >
                <span className="switch-knob" />
              </button>
              <span className="settings-hint">开启后可在「视频分析」手动检查。</span>
            </div>
          </div>
        </section>
      ) : null}

      {tab === "storage" ? (
        <>
          <section className="card settings-card">
            <h2 className="card-title">备份设置</h2>
            <div className="settings-rows">
              <div className="settings-row">
                <span className="settings-key">引用模式</span>
                <span className="settings-val">{state?.files.some((f) => f.external) ? "当前会话存在外部引用材料" : "当前会话材料均在项目内"}</span>
              </div>
              <div className="settings-row">
                <span className="settings-key">备份附带媒体</span>
                <button
                  type="button"
                  className={`switch${settings.backup_include_media ? " is-on" : ""}`}
                  role="switch"
                  aria-checked={settings.backup_include_media}
                  aria-label="备份附带媒体"
                  onClick={() => update({ backup_include_media: !settings.backup_include_media })}
                >
                  <span className="switch-knob" />
                </button>
                <span className="settings-hint">
                  外部引用的原文件不随备份保存。
                </span>
              </div>
            </div>
          </section>
          <section className="card settings-card">
            <h2 className="card-title">工作区数据</h2>
            <div className="settings-backup">
              <div className="settings-backup-info">
                <p className="muted-note">备份包含所有项目数据（含已导入的实名资料）{settings.backup_include_media ? "与项目内媒体副本" : "，不含媒体"}，保存在本机数据目录。导出文件不随包备份，定稿请另存。</p>
                {backupNote ? <p className="settings-backup-note">{backupNote}</p> : null}
              </div>
              <button type="button" className="btn btn-primary" disabled={backing || !state?.project_id} onClick={() => void createBackup()}>
                {backing ? "正在备份…" : "创建备份"}
                {!backing ? <IconDownload size={15} /> : null}
              </button>
            </div>
          </section>
        </>
      ) : null}

      {tab==="storage"&&<section className="card x-panel">
        <h2 className="card-title">恢复到独立副本</h2>
        <p className="muted-note">选择本机 ZIP 备份或 SQLite 副本。预检后可确认恢复，当前工作区不会被覆盖。</p>
        <input type="file" accept=".sqlite3,.zip" disabled={backing} onChange={e=>{const f=e.target.files?.[0];if(f)void recover(f);e.target.value=""}}/>
        {restore&&<><p>项目　{restore.projects.join("、")}</p>
          <details><summary>材料清单 · {restore.materials.length} 份</summary>{restore.materials.join("、")}</details>
          {restore.missing_exports.length>0&&<details className="page-desc">
            <summary>{restore.missing_exports.length} 份导出快照仅恢复记录，文件需重新导出</summary>
            <p>重新导出使用副本中的数据。原定稿请从另存位置取回。</p>
            <p>{restore.missing_exports.join("、")}</p>
          </details>}
          <p>{restore.include_media?"含项目内媒体副本，引用文件仍需原位置。":"仅恢复数据库，不含原片。"}</p>
          <div className="x-options"><button className="btn btn-primary" disabled={backing} onClick={()=>recover()}>确认恢复到副本</button>
          <button className="btn" disabled={backing} onClick={()=>setRestore(null)}>取消</button></div></>}
      </section>}
      {tab === "interface" ? (
        <>
          <section className="card settings-card">
            <h2 className="card-title">外观主题</h2>
            <div className="settings-radio-group">
              <label className={`settings-radio${theme === "light" ? " is-checked" : ""}`}>
                <input
                  type="radio"
                  name="ui-theme"
                  checked={theme === "light"}
                  onChange={() => {
                    setTheme("light");
                    applyTheme("light");
                  }}
                />
                <span className="settings-radio-main">
                  <span className="settings-radio-title">浅色</span>
                </span>
              </label>
              <label className={`settings-radio${theme === "dark" ? " is-checked" : ""}`}>
                <input
                  type="radio"
                  name="ui-theme"
                  checked={theme === "dark"}
                  onChange={() => {
                    setTheme("dark");
                    applyTheme("dark");
                  }}
                />
                <span className="settings-radio-main">
                  <span className="settings-radio-title">深色</span>
                </span>
              </label>
            </div>
          </section>
          <section className="card settings-card">
            <h2 className="card-title">界面密度</h2>
            <div className="settings-radio-group">
              <label className={`settings-radio${settings.ui_density === "comfortable" ? " is-checked" : ""}`}>
                <input
                  type="radio"
                  name="ui-density"
                  checked={settings.ui_density === "comfortable"}
                  onChange={() => update({ ui_density: "comfortable" })}
                />
                <span className="settings-radio-main">
                  <span className="settings-radio-title">常规</span>
                </span>
              </label>
              <label className={`settings-radio${settings.ui_density === "compact" ? " is-checked" : ""}`}>
                <input
                  type="radio"
                  name="ui-density"
                  checked={settings.ui_density === "compact"}
                  onChange={() => update({ ui_density: "compact" })}
                />
                <span className="settings-radio-main">
                  <span className="settings-radio-title">紧凑</span>
                </span>
              </label>
            </div>
          </section>
        </>
      ) : null}

    </div>
  );
}

async function putSettings(next: WorkspaceSettings): Promise<unknown> {
  const res = await fetch("/api/v1/settings", {
    method: "PUT",
    headers: { "Content-Type": "application/json", Accept: "application/json", "X-Xingji": "1", "X-Request-Id": crypto.randomUUID() },
    body: JSON.stringify(next),
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
    throw new Error(data.error || data.message || `保存失败（HTTP ${res.status}）`);
  }
  return res.json();
}
