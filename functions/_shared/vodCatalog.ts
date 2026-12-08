import type { PreparedTargetTitle, RawSiteBatch } from "../../src/server/tvboxService.js";
import type { VodSite } from "../../src/types.js";

export interface CatalogPreparedStatementLike {
  bind(...values: unknown[]): CatalogPreparedStatementLike;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results?: T[] }>;
  run(): Promise<{ success?: boolean }>;
}

export interface CatalogDbLike {
  prepare(query: string): CatalogPreparedStatementLike;
  batch?: (statements: CatalogPreparedStatementLike[]) => Promise<unknown>;
}

export interface CatalogAvailabilityContext {
  idx: number;
  type: "movie" | "tv";
  preparedTargets: PreparedTargetTitle[];
  releaseYear: string;
  isAnimation?: boolean;
  originCountries?: string[];
  originalLanguage?: string;
}

/** Open-source stub: production D1 catalog matching is supplied via private build overlay. */
export async function isCatalogReady(_db?: CatalogDbLike): Promise<boolean> {
  return false;
}

/** Open-source stub: returns empty set so search falls back to live VOD availability probing. */
export async function queryCatalogForAvailability(
  _db: CatalogDbLike,
  _contexts: CatalogAvailabilityContext[],
  _enabledSiteIds?: Set<string>
): Promise<Set<number>> {
  return new Set();
}

/** Open-source stub: returns empty map so resolve falls back to live VOD search. */
export async function queryCatalogForResolve(
  _db: CatalogDbLike,
  _params: {
    preparedTargets: PreparedTargetTitle[];
    mediaType: "movie" | "tv";
    isAnimation?: boolean;
    hasMultipleSeasons?: boolean;
    targetYear?: string;
    originCountries?: string[];
    originalLanguage?: string;
    enabledSiteIds: string[];
  }
): Promise<Map<string, string[]>> {
  return new Map();
}

/** Open-source stub: live multi-ID batching is supplied by the private catalog module. */
export async function fetchSiteBatchesByIds(
  _sites: VodSite[],
  _idsBySite: Map<string, string[]>,
  _timeoutMs = 4000
): Promise<RawSiteBatch[]> {
  return [];
}

/** Open-source stub: no-op without private catalog module. */
export async function upsertCatalogItems(
  _db: CatalogDbLike,
  _siteId: string,
  _rawItems: any[]
): Promise<void> {
  // No-op in public stub
}
