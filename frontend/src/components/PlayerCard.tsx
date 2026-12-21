import { useRef, type CSSProperties, type RefObject } from "react";
import type { AppState, EvidenceItem } from "../types";
import { mediaUrl } from "../api/client";
import {
  evidenceActorLabel,
  evidenceHasTime,
  evidenceKindLabel,
  fmtTime,
  isAudioOnlyFiles,
} from "../utils";
import { FictionalFrame } from "./ScenePreview";
import { IconAlert, IconExpand, IconPause, IconPlay } from "./Icons";

export function waveHeight(i: number, max = 22): number {
  const v = Math.abs(Math.sin(i * 12.9898 + 1.3) * Math.cos(i * 4.1414 + 0.7));
  return Math.round(3 + v * max);
}

interface PlayerCardProps {
  state: AppState;
  cursorMs: number;
  clipStartMs: number;
  clipEndMs: number;
  playing: boolean;
  speed: number;
  onTogglePlay: () => void;
  onSeek: (ms: number) => void;
  onCycleSpeed: () => void;
  activeEvidence?: EvidenceItem | null;
  onSelectEvidence?: (id: string) => void;
  mediaRef: RefObject<HTMLMediaElement | null>;
  onMediaReady: () => void;
  mediaError: string | null;
  onMediaError: (msg: string) => void;
}

