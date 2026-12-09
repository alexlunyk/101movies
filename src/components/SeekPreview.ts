import type HlsType from "hls.js";
import type { Fragment } from "hls.js";
import { isDesktopPointerEnvironment } from "../utils";

export interface SeekPreviewState {
  available: boolean;
  loading: boolean;
  imageUrl: string | null;
}

export interface SeekPreviewOptions {
  mainVideo: HTMLVideoElement;
  getHls: () => HlsType | null;
  onStateChange: (state: SeekPreviewState) => void;
}

export interface SeekPreviewController {
  isAvailable: () => boolean;
  requestPreview: (timeSec: number) => void;
  cancel: () => void;
  reset: () => void;
  destroy: () => void;
}

const PREVIEW_MAX_WIDTH = 448;
const PREVIEW_MAX_HEIGHT = 252;
const PREVIEW_JPEG_QUALITY = 0.72;
const MAX_CACHE_ENTRIES = 80;
const HOVER_DEBOUNCE_MS = 200;
const ATTEMPT_TIMEOUT_MS = 6500;
const MAX_CONSECUTIVE_INITIAL_FAILURES = 3;
const SHORT_FRAG_THRESHOLD_SEC = 3;
const SHORT_FRAG_STEP_SEC = 8;

export function isDesktopSeekPreviewSupported(): boolean {
  return (
    isDesktopPointerEnvironment() &&
    typeof HTMLCanvasElement !== "undefined" &&
    typeof URL !== "undefined" &&
    typeof URL.createObjectURL === "function" &&
    typeof Blob !== "undefined"
  );
}

function isSafeDirectUrl(rawUrl: string | undefined | null): boolean {
  const url = String(rawUrl || "").trim();
  if (!url || url.indexOf("/api/vod/proxy") !== -1) {
    return false;
  }
  const isHttpsPage =
    typeof window !== "undefined" && window.location?.protocol === "https:";
  if (isHttpsPage) {
    return /^https:\/\//i.test(url);
  }
  return /^https?:\/\//i.test(url);
}

function isFragmentEligible(frag: Fragment | null | undefined): frag is Fragment {
  if (!frag || frag.gap) return false;
  if (!Number.isFinite(frag.duration) || frag.duration <= 0) return false;
  if (frag.byteRange && frag.byteRange.length > 0) return false;
  if (frag.initSegment?.byteRange && frag.initSegment.byteRange.length > 0) {
    return false;
  }
  if (!isSafeDirectUrl(frag.url)) return false;
  if (frag.initSegment?.url && !isSafeDirectUrl(frag.initSegment.url)) {
    return false;
  }
  const key = frag.decryptdata;
  if (key && key.method && key.method !== "NONE") {
    if (key.method !== "AES-128" || !isSafeDirectUrl(key.uri)) {
      return false;
    }
  }
  return true;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "0x";
  for (let i = 0; i < bytes.length; i++) {
    const hex = bytes[i].toString(16);
    out += hex.length < 2 ? `0${hex}` : hex;
  }
  return out;
}

function buildSingleSegmentManifest(frag: Fragment): string {
  const targetDur = Math.max(1, Math.ceil(frag.duration));
  const mediaSeq = typeof frag.sn === "number" ? frag.sn : 0;
  const lines = [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    `#EXT-X-TARGETDURATION:${targetDur}`,
    `#EXT-X-MEDIA-SEQUENCE:${mediaSeq}`,
    "#EXT-X-PLAYLIST-TYPE:VOD",
  ];

  const key = frag.decryptdata;
  if (key && key.method === "AES-128" && key.uri) {
    let keyTag = `#EXT-X-KEY:METHOD=AES-128,URI="${key.uri}"`;
    if (key.iv && key.iv.length > 0) {
      keyTag += `,IV=${bytesToHex(key.iv)}`;
    }
    lines.push(keyTag);
  }

  if (frag.initSegment?.url) {
    lines.push(`#EXT-X-MAP:URI="${frag.initSegment.url}"`);
  }

  lines.push(`#EXTINF:${frag.duration.toFixed(3)},`);
  lines.push(frag.url);
  lines.push("#EXT-X-ENDLIST");
  return lines.join("\n");
}

