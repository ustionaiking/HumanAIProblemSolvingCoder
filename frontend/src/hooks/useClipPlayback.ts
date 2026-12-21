import { useEffect, useRef, useState, type RefObject } from "react";

export const PLAYBACK_SPEEDS = [0.75, 1, 1.25, 1.5, 2];

export interface ClipPlaybackOptions {
  sessionId: string;
  media: boolean;
  demo: boolean;
  clipStartMs: number;
  clipEndMs: number;
  initialCursorMs?: number;
}

export interface ClipPlayback {
  cursorMs: number;
  playing: boolean;
  speed: number;
  mediaError: string | null;
  setMediaError: (msg: string | null) => void;
  mediaRef: RefObject<HTMLMediaElement | null>;
  seek: (ms: number) => void;
  togglePlay: () => void;
  replay: (start: number, end: number) => void;
  cycleSpeed: () => void;
  handleMediaReady: () => void;
  pause: () => void;
}

/**
 * 原片/裁片播放控制：
 * - 光标时间 cursorMs 始终是「原片毫秒」。
 * - 有真实媒体时直接操作媒体元素的 currentTime（秒），并限制在选段 [start, end] 内。
 * - 演示 / 无媒体时用 requestAnimationFrame 模拟播放。
 */
export function useClipPlayback(opts: ClipPlaybackOptions): ClipPlayback {
  const { sessionId, media, demo, clipStartMs, clipEndMs, initialCursorMs } = opts;
  const safeStart = Math.max(0, Math.min(clipStartMs, clipEndMs));
  const safeEnd = Math.max(safeStart + 1, Math.max(clipStartMs, clipEndMs));
  const hasMedia = media && !demo;

  const clamp = (ms: number) => Math.max(safeStart, Math.min(safeEnd, ms));

  const [cursorMs, setCursorMs] = useState<number>(() => clamp(initialCursorMs ?? safeStart));
  const cursorRef = useRef<number>(cursorMs);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [mediaError, setMediaError] = useState<string | null>(null);
  const mediaRef = useRef<HTMLMediaElement | null>(null);
  const stopAt = useRef<number | null>(null);
  const pendingSeekRef = useRef<number | null>(null);

  // 切换会话或选段变化：停止播放并回到选段起点
  useEffect(() => {
    const el = mediaRef.current;
    if (el) {
      try {
        el.pause();
      } catch {
        /* ignore */
      }
    }
    setPlaying(false);
    stopAt.current = null;
    setMediaError(null);
    const next = clamp(initialCursorMs ?? safeStart);
    cursorRef.current = next;
    setCursorMs(next);
    pendingSeekRef.current = next;
    if (hasMedia && el) {
      try {
        if (el.readyState >= 1) el.currentTime = next / 1000;
      } catch {
        /* metadata 未就绪，等 loadedmetadata 再定位 */
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, safeStart, safeEnd, hasMedia]);

  // 组件卸载时暂停媒体
  useEffect(() => {
    return () => {
      try {
        mediaRef.current?.pause();
      } catch {
        /* ignore */
      }
    };
  }, []);

  const seek = (ms: number) => {
    stopAt.current = null;
    const next = clamp(ms);
    cursorRef.current = next;
    setCursorMs(next);
    if (hasMedia && !mediaError) {
      const el = mediaRef.current;
      if (el) {
        if (el.readyState >= 1) {
          try {
            el.currentTime = next / 1000;
          } catch {
            pendingSeekRef.current = next;
          }
        } else {
          pendingSeekRef.current = next;
        }
      }
    }
  };

  const pause = () => {
    stopAt.current = null;
    try {
      mediaRef.current?.pause();
    } catch {
      /* ignore */
    }
    setPlaying(false);
  };

  const togglePlay = () => {
    if (playing) {
      pause();
      return;
    }
    if (stopAt.current === null && cursorRef.current >= safeEnd - 20) {
      seek(safeStart);
    }
    if (hasMedia) {
      if (mediaError) return;
      const el = mediaRef.current;
      if (!el) {
        setMediaError("素材尚未加载，暂时无法播放。");
        return;
      }
      try {
        const cur = el.currentTime * 1000;
        if (stopAt.current === null && (cur < safeStart || cur >= safeEnd - 30)) el.currentTime = safeStart / 1000;
        el.playbackRate = speed;
        const p = el.play();
        if (p && typeof p.then === "function") {
          p.then(() => setPlaying(true)).catch((err: unknown) => {
            const msg = err instanceof Error ? err.message : "播放被浏览器阻止";
            setMediaError(`无法播放素材：${msg}`);
          });
        } else {
          setPlaying(true);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : "未知错误";
        setMediaError(`无法播放素材：${msg}`);
      }
      return;
    }
    setPlaying(true);
  };

  const replay = (start: number, end: number) => {
    if (!hasMedia || mediaError || clamp(end) <= clamp(start)) return;
    seek(start);
    stopAt.current = clamp(end);
    if (!playing) togglePlay();
  };

  const cycleSpeed = () => {
    setSpeed((prev) => {
      const idx = PLAYBACK_SPEEDS.indexOf(prev);
      const next = PLAYBACK_SPEEDS[(idx + 1) % PLAYBACK_SPEEDS.length];
      const el = mediaRef.current;
      if (el) {
        try {
          el.playbackRate = next;
        } catch {
          /* ignore */
        }
      }
      return next;
    });
  };

  const handleMediaReady = () => {
    const el = mediaRef.current;
    if (!el) return;
    try {
      el.playbackRate = speed;
      const target = pendingSeekRef.current ?? cursorRef.current;
      el.currentTime = clamp(target) / 1000;
    } catch {
      /* ignore */
    }
  };

  // 播放循环
  useEffect(() => {
    if (!playing) return;
    let raf = 0;
    let last = performance.now();
    const tick = (now: number) => {
      const dt = Math.max(0, now - last);
      last = now;
      const el = mediaRef.current;
      if (hasMedia) {
        if (!el || mediaError) {
          setPlaying(false);
          return;
        }
        const cur = el.currentTime * 1000;
        const limit = stopAt.current ?? safeEnd;
        if (cur >= limit - 5 || el.ended) {
          stopAt.current = null;
          try {
            el.pause();
          } catch {
            /* ignore */
          }
          cursorRef.current = limit;
          setCursorMs(limit);
          setPlaying(false);
          return;
        }
        const next = Math.max(safeStart, Math.min(safeEnd, cur));
        cursorRef.current = next;
        setCursorMs(next);
      } else {
        const next = cursorRef.current + dt * speed;
        if (next >= safeEnd) {
          cursorRef.current = safeEnd;
          setCursorMs(safeEnd);
          setPlaying(false);
          return;
        }
        cursorRef.current = next;
        setCursorMs(next);
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, speed, hasMedia, mediaError, safeStart, safeEnd]);

  return {
    cursorMs,
    playing,
    speed,
    mediaError,
    setMediaError,
    mediaRef,
    seek,
    togglePlay,
    replay,
    cycleSpeed,
    handleMediaReady,
    pause,
  };
}
