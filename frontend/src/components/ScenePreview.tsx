import type { EvidenceItem } from "../types";

interface ScenePreviewProps {
  activeEvidence?: EvidenceItem | null;
}

/**
 * 虚构样例的「学习管家 / 日历预览」画面（纯 SVG 绘制，不使用任何位图）。
 * 仅作演示与无媒体时的虚构预览，不代表真实学生材料。
 * 视觉遵循 DawnUI 极简纸白 + 曜石黑 + 破晓橙点缀规范。
 */
export function ScenePreview({ activeEvidence }: ScenePreviewProps) {
  const text = activeEvidence?.text || "";
  const isSend = text.includes("发送");
  const isConflict = text.includes("标红") || text.includes("冲突") || text.includes("红色");
  const isTalk = Boolean(activeEvidence && (activeEvidence.kind === "chat" || activeEvidence.kind === "audio"));

  const cols = [284, 372, 460, 548, 636];
  const week = ["周一 14", "周二 15", "周三 16", "周四 17", "周五 18"];

  return (
    <svg
      className="scene-svg"
      viewBox="0 0 760 320"
      preserveAspectRatio="xMidYMid meet"
      role="img"
      aria-label="虚构画面：学习管家对话与日历预览"
    >
      <rect x="0" y="0" width="760" height="320" fill="#fafafa" />
      {/* 左侧边栏细线 */}
      <rect x="0" y="0" width="76" height="320" fill="#f3f3f3" />
      <line x1="76" y1="0" x2="76" y2="320" stroke="#e7e7e7" strokeWidth="1" />
      <rect x="14" y="16" width="16" height="4" rx="2" fill="#0d0d0d" />
      <circle cx="36" cy="18" r="2.3" fill="#fe4d00" />
      <rect x="14" y="23" width="26" height="3" rx="1.5" fill="#0d0d0d" opacity="0.65" />
      <rect x="14" y="46" width="48" height="16" rx="8" fill="#0d0d0d" />
      <rect x="22" y="52.5" width="32" height="3" rx="1.5" fill="#fafafa" />
      <rect x="14" y="72" width="48" height="10" rx="5" fill="#e7e7e7" />
      <rect x="14" y="90" width="42" height="10" rx="5" fill="#e7e7e7" />
      <rect x="14" y="108" width="46" height="10" rx="5" fill="#e7e7e7" />
      <rect x="14" y="126" width="38" height="10" rx="5" fill="#e7e7e7" />

      {/* 中间 AI 对话 */}
      <text x="94" y="30" fontSize="13.5" fontWeight="700" fill="#0d0d0d">
        AI 对话
      </text>
      <circle cx="99" cy="42" r="2.5" fill="#fe4d00" />
      <line x1="268" y1="14" x2="268" y2="306" stroke="#e7e7e7" strokeWidth="1" />

      <circle cx="102" cy="64" r="9.5" fill="#0d0d0d" />
      <text x="102" y="67.5" fontSize="7.5" fontWeight="700" fill="#fafafa" textAnchor="middle">
        AI
      </text>
      <text x="119" y="61" fontSize="10.2" fill="#555555">
        复习任务可以用列表展示，
      </text>
      <text x="119" y="75" fontSize="10.2" fill="#555555">
        也可以按日期放进日历。
      </text>

      <rect
        x="94"
        y="92"
        width="158"
        height="54"
        rx="11"
        fill="#0d0d0d"
      />
      <text x="107" y="114" fontSize="10.2" fill="#fafafa">
        用日历吧，同一天有两门
      </text>
      <text x="107" y="130" fontSize="10.2" fill="#fafafa">
        就标红。
      </text>
      {isTalk ? (
        <circle cx="241" cy="105" r="3" fill="#fe4d00" />
      ) : null}
      {isSend ? (
        <text x="244" y="160" fontSize="8.5" fontWeight="600" fill="#0f7b58" textAnchor="end">
          已发送 ✓
        </text>
      ) : null}

      <rect x="94" y="266" width="160" height="32" rx="16" fill="#ffffff" stroke="#e0e0e0" strokeWidth="1" />
      <text x="108" y="286" fontSize="9.5" fill="#8a8a8a">
        继续输入...
      </text>
      <circle cx="237" cy="282" r="10.5" fill="#0d0d0d" />
      <path
        d="M237 286v-8M233.8 282.2l3.2-3.2 3.2 3.2"
        stroke="#fafafa"
        strokeWidth="1.5"
        fill="none"
        strokeLinecap="round"
        strokeLinejoin="round"
      />

      {/* 右侧日历 */}
      <text x="286" y="31" fontSize="13.5" fontWeight="700" fill="#0d0d0d">
        12 月 · 第 3 周
      </text>
      <rect x="664" y="14" width="60" height="22" rx="11" fill="#0d0d0d" />
      <text x="694" y="28.5" fontSize="9" fontWeight="600" fill="#fafafa" textAnchor="middle">
        周视图
      </text>
      <line x1="286" y1="43" x2="740" y2="43" stroke="#e7e7e7" strokeWidth="1" />

      {week.map((w, i) => (
        <text key={w} x={cols[i] + 40} y="61" fontSize="9.5" fontWeight="600" fill="#555555" textAnchor="middle">
          {w}
        </text>
      ))}

      {[74, 134, 194, 254].map((y) => (
        <line key={y} x1="286" y1={y} x2="740" y2={y} stroke="#ededed" strokeWidth="1" />
      ))}
      {[368, 456, 544, 632].map((x) => (
        <line key={x} x1={x} y1="46" x2={x} y2="302" stroke="#f0f0f0" strokeWidth="1" />
      ))}

      {/* 英语读写 08:00 */}
      <g>
        <rect x={cols[0]} y="78" width="80" height="46" rx="7" fill="#ffffff" stroke="#e2e2e2" strokeWidth="1" />
        <rect x={cols[0]} y="78" width="3" height="46" rx="1.5" fill="#0d0d0d" />
        <text x={cols[0] + 10} y="96" fontSize="9.5" fontWeight="600" fill="#0d0d0d">
          英语读写
        </text>
        <text x={cols[0] + 10} y="110" fontSize="8.5" fill="#777777">
          08:00
        </text>
      </g>
      {/* 教育学 10:00 */}
      <g>
        <rect x={cols[1]} y="98" width="80" height="42" rx="7" fill="#edf7f2" stroke="#cceadb" strokeWidth="1" />
        <rect x={cols[1]} y="98" width="3" height="42" rx="1.5" fill="#0f7b58" />
        <text x={cols[1] + 10} y="115" fontSize="9.5" fontWeight="600" fill="#0f7b58">
          教育学
        </text>
        <text x={cols[1] + 10} y="129" fontSize="8.5" fill="#0f7b58">
          10:00
        </text>
      </g>
      {/* 小组学习 14:00 */}
      <g>
        <rect x={cols[2]} y="158" width="80" height="42" rx="7" fill="#fdf5e6" stroke="#f3dfb8" strokeWidth="1" />
        <rect x={cols[2]} y="158" width="3" height="42" rx="1.5" fill="#a15c07" />
        <text x={cols[2] + 10} y="175" fontSize="9.5" fontWeight="600" fill="#a15c07">
          小组学习
        </text>
        <text x={cols[2] + 10} y="189" fontSize="8.5" fill="#a15c07">
          14:00
        </text>
      </g>
      {/* 课程复习 08:00 */}
      <g>
        <rect x={cols[3]} y="78" width="80" height="46" rx="7" fill="#f3effb" stroke="#dfd5f5" strokeWidth="1" />
        <rect x={cols[3]} y="78" width="3" height="46" rx="1.5" fill="#6246b5" />
        <text x={cols[3] + 10} y="96" fontSize="9.5" fontWeight="600" fill="#6246b5">
          课程复习
        </text>
        <text x={cols[3] + 10} y="110" fontSize="8.5" fill="#6246b5">
          08:00
        </text>
      </g>
      {/* 考试安排 14:00（冲突时破晓橙高亮） */}
      <g>
        <rect
          x={cols[4]}
          y="158"
          width="86"
          height="42"
          rx="7"
          fill={isConflict ? "#fff1eb" : "#ffffff"}
          stroke={isConflict ? "#fe4d00" : "#e2e2e2"}
          strokeWidth={isConflict ? "1.2" : "1"}
        />
        <rect x={cols[4]} y="158" width="3" height="42" rx="1.5" fill={isConflict ? "#fe4d00" : "#0d0d0d"} />
        <text x={cols[4] + 10} y="175" fontSize="9.5" fontWeight="600" fill={isConflict ? "#c93400" : "#0d0d0d"}>
          考试安排
        </text>
        <text x={cols[4] + 10} y="189" fontSize="8.5" fill={isConflict ? "#fe4d00" : "#777777"}>
          14:00
        </text>
      </g>
      {isConflict ? (
        <g>
          <rect x={cols[4] - 4} y="206" width="94" height="23" rx="11.5" fill="#fe4d00" />
          <text x={cols[4] + 43} y="221" fontSize="8.5" fontWeight="600" fill="#ffffff" textAnchor="middle">
            冲突：两门考试
          </text>
        </g>
      ) : null}
      {/* 错题整理 16:00 */}
      <g>
        <rect x={cols[0]} y="198" width="80" height="38" rx="7" fill="#ffffff" stroke="#e2e2e2" strokeWidth="1" />
        <rect x={cols[0]} y="198" width="3" height="38" rx="1.5" fill="#555555" />
        <text x={cols[0] + 10} y="214" fontSize="9.5" fontWeight="600" fill="#0d0d0d">
          错题整理
        </text>
        <text x={cols[0] + 10} y="228" fontSize="8.5" fill="#777777">
          16:00
        </text>
      </g>
      {isSend ? (
        <g>
          <rect x="572" y="250" width="110" height="28" rx="14" fill="#0d0d0d" />
          <text x="627" y="267.5" fontSize="9.5" fontWeight="600" fill="#fafafa" textAnchor="middle">
            消息已发送 ✓
          </text>
        </g>
      ) : null}
    </svg>
  );
}

export function SceneChrome() {
  return (
    <div className="scene-chrome">
      <span className="chrome-dots" aria-hidden="true">
        <i />
        <i />
        <i />
      </span>
      <span className="scene-title">学习管家 / 日历预览</span>
      <span className="chrome-live" aria-hidden="true">
        DEMO
      </span>
    </div>
  );
}

export function FictionalFrame({ activeEvidence }: ScenePreviewProps) {
  return (
    <div className="scene-frame">
      <SceneChrome />
      <div className="scene-body">
        <ScenePreview activeEvidence={activeEvidence} />
      </div>
    </div>
  );
}