function binarySearchFragment(
  fragments: Fragment[],
  timeSec: number
): Fragment | null {
  if (fragments.length === 0) return null;
  const first = fragments[0];
  const last = fragments[fragments.length - 1];
  const minT = Number.isFinite(first.start) ? first.start : 0;
  const maxEnd = Number.isFinite(last.end)
    ? last.end
    : last.start + (last.duration || 0);
  const clamped = Math.max(
    minT,
    Math.min(Math.max(minT, maxEnd - 0.01), timeSec)
  );

  let lo = 0;
  let hi = fragments.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const frag = fragments[mid];
    const start = frag.start;
    const end = start + Math.max(0, frag.duration);
    if (clamped < start) {
      hi = mid - 1;
    } else if (clamped >= end && mid < fragments.length - 1) {
      lo = mid + 1;
    } else {
      return frag;
    }
  }
  return fragments[Math.max(0, Math.min(fragments.length - 1, lo))];
}

function getFragmentKey(frag: Fragment): string {
  return `${frag.url}|${frag.sn}`;
}

export function createSeekPreview(
  options: SeekPreviewOptions
): SeekPreviewController {
  const { mainVideo, getHls, onStateChange } = options;

  let destroyed = false;
  let tripped = false;
  let successCount = 0;
  let consecutiveFailures = 0;
  let lastImageUrl: string | null = null;
  let lastEmittedKey = "";

  let checkedFragmentsRef: Fragment[] | null = null;
  let checkedFragmentsEligible = false;

  let previewVideo: HTMLVideoElement | null = null;
  let previewHls: HlsType | null = null;
  let captureCanvas: HTMLCanvasElement | null = null;
  let captureCtx: CanvasRenderingContext2D | null = null;

  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let attemptTimer: ReturnType<typeof setTimeout> | null = null;
  let activeAttemptAbort: (() => void) | null = null;
  let activeBlobUrl: string | null = null;
  let pendingKey = "";
  let inFlightKey = "";
  let requestSeq = 0;

  const cache = new Map<string, string>();

  const emitState = (state: SeekPreviewState) => {
    if (destroyed) return;
    const key = `${state.available ? 1 : 0}|${state.loading ? 1 : 0}|${
      state.imageUrl || ""
    }`;
    if (key === lastEmittedKey) return;
    lastEmittedKey = key;
    onStateChange(state);
  };

  const revokeActiveBlob = () => {
    if (activeBlobUrl) {
      try {
        URL.revokeObjectURL(activeBlobUrl);
      } catch {}
      activeBlobUrl = null;
    }
  };

  const clearTimers = () => {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (attemptTimer !== null) {
      clearTimeout(attemptTimer);
      attemptTimer = null;
    }
  };

  const getActiveFragments = (): Fragment[] | null => {
    const hls = getHls();
    const levels = hls?.levels;
    if (!hls || !Array.isArray(levels) || levels.length === 0) {
      return null;
    }
    const preferredIdx =
      hls.currentLevel >= 0 ? hls.currentLevel : hls.loadLevel;
    const preferred =
      preferredIdx >= 0 ? levels[preferredIdx]?.details?.fragments : null;
    if (Array.isArray(preferred) && preferred.length > 0) {
      return preferred;
    }
    for (let i = 0; i < levels.length; i++) {
      const frags = levels[i]?.details?.fragments;
      if (Array.isArray(frags) && frags.length > 0) {
        return frags;
      }
    }
    return null;
  };

  const isAvailable = (): boolean => {
    if (destroyed || tripped || !window.Hls) return false;
    const HlsCtor = window.Hls;
    if (!HlsCtor || typeof HlsCtor.isSupported !== "function" || !HlsCtor.isSupported()) {
      return false;
    }
    const frags = getActiveFragments();
    if (!frags || frags.length === 0) return false;
    if (frags !== checkedFragmentsRef) {
      checkedFragmentsRef = frags;
      // Verify multiple sample points so streams with proxy/unsupported keys fall back cleanly.
      const midIdx = frags.length >> 1;
      const sampleEnd = frags[frags.length - 1];
      checkedFragmentsEligible =
        isFragmentEligible(frags[0]) &&
        isFragmentEligible(frags[midIdx]) &&
        isFragmentEligible(sampleEnd);
    }
    return checkedFragmentsEligible;
  };

  const findFragmentAtTime = (timeSec: number): Fragment | null => {
    const frags = getActiveFragments();
    if (!frags || frags.length === 0) return null;
    let frag = binarySearchFragment(frags, timeSec);
    if (!frag) return null;
    if (frag.duration < SHORT_FRAG_THRESHOLD_SEC) {
      const snapped =
        Math.floor(Math.max(0, timeSec) / SHORT_FRAG_STEP_SEC) *
        SHORT_FRAG_STEP_SEC;
      frag = binarySearchFragment(frags, snapped) || frag;
    }
    return isFragmentEligible(frag) ? frag : null;
  };

  const teardownDecoder = () => {
    activeAttemptAbort?.();
    activeAttemptAbort = null;
    inFlightKey = "";
    pendingKey = "";
    clearTimers();
    revokeActiveBlob();

    if (previewHls) {
      try {
        previewHls.stopLoad();
      } catch {}
      try {
        previewHls.detachMedia();
      } catch {}
      try {
        previewHls.destroy();
      } catch {}
      previewHls = null;
    }

    if (previewVideo) {
      try {
        previewVideo.removeAttribute("src");
        previewVideo.load();
      } catch {}
      previewVideo.remove();
      previewVideo = null;
    }

    captureCtx = null;
    captureCanvas = null;
  };

  const abortInFlight = () => {
    requestSeq += 1;
    clearTimers();
    activeAttemptAbort?.();
    activeAttemptAbort = null;
    inFlightKey = "";
    pendingKey = "";
    if (previewHls) {
      try {
        previewHls.stopLoad();
      } catch {}
      try {
        previewHls.detachMedia();
      } catch {}
    }
    revokeActiveBlob();
  };

  const ensureDecoder = (): boolean => {
    if (destroyed || tripped) return false;
    if (previewHls && previewVideo && captureCanvas && captureCtx) {
      return true;
    }
    const HlsCtor = window.Hls;
    if (!HlsCtor || !HlsCtor.isSupported()) return false;

    const vid = document.createElement("video");
    vid.muted = true;
    vid.defaultMuted = true;
    vid.autoplay = false;
    vid.controls = false;
    vid.playsInline = true;
    vid.preload = "auto";
    vid.setAttribute("playsinline", "");
    vid.setAttribute("webkit-playsinline", "");
    vid.setAttribute("aria-hidden", "true");
    vid.tabIndex = -1;
    // Keep inside the viewport with minimal footprint so Chromium does not throttle frame decoding.
    vid.style.position = "fixed";
    vid.style.bottom = "0";
    vid.style.left = "0";
    vid.style.width = "2px";
    vid.style.height = "2px";
    vid.style.opacity = "0.001";
    vid.style.pointerEvents = "none";
    vid.style.zIndex = "-1";
    document.body.appendChild(vid);

    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d", { alpha: false });
    if (!ctx) {
      vid.remove();
      return false;
    }

    const noRetry = {
      maxNumRetry: 0,
      retryDelayMs: 0,
      maxRetryDelayMs: 0,
    };
    const instance = new HlsCtor({
      enableWorker: false,
      lowLatencyMode: false,
      maxBufferLength: 2,
      maxMaxBufferLength: 4,
      backBufferLength: 0,
      startFragPrefetch: false,
      testBandwidth: false,
      manifestLoadPolicy: {
        default: {
          maxTimeToFirstByteMs: 3500,
          maxLoadTimeMs: 4500,
          timeoutRetry: noRetry,
          errorRetry: noRetry,
        },
      },
      fragLoadPolicy: {
        default: {
          maxTimeToFirstByteMs: 4000,
          maxLoadTimeMs: 5500,
          timeoutRetry: noRetry,
          errorRetry: noRetry,
        },
      },
      keyLoadPolicy: {
        default: {
          maxTimeToFirstByteMs: 3500,
          maxLoadTimeMs: 4500,
          timeoutRetry: noRetry,
          errorRetry: noRetry,
        },
      },
    });

    previewVideo = vid;
    previewHls = instance;
    captureCanvas = canvas;
    captureCtx = ctx;
    return true;
  };

  const setCacheEntry = (key: string, dataUrl: string) => {
    if (cache.has(key)) {
      cache.delete(key);
    } else if (cache.size >= MAX_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) {
        cache.delete(oldest);
      }
    }
    cache.set(key, dataUrl);
  };

  const handleFailure = (seq: number) => {
    if (destroyed || seq !== requestSeq) return;
    abortInFlight();
    consecutiveFailures += 1;
    if (
      successCount === 0 &&
      consecutiveFailures >= MAX_CONSECUTIVE_INITIAL_FAILURES
    ) {
      tripped = true;
      teardownDecoder();
      emitState({ available: false, loading: false, imageUrl: null });
      return;
    }
    emitState({
      available: isAvailable(),
      loading: false,
      imageUrl: lastImageUrl,
    });
  };

  const loadFragment = (frag: Fragment, key: string) => {
    if (destroyed || tripped || !isAvailable()) return;
    if (mainVideo.readyState < 3) {
      emitState({
        available: true,
        loading: false,
        imageUrl: lastImageUrl,
      });
      return;
    }
    if (!ensureDecoder() || !previewHls || !previewVideo || !captureCanvas || !captureCtx) {
      return;
    }

    abortInFlight();
    const seq = ++requestSeq;
    inFlightKey = key;
    pendingKey = key;

    const HlsCtor = window.Hls!;
    const vid = previewVideo;
    const hlsInstance = previewHls;
    const canvas = captureCanvas;
    const ctx = captureCtx;

    let finished = false;
    let seekTimer: ReturnType<typeof setTimeout> | null = null;
    let frameTimer: ReturnType<typeof setTimeout> | null = null;
    let rvfcHandle: number | null = null;
    let rafHandle: number | null = null;

    const clearFrameWaits = () => {
      if (seekTimer !== null) {
        clearTimeout(seekTimer);
        seekTimer = null;
      }
      if (frameTimer !== null) {
        clearTimeout(frameTimer);
        frameTimer = null;
      }
      if (
        rvfcHandle !== null &&
        typeof (vid as any).cancelVideoFrameCallback === "function"
      ) {
        try {
          (vid as any).cancelVideoFrameCallback(rvfcHandle);
        } catch {}
        rvfcHandle = null;
      }
      if (rafHandle !== null) {
        cancelAnimationFrame(rafHandle);
        rafHandle = null;
      }
    };

    const cleanupAttempt = () => {
      if (finished) return;
      finished = true;
      clearFrameWaits();
      if (attemptTimer !== null) {
        clearTimeout(attemptTimer);
        attemptTimer = null;
      }
      vid.removeEventListener("loadeddata", onLoadedData);
      vid.removeEventListener("seeked", onSeeked);
      vid.removeEventListener("error", onMediaError);
      hlsInstance.off(HlsCtor.Events.ERROR, onHlsError);
      if (activeAttemptAbort === cleanupAttempt) {
        activeAttemptAbort = null;
      }
    };

    const captureFrame = () => {
      if (finished || destroyed || seq !== requestSeq) {
        cleanupAttempt();
        return;
      }
      const vw = vid.videoWidth;
      const vh = vid.videoHeight;
      if (vw <= 0 || vh <= 0) {
        cleanupAttempt();
        handleFailure(seq);
        return;
      }
      const scale = Math.min(
        PREVIEW_MAX_WIDTH / vw,
        PREVIEW_MAX_HEIGHT / vh,
        1
      );
      const targetW = Math.max(2, Math.round(vw * scale));
      const targetH = Math.max(2, Math.round(vh * scale));
      if (canvas.width !== targetW) canvas.width = targetW;
      if (canvas.height !== targetH) canvas.height = targetH;

      let dataUrl = "";
      try {
        ctx.drawImage(vid, 0, 0, targetW, targetH);
        dataUrl = canvas.toDataURL("image/jpeg", PREVIEW_JPEG_QUALITY);
      } catch {
        dataUrl = "";
      }

      cleanupAttempt();
      if (!dataUrl) {
        handleFailure(seq);
        return;
      }

      inFlightKey = "";
      pendingKey = "";
      try {
        hlsInstance.stopLoad();
        hlsInstance.detachMedia();
      } catch {}
      revokeActiveBlob();

      consecutiveFailures = 0;
      successCount += 1;
      lastImageUrl = dataUrl;
      setCacheEntry(key, dataUrl);
      emitState({
        available: true,
        loading: false,
        imageUrl: dataUrl,
      });
    };

    const waitForDecodedFrame = () => {
      if (finished || destroyed || seq !== requestSeq) return;
      let captured = false;
      const done = () => {
        if (captured) return;
        captured = true;
        captureFrame();
      };
      frameTimer = setTimeout(done, 120);
      if (typeof (vid as any).requestVideoFrameCallback === "function") {
        rvfcHandle = (vid as any).requestVideoFrameCallback(() => {
          rvfcHandle = null;
          done();
        });
      } else {
        rafHandle = requestAnimationFrame(() => {
          rafHandle = requestAnimationFrame(() => {
            rafHandle = null;
            done();
          });
        });
      }
    };

    const onSeeked = () => {
      if (finished || destroyed || seq !== requestSeq) return;
      vid.removeEventListener("seeked", onSeeked);
      if (seekTimer !== null) {
        clearTimeout(seekTimer);
        seekTimer = null;
      }
      waitForDecodedFrame();
    };

    const onLoadedData = () => {
      if (finished || destroyed || seq !== requestSeq) return;
      if (vid.videoWidth <= 0 || vid.videoHeight <= 0) {
        cleanupAttempt();
        handleFailure(seq);
        return;
      }
      vid.removeEventListener("loadeddata", onLoadedData);

      let start = 0;
      let end = 0;
      if (vid.seekable && vid.seekable.length > 0) {
        start = vid.seekable.start(0);
        end = vid.seekable.end(0);
      } else if (vid.buffered && vid.buffered.length > 0) {
        start = vid.buffered.start(0);
        end = vid.buffered.end(0);
      }
      const target =
        end > start + 0.12
          ? start + 0.08
          : start + Math.min(0.01, Math.max(0, (end - start) * 0.2));

      if (Math.abs(vid.currentTime - target) > 0.005) {
        vid.addEventListener("seeked", onSeeked, { once: true });
        seekTimer = setTimeout(onSeeked, 250);
        try {
          vid.currentTime = target;
          return;
        } catch {
          vid.removeEventListener("seeked", onSeeked);
          if (seekTimer !== null) {
            clearTimeout(seekTimer);
            seekTimer = null;
          }
        }
      }
      waitForDecodedFrame();
    };

    const onMediaError = () => {
      cleanupAttempt();
      handleFailure(seq);
    };

    const onHlsError = (_event: unknown, data: { fatal?: boolean }) => {
      if (!data?.fatal) return;
      cleanupAttempt();
      handleFailure(seq);
    };

    activeAttemptAbort = cleanupAttempt;
    vid.addEventListener("loadeddata", onLoadedData);
    vid.addEventListener("error", onMediaError);
    hlsInstance.on(HlsCtor.Events.ERROR, onHlsError);

    attemptTimer = setTimeout(() => {
      cleanupAttempt();
      handleFailure(seq);
    }, ATTEMPT_TIMEOUT_MS);

    const manifest = buildSingleSegmentManifest(frag);
    const blob = new Blob([manifest], {
      type: "application/vnd.apple.mpegurl",
    });
    activeBlobUrl = URL.createObjectURL(blob);

    try {
      hlsInstance.attachMedia(vid);
      hlsInstance.loadSource(activeBlobUrl);
    } catch {
      cleanupAttempt();
      handleFailure(seq);
    }
  };

  return {
    isAvailable,
    requestPreview(timeSec: number) {
      if (destroyed || tripped || !isAvailable()) return;
      const frag = findFragmentAtTime(timeSec);
      if (!frag) return;
      const key = getFragmentKey(frag);

      const cached = cache.get(key);
      if (cached) {
        // Refresh LRU position and render immediately without hitting network.
        setCacheEntry(key, cached);
        abortInFlight();
        lastImageUrl = cached;
        emitState({ available: true, loading: false, imageUrl: cached });
        return;
      }

      if (key === pendingKey || key === inFlightKey) {
        return;
      }

      if (mainVideo.readyState < 3) {
        if (debounceTimer !== null) {
          clearTimeout(debounceTimer);
          debounceTimer = null;
        }
        pendingKey = "";
        emitState({
          available: true,
          loading: false,
          imageUrl: lastImageUrl,
        });
        return;
      }

      abortInFlight();
      pendingKey = key;
      emitState({
        available: true,
        loading: true,
        imageUrl: lastImageUrl,
      });

      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        if (destroyed || tripped || pendingKey !== key) return;
        loadFragment(frag, key);
      }, HOVER_DEBOUNCE_MS);
    },
    cancel() {
      if (destroyed) return;
      abortInFlight();
      if (isAvailable()) {
        emitState({
          available: true,
          loading: false,
          imageUrl: lastImageUrl,
        });
      }
    },
    reset() {
      if (destroyed) return;
      abortInFlight();
      teardownDecoder();
      cache.clear();
      tripped = false;
      successCount = 0;
      consecutiveFailures = 0;
      lastImageUrl = null;
      lastEmittedKey = "";
      checkedFragmentsRef = null;
      checkedFragmentsEligible = false;
      emitState({ available: false, loading: false, imageUrl: null });
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      abortInFlight();
      teardownDecoder();
      cache.clear();
      checkedFragmentsRef = null;
    },
  };
}
