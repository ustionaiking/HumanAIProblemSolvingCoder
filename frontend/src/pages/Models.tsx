import { Choice } from "../components/Choice";
import { useCallback, useEffect, useRef, useState } from "react";
import { BatchAction, DeleteButton, Modal } from "../components/Modal";
import { getJson, postJsonRaw } from "../api/client";
import { useApp } from "../store";
import { IconAlert, IconPlus, IconRefresh } from "../components/Icons";

type ProviderId = "compatible" | "qwen" | "doubao";

interface ModelConfig {
  config_id: string;
  provider: ProviderId;
  provider_name: string;
  name: string;
  endpoint: string;
  model_id: string;
  key_alias: string;
  multimodal: boolean;
  is_current: boolean;
  status: "draft" | "tested";
  last_tested_at: string | null;
  last_test_ok: boolean | null;
  last_test_note: string;
  created_at: string;
  updated_at: string;
}

interface PromptVersion {
  prompt_id: string;
  name: string;
  version_no: number;
  template: string;
  is_active: boolean;
  note: string;
  created_at: string;
}

interface ModelsResponse {
  models: ModelConfig[];
  current_model: string;
  prompts: PromptVersion[];
  current_prompt: string | null;
}

interface TestResult {
  ok: boolean;
  note: string;
  tested_at: string;
}

const presets = {
  compatible: { title: "自定义 · OpenAI 兼容", endpoint: "", model_id: "", multimodal: false },
  qwen: { title: "阿里云百炼 · 千问 Omni Flash", endpoint: "https://dashscope.aliyuncs.com/compatible-mode/v1", model_id: "qwen3.8-omni-flash", multimodal: true },
  doubao: { title: "豆包 · 火山方舟", endpoint: "https://ark.cn-beijing.volces.com/api/v3", model_id: "", multimodal: false },
};
const emptyDraft = { config_id: "", name: "", provider: "qwen" as ProviderId, ...presets.qwen };

