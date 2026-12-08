import {
  availabilityCache,
  computeTitleMatchScore,
  evaluateRegionMatch,
  evaluateYearMatch,
  generateZhTitleVariants,
  getAllVodSites,
  getFastProbeVodSites,
  hasPlayableStreamWithoutParsing,
  isIncompatibleTvSpinOffOrAdaptation,
  isIncompatibleVodCategory,
  isChineseTitle,
  parseSeasonInfo,
  prepareTargetTitles,
  resolveStreamsForMedia as resolveStreamsForMediaBase,
  setBoundedCache,
  stripYearSuffix,
  toSimplifiedChinese,
  type CatalogResolveHooks,
  type PreparedTargetTitle,
} from "../../src/server/tvboxService.js";
import {
  fetchSiteBatchesByIds,
  isCatalogReady,
  queryCatalogForAvailability,
  queryCatalogForResolve,
  upsertCatalogItems,
  type CatalogDbLike,
} from "./vodCatalog.js";

// Re-export everything from the original tvboxService
export * from "../../src/server/tvboxService.js";
export type { CatalogDbLike } from "./vodCatalog.js";

function consumeBudget(tracker: { used: number; max: number }): boolean {
  if (tracker.used >= tracker.max) return false;
  tracker.used++;
  return true;
}

type ProbeResult = "hit" | "miss" | "truncated" | "error";

function buildYearQualifiedQuery(
  primaryQuery: string,
  releaseYear?: string
): string {
  if (
    !releaseYear ||
    !/^(19|20)\d{2}$/.test(releaseYear) ||
    primaryQuery.includes(releaseYear)
  ) {
    return primaryQuery;
  }
  return `${primaryQuery}${releaseYear}`;
}

