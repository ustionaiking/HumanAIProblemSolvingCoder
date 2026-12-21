import { Fragment, useEffect, useState, type ReactNode } from "react";
import { useApp, type RoutePath } from "../store";
import { recordingVersion, reviewStatus, analysisPath, clipLabel, reviewWhole, reviewRecords } from "../utils";
import {
  IconBook,
  IconChart,
  IconCheckCircle,
  IconCube,
  IconFile,
  IconChevronDown,
  IconDownload,
  IconFolder,
  IconGear,
  IconHome,
  IconMoon,
  IconSliders,
  IconPlay,
  IconSun,
  LogoMark,
} from "./Icons";

interface NavItem {
  path: RoutePath;
  label: string;
  icon: ReactNode;
}

const NAV_GROUPS: { id: string; icon: ReactNode; title: string; items: NavItem[] }[] = [
  {
    id: "management",
    icon: <IconFolder size={20} />,
    title: "研究管理",
    items: [
      { path: "home", label: "项目管理", icon: <IconHome size={17} /> },
      { path: "sources", label: "研究材料", icon: <IconFile size={17} /> },
    ],
  },
  {
    id: "analysis",
    icon: <IconChart size={20} />,
    title: "研究分析",
    items: [
      { path: "runs", label: "视频分析", icon: <IconPlay size={17} /> },
      { path: "review", label: "编码工作台", icon: <IconCheckCircle size={17} /> },
      { path: "export", label: "数据导出", icon: <IconDownload size={17} /> },
    ],
  },
  {
    id: "settings",
    icon: <IconGear size={20} />,
    title: "研究设置",
    items: [
      { path: "codebook", label: "编码体系", icon: <IconBook size={17} /> },
      { path: "models", label: "模型设置", icon: <IconCube size={17} /> },
      { path: "settings", label: "系统设置", icon: <IconSliders size={17} /> },
    ],
  },
];

const DETAIL_ROUTES: RoutePath[] = ["sources", "transcript", "clips", "runs", "review", "export"];
const THEME_EVENT = "xingji-theme-change";

export function applyTheme(theme: "light" | "dark") {
  document.documentElement.dataset.theme = theme;
  try {
    localStorage.setItem("xingji-theme", theme);
  } catch {
    /* 忽略本地存储限制 */
  }
  window.dispatchEvent(new CustomEvent(THEME_EVENT, { detail: theme }));
}

function readInitialTheme(): "light" | "dark" {
  if (typeof document !== "undefined" && document.documentElement.dataset.theme === "dark") {
    return "dark";
  }
  try {
    return localStorage.getItem("xingji-theme") === "dark" ? "dark" : "light";
  } catch {
    return "light";
  }
}

function NavGroup({ group, current, children }: {
  group: (typeof NAV_GROUPS)[number];
  current: RoutePath;
  children: ReactNode;
}) {
  const [expanded, setExpanded] = useState(true);
  const id = `nav-group-${group.id}`;
  const active = group.items.some(item => item.path === current);

  // 面包屑或前进、后退进入新页面时，显示对应的导航项。
  useEffect(() => {
    if (active) setExpanded(true);
  }, [active, current]);

  return (
    <div className="nav-group">
      <button
        type="button"
        className="nav-group-title"
        aria-expanded={expanded}
        aria-controls={id}
        onClick={() => setExpanded(open => !open)}
      >
        <span className="nav-icon">{group.icon}</span>
        <span>{group.title}</span>
        <IconChevronDown className="nav-chevron" size={16} />
      </button>
      <div id={id} className="nav-submenu">{children}</div>
    </div>
  );
}

