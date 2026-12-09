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
  onMainFragLoaded: (frag: Fragment, payload: ArrayBuffer) => void;
  cancel: () => void;
  reset: () => void;
  destroy: () => void;
}

interface RamFragEntry {
  url: string;
  key: string;
  end: number;
  bytes: Uint8Array;
}

interface PreviewFragLoaderHooks {
  getRamBytes: (url: string) => Uint8Array | null;
  canTruncate: (url: string) => boolean;
  markTruncated: () => void;
}

const PREVIEW_MAX_WIDTH = 448;
const PREVIEW_MAX_HEIGHT = 252;
const PREVIEW_JPEG_QUALITY = 0.72;
const MAX_CACHE_ENTRIES = 80;
const RAM_HOVER_DEBOUNCE_MS = 40;
const NET_HOVER_DEBOUNCE_MS = 100;
const ATTEMPT_TIMEOUT_MS = 6500;
const MAX_CONSECUTIVE_INITIAL_FAILURES = 3;
const SHORT_FRAG_THRESHOLD_SEC = 3;
const SHORT_FRAG_STEP_SEC = 8;

const MAX_RAM_ENTRIES = 12;
const MAX_RAM_TOTAL_BYTES = 25 * 1024 * 1024;
const MAX_SINGLE_RAM_BYTES = 8 * 1024 * 1024;
const TS_PACKET_SIZE = 188;
const TS_SYNC_BYTE = 0x47;
const EARLY_ABORT_MIN_BYTES = 400_000;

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

function buildSingleSegmentManifest(
  frag: Fragment,
  resolvedKeyUri?: string | null
): string {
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
  const keyUri = resolvedKeyUri || key?.uri;
  if (key && key.method === "AES-128" && keyUri) {
    let keyTag = `#EXT-X-KEY:METHOD=AES-128,URI="${keyUri}"`;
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

function captureVideoFrame(
  vid: HTMLVideoElement,
  canvas: HTMLCanvasElement,
  ctx: CanvasRenderingContext2D
): { dataUrl: string; tainted: boolean } {
  const vw = vid.videoWidth;
  const vh = vid.videoHeight;
  if (vw <= 0 || vh <= 0) {
    return { dataUrl: "", tainted: false };
  }
  const scale = Math.min(PREVIEW_MAX_WIDTH / vw, PREVIEW_MAX_HEIGHT / vh, 1);
  const targetW = Math.max(2, Math.round(vw * scale));
  const targetH = Math.max(2, Math.round(vh * scale));
  if (canvas.width !== targetW) canvas.width = targetW;
  if (canvas.height !== targetH) canvas.height = targetH;

  try {
    ctx.drawImage(vid, 0, 0, targetW, targetH);
    return {
      dataUrl: canvas.toDataURL("image/jpeg", PREVIEW_JPEG_QUALITY),
      tainted: false,
    };
  } catch (err: any) {
    const msg = `${err?.name || ""} ${err?.message || ""}`;
    return {
      dataUrl: "",
      tainted: /SecurityError|tainted|cross-origin/i.test(msg),
    };
  }
}

function buildLoaderStats(byteLength: number, t0: number, tEnd: number) {
  return {
    aborted: false,
    loaded: byteLength,
    total: byteLength,
    chunkCount: 1,
    retry: 0,
    bwEstimate: 0,
    loading: { start: t0, first: t0, end: tEnd },
    parsing: { start: 0, end: 0 },
    buffering: { start: 0, first: 0, end: 0 },
  };
}

function mergeChunks(
  chunks: Uint8Array[],
  targetLength: number
): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(targetLength));
  let offset = 0;
  for (let i = 0; i < chunks.length && offset < targetLength; i++) {
    const chunk = chunks[i];
    const remaining = targetLength - offset;
    if (chunk.byteLength <= remaining) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    } else {
      out.set(chunk.subarray(0, remaining), offset);
      offset += remaining;
    }
  }
  return out;
}

function checkTsSyncPrefix(chunks: Uint8Array[]): boolean {
  let needed = TS_PACKET_SIZE + 1;
  let b0 = -1;
  let b188 = -1;
  let offset = 0;
  for (let i = 0; i < chunks.length && offset < needed; i++) {
    const c = chunks[i];
    if (offset === 0 && c.byteLength > 0) {
      b0 = c[0];
    }
    if (offset <= TS_PACKET_SIZE && offset + c.byteLength > TS_PACKET_SIZE) {
      b188 = c[TS_PACKET_SIZE - offset];
      break;
    }
    offset += c.byteLength;
  }
  return b0 === TS_SYNC_BYTE && b188 === TS_SYNC_BYTE;
}