async function fetchRawVodListCached(
  siteUrl: string,
  keyword: string,
  useVideoList: boolean,
  timeoutMs: number,
  rawVodListCache?: Map<string, Promise<any | null>>,
  budgetTracker?: { used: number; max: number }
): Promise<any | null> {
  const sep = siteUrl.includes("?") ? "&" : "?";
  const ac = useVideoList ? "videolist" : "list";
  const searchUrl = `${siteUrl}${sep}ac=${ac}&wd=${encodeURIComponent(keyword)}`;
  const cacheKey = `${siteUrl}|${ac}|${keyword}`;

  const existing = rawVodListCache?.get(cacheKey);
  if (existing) {
    return existing;
  }

  if (budgetTracker && !consumeBudget(budgetTracker)) {
    return { __budgetExhausted: true };
  }

  const reqPromise = (async () => {
    try {
      const res = await fetch(searchUrl, {
        headers: {
          "User-Agent": "okhttp/4.12.0",
          Accept: "application/json, text/plain, */*",
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) return null;
      const data: any = await res.json();
      if (!data || typeof data !== "object") return null;
      return data;
    } catch {
      return null;
    }
  })();

  rawVodListCache?.set(cacheKey, reqPromise);
  return reqPromise;
}

async function probeVodSiteForMedia(
  siteUrl: string,
  keyword: string,
  targetTitles: string[] | PreparedTargetTitle[],
  targetYear?: string,
  mediaType: "movie" | "tv" = "movie",
  useVideoList = true,
  timeoutMs = 3200,
  isAnimation?: boolean,
  rawVodListCache?: Map<string, Promise<any | null>>,
  budgetTracker?: { used: number; max: number },
  originCountries?: string[],
  originalLanguage?: string
): Promise<ProbeResult> {
  try {
    const data: any = await fetchRawVodListCached(
      siteUrl,
      keyword,
      useVideoList,
      timeoutMs,
      rawVodListCache,
      budgetTracker
    );
    if (!data || typeof data !== "object") return "error";
    if (data.__budgetExhausted) return "error";
    const list = Array.isArray(data?.list) ? data.list : [];
    if (list.length === 0) return "miss";

    for (const item of list) {
      const vodName = String(item.vod_name || "").trim();
      const vodSub = String(item.vod_sub || "").trim();
      const vodRemarks = String(item.vod_remarks || "").trim();
      const vodPlayFrom = String(item.vod_play_from || "").trim();
      const vodYearMatch = String(item.vod_year || "").match(/(19|20)\d{2}/);
      const vodYear = vodYearMatch ? vodYearMatch[0] : "";

      if (
        !vodPlayFrom ||
        isIncompatibleVodCategory(item.type_name, mediaType) ||
        isIncompatibleTvSpinOffOrAdaptation(
          vodName,
          item.type_name,
          mediaType,
          isAnimation,
          vodSub,
          targetTitles
        ) ||
        vodName.includes("解说") ||
        vodName.includes("预告") ||
        vodName.includes("短剧") ||
        vodRemarks.includes("预告") ||
        vodRemarks.includes("花絮") ||
        vodRemarks.includes("先导") ||
        vodRemarks.includes("电影解说")
      ) {
        continue;
      }

      const titleScore = computeTitleMatchScore(
        vodName,
        vodSub,
        targetTitles,
        mediaType,
        targetYear
      );
      if (titleScore < 140) continue;

      if (
        !evaluateRegionMatch(
          originCountries,
          originalLanguage,
          item.vod_area,
          item.vod_lang
        ).compatible
      ) {
        continue;
      }

      const seasonNumber =
        mediaType === "tv" ? parseSeasonInfo(vodName).seasonNumber || 1 : 1;
      if (
        !evaluateYearMatch(
          mediaType,
          targetYear,
          vodYear,
          titleScore,
          seasonNumber
        ).matched
      ) {
        continue;
      }

      if (
        useVideoList &&
        !hasPlayableStreamWithoutParsing(item.vod_play_from, item.vod_play_url)
      ) {
        continue;
      }

      return "hit";
    }
    const pageCount = Number(data?.pagecount || 1);
    const total = Number(data?.total || 0);
    const isTruncated =
      (Number.isFinite(pageCount) && pageCount > 1) ||
      (Number.isFinite(total) && total > list.length);
    return isTruncated ? "truncated" : "miss";
  } catch {
    return "error";
  }
}

interface ProbeContext {
  idx: number;
  item: any;
  type: "movie" | "tv";
  availKey: string;
  primaryZhTitle?: string;
  primaryQuery: string;
  altProbeQuery?: string;
  preparedTargets: PreparedTargetTitle[];
  releaseYear: string;
  isAnimation?: boolean;
  originCountries?: string[];
  originalLanguage?: string;
}

function applyAvailabilityTitle(item: any, primaryZhTitle?: string): any {
  return {
    ...item,
    title:
      item.is_chinese_origin && primaryZhTitle ? primaryZhTitle : item.title,
    name:
      item.is_chinese_origin && primaryZhTitle ? primaryZhTitle : item.name,
    zh_title: primaryZhTitle || item.zh_title,
  };
}

function storeAvailabilityCache(
  availKey: string,
  available: boolean,
  primaryZhTitle?: string
): void {
  const ttl = available ? 30 * 60 * 1000 : 15 * 60 * 1000;
  setBoundedCache(
    availabilityCache,
    availKey,
    {
      available,
      primaryZhTitle,
      expiresAt: Date.now() + ttl,
    },
    500
  );
}

async function prepareProbeContext(
  idx: number,
  item: any,
  defaultType: "movie" | "tv",
  tmdbApiKey?: string,
  budgetTracker?: { used: number; max: number },
  tmdbDetailBudget?: { used: number; max: number },
  skipTmdbDetail = false
): Promise<ProbeContext | null> {
  if (!item || !item.id) return null;
  const type: "movie" | "tv" =
    item.media_type === "tv" || defaultType === "tv" ? "tv" : "movie";
  const tmdbId = String(item.id);
  const availKey = `${type}:${tmdbId}`;

  let primaryZhTitle =
    item.zh_title && isChineseTitle(String(item.zh_title))
      ? toSimplifiedChinese(item.zh_title.trim())
      : undefined;

  const tracker = budgetTracker || { used: 0, max: 30 };
  const candidateTitles: string[] = [];
  const addTitle = (t?: string) => {
    if (!t) return;
    const clean = toSimplifiedChinese(stripYearSuffix(t)).trim();
    if (clean && !candidateTitles.includes(clean)) candidateTitles.push(clean);
  };

  let probeQuery = "";
  let isAnimation: boolean | undefined =
    Array.isArray(item.genre_ids) &&
    item.genre_ids.some((id: any) => Number(id) === 16)
      ? true
      : undefined;
  const originCountrySet = new Set<string>();
  let originalLanguage: string | undefined =
    typeof item.original_language === "string" && item.original_language.trim()
      ? item.original_language.trim().toLowerCase()
      : undefined;
  const addOriginCountries = (raw: unknown) => {
    if (!Array.isArray(raw)) return;
    for (const c of raw) {
      const code =
        typeof c === "string"
          ? c
          : c && typeof c === "object" && "iso_3166_1" in c
          ? (c as { iso_3166_1?: unknown }).iso_3166_1
          : "";
      const up = String(code || "").trim().toUpperCase();
      if (up) originCountrySet.add(up);
    }
  };
  addOriginCountries(item.origin_country);

  // Only look up TMDB detail translations when allowed (skipped during Pass 1 D1 lookup)
  if (
    !skipTmdbDetail &&
    !primaryZhTitle &&
    tmdbApiKey &&
    (!tmdbDetailBudget || tmdbDetailBudget.used < tmdbDetailBudget.max) &&
    tracker.used < tracker.max - 2 &&
    consumeBudget(tracker)
  ) {
    if (tmdbDetailBudget) tmdbDetailBudget.used++;
    try {
      const metaRes = await fetch(
        `https://api.themoviedb.org/3/${type}/${tmdbId}?language=zh-CN&append_to_response=translations,alternative_titles&api_key=${tmdbApiKey}`,
        { signal: AbortSignal.timeout(2200) }
      );
      if (metaRes.ok) {
        const metaData: any = await metaRes.json();
        addOriginCountries(metaData?.origin_country);
        addOriginCountries(metaData?.production_countries);
        if (
          typeof metaData?.original_language === "string" &&
          metaData.original_language.trim()
        ) {
          originalLanguage = metaData.original_language.trim().toLowerCase();
        }
        if (
          Array.isArray(metaData?.genres) &&
          metaData.genres.some((g: any) => Number(g?.id) === 16)
        ) {
          isAnimation = true;
        }
        const allZhTitles = new Set<string>();

        const zh = metaData.title || metaData.name;
        if (zh && isChineseTitle(String(zh))) allZhTitles.add(zh.trim());

        if (Array.isArray(metaData?.translations?.translations)) {
          for (const region of ["CN", "SG", "TW", "HK", "MO"]) {
            for (const tr of metaData.translations.translations) {
              if (tr?.iso_639_1 === "zh" && tr?.iso_3166_1 === region) {
                const t = tr?.data?.title || tr?.data?.name;
                if (t && isChineseTitle(String(t))) {
                  allZhTitles.add(t.trim());
                }
              }
            }
          }
        }

        const altList = Array.isArray(metaData?.alternative_titles?.titles)
          ? metaData.alternative_titles.titles
          : Array.isArray(metaData?.alternative_titles?.results)
          ? metaData.alternative_titles.results
          : [];
        const zhRegions = ["CN", "SG", "TW", "HK", "MO"];
        const zhRegionSet = new Set(zhRegions);
        for (const region of zhRegions) {
          for (const alt of altList) {
            const altRegion = String(alt?.iso_3166_1 || "").toUpperCase().trim();
            if (altRegion !== region) continue;
            const t = alt.title || alt.name;
            if (t && isChineseTitle(String(t))) {
              allZhTitles.add(String(t).trim());
            }
          }
        }
        for (const alt of altList) {
          const altRegion = String(alt?.iso_3166_1 || "").toUpperCase().trim();
          if (altRegion && !zhRegionSet.has(altRegion)) continue;
          if (altRegion) continue;
          const t = alt.title || alt.name;
          if (t && isChineseTitle(String(t))) {
            allZhTitles.add(String(t).trim());
          }
        }

        for (const t of allZhTitles) {
          if (!primaryZhTitle) primaryZhTitle = toSimplifiedChinese(t);
          const zhInput =
            type === "tv" ? parseSeasonInfo(t).baseTitle || t : t;
          const { variants, probeKeyword } = generateZhTitleVariants(zhInput, type);
          if (!probeQuery) probeQuery = probeKeyword;
          for (const v of variants) addTitle(v);
        }
      }
    } catch {}
  } else if (primaryZhTitle) {
    const zhInput =
      type === "tv"
        ? parseSeasonInfo(primaryZhTitle).baseTitle || primaryZhTitle
        : primaryZhTitle;
    const { variants, probeKeyword } = generateZhTitleVariants(zhInput, type);
    probeQuery = probeKeyword;
    for (const v of variants) {
      addTitle(v);
    }
  }

  addTitle(item.title);
  addTitle(item.name);
  addTitle(item.original_title);
  addTitle(item.original_name);

  if (candidateTitles.length === 0) return null;

  const releaseYear = (item.release_date || item.first_air_date || "").slice(0, 4);
  const primaryQuery =
    probeQuery || primaryZhTitle || item.title || item.name || candidateTitles[0];
  let altProbeQuery: string | undefined;
  if (primaryZhTitle) {
    const colonLeft = primaryZhTitle.split(/[:：]/)[0].trim();
    if (colonLeft && colonLeft.length >= 2 && colonLeft !== primaryQuery) {
      altProbeQuery = colonLeft;
    } else if (primaryZhTitle !== primaryQuery) {
      altProbeQuery = primaryZhTitle;
    }
  }

  return {
    idx,
    item,
    type,
    availKey,
    primaryZhTitle,
    primaryQuery,
    altProbeQuery,
    preparedTargets: prepareTargetTitles(candidateTitles, type),
    releaseYear,
    isAnimation,
    originCountries:
      originCountrySet.size > 0 ? Array.from(originCountrySet) : undefined,
    originalLanguage,
  };
}

export async function resolveStreamsForMedia(params: {
  tmdbId: string;
  type: "movie" | "tv";
  customKeyword?: string;
  disabledSiteIds?: string[];
  tmdbApiKey?: string;
  seasonNumber?: number;
  rawMode?: boolean;
  catalogDb?: CatalogDbLike;
  waitUntil?: (promise: Promise<unknown>) => void;
}) {
  const { catalogDb, waitUntil, ...rest } = params;
  const catalogHooks: CatalogResolveHooks | undefined = catalogDb
    ? {
        isReady: () => isCatalogReady(catalogDb),
        queryIds: (qParams) => queryCatalogForResolve(catalogDb, qParams),
        fetchBatchesByIds: (sites, idsBySite, timeoutMs) =>
          fetchSiteBatchesByIds(sites, idsBySite, timeoutMs),
        upsertItems: (siteId, rawItems) =>
          upsertCatalogItems(catalogDb, siteId, rawItems),
      }
    : undefined;
  return resolveStreamsForMediaBase({
    ...rest,
    catalogHooks,
    waitUntil,
  });
}

export async function checkMediaHasPlayableStreams(
  item: any,
  defaultType: "movie" | "tv",
  tmdbApiKey?: string,
  budgetTracker?: { used: number; max: number },
  catalogDb?: CatalogDbLike
): Promise<{ available: boolean; primaryZhTitle?: string }> {
  if (!item || !item.id) return { available: false };
  const type: "movie" | "tv" =
    item.media_type === "tv" || defaultType === "tv" ? "tv" : "movie";
  const availKey = `${type}:${String(item.id)}`;

  const cached = availabilityCache.get(availKey);
  if (cached && cached.expiresAt > Date.now()) {
    return {
      available: cached.available,
      primaryZhTitle: cached.primaryZhTitle,
    };
  }

  const tracker = budgetTracker || { used: 0, max: 30 };
  const catalogReady = Boolean(catalogDb && (await isCatalogReady(catalogDb)));
  let ctx = await prepareProbeContext(
    0,
    item,
    defaultType,
    tmdbApiKey,
    tracker,
    undefined,
    catalogReady
  );
  if (!ctx) {
    return { available: false };
  }

  if (catalogReady && catalogDb) {
    const enabledSiteIds = new Set(
      getAllVodSites()
        .filter((s) => s.enabled !== false)
        .map((s) => s.id)
    );
    let hits = await queryCatalogForAvailability(
      catalogDb,
      [ctx],
      enabledSiteIds
    );
    let available = hits.has(ctx.idx);
    if (!available && !ctx.primaryZhTitle && tmdbApiKey) {
      const enriched = await prepareProbeContext(
        0,
        item,
        defaultType,
        tmdbApiKey,
        tracker,
        undefined,
        false
      );
      if (
        enriched &&
        (enriched.primaryZhTitle ||
          enriched.preparedTargets.length > ctx.preparedTargets.length)
      ) {
        ctx = enriched;
        hits = await queryCatalogForAvailability(
          catalogDb,
          [ctx],
          enabledSiteIds
        );
        available = hits.has(ctx.idx);
      }
    }
    storeAvailabilityCache(ctx.availKey, available, ctx.primaryZhTitle);
    return { available, primaryZhTitle: ctx.primaryZhTitle };
  }

  const fastProbeSites = getFastProbeVodSites();
  if (fastProbeSites.length === 0) {
    return { available: false };
  }

  let available = false;
  let verifiedMissCount = 0;
  const truncatedSites: typeof fastProbeSites = [];
  const probeSite = (siteUrl: string, kw: string) =>
    probeVodSiteForMedia(
      siteUrl,
      kw,
      ctx.preparedTargets,
      ctx.releaseYear,
      ctx.type,
      true,
      3200,
      ctx.isAnimation,
      undefined,
      undefined,
      ctx.originCountries,
      ctx.originalLanguage
    );

  for (const site of fastProbeSites) {
    if (!consumeBudget(tracker)) break;
    const outcome = await probeSite(site.url, ctx.primaryQuery);
    if (outcome === "hit") {
      available = true;
      break;
    }
    if (outcome === "miss") {
      verifiedMissCount++;
    } else if (outcome === "truncated") {
      truncatedSites.push(site);
    }
  }

  if (!available && truncatedSites.length > 0) {
    const yearQuery = buildYearQualifiedQuery(ctx.primaryQuery, ctx.releaseYear);
    if (yearQuery !== ctx.primaryQuery) {
      for (const site of [...truncatedSites].reverse()) {
        if (!consumeBudget(tracker)) break;
        if ((await probeSite(site.url, yearQuery)) === "hit") {
          available = true;
          break;
        }
      }
    }
  }

  if (available || verifiedMissCount === fastProbeSites.length) {
    storeAvailabilityCache(ctx.availKey, available, ctx.primaryZhTitle);
  }

  return { available, primaryZhTitle: ctx.primaryZhTitle };
}

export async function filterItemsByServerAvailability(
  items: any[],
  defaultType: "movie" | "tv",
  tmdbApiKey?: string,
  concurrency = 12,
  budgetTracker: { used: number; max: number } = { used: 0, max: 32 },
  catalogDb?: CatalogDbLike
): Promise<any[]> {
  if (!Array.isArray(items) || items.length === 0) return [];
  const catalogReady = Boolean(catalogDb && (await isCatalogReady(catalogDb)));
  const fastProbeSites = getFastProbeVodSites();
  if (!catalogReady && fastProbeSites.length === 0) return [];

  const results: (any | null)[] = new Array(items.length).fill(null);
  // Strict Cloudflare subrequest budget: max 32 out of 50 (reserving room for TMDB & redirects)
  const maxAvailableItems = 20;
  let availableCount = 0;
  // Cached lower-ranked hits must not displace earlier, unprobed candidates.
  const hasEnoughResultsBefore = (idx: number) =>
    availableCount >= maxAvailableItems &&
    results.slice(0, idx).filter(Boolean).length >= maxAvailableItems;

  const now = Date.now();
  const uncachedItems: { idx: number; item: any }[] = [];

  for (let idx = 0; idx < items.length; idx++) {
    const item = items[idx];
    if (!item || !item.id) continue;
    const type: "movie" | "tv" =
      item.media_type === "tv" || defaultType === "tv" ? "tv" : "movie";
    const cached = availabilityCache.get(`${type}:${item.id}`);
    if (cached && cached.expiresAt > now) {
      if (cached.available && availableCount < maxAvailableItems) {
        availableCount++;
        results[idx] = applyAvailabilityTitle(item, cached.primaryZhTitle);
      }
      continue;
    }
    uncachedItems.push({ idx, item });
  }

  if (uncachedItems.length === 0 || hasEnoughResultsBefore(uncachedItems[0].idx)) {
    return results.filter(Boolean).slice(0, maxAvailableItems);
  }

  const contextPoolSize = Math.min(8, uncachedItems.length);
  const preparedContexts: ProbeContext[] = [];
  const tmdbDetailBudget = {
    used: 0,
    max: Math.min(8, Math.floor(budgetTracker.max * 0.3)),
  };
  let ctxCursor = 0;
  await Promise.all(
    Array.from({ length: contextPoolSize }, async () => {
      while (true) {
        const pos = ctxCursor++;
        if (pos >= uncachedItems.length) break;
        const { idx, item } = uncachedItems[pos];
        if (hasEnoughResultsBefore(idx)) break;
        const ctx = await prepareProbeContext(
          idx,
          item,
          defaultType,
          tmdbApiKey,
          budgetTracker,
          tmdbDetailBudget,
          catalogReady
        );
        if (ctx) preparedContexts.push(ctx);
      }
    })
  );

  preparedContexts.sort((a, b) => a.idx - b.idx);

  if (catalogReady && catalogDb) {
    const enabledSiteIds = new Set(
      getAllVodSites()
        .filter((s) => s.enabled !== false)
        .map((s) => s.id)
    );
    const hitIndices = await queryCatalogForAvailability(
      catalogDb,
      preparedContexts,
      enabledSiteIds
    );
    for (const ctx of preparedContexts) {
      if (hitIndices.has(ctx.idx) && !hasEnoughResultsBefore(ctx.idx)) {
        availableCount++;
        results[ctx.idx] = applyAvailabilityTitle(ctx.item, ctx.primaryZhTitle);
      }
    }

    const detailCandidates: ProbeContext[] = [];
    for (const ctx of preparedContexts) {
      if (hitIndices.has(ctx.idx)) continue;
      if (hasEnoughResultsBefore(ctx.idx)) break;
      if (!ctx.primaryZhTitle) {
        detailCandidates.push(ctx);
      }
    }

    if (detailCandidates.length > 0 && tmdbApiKey) {
      const changedContexts: ProbeContext[] = [];
      let detailCursor = 0;
      const detailPoolSize = Math.min(contextPoolSize, detailCandidates.length);
      await Promise.all(
        Array.from({ length: detailPoolSize }, async () => {
          while (true) {
            const pos = detailCursor++;
            if (pos >= detailCandidates.length) break;
            const orig = detailCandidates[pos];
            const enriched = await prepareProbeContext(
              orig.idx,
              orig.item,
              defaultType,
              tmdbApiKey,
              budgetTracker,
              tmdbDetailBudget,
              false
            );
            if (
              enriched &&
              (enriched.primaryZhTitle ||
                enriched.preparedTargets.length > orig.preparedTargets.length)
            ) {
              changedContexts.push(enriched);
            }
          }
        })
      );

      if (changedContexts.length > 0) {
        const enrichedByIdx = new Map(changedContexts.map((c) => [c.idx, c]));
        for (let i = 0; i < preparedContexts.length; i++) {
          const replacement = enrichedByIdx.get(preparedContexts[i].idx);
          if (replacement) preparedContexts[i] = replacement;
        }
        const pass2Hits = await queryCatalogForAvailability(
          catalogDb,
          changedContexts,
          enabledSiteIds
        );
        for (const hIdx of pass2Hits) {
          hitIndices.add(hIdx);
        }
        for (const ctx of changedContexts) {
          if (hitIndices.has(ctx.idx) && !results[ctx.idx] && !hasEnoughResultsBefore(ctx.idx)) {
            availableCount++;
            results[ctx.idx] = applyAvailabilityTitle(ctx.item, ctx.primaryZhTitle);
          }
        }
      }
    }

    for (const ctx of preparedContexts) {
      storeAvailabilityCache(
        ctx.availKey,
        hitIndices.has(ctx.idx),
        ctx.primaryZhTitle
      );
    }
    return results.filter(Boolean).slice(0, maxAvailableItems);
  }

  const pass1Site = fastProbeSites[0];
  const pass2Site = fastProbeSites[1];
  const pass1Misses: {
    ctx: ProbeContext;
    pass1VerifiedMiss: boolean;
    pass1Truncated: boolean;
  }[] = [];

  const remainingForProbes = Math.max(0, budgetTracker.max - budgetTracker.used);
  const pass1Limit = pass2Site
    ? Math.min(
        preparedContexts.length,
        Math.max(1, Math.min(22, Math.ceil(remainingForProbes * 0.68)))
      )
    : preparedContexts.length;

  const rawVodListCache = new Map<string, Promise<any | null>>();
  let pass1Errors = 0;
  let pass1VerifiedCount = 0;
  let pass1BailOut = false;
  const pass1AttemptedIndices = new Set<number>();

  const probeSiteWithBudget = (siteUrl: string, kw: string, ctx: ProbeContext) =>
    probeVodSiteForMedia(
      siteUrl,
      kw,
      ctx.preparedTargets,
      ctx.releaseYear,
      ctx.type,
      true,
      3200,
      ctx.isAnimation,
      rawVodListCache,
      budgetTracker,
      ctx.originCountries,
      ctx.originalLanguage
    );

  const recordHit = (ctx: ProbeContext) => {
    availableCount++;
    results[ctx.idx] = applyAvailabilityTitle(ctx.item, ctx.primaryZhTitle);
    storeAvailabilityCache(ctx.availKey, true, ctx.primaryZhTitle);
  };

  // Pass 1: Probe primary fast-probe site with budget cap so Pass 2 isn't starved
  if (
    pass1Site &&
    pass1Limit > 0 &&
    remainingForProbes > 0
  ) {
    let pass1Cursor = 0;
    const workers = Array.from(
      { length: Math.min(concurrency, pass1Limit) },
      async () => {
        while (true) {
          if (pass1BailOut) break;
          const pos = pass1Cursor++;
          if (pos >= pass1Limit) break;
          const ctx = preparedContexts[pos];
          if (hasEnoughResultsBefore(ctx.idx)) break;
          pass1AttemptedIndices.add(ctx.idx);

          const outcome = await probeSiteWithBudget(
            pass1Site.url,
            ctx.primaryQuery,
            ctx
          );
          if (outcome === "hit") {
            pass1VerifiedCount++;
            recordHit(ctx);
          } else if (outcome === "miss") {
            pass1VerifiedCount++;
            pass1Misses.push({
              ctx,
              pass1VerifiedMiss: true,
              pass1Truncated: false,
            });
          } else if (outcome === "truncated") {
            pass1VerifiedCount++;
            pass1Misses.push({
              ctx,
              pass1VerifiedMiss: false,
              pass1Truncated: true,
            });
          } else {
            pass1Errors++;
            pass1Misses.push({
              ctx,
              pass1VerifiedMiss: false,
              pass1Truncated: false,
            });
            if (pass1Errors >= 4 && pass1VerifiedCount === 0) {
              pass1BailOut = true;
            }
          }
        }
      }
    );
    await Promise.all(workers);
  }

  // If Pass 1 aborted early because primary site errored out, forward remaining top contexts to Pass 2
  if (pass1BailOut) {
    for (const ctx of preparedContexts) {
      if (!pass1AttemptedIndices.has(ctx.idx)) {
        pass1Misses.push({
          ctx,
          pass1VerifiedMiss: false,
          pass1Truncated: false,
        });
      }
    }
  }

  // Pass 2: Probe backup fast-probe site with primary query first
  // (swapping to year-qualified query too early pushes short titles like 功夫 2004 off page 1)
  let pass2VerifiedCount = 0;
  let pass2Errors = 0;
  const truncatedRetries: {
    ctx: ProbeContext;
    pass1Truncated: boolean;
    pass2Truncated: boolean;
  }[] = [];

  if (
    pass2Site &&
    pass1Misses.length > 0 &&
    budgetTracker.used < budgetTracker.max
  ) {
    pass1Misses.sort((a, b) => a.ctx.idx - b.ctx.idx);
    let pass2Cursor = 0;
    const workers = Array.from(
      { length: Math.min(concurrency, pass1Misses.length) },
      async () => {
        while (true) {
          const pos = pass2Cursor++;
          if (pos >= pass1Misses.length) break;
          const { ctx, pass1VerifiedMiss, pass1Truncated } = pass1Misses[pos];
          if (hasEnoughResultsBefore(ctx.idx)) break;

          const pass2Query =
            pass1VerifiedMiss && ctx.altProbeQuery
              ? ctx.altProbeQuery
              : ctx.primaryQuery;

          const outcome = await probeSiteWithBudget(
            pass2Site.url,
            pass2Query,
            ctx
          );
          if (outcome === "hit") {
            pass2VerifiedCount++;
            recordHit(ctx);
          } else {
            if (outcome === "miss") {
              pass2VerifiedCount++;
              if (pass1VerifiedMiss) {
                storeAvailabilityCache(ctx.availKey, false, ctx.primaryZhTitle);
              }
            } else if (outcome === "truncated") {
              pass2VerifiedCount++;
            } else {
              pass2Errors++;
            }
            if (pass1Truncated || outcome === "truncated") {
              truncatedRetries.push({
                ctx,
                pass1Truncated,
                pass2Truncated: outcome === "truncated",
              });
            }
          }
        }
      }
    );
    await Promise.all(workers);
  } else if (!pass2Site) {
    for (const m of pass1Misses) {
      if (m.pass1Truncated) {
        truncatedRetries.push({
          ctx: m.ctx,
          pass1Truncated: true,
          pass2Truncated: false,
        });
      }
    }
  }

  // Pass 3: Truncated year-qualified rescue for crowded titles that truncated on plain queries
  if (truncatedRetries.length > 0 && budgetTracker.used < budgetTracker.max) {
    truncatedRetries.sort((a, b) => a.ctx.idx - b.ctx.idx);
    let pass3Cursor = 0;
    const workers = Array.from(
      { length: Math.min(concurrency, truncatedRetries.length) },
      async () => {
        while (true) {
          if (budgetTracker.used >= budgetTracker.max) break;
          const pos = pass3Cursor++;
          if (pos >= truncatedRetries.length) break;
          const { ctx, pass1Truncated, pass2Truncated } = truncatedRetries[pos];
          if (hasEnoughResultsBefore(ctx.idx)) break;

          const yearQuery = buildYearQualifiedQuery(
            ctx.primaryQuery,
            ctx.releaseYear
          );
          if (yearQuery === ctx.primaryQuery) continue;

          if (pass2Site && pass2Truncated && budgetTracker.used < budgetTracker.max) {
            const outcome2 = await probeSiteWithBudget(pass2Site.url, yearQuery, ctx);
            if (outcome2 === "hit") {
              pass2VerifiedCount++;
              recordHit(ctx);
              continue;
            }
          }

          if (pass1Site && pass1Truncated && budgetTracker.used < budgetTracker.max) {
            const outcome1 = await probeSiteWithBudget(pass1Site.url, yearQuery, ctx);
            if (outcome1 === "hit") {
              pass1VerifiedCount++;
              recordHit(ctx);
            }
          }
        }
      }
    );
    await Promise.all(workers);
  }

  // Fail-open when all VOD probes timed out/errored so browse/search grids never go blank on transient lag
  if (
    availableCount === 0 &&
    pass1VerifiedCount === 0 &&
    pass2VerifiedCount === 0 &&
    pass1Errors + pass2Errors > 0
  ) {
    if (preparedContexts.length > 0) {
      return preparedContexts
        .slice(0, maxAvailableItems)
        .map((ctx) => applyAvailabilityTitle(ctx.item, ctx.primaryZhTitle));
    }
    return items.slice(0, maxAvailableItems);
  }

  return results.filter(Boolean).slice(0, maxAvailableItems);
}