export function AppShell({ children }: { children: ReactNode }) {
  const { state, route, navigate, studentLabel } = useApp();
  const [compactPreference, collapse] = useState(() => localStorage.getItem("xingji-rail") === "compact");
  const reviewingVideo=route.path==="review" && !!state && !state.demo && !!state.duration && !!recordingVersion(state);
  const [reviewCompact,setReviewCompact]=useState(true);
  const compact=reviewingVideo?reviewCompact:compactPreference;
  const [theme, setTheme] = useState<"light" | "dark">(readInitialTheme);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    const sync = (e: Event) => {
      const next = (e as CustomEvent<"light" | "dark">).detail;
      if (next === "light" || next === "dark") setTheme(next);
    };
    window.addEventListener(THEME_EVENT, sync);
    return () => window.removeEventListener(THEME_EVENT, sync);
  }, [theme]);

  const toggleTheme = () => {
    const next = theme === "dark" ? "light" : "dark";
    setTheme(next);
    applyTheme(next);
  };

  const current = route.path === "clips" ? "runs" : route.path === "transcript" ? "review" : route.path;
  const selected = route.path==="home" && route.params.get("project");
  const outside = !!selected && selected!==state?.project_id;
  const project = outside ? "项目浏览" : state?.project || "未命名项目";
  const hasSession = !outside && Boolean(state?.id);
  const showDetail = DETAIL_ROUTES.includes(route.path) && Boolean(state);
  const fullScope = (route.path==="runs" && !route.params.has("analysis") &&
      (route.params.get("full")===state?.id || !!state && state.end<=state.start)) ||
    (route.path==="review" && !!state && reviewWhole(state,route.params)) ||
    (route.path==="export" && route.params.get("clip")!==state?.id);
  const usePageScope=route.path==="review" || (route.path==="runs" && !route.params.has("analysis"));
  const resume=state ? new URLSearchParams(analysisPath(state,"review").split("?")[1]) : new URLSearchParams();
  const pendingCount=state && !outside ? reviewRecords(state,usePageScope ? fullScope : resume.get("all")==="1",
    (usePageScope?route.params:resume).get("manual")==="1").filter(e=>reviewStatus(e)==="pending").length : 0;
  const crumbs = [
    { label: "研究项目", to: "home", style: "crumb-root", title: "返回研究项目首页" },
    { label: project, to: hasSession ? "home?view=sessions" : "home?new=project",
      style: "crumb-strong", title: hasSession ? `查看「${project}」的研究会话` : "新建项目" },
    { label: studentLabel,
      to: hasSession ? "sources" : "home?new=student", style: "crumb-session",
      title: hasSession ? "查看当前会话的研究材料" : "填写学生编号" },
  ];
  if (!hasSession) crumbs.splice(1);
  if (showDetail && hasSession && state?.duration) {
    crumbs.push({ label: fullScope ? "整次录制" : clipLabel(state), to: analysisPath(state,"choose"), style: "crumb-mono", title: "调整分析范围" });
  }

  return (
    <div className={"app-shell" + (compact ? " rail-compact" : "")}>
      <aside className="rail" aria-label="主导航">
        <div className="brand">
          <button
            className="link-btn brand-toggle"
            aria-label={compact ? "展开导航" : "收起导航"}
            title={compact ? "展开导航" : "收起导航"}
            onClick={() => {
              if(reviewingVideo){setReviewCompact(!compact);return}
              localStorage.setItem("xingji-rail", compact ? "full" : "compact");
              collapse(!compact);
            }}
          >
            <LogoMark size={26} />
          </button>
          <span className="brand-name">行迹</span>
        </div>

        <nav className="rail-nav">
          {NAV_GROUPS.map((group) => (
            <NavGroup key={group.id} group={group} current={current}>
              {group.items.map((item) => {
                const active = current === item.path;
                const pending = item.path==="review" ? pendingCount : 0;
                const needsSession = outside && !["home","models","settings"].includes(item.path);
                return (
                  <button
                    key={item.path}
                    type="button"
                    className={`nav-item${active ? " is-active" : ""}`}
                    aria-current={active ? "page" : undefined}
                    aria-label={pending ? item.label+"，"+pending+" 条草稿" : item.label}
                    disabled={needsSession}
                    title={needsSession ? "先从当前项目打开学生会话" : item.label}
                    onClick={() => navigate(item.path==="runs" && state?.duration && !state.demo ?
                      (state.files.some(f=>f.kind==="video" && f.state==="ready") ? analysisPath(state,"runs") : "clips?analysis=1") :
                      (item.path==="review" || item.path==="export") && state?.id && !state.demo ? analysisPath(state,item.path) : item.path)}
                  >
                    <span className="nav-icon">{item.icon}</span>
                    <span className="nav-label">{item.label}</span>
                    {pending ? <span className="nav-total" title="工作台范围内草稿">{pending}</span> : null}
                  </button>
                );
              })}
            </NavGroup>
          ))}
        </nav>

        <div className="rail-foot">
          <div className="rail-status">
            <span className="dot dot-green" aria-hidden="true" />
            <span>本机工作区</span>
          </div>
          <div className="rail-sub">
            {hasSession ? project : selected ? "请选择或添加学生" : "请先打开或新建项目"}
          </div>
        </div>
      </aside>

      <header className="topbar">
        <nav className="crumbs" aria-label="当前位置">
          {crumbs.map(({ label, to, style, title }, index) => (
            <Fragment key={to}>
              {index > 0 && <span className="crumb-sep" aria-hidden="true">/</span>}
              <a className={style} href={`#/${to}`} title={title}
                onClick={event => {
                  if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button !== 0) return;
                  event.preventDefault();
                  if (to === route.path && !route.params.size) {
                    window.scrollTo(0, 0);
                    return;
                  }
                  navigate(to);
                }}>
                {label}
              </a>
            </Fragment>
          ))}
        </nav>
        <div className="topbar-right">
          {hasSession && state?.demo && <span className="badge badge-dawn">虚构样例</span>}
          <button
            type="button"
            className={`theme-switch${theme === "dark" ? " is-dark" : ""}`}
            role="switch"
            aria-checked={theme === "dark"}
            aria-label="切换深浅色主题"
            title={theme === "dark" ? "切换至浅色模式" : "切换至深色模式"}
            onClick={toggleTheme}
          >
            <span className="theme-switch-icon theme-switch-sun" aria-hidden="true">
              <IconSun size={12} />
            </span>
            <span className="theme-switch-icon theme-switch-moon" aria-hidden="true">
              <IconMoon size={12} />
            </span>
            <span className="theme-switch-thumb" aria-hidden="true" />
          </button>
        </div>
      </header>

      <main className="main">
        <div className="content">{children}</div>
      </main>
    </div>
  );
}