/**
 * ES5-safe fLoader wrapper (no `class extends`) serving buffered RAM payloads
 * immediately and streaming-aborting unencrypted plain .ts fetches around ~400 KB.
 */
function createPreviewFragLoader(
  HlsCtor: typeof HlsType,
  hooks: PreviewFragLoaderHooks
): any {
  const BaseLoader =
    (HlsCtor as any)?.DefaultConfig?.fLoader ||
    (HlsCtor as any)?.DefaultConfig?.loader;
  if (typeof BaseLoader !== "function") {
    return undefined;
  }

  function PreviewFragLoader(this: any, config: any) {
    this._inner = new BaseLoader(config);
    this._aborted = false;
    this._earlyTruncated = false;
    this._fetchCtrl = null;
    this._localContext = null;
    this._localStats = null;
  }

  Object.defineProperty(PreviewFragLoader.prototype, "context", {
    get: function (this: any) {
      return this._localContext || (this._inner ? this._inner.context : null);
    },
    set: function (this: any, val: any) {
      this._localContext = val;
      if (this._inner) {
        this._inner.context = val;
      }
    },
  });

  Object.defineProperty(PreviewFragLoader.prototype, "stats", {
    get: function (this: any) {
      return this._localStats || (this._inner ? this._inner.stats : null);
    },
    set: function (this: any, val: any) {
      this._localStats = val;
      if (this._inner) {
        this._inner.stats = val;
      }
    },
  });

  PreviewFragLoader.prototype.load = function (
    this: any,
    context: any,
    config: any,
    callbacks: any
  ) {
    this._aborted = false;
    this._earlyTruncated = false;
    this._fetchCtrl = null;

    const url = context && context.url ? String(context.url) : "";
    const ramBytes = url ? hooks.getRamBytes(url) : null;
    if (ramBytes && callbacks && typeof callbacks.onSuccess === "function") {
      const t0 =
        typeof performance !== "undefined" ? performance.now() : Date.now();
      const stats = buildLoaderStats(ramBytes.byteLength, t0, t0);
      this._localContext = context;
      this._localStats = stats;

      const copy = new Uint8Array(new ArrayBuffer(ramBytes.byteLength));
      copy.set(ramBytes);

      Promise.resolve().then(() => {
        if (this._aborted) {
          callbacks.onAbort?.(stats, context, null);
          return;
        }
        callbacks.onSuccess(
          { url, data: copy.buffer },
          stats,
          context,
          null
        );
      });
      return;
    }

    const canStreamAbort =
      Boolean(url) &&
      hooks.canTruncate(url) &&
      context &&
      !context.rangeStart &&
      !context.rangeEnd &&
      typeof fetch === "function" &&
      typeof AbortController === "function" &&
      callbacks &&
      typeof callbacks.onSuccess === "function";

    if (canStreamAbort) {
      const ctrl = new AbortController();
      this._fetchCtrl = ctrl;
      const t0 =
        typeof performance !== "undefined" ? performance.now() : Date.now();
      const stats = buildLoaderStats(0, t0, t0);
      this._localContext = context;
      this._localStats = stats;

      const runStream = async () => {
        let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
        try {
          const res = await fetch(url, { signal: ctrl.signal });
          if (this._aborted) {
            callbacks.onAbort?.(stats, context, res);
            return;
          }
          if (!res.ok) {
            callbacks.onError?.(
              { code: res.status, text: res.statusText || "HTTP error" },
              context,
              res,
              stats
            );
            return;
          }

          if (!res.body || typeof res.body.getReader !== "function") {
            const fullBuf = await res.arrayBuffer();
            if (this._aborted) {
              callbacks.onAbort?.(stats, context, res);
              return;
            }
            const tEnd =
              typeof performance !== "undefined"
                ? performance.now()
                : Date.now();
            stats.loaded = fullBuf.byteLength;
            stats.total = fullBuf.byteLength;
            stats.loading.end = tEnd;
            callbacks.onSuccess(
              { url: res.url || url, data: fullBuf },
              stats,
              context,
              res
            );
            return;
          }

          reader = res.body.getReader();
          const chunks: Uint8Array[] = [];
          let totalLen = 0;
          let tsChecked = false;
          let isRawTs = false;

          while (true) {
            const step = await reader.read();
            if (this._aborted) {
              reader.cancel().catch(() => {});
              callbacks.onAbort?.(stats, context, res);
              return;
            }
            if (step.value && step.value.byteLength > 0) {
              chunks.push(step.value);
              totalLen += step.value.byteLength;

              if (!tsChecked && totalLen >= TS_PACKET_SIZE + 1) {
                tsChecked = true;
                isRawTs = checkTsSyncPrefix(chunks);
              }
              if (tsChecked && isRawTs && totalLen >= EARLY_ABORT_MIN_BYTES) {
                const alignedLen =
                  Math.floor(totalLen / TS_PACKET_SIZE) * TS_PACKET_SIZE;
                if (alignedLen >= TS_PACKET_SIZE) {
                  this._earlyTruncated = true;
                  reader.cancel().catch(() => {});
                  try {
                    ctrl.abort();
                  } catch {}
                  const out = mergeChunks(chunks, alignedLen);
                  const tEnd =
                    typeof performance !== "undefined"
                      ? performance.now()
                      : Date.now();
                  stats.loaded = out.byteLength;
                  stats.total = out.byteLength;
                  stats.loading.end = tEnd;
                  hooks.markTruncated();
                  callbacks.onSuccess(
                    { url: res.url || url, data: out.buffer },
                    stats,
                    context,
                    res
                  );
                  return;
                }
              }
            }
            if (step.done) break;
          }

          const full = mergeChunks(chunks, totalLen);
          const tEnd =
            typeof performance !== "undefined" ? performance.now() : Date.now();
          stats.loaded = full.byteLength;
          stats.total = full.byteLength;
          stats.loading.end = tEnd;
          callbacks.onSuccess(
            { url: res.url || url, data: full.buffer },
            stats,
            context,
            res
          );
        } catch (err: any) {
          if (this._earlyTruncated) return;
          if (this._aborted || err?.name === "AbortError") {
            callbacks.onAbort?.(stats, context, null);
            return;
          }
          callbacks.onError?.(
            { code: 0, text: err?.message || "Preview fetch failed" },
            context,
            null,
            stats
          );
        } finally {
          if (this._fetchCtrl === ctrl) {
            this._fetchCtrl = null;
          }
        }
      };

      void runStream();
      return;
    }

    this._localContext = null;
    this._localStats = null;
    return this._inner.load(context, config, callbacks);
  };

  PreviewFragLoader.prototype.abort = function (this: any) {
    this._aborted = true;
    if (this._localStats) {
      this._localStats.aborted = true;
    }
    if (this._fetchCtrl) {
      try {
        this._fetchCtrl.abort();
      } catch {}
      this._fetchCtrl = null;
    }
    if (this._inner && typeof this._inner.abort === "function") {
      this._inner.abort();
    }
  };

  PreviewFragLoader.prototype.destroy = function (this: any) {
    this.abort();
    if (this._inner && typeof this._inner.destroy === "function") {
      this._inner.destroy();
    }
  };

  PreviewFragLoader.prototype.getCacheAge = function (this: any) {
    if (
      !this._localContext &&
      this._inner &&
      typeof this._inner.getCacheAge === "function"
    ) {
      return this._inner.getCacheAge();
    }
    return null;
  };

  PreviewFragLoader.prototype.getResponseHeader = function (
    this: any,
    name: string
  ) {
    if (
      !this._localContext &&
      this._inner &&
      typeof this._inner.getResponseHeader === "function"
    ) {
      return this._inner.getResponseHeader(name);
    }
    return null;
  };

  return PreviewFragLoader;
}

