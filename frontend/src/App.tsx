import { useEffect } from "react";
import { analysisReturn } from "./utils";
import { getJson } from "./api/client";
import { AppProvider, useApp } from "./store";
import { AppShell } from "./components/AppShell";
import { StudentPage } from "./pages/Student";
import { UnitsPage } from "./pages/Units";
import { HomePage } from "./pages/Home";
import { SourcesPage } from "./pages/Sources";
import { TranscriptPage } from "./pages/Transcript";
import { ClipsPage } from "./pages/Clips";
import { CodebookPage } from "./pages/Codebook";
import { ModelsPage } from "./pages/Models";
import { SettingsPage } from "./pages/Settings";
import { RunsPage } from "./pages/Runs";
import { ReviewPage } from "./pages/Review";
import { ExportPage } from "./pages/Export";
import { IconAlert, IconRefresh } from "./components/Icons";

function Router() {
  const { state, loading, error, refresh, route, navigate } = useApp();

  useEffect(()=>{
    getJson<{ui_density:string}>("/api/v1/settings").then(s=>{document.documentElement.dataset.density=s.ui_density}).catch(()=>{});
  },[]);
  if (!state && loading) {
    return (
      <div className="boot">
        <div className="boot-card">
          <span className="spinner spinner-lg" aria-hidden="true" />
          <div className="boot-title">正在连接本机工作区…</div>
          <p className="boot-desc">正在读取本机项目。模型编码需要单独确认发送范围。</p>
        </div>
      </div>
    );
  }

  if (!state) {
    return (
      <div className="boot">
        <div className="boot-card">
          <div className="boot-icon">
            <IconAlert size={26} />
          </div>
          <div className="boot-title">无法读取工作区状态</div>
          <p className="boot-desc">{error || "请确认本机服务已启动后重试。"}</p>
          <button type="button" className="btn btn-primary" onClick={() => void refresh()}>
            <IconRefresh size={16} />
            重新连接
          </button>
        </div>
      </div>
    );
  }

  if (route.params.has("first30")) {
    return <AppShell><section className="page"><h1 className="page-title">请重新选择分析范围</h1>
      <p className="page-desc">旧链接的时间预设已移除。请核对起止时间后继续。</p>
      <button className="btn btn-primary" onClick={()=>navigate("runs?analysis=1",{replace:true})}>选择时间段</button>
    </section></AppShell>;
  }
  const back = (route.path==="codebook"||route.path==="models") && analysisReturn(state.id,route.params);
  let page = <HomePage />;
  switch (route.path) {
    case "prepare":
    case "units":
    case "agreement":
      page = <UnitsPage key={state.id+route.path+route.params.toString()} mode={route.path} />;
      break;
    case "sources":
      page = <SourcesPage />;
      break;
    case "transcript":
      page = <TranscriptPage />;
      break;
    case "clips":
      page = <ClipsPage />;
      break;
    case "codebook":
      page = <CodebookPage />;
      break;
    case "models":
      page = <ModelsPage />;
      break;
    case "settings":
      page = <SettingsPage />;
      break;
    case "student":
      page = <StudentPage key={[state.id,state.reviewer_id].join(":")} />;
      break;
    case "runs":
      page = <RunsPage />;
      break;
    case "review":
      page = <ReviewPage key={[state.id,state.start,state.end,state.reviewer_id,route.params.get("all"),route.params.get("manual"),route.params.get("independent")].join(":")} />;
      break;
    case "export":
      page = <ExportPage key={state.id+route.params.get("tab")} />;
      break;
    default:
      page = <HomePage />;
  }

  return (
    <AppShell>
      {back && <button className="link-btn project-back" onClick={()=>navigate(back)}>← 返回分析设置</button>}
      {error ? (
        <div className="conn-banner" role="alert">
          <IconAlert size={16} />
          <span>{error}</span>
          <button type="button" className="btn btn-sm" onClick={() => void refresh()}>
            重试
          </button>
        </div>
      ) : null}
      <div key={state.id} style={{display:"contents"}}>{page}</div>
    </AppShell>
  );
}

export default function App() {
  return (
    <AppProvider>
      <Router />
    </AppProvider>
  );
}