export function PlayerCard({
  state,
  cursorMs,
  clipStartMs,
  clipEndMs,
  playing,
  speed,
  onTogglePlay,
  onSeek,
  onCycleSpeed,
  activeEvidence,
  onSelectEvidence,
  mediaRef,
  onMediaReady,
  mediaError,
  onMediaError,
}: PlayerCardProps) {
  const cardRef = useRef<HTMLDivElement>(null);

  const isDemo = state.demo;
  const hasMedia = state.media && !isDemo;
  const audioOnly = hasMedia && isAudioOnlyFiles(state.files);
  const videoMode = hasMedia && !audioOnly;
  const textOnly = !isDemo && !hasMedia;

  const safeStart = Math.min(clipStartMs, clipEndMs);
  const safeEnd = Math.max(safeStart + 1, Math.max(clipStartMs, clipEndMs));
  const progress = Math.max(0, Math.min(100, ((cursorMs - safeStart) / (safeEnd - safeStart)) * 100));

  const toggleFullscreen = () => {
    const node = cardRef.current;
    if (!node) return;
    try {
      if (document.fullscreenElement) void document.exitFullscreen();
      else if (node.requestFullscreen) void node.requestFullscreen().catch(() => undefined);
    } catch {
      /* 浏览器不支持时忽略 */
    }
  };

  const audioEvidence = state.evidence
    .filter((e) => e.kind === "audio")
    .slice()
    .sort((a, b) => a.t - b.t);
  const textEvidence = state.evidence.filter((e) => e.kind === "chat");
  const textList = textEvidence.length ? textEvidence : state.evidence;

  const audioRatio = Math.max(0, Math.min(1, (cursorMs - safeStart) / (safeEnd - safeStart)));
  const audioPosPct = Math.max(0, Math.min(100, ((cursorMs - safeStart) / (safeEnd - safeStart)) * 100));

  return (
    <div
      className={`player-card${textOnly ? " player-card-text" : ""}${videoMode ? " player-card-video" : ""}`}
      ref={cardRef}
    >
      {isDemo ? (
        <FictionalFrame activeEvidence={activeEvidence} />
      ) : videoMode ? (
        <div className="video-wrap">
          <video
            ref={mediaRef as RefObject<HTMLVideoElement | null>}
            className="player-video"
            src={mediaUrl(state.id)}
            preload="metadata"
            playsInline
            onLoadedMetadata={onMediaReady}
            onError={() => onMediaError("素材无法加载，请检查文件是否存在，或查看下方文字证据。")}
          />
          {mediaError ? (
            <div className="media-error" role="alert">
              <IconAlert size={22} />
              <p>{mediaError}</p>
              <span>仍可在时间轴和原始证据中查看记录。</span>
            </div>
          ) : null}
        </div>
      ) : audioOnly ? (
        <div className="audio-panel">
          <audio
            ref={mediaRef as RefObject<HTMLAudioElement | null>}
            src={mediaUrl(state.id)}
            preload="metadata"
            onLoadedMetadata={onMediaReady}
            onError={() => onMediaError("录音无法加载，请检查文件是否存在。")}
          />
          <div className="audio-head">
            <span className="audio-title">录音波形</span>
            <span className="audio-sub">
              {fmtTime(safeStart)} – {fmtTime(safeEnd)}
            </span>
          </div>
          <div
            className="big-wave"
            role="slider"
            aria-label="录音波形定位"
            aria-valuemin={safeStart}
            aria-valuemax={safeEnd}
            aria-valuenow={Math.round(cursorMs)}
            tabIndex={0}
            onClick={(e) => {
              const rect = e.currentTarget.getBoundingClientRect();
              const r = (e.clientX - rect.left) / Math.max(1, rect.width);
              onSeek(safeStart + r * (safeEnd - safeStart));
            }}
            onKeyDown={(e) => {
              if (e.key === "ArrowLeft") onSeek(cursorMs - 1000);
              if (e.key === "ArrowRight") onSeek(cursorMs + 1000);
            }}
          >
            <div className="big-wave-bars" aria-hidden="true">
              {Array.from({ length: 84 }, (_, i) => (
                <span
                  key={i}
                  className={i / 84 <= audioRatio ? "on" : ""}
                  style={{ height: `${waveHeight(i + 3, 44)}px` }}
                />
              ))}
            </div>
            <span className="big-wave-cursor" style={{ left: `${audioPosPct}%` }} />
          </div>
          {mediaError ? (
            <div className="media-error media-error-inline" role="alert">
              <IconAlert size={16} />
              <p>{mediaError}</p>
            </div>
          ) : null}
          <div className="audio-lines">
            {audioEvidence.length === 0 ? (
              <p className="muted-note">未识别到口述转写文本，可播放录音并对照右侧证据核对。</p>
            ) : (
              audioEvidence.map((ev) => (
                <button
                  key={ev.id}
                  type="button"
                  className={`audio-line${activeEvidence?.id === ev.id ? " is-active" : ""}`}
                  onClick={() => {
                    onSelectEvidence?.(ev.id);
                    onSeek(ev.t);
                  }}
                >
                  <span className="audio-line-time">{fmtTime(ev.t)}</span>
                  <span className="audio-line-text">“{ev.text}”</span>
                </button>
              ))
            )}
          </div>
        </div>
      ) : (
        <div className="text-panel">
          <div className="text-panel-head">
            <div>
              <div className="text-panel-title">原文证据</div>
              <div className="text-panel-sub">
                {textList.some((ev) => evidenceHasTime(ev))
                  ? "点击带时间的文字可定位到时间轴。"
                  : "按消息顺序显示。"}
              </div>
            </div>
            <span className="badge badge-gray">纯文本</span>
          </div>
          <div className="text-panel-list">
            {textList.length === 0 ? (
              <p className="muted-note">当前会话还没有文字证据，请先到「研究材料」导入对话文本。</p>
            ) : (
              textList.map((ev, idx) => (
                <button
                  key={ev.id}
                  type="button"
                  className={`text-msg${activeEvidence?.id === ev.id ? " is-active" : ""}`}
                  onClick={() => {
                    onSelectEvidence?.(ev.id);
                    if (evidenceHasTime(ev)) onSeek(ev.t);
                  }}
                >
                  <span className="text-msg-meta">
                    <span className="text-msg-idx">#{idx + 1}</span>
                    <span className={`role-chip role-${ev.actor}`}>{evidenceActorLabel(ev.actor)}</span>
                    {evidenceHasTime(ev) ? <span className="text-msg-time">{fmtTime(ev.t)}</span> : null}
                  </span>
                  <span className="text-msg-body">
                    {activeEvidence?.id === ev.id ? <mark>{ev.text}</mark> : ev.text}
                  </span>
                </button>
              ))
            )}
          </div>
        </div>
      )}

      {!textOnly ? (
        <div className="player-bar">
          <button
            type="button"
            className="pbtn pbtn-play"
            onClick={onTogglePlay}
            disabled={Boolean(mediaError)}
            aria-label={playing ? "暂停" : "播放"}
            title={playing ? "暂停（空格）" : "播放（空格）"}
          >
            {playing ? <IconPause size={16} /> : <IconPlay size={16} />}
          </button>
          <span className="ptime">
            {fmtTime(cursorMs)} / {fmtTime(safeEnd)}
          </span>
          <input
            className="prange"
            type="range"
            min={safeStart}
            max={safeEnd}
            step={50}
            value={Math.round(cursorMs)}
            disabled={Boolean(mediaError)}
            aria-label="播放进度"
            onChange={(e) => onSeek(Number(e.target.value))}
            style={{ "--p": `${progress}%` } as CSSProperties}
          />
          <button type="button" className="pbtn pbtn-text" onClick={onCycleSpeed} title="切换播放速度">
            {speed.toFixed(1)}x
          </button>
          <button type="button" className="pbtn pbtn-text" onClick={toggleFullscreen} title="全屏">
            <IconExpand size={15} />
            <span>全屏</span>
          </button>
        </div>
      ) : null}
    </div>
  );
}

export function evidenceLabel(ev: EvidenceItem): string {
  return evidenceKindLabel(ev);
}