export function ModelsPage() {
  const { toast, refresh, setGuard } = useApp();
  const [data, setData] = useState<ModelsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [draft, setDraft] = useState({ ...emptyDraft });
  const [editing, setEditing] = useState(false);
  const [modelDirty,setModelDirty]=useState(false);
  const key = useRef<HTMLInputElement>(null);
  const [dialogError, setDialogError] = useState("");
  const original = data?.models.find(m => m.config_id === draft.config_id);
  const reuse = original && original.endpoint === draft.endpoint.trim() && original.provider === draft.provider;

  function edit(model?: ModelConfig) {
    setDraft(model ? { ...emptyDraft, ...model } : emptyDraft);
    setDialogError("");
    setModelDirty(false);
    setEditing(true);
  }
  const [saving, setSaving] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [promptDraft, setPromptDraft] = useState("");
  const [promptBusy, setPromptBusy] = useState(false);
  const [promptError, setPromptError] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setData(await getJson<ModelsResponse>("/api/v1/models"));
      setError("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "读取模型配置失败");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const activePrompt = data?.prompts.find(p => p.is_active);
  useEffect(() => {
    setPromptDraft(activePrompt?.template ?? "");
  }, [activePrompt?.prompt_id, activePrompt?.template]);

  const promptDirty = promptDraft !== (activePrompt?.template ?? "");
  useEffect(()=>{
    if(!(editing&&modelDirty)&&!promptDirty&&!saving&&!promptBusy)return;
    setGuard({message:editing&&modelDirty?"模型配置尚未保存，离开将丢失本次填写。":"提示词修改尚未保存，离开将丢失本次填写。"});
    return ()=>setGuard(null);
  },[setGuard,promptDirty,editing,modelDirty,saving,promptBusy]);

  const saveDraft = async () => {
    if (saving) return;
    setSaving(true);
    setDialogError("");
    const { config_id, provider, name, model_id, endpoint, multimodal } = draft;
    try {
      await postJsonRaw("/api/v1/models/connect", {
        config_id, provider, name: name.trim() || model_id, model_id, endpoint, multimodal,
        api_key: key.current?.value.trim(),
      });
      toast("连接测试通过，配置已保存");
      setEditing(false);
      await load();
    } catch (err) {
      setDialogError(err instanceof Error ? err.message : "保存失败");
    } finally {
      setSaving(false);
    }
  };

  const testModel = async (configId: string) => {
    if (testingId) return;
    setTestingId(configId);
    try {
      const result = await postJsonRaw<TestResult>(`/api/v1/models/${configId}/test`, {});
      toast(result.ok ? "连接测试通过" : "连接测试未通过，请查看原因", result.ok ? "ok" : "err");
      await load();
    } catch (err) {
      toast(err instanceof Error ? err.message : "测试请求失败", "err");
    } finally {
      setTestingId(null);
    }
  };

  const activateModel = async (configId: string) => {
    try {
      await postJsonRaw(`/api/v1/models/${configId}/activate`, {});
      toast("已设为当前模型");
      await load();
    } catch (err) {
      toast(err instanceof Error ? err.message : "激活失败", "err");
    }
  };

  const switchOffline = async () => {
    try {
      await postJsonRaw(`/api/v1/models/offline`, {});
      toast("已切回离线模式（不外发任何材料）");
      await load();
      await refresh();
    } catch (err) {
      toast(err instanceof Error ? err.message : "切换失败", "err");
    }
  };

  const savePrompt = async () => {
    if (promptBusy) return;
    setPromptBusy(true);
    setPromptError("");
    try {
      const base = data?.prompts.find((p) => p.is_active);
      const result = await postJsonRaw<{ version_no: number }>("/api/v1/prompts", {
        base_prompt_id: base?.prompt_id || null,
        template: promptDraft,
        note: "在模型设置页修改生成",
      });
      toast(`已生成提示词 v${result.version_no}（旧版本保留可切换）`);
      await load();
    } catch (err) {
      setPromptError(err instanceof Error ? err.message : "保存提示词失败");
    } finally {
      setPromptBusy(false);
    }
  };

  const activatePrompt = async (promptId: string) => {
    try {
      await postJsonRaw(`/api/v1/prompts/${promptId}/activate`, {});
      toast("已选用该版本；运行记录会标注当前版本");
      await load();
    } catch (err) {
      toast(err instanceof Error ? err.message : "切换版本失败", "err");
    }
  };

  if (loading && !data) {
    return (
      <div className="page models-page">
        <div className="page-head">
          <div>
            <h1 className="page-title">模型设置</h1>
            <p className="page-desc">正在读取模型配置…</p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="page models-page">
      {editing && <Modal title={original ? "编辑模型" : "添加模型"} onClose={() => setEditing(false)} busy={saving} dirty={modelDirty} width={540}
        footer={cancel=><>
          <button className="btn" disabled={saving} onClick={cancel}>取消</button>
          <button className="btn btn-primary" form="model-form" type="submit" disabled={saving}>{saving ? "测试中…" : "测试并保存"}</button>
        </>}>
        <form id="model-form" onChange={()=>setModelDirty(true)} onSubmit={e => { e.preventDefault(); void saveDraft(); }}>
          <fieldset className="model-fields" disabled={saving}>
            <label className="field"><span className="field-label">接口预设</span>
              <Choice className="input" value={draft.provider} onChange={nextValue=> {
                setModelDirty(true);
                const provider = nextValue as ProviderId;
                setDraft({ ...draft, provider, ...presets[provider] });
                if (key.current) key.current.value = "";
              }}>
                {Object.entries(presets).map(([id, p]) => <option key={id} value={id}>{p.title}</option>)}
              </Choice>
            </label>
            <label className="field"><span className="field-label">服务地址（Base URL）</span>
              <input className="input" required type="url" value={draft.endpoint} placeholder="https://api.example.com/v1"
                onChange={e => { setDraft({ ...draft, endpoint: e.target.value }); if (key.current) key.current.value = ""; }} />
            </label>
            {draft.provider==="qwen" && <div className="run-line">
              <button type="button" className="link-btn" onClick={()=>{setDraft({...draft,endpoint:presets.qwen.endpoint});if(key.current)key.current.value=""}}>使用百炼北京地址</button>
              <small>可按控制台填写业务空间地址。切换地址需要重新输入对应的密钥。</small>
            </div>}
            <label className="field"><span className="field-label">模型 ID</span>
              <input className="input" required value={draft.model_id} placeholder="填写服务商提供的模型或接入点 ID" onChange={e => setDraft({ ...draft, model_id: e.target.value })} />
            </label>
            <label className="field"><span className="field-label">配置名称（选填）</span>
              <input className="input" value={draft.name} placeholder="默认使用模型 ID" onChange={e => setDraft({ ...draft, name: e.target.value })} />
            </label>
            <label className="field"><span className="field-label">API Key</span>
              <input className="input" type="password" autoComplete="new-password" required={!reuse} ref={key}
                placeholder={reuse ? "留空沿用原密钥" : "输入密钥，保存至本机钥匙串"} />
            </label>
            <label className="model-images"><input type="checkbox" checked={draft.multimodal} onChange={e => setDraft({ ...draft, multimodal: e.target.checked })} />启用图片输入（含视频抽帧）</label>
          </fieldset>
          <p className="field-hint">仅向上方地址发送测试{draft.multimodal ? "图文" : "文字"}，可能产生少量费用。测试通过后保存{original?.is_current ? "并立即生效" : ""}。</p>
          {dialogError && <p className="inline-error" role="alert">{dialogError}</p>}
        </form>
      </Modal>}
      <div className="page-head">
        <div>
          <h1 className="page-title">模型设置</h1>
          <p className="page-desc">可保存多套配置，选择一个作为默认模型。发送研究材料前需确认。</p>
        </div>
      </div>
      {error && <p role="alert" className="inline-error">{error}</p>}
      <section className="card model-directory" aria-label="模型配置">
        <div className="directory-head">
          <h2 className="card-title">模型配置{data && <span className="directory-count">{data.models.length + 1}</span>}</h2>
          <div className="head-actions">
            {data && <BatchAction title="批量删除模型" disabled={loading || !!testingId}
              hint="永久移除所选配置及专用钥匙串凭据。删除当前配置会切回离线演示，历史分析保留。"
              items={data.models.map(m=>({id:m.config_id,label:m.name,detail:(m.is_current?"当前使用 · ":"")+m.model_id}))}
              run={item=>postJsonRaw("/api/v1/models/"+item.id+"/delete",{})} refresh={load}/>}
            <button className="icon-btn" aria-label="刷新配置" title="刷新配置" disabled={loading} onClick={() => void load()}><IconRefresh size={17} /></button>
            <button className="btn btn-primary" onClick={() => edit()}><IconPlus size={16} />添加模型</button>
          </div>
        </div>
        {data && <div className="table-wrap">
        <table>
          <thead><tr><th>配置名称</th><th>服务与模型</th><th>输入类型</th><th>连接状态</th><th>操作</th></tr></thead>
          <tbody>
            <tr>
              <td><strong>离线演示</strong>{data.current_model === "offline" && <span className="badge badge-green">当前</span>}</td>
              <td>本机规则<small>不联网 · 免费</small></td><td>文字</td><td>本机可用</td>
              <td>{data.current_model !== "offline" && <button className="btn btn-sm" onClick={() => void switchOffline()}>设为当前</button>}</td>
            </tr>
            {data.models.map(m => <tr key={m.config_id}>
              <td><strong>{m.name}</strong>{m.is_current && <span className="badge badge-green">当前</span>}</td>
              <td>{m.provider_name}<small title={m.endpoint}>{m.model_id}</small></td>
              <td>{!m.multimodal ? "文字" : m.provider === "qwen" && m.model_id === presets.qwen.model_id ? "图文、音视频" : "图文"}</td>
              <td><span className={m.last_test_ok ? "model-connected" : ""}>
                {m.last_test_ok == null ? "未测试" : m.last_test_ok ? "已通过" : "未通过"}
              </span>{m.last_test_ok === false && <small>{m.last_test_note}</small>}</td>
              <td><div className="row-actions">
                <button className="btn btn-sm" disabled={!!testingId} onClick={() => edit(m)}>编辑</button>
                <button className="btn btn-sm" disabled={!!testingId} onClick={() => void testModel(m.config_id)}>{testingId === m.config_id ? "测试中…" : "测试连接"}</button>
                {!m.is_current && <button className="btn btn-sm" disabled={!m.last_test_ok || !!testingId}
                  onClick={() => void activateModel(m.config_id)}>设为当前</button>}
                <DeleteButton title={`删除模型「${m.name}」`} disabled={!!testingId}
                  detail={`${m.is_current ? "删除后将切回离线演示。" : ""}将移除配置及其专用钥匙串凭据，保留历史分析记录。服务商的 API Key 仍然有效。`}
                  onDelete={async () => {
                    const result = await postJsonRaw<{offline:boolean}>(`/api/v1/models/${m.config_id}/delete`, {});
                    toast(result.offline ? "模型已删除，已切回离线演示" : "模型已删除");
                    await load();
                  }} />
              </div></td>
            </tr>)}
          </tbody>
        </table>
        </div>}
        {data && data.models.length > 0 && <p className="field-hint">连接测试仅发送示例内容，可能产生少量费用。</p>}
      </section>
      <details className="card models-prompt-card">
        <summary>编码提示词模板 {activePrompt && <span>当前版本 v{activePrompt.version_no}</span>}</summary>
        {data?.prompts.map((p) => (
          <div key={p.prompt_id} className={`prompt-version-row${p.is_active ? " is-active" : ""}`}>
            <span className="prompt-version-label">v{p.version_no}</span>
            <span className="prompt-version-note">{p.is_active ? "当前选用" : p.note || "历史版本"}</span>
            <span className="prompt-version-date">{(p.created_at || "").slice(0, 10)}</span>
            {p.is_active ? null : (
              <button type="button" className="btn btn-sm" disabled={promptBusy||promptDirty} onClick={() => void activatePrompt(p.prompt_id)}>
                选用此版
              </button>
            )}
          </div>
        ))}
        <label className="field">
          <span className="field-label">模板内容</span>
          <textarea
            className="input textarea"
            rows={7}
            disabled={promptBusy}
            value={promptDraft}
            onChange={(e) => setPromptDraft(e.target.value)}
            placeholder="输入至少 10 个字符"
          />
        </label>
        {promptError ? (
          <div className="inline-error" role="alert">
            <IconAlert size={15} />
            <span>{promptError}</span>
          </div>
        ) : null}
        <div className="model-actions">
          <button
            type="button"
            className="btn btn-primary"
            disabled={promptBusy || !promptDirty || promptDraft.trim().length < 10}
            onClick={() => void savePrompt()}
          >
            {promptBusy ? "正在保存…" : "生成新版本"}
          </button>
          {promptDirty&&!promptBusy&&<><span role="status">提示词修改未保存</span>
            <button type="button" className="btn btn-sm" onClick={()=>setPromptDraft(activePrompt?.template??"")}>还原当前版本</button></>}
        </div>
      </details>
    </div>
  );
}