export function createSeekPreview(
  options: SeekPreviewOptions
): SeekPreviewController {
  const { mainVideo, getHls, onStateChange } = options;

  let destroyed = false;
  let tripped = false;
  let harvestDisabled = false;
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

  let harvestCanvas: HTMLCanvasElement | null = null;
  let harvestCtx: CanvasRenderingContext2D | null = null;
  let probeCanvas: HTMLCanvasElement | null = null;
  let probeCtx: CanvasRenderingContext2D | null = null;

  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let attemptTimer: ReturnType<typeof setTimeout> | null = null;
  let activeAttemptAbort: (() => void) | null = null;
  let activeBlobUrl: string | null = null;
  let pendingKey = "";
  let inFlightKey = "";
  let requestSeq = 0;

  let attemptTruncatableUrl = "";
  let attemptUsedTruncated = false;

  const cache = new Map<string, string>();
  const ramCache = new Map<string, RamFragEntry>();
  let ramTotalBytes = 0;
  const keyBlobMap = new Map<string, string>();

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

  const clearKeyBlobs = () => {
    keyBlobMap.forEach((blobUrl) => {
      try {
        URL.revokeObjectURL(blobUrl);
      } catch {}
    });
    keyBlobMap.clear();
  };

  const cacheKeyBytes = (
    uri: string | undefined | null,
    keyBytes: Uint8Array | null | undefined
  ): string | null => {
    const cleanUri = String(uri || "").trim();
    if (!cleanUri || !keyBytes || keyBytes.byteLength !== 16) {
      return keyBlobMap.get(cleanUri) || null;
    }
    const existing = keyBlobMap.get(cleanUri);
    if (existing) return existing;
    try {
      const copy = new Uint8Array(new ArrayBuffer(16));
      copy.set(keyBytes);
      const blobUrl = URL.createObjectURL(
        new Blob([copy], { type: "application/octet-stream" })
      );
      keyBlobMap.set(cleanUri, blobUrl);
      return blobUrl;
    } catch {
      return null;
    }
  };

  const removeRamEntry = (url: string) => {
    const entry = ramCache.get(url);
    if (!entry) return;
    ramCache.delete(url);
    ramTotalBytes = Math.max(0, ramTotalBytes - entry.bytes.byteLength);
  };

  const trimRamCache = () => {
    const curTime = Number.isFinite(mainVideo.currentTime)
      ? mainVideo.currentTime
      : 0;
    ramCache.forEach((entry, url) => {
      if (cache.has(entry.key) || (curTime > 0 && entry.end < curTime - 2)) {
        removeRamEntry(url);
      }
    });
    while (
      (ramCache.size > MAX_RAM_ENTRIES || ramTotalBytes > MAX_RAM_TOTAL_BYTES) &&
      ramCache.size > 0
    ) {
      const oldestUrl = ramCache.keys().next().value;
      if (oldestUrl === undefined) break;
      removeRamEntry(oldestUrl);
    }
  };

  const clearRamCache = () => {
    ramCache.clear();
    ramTotalBytes = 0;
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
    // Free any buffered TS payload matching this cached thumbnail immediately.
    ramCache.forEach((entry, url) => {
      if (entry.key === key) {
        removeRamEntry(url);
      }
    });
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
    if (
      !HlsCtor ||
      typeof HlsCtor.isSupported !== "function" ||
      !HlsCtor.isSupported()
    ) {
      return false;
    }
    const frags = getActiveFragments();
    if (!frags || frags.length === 0) return false;
    if (frags !== checkedFragmentsRef) {
      checkedFragmentsRef = frags;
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

  const resolveKeyBlobUri = (frag: Fragment): string | null => {
    const key = frag.decryptdata;
    if (!key || key.method !== "AES-128" || !key.uri) return null;
    const cached = keyBlobMap.get(key.uri);
    if (cached) return cached;
    if (key.key && key.key.byteLength === 16) {
      return cacheKeyBytes(key.uri, key.key);
    }
    const frags = getActiveFragments();
    if (frags) {
      for (let i = 0; i < frags.length; i++) {
        const d = frags[i]?.decryptdata;
        if (d && d.uri === key.uri && d.key && d.key.byteLength === 16) {
          return cacheKeyBytes(key.uri, d.key);
        }
      }
    }
    return null;
  };

  const isFrameNonBlack = (vid: HTMLVideoElement): boolean => {
    try {
      if (!probeCanvas || !probeCtx) {
        probeCanvas = document.createElement("canvas");
        probeCanvas.width = 4;
        probeCanvas.height = 4;
        probeCtx = probeCanvas.getContext("2d", { willReadFrequently: true });
      }
      if (!probeCtx) return false;
      probeCtx.drawImage(vid, 0, 0, 4, 4);
      const data = probeCtx.getImageData(0, 0, 4, 4).data;
      for (let i = 0; i < data.length; i += 4) {
        if (data[i] > 12 || data[i + 1] > 12 || data[i + 2] > 12) {
          return true;
        }
      }
    } catch {}
    return false;
  };

  const onMainTimeUpdate = () => {
    if (destroyed || tripped || !isAvailable()) return;
    const frags = getActiveFragments();
    if (!frags || frags.length === 0) return;
    const frag = binarySearchFragment(frags, mainVideo.currentTime || 0);
    if (!frag) return;
    const key = getFragmentKey(frag);

    if (
      !harvestDisabled &&
      !mainVideo.paused &&
      mainVideo.readyState >= 2 &&
      mainVideo.videoWidth > 0 &&
      mainVideo.videoHeight > 0 &&
      !cache.has(key)
    ) {
      if (!harvestCanvas || !harvestCtx) {
        harvestCanvas = document.createElement("canvas");
        harvestCtx = harvestCanvas.getContext("2d", { alpha: false });
      }
      if (harvestCanvas && harvestCtx) {
        const res = captureVideoFrame(mainVideo, harvestCanvas, harvestCtx);
        if (res.tainted) {
          harvestDisabled = true;
        } else if (res.dataUrl) {
          setCacheEntry(key, res.dataUrl);
          lastImageUrl = lastImageUrl || res.dataUrl;
        }
      }
    }

    trimRamCache();
  };

  mainVideo.addEventListener("timeupdate", onMainTimeUpdate);

  const teardownDecoder = () => {
    activeAttemptAbort?.();
    activeAttemptAbort = null;
    inFlightKey = "";
    pendingKey = "";
    attemptTruncatableUrl = "";
    attemptUsedTruncated = false;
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
    attemptTruncatableUrl = "";
    attemptUsedTruncated = false;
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

    const fLoader = createPreviewFragLoader(HlsCtor, {
      getRamBytes: (url) => ramCache.get(url)?.bytes || null,
      canTruncate: (url) =>
        Boolean(attemptTruncatableUrl) && url === attemptTruncatableUrl,
      markTruncated: () => {
        attemptUsedTruncated = true;
      },
    });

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
      ...(fLoader ? { fLoader } : {}),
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

    instance.on(HlsCtor.Events.KEY_LOADED, (_event, data) => {
      const decrypt = data?.frag?.decryptdata;
      if (decrypt?.uri && decrypt?.key) {
        cacheKeyBytes(decrypt.uri, decrypt.key);
      }
    });

    previewVideo = vid;
    previewHls = instance;
    captureCanvas = canvas;
    captureCtx = ctx;
    return true;
  };

  const canAttemptTruncate = (frag: Fragment, forceFull: boolean): boolean => {
    if (forceFull || ramCache.has(frag.url)) return false;
    if (frag.initSegment?.url) return false;
    if (frag.decryptdata?.method && frag.decryptdata.method !== "NONE") {
      return false;
    }
    return !/\.(?:m4s|mp4)(?:$|[?#])/i.test(frag.url);
  };

  const loadFragment = (
    frag: Fragment,
    key: string,
    forceFull = false
  ) => {
    if (destroyed || tripped || !isAvailable()) return;
    if (!ramCache.has(frag.url) && mainVideo.readyState < 3) {
      emitState({
        available: true,
        loading: false,
        imageUrl: lastImageUrl,
      });
      return;
    }
    if (
      !ensureDecoder() ||
      !previewHls ||
      !previewVideo ||
      !captureCanvas ||
      !captureCtx
    ) {
      return;
    }

    abortInFlight();
    const seq = ++requestSeq;
    inFlightKey = key;
    pendingKey = key;
    attemptTruncatableUrl = canAttemptTruncate(frag, forceFull) ? frag.url : "";
    attemptUsedTruncated = false;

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

    const failAttempt = () => {
      if (destroyed || seq !== requestSeq) return;
      const shouldRetryFull = attemptUsedTruncated && !forceFull;
      abortInFlight();
      if (shouldRetryFull) {
        pendingKey = key;
        loadFragment(frag, key, true);
        return;
      }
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

    const captureFrame = () => {
      if (finished || destroyed || seq !== requestSeq) {
        cleanupAttempt();
        return;
      }
      const res = captureVideoFrame(vid, canvas, ctx);
      cleanupAttempt();
      if (!res.dataUrl) {
        failAttempt();
        return;
      }

      inFlightKey = "";
      pendingKey = "";
      attemptTruncatableUrl = "";
      attemptUsedTruncated = false;
      try {
        hlsInstance.stopLoad();
        hlsInstance.detachMedia();
      } catch {}
      revokeActiveBlob();

      consecutiveFailures = 0;
      successCount += 1;
      lastImageUrl = res.dataUrl;
      setCacheEntry(key, res.dataUrl);
      emitState({
        available: true,
        loading: false,
        imageUrl: res.dataUrl,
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
      frameTimer = setTimeout(done, 80);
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
        failAttempt();
        return;
      }
      vid.removeEventListener("loadeddata", onLoadedData);

      // Capture immediately if loadeddata already holds a decoded non-black frame.
      if (isFrameNonBlack(vid)) {
        captureFrame();
        return;
      }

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
        seekTimer = setTimeout(onSeeked, 200);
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
      failAttempt();
    };

    const onHlsError = (_event: unknown, data: { fatal?: boolean }) => {
      if (!data?.fatal) return;
      cleanupAttempt();
      failAttempt();
    };

    activeAttemptAbort = cleanupAttempt;
    vid.addEventListener("loadeddata", onLoadedData);
    vid.addEventListener("error", onMediaError);
    hlsInstance.on(HlsCtor.Events.ERROR, onHlsError);

    attemptTimer = setTimeout(() => {
      cleanupAttempt();
      failAttempt();
    }, ATTEMPT_TIMEOUT_MS);

    const resolvedKeyUri = resolveKeyBlobUri(frag);
    const manifest = buildSingleSegmentManifest(frag, resolvedKeyUri);
    const blob = new Blob([manifest], {
      type: "application/vnd.apple.mpegurl",
    });
    activeBlobUrl = URL.createObjectURL(blob);

    try {
      hlsInstance.attachMedia(vid);
      hlsInstance.loadSource(activeBlobUrl);
    } catch {
      cleanupAttempt();
      failAttempt();
    }
  };

  return {
    isAvailable,
    onMainFragLoaded(frag: Fragment, payload: ArrayBuffer) {
      if (
        destroyed ||
        tripped ||
        !frag ||
        frag.sn === "initSegment" ||
        !payload ||
        payload.byteLength <= 0 ||
        payload.byteLength > MAX_SINGLE_RAM_BYTES ||
        !isFragmentEligible(frag)
      ) {
        return;
      }

      if (frag.decryptdata?.uri && frag.decryptdata?.key) {
        cacheKeyBytes(frag.decryptdata.uri, frag.decryptdata.key);
      }

      const fragKey = getFragmentKey(frag);
      if (cache.has(fragKey) || ramCache.has(frag.url)) {
        return;
      }

      const copy = new Uint8Array(payload.slice(0));
      ramCache.set(frag.url, {
        url: frag.url,
        key: fragKey,
        end: frag.start + frag.duration,
        bytes: copy,
      });
      ramTotalBytes += copy.byteLength;
      trimRamCache();
    },
    requestPreview(timeSec: number) {
      if (destroyed || tripped || !isAvailable()) return;
      const frag = findFragmentAtTime(timeSec);
      if (!frag) return;
      const key = getFragmentKey(frag);

      const cached = cache.get(key);
      if (cached) {
        setCacheEntry(key, cached);
        abortInFlight();
        lastImageUrl = cached;
        emitState({ available: true, loading: false, imageUrl: cached });
        return;
      }

      if (key === pendingKey || key === inFlightKey) {
        return;
      }

      const isRamHit = ramCache.has(frag.url);
      if (!isRamHit && mainVideo.readyState < 3) {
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

      const delayMs = isRamHit ? RAM_HOVER_DEBOUNCE_MS : NET_HOVER_DEBOUNCE_MS;
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        if (destroyed || tripped || pendingKey !== key) return;
        loadFragment(frag, key, false);
      }, delayMs);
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
      clearRamCache();
      clearKeyBlobs();
      harvestDisabled = false;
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
      mainVideo.removeEventListener("timeupdate", onMainTimeUpdate);
      abortInFlight();
      teardownDecoder();
      cache.clear();
      clearRamCache();
      clearKeyBlobs();
      harvestCanvas = null;
      harvestCtx = null;
      probeCanvas = null;
      probeCtx = null;
      checkedFragmentsRef = null;
    },
  };
}
