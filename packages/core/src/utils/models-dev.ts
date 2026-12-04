/**
 * Catalog integration for https://models.dev/api.json (~6MB JSON) — the single
 * source of truth for model lists and metadata (context window, tool/vision
 * support, pricing) across providers.
 *
 * Lazy-loaded and mirrored to `<jazz home>/cache/models-dev.json`, keeping only the fields
 * Jazz reads. Mirror URLs use separate snapshots keyed by a SHA-256 hash of the
 * complete URL; memory and in-flight loads are source-specific too. A snapshot younger
 * than `CACHE_TTL_MS` is used without touching the network,
 * so a short-lived `jazz run` does not download the catalog; an older one is refreshed, and
 * offline/airgapped runs (or a network outage) fall back to it whatever its age.
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isZeroCostLocalModel } from "@/core/constants/local-providers";
import { DEFAULT_CONTEXT_WINDOW } from "@/core/constants/models";
import { errorLogFields } from "@/core/utils/errors";
import { getUserDataDirectory } from "@/core/utils/paths";
import { stateDirectoryMode, stateFileMode } from "@/core/utils/private-mode";
import { processLog } from "@/core/utils/process-log";
import { isOfflineMode } from "@/core/utils/runtime";

const MODELS_DEV_API_URL = "https://models.dev/api.json";
/** How long a catalog snapshot is used before it is fetched again; models.dev changes a few times a week. */
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 10_000;
const DISK_CACHE_FILE = "models-dev.json";

export interface ModelsDevMetadata {
  readonly contextWindow: number;
  readonly supportsTools: boolean;
  readonly isReasoningModel: boolean;
  /** Whether the model accepts image input (vision). Derived from modalities.input containing "image". */
  readonly ingestImage: boolean;
  /** Whether the model accepts PDF input natively. Derived from modalities.input containing "pdf". */
  readonly ingestPdf: boolean;
  /** Whether the model accepts audio input. Derived from modalities.input containing "audio". */
  readonly ingestAudio: boolean;
  /** Whether the model accepts video input. Derived from modalities.input containing "video". */
  readonly ingestVideo: boolean;
  /**
   * Whether the model *produces* media, from `modalities.output`.
   *
   * Distinct from the `supports*` fields above, which are about what it accepts. Jazz has no
   * generation tool — producing an image means running an agent on a model that does it — so
   * these are what tells a user which of their agents can, and which model to pick when none can.
   */
  readonly generatesImage: boolean;
  readonly generatesAudio: boolean;
  readonly generatesVideo: boolean;
  /** Whether the model accepts a custom temperature (from models.dev `temperature`). Defaults to true when absent. */
  readonly supportsTemperature: boolean;
  /** Input price in USD per 1M tokens (from models.dev cost.input). */
  readonly inputPricePerMillion?: number;
  /** Output price in USD per 1M tokens (from models.dev cost.output). */
  readonly outputPricePerMillion?: number;
  /** Cached-input price in USD per 1M tokens (from models.dev cost.cache_read). */
  readonly cacheReadPricePerMillion?: number;
  /** Cache-write price in USD per 1M tokens (from models.dev cost.cache_write). */
  readonly cacheWritePricePerMillion?: number;
}

/** One model as listed under a models.dev provider, with resolved metadata. */
export interface ModelsDevModelEntry {
  readonly id: string;
  readonly displayName: string;
  /** models.dev `status` — "deprecated" | "beta" | "alpha"; undefined means active. */
  readonly status?: string;
  /** ISO date (YYYY-MM-DD) from models.dev `release_date`. */
  readonly releaseDate?: string;
  readonly inputModalities: readonly string[];
  readonly outputModalities: readonly string[];
  readonly metadata: ModelsDevMetadata;
}

type ModelsDevModelSpec = {
  name?: string;
  status?: string;
  release_date?: string;
  limit?: { context?: number; output?: number };
  tool_call?: boolean;
  reasoning?: boolean;
  temperature?: boolean;
  modalities?: { input?: string[]; output?: string[] };
  cost?: { input?: number; output?: number; cache_read?: number; cache_write?: number };
};

type ModelsDevProvider = {
  models?: Record<string, ModelsDevModelSpec>;
};

type ModelsDevApi = Record<string, ModelsDevProvider>;

interface ModelsDevData {
  readonly metadataMap: Map<string, ModelsDevMetadata>;
  readonly providerModels: Map<string, readonly ModelsDevModelEntry[]>;
}

interface ModelsDevCache {
  readonly sourceUrl: string;
  readonly path: string;
  data: ModelsDevData | null;
  expiry: number;
  inFlight: Promise<ModelsDevData | null> | null;
}

let activeCache: ModelsDevCache | null = null;

/**
 * Normalize model id for lookup: lowercase, and add a variant without :tag
 * so "qwen3:80b" can match entries that use the base name.
 */
function lookupKeys(modelId: string): string[] {
  const normalized = modelId.toLowerCase().trim();
  const keys = [normalized];
  // Handle Ollama-style "model:tag" → try bare model name
  const beforeColon = normalized.split(":")[0];
  if (typeof beforeColon === "string" && beforeColon !== normalized) {
    keys.push(beforeColon);
  }
  // Handle OpenRouter-style "provider/model" → try bare model name and "provider:model" scoped key
  if (normalized.includes("/")) {
    const slashIndex = normalized.indexOf("/");
    const afterSlash = normalized.slice(slashIndex + 1);
    const beforeSlash = normalized.slice(0, slashIndex);
    if (afterSlash) {
      keys.push(afterSlash);
    }
    if (beforeSlash && afterSlash) {
      keys.push(`${beforeSlash}:${afterSlash}`);
    }
  }
  return keys;
}

function toMetadata(spec: ModelsDevModelSpec): ModelsDevMetadata {
  const context = spec.limit?.context;
  const contextWindow =
    typeof context === "number" && context > 0 ? context : DEFAULT_CONTEXT_WINDOW;

  const inputPrice =
    typeof spec.cost?.input === "number" && spec.cost.input >= 0 ? spec.cost.input : undefined;
  const outputPrice =
    typeof spec.cost?.output === "number" && spec.cost.output >= 0 ? spec.cost.output : undefined;
  const cacheReadPrice =
    typeof spec.cost?.cache_read === "number" && spec.cost.cache_read >= 0
      ? spec.cost.cache_read
      : undefined;
  const cacheWritePrice =
    typeof spec.cost?.cache_write === "number" && spec.cost.cache_write >= 0
      ? spec.cost.cache_write
      : undefined;

  const inputModalities = Array.isArray(spec.modalities?.input) ? spec.modalities.input : [];
  const outputModalities = Array.isArray(spec.modalities?.output) ? spec.modalities.output : [];

  return {
    contextWindow,
    supportsTools: Boolean(spec.tool_call),
    isReasoningModel: Boolean(spec.reasoning),
    ingestImage: inputModalities.includes("image"),
    ingestPdf: inputModalities.includes("pdf"),
    ingestAudio: inputModalities.includes("audio"),
    ingestVideo: inputModalities.includes("video"),
    generatesImage: outputModalities.includes("image"),
    generatesAudio: outputModalities.includes("audio"),
    generatesVideo: outputModalities.includes("video"),
    supportsTemperature: spec.temperature !== false,
    ...(inputPrice !== undefined && { inputPricePerMillion: inputPrice }),
    ...(outputPrice !== undefined && { outputPricePerMillion: outputPrice }),
    ...(cacheReadPrice !== undefined && { cacheReadPricePerMillion: cacheReadPrice }),
    ...(cacheWritePrice !== undefined && { cacheWritePricePerMillion: cacheWritePrice }),
  };
}

/**
 * Build both indexes from the raw API payload:
 * - metadataMap keys: "modelId" (last provider wins) and "providerId:modelId" for provider-scoped lookup (e.g. cost).
 * - providerModels: providerId → full model entries for provider listings.
 */
function buildData(api: ModelsDevApi): ModelsDevData {
  const metadataMap = new Map<string, ModelsDevMetadata>();
  const providerModels = new Map<string, readonly ModelsDevModelEntry[]>();

  for (const [providerId, provider] of Object.entries(api)) {
    const models = provider.models;
    if (!models || typeof models !== "object") {
      continue;
    }

    const providerKey = providerId.toLowerCase().trim();
    const entries: ModelsDevModelEntry[] = [];

    for (const [id, spec] of Object.entries(models)) {
      if (!spec || typeof spec !== "object") {
        continue;
      }

      const meta = toMetadata(spec);
      const modelKey = id.toLowerCase().trim();
      metadataMap.set(modelKey, meta);
      metadataMap.set(`${providerKey}:${modelKey}`, meta);

      entries.push({
        id,
        displayName: typeof spec.name === "string" && spec.name.length > 0 ? spec.name : id,
        ...(typeof spec.status === "string" && { status: spec.status }),
        ...(typeof spec.release_date === "string" && { releaseDate: spec.release_date }),
        inputModalities: Array.isArray(spec.modalities?.input) ? spec.modalities.input : ["text"],
        outputModalities: Array.isArray(spec.modalities?.output)
          ? spec.modalities.output
          : ["text"],
        metadata: meta,
      });
    }

    providerModels.set(providerKey, entries);
  }

  return { metadataMap, providerModels };
}

function resolveApiUrl(): string {
  const override = process.env["JAZZ_MODELS_DEV_URL"];
  return override && override.length > 0 ? override : MODELS_DEV_API_URL;
}

function diskCachePath(sourceUrl: string): string {
  const filename =
    sourceUrl === MODELS_DEV_API_URL
      ? DISK_CACHE_FILE
      : `models-dev.${createHash("sha256").update(sourceUrl).digest("hex")}.json`;
  return join(getUserDataDirectory(), "cache", filename);
}

/** The catalog with only the fields `buildData` reads, so the snapshot parses quickly. */
function slimApi(api: ModelsDevApi): ModelsDevApi {
  const slim: ModelsDevApi = {};
  for (const [providerId, provider] of Object.entries(api)) {
    const models = provider?.models;
    if (!models || typeof models !== "object") {
      continue;
    }
    const slimModels: Record<string, ModelsDevModelSpec> = {};
    for (const [id, spec] of Object.entries(models)) {
      if (!spec || typeof spec !== "object") {
        continue;
      }
      slimModels[id] = {
        ...(spec.name !== undefined && { name: spec.name }),
        ...(spec.status !== undefined && { status: spec.status }),
        ...(spec.release_date !== undefined && { release_date: spec.release_date }),
        ...(spec.limit?.context !== undefined && { limit: { context: spec.limit.context } }),
        ...(spec.tool_call !== undefined && { tool_call: spec.tool_call }),
        ...(spec.reasoning !== undefined && { reasoning: spec.reasoning }),
        ...(spec.temperature !== undefined && { temperature: spec.temperature }),
        ...(spec.modalities !== undefined && { modalities: spec.modalities }),
        ...(spec.cost !== undefined && {
          cost: {
            ...(spec.cost.input !== undefined && { input: spec.cost.input }),
            ...(spec.cost.output !== undefined && { output: spec.cost.output }),
            ...(spec.cost.cache_read !== undefined && { cache_read: spec.cost.cache_read }),
            ...(spec.cost.cache_write !== undefined && { cache_write: spec.cost.cache_write }),
          },
        }),
      };
    }
    slim[providerId] = { models: slimModels };
  }
  return slim;
}

async function writeDiskCache(api: ModelsDevApi, path: string): Promise<void> {
  try {
    await mkdir(dirname(path), { recursive: true, mode: stateDirectoryMode() });
    await writeFile(path, JSON.stringify(slimApi(api)), {
      encoding: "utf-8",
      mode: stateFileMode(),
    });
  } catch (error) {
    // Best-effort mirror — an unwritable cache dir must never break model listing,
    // but a silent failure here would leave operators unable to diagnose why
    // offline mode has no snapshot to fall back on.
    processLog("warn", "Model catalog disk cache not written", errorLogFields(error));
  }
}

async function loadFromDiskCache(
  cache: ModelsDevCache,
  expiresAt: number,
): Promise<ModelsDevData | null> {
  try {
    const raw = await readFile(cache.path, "utf8");
    const api = JSON.parse(raw) as ModelsDevApi;
    if (!api || typeof api !== "object") {
      processLog("warn", "Model catalog disk cache unusable", {
        reason: "not_an_object",
        inMemoryFallback: cache.data !== null,
      });
      return cache.data;
    }

    cache.data = buildData(api);
    cache.expiry = expiresAt;
    return cache.data;
  } catch (error) {
    processLog("warn", "Model catalog disk cache unusable", {
      ...errorLogFields(error),
      inMemoryFallback: cache.data !== null,
    });
    return cache.data;
  }
}

/** The disk snapshot when it is younger than `CACHE_TTL_MS`, or null when it is older or missing. */
async function loadFreshDiskCache(
  cache: ModelsDevCache,
  now: number,
): Promise<ModelsDevData | null> {
  let writtenAt: number;
  try {
    writtenAt = (await stat(cache.path)).mtimeMs;
  } catch {
    return null;
  }
  const expiresAt = writtenAt + CACHE_TTL_MS;
  if (expiresAt <= now) {
    return null;
  }
  return loadFromDiskCache(cache, expiresAt);
}

/**
 * Fetch and cache the models.dev payload. When the network is unreachable (or
 * JAZZ_OFFLINE is set) falls back to the on-disk snapshot from a previous run,
 * then to the previous in-memory cache (possibly stale, possibly null) —
 * callers decide how strict to be.
 *
 * Concurrent callers (e.g. several agents listing models at once before the
 * first load completes) share a single in-flight load instead of each firing
 * their own fetch and disk write.
 */
async function loadModelsDevData(): Promise<ModelsDevData | null> {
  const sourceUrl = resolveApiUrl();
  if (activeCache === null || activeCache.sourceUrl !== sourceUrl) {
    activeCache = {
      sourceUrl,
      path: diskCachePath(sourceUrl),
      data: null,
      expiry: 0,
      inFlight: null,
    };
  }
  const cache = activeCache;
  const now = Date.now();
  if (cache.data !== null && now < cache.expiry) {
    return cache.data;
  }
  if (cache.inFlight !== null) {
    return cache.inFlight;
  }
  cache.inFlight = fetchAndCacheModelsDevData(cache, now).finally(() => {
    cache.inFlight = null;
  });
  return cache.inFlight;
}

async function fetchAndCacheModelsDevData(
  cache: ModelsDevCache,
  now: number,
): Promise<ModelsDevData | null> {
  if (isOfflineMode()) {
    processLog("info", "Model catalog loaded from disk", { reason: "offline_mode" });
    return loadFromDiskCache(cache, now + CACHE_TTL_MS);
  }

  const fresh = await loadFreshDiskCache(cache, now);
  if (fresh !== null) {
    processLog("debug", "Model catalog loaded from disk", { reason: "disk_cache_fresh" });
    return fresh;
  }

  const fetchStartedAt = Date.now();
  try {
    const response = await fetch(cache.sourceUrl, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!response.ok) {
      processLog("warn", "Model catalog fetch failed; falling back to disk", {
        reason: "http_status",
        status: response.status,
        durationMs: Date.now() - fetchStartedAt,
      });
      return loadFromDiskCache(cache, now + CACHE_TTL_MS);
    }

    const api = (await response.json()) as ModelsDevApi;
    if (!api || typeof api !== "object") {
      processLog("warn", "Model catalog fetch failed; falling back to disk", {
        reason: "invalid_payload",
        durationMs: Date.now() - fetchStartedAt,
      });
      return loadFromDiskCache(cache, now + CACHE_TTL_MS);
    }

    cache.data = buildData(api);
    cache.expiry = now + CACHE_TTL_MS;
    processLog("info", "Model catalog fetched", {
      providers: Object.keys(api).length,
      durationMs: Date.now() - fetchStartedAt,
    });
    await writeDiskCache(api, cache.path);
    return cache.data;
  } catch (error) {
    processLog("warn", "Model catalog fetch failed; falling back to disk", {
      reason: "request_failed",
      ...errorLogFields(error),
      durationMs: Date.now() - fetchStartedAt,
    });
    return loadFromDiskCache(cache, now + CACHE_TTL_MS);
  }
}

/**
 * Fetch the models.dev API and return the metadata map. Uses in-memory cache with TTL.
 * Returns null when models.dev is unavailable and nothing is cached (lenient — used for
 * best-effort metadata enrichment of dynamically fetched model lists).
 */
export async function getModelsDevMap(): Promise<Map<string, ModelsDevMetadata> | null> {
  const data = await loadModelsDevData();
  return data?.metadataMap ?? null;
}

/**
 * List the models of a provider from the models.dev catalog.
 *
 * Strict: throws when models.dev is unreachable (and nothing is cached) or when the
 * provider is missing from the catalog. Model listings for catalog-backed providers
 * fully depend on models.dev — there is no fallback by design.
 */
export async function getModelsDevProviderModels(
  providerId: string,
): Promise<readonly ModelsDevModelEntry[]> {
  const data = await loadModelsDevData();
  if (!data) {
    throw new Error(
      isOfflineMode()
        ? "Model catalog unavailable: JAZZ_OFFLINE is set and no cached catalog exists. Local providers (ollama, llamacpp, vllm, sglang) list models without the catalog."
        : "Could not load the model catalog from models.dev — check your network connection and try again",
    );
  }
  const entries = data.providerModels.get(providerId.toLowerCase().trim());
  if (!entries) {
    throw new Error(`Provider "${providerId}" was not found in the models.dev catalog`);
  }
  return entries;
}

/**
 * Look up metadata from an already-fetched map. Tries provider:model first if providerId given, then exact match then base name (without :tag).
 * Use this when you have the map from getModelsDevMap() to avoid async per-model lookups.
 *
 * `anyProvider: false` stops after the provider-scoped keys, for a caller that must know
 * whether the entry is this provider's own listing rather than another host's.
 */
export function getMetadataFromMap(
  map: Map<string, ModelsDevMetadata> | null,
  modelId: string,
  providerId?: string,
  options: { readonly anyProvider?: boolean } = {},
): ModelsDevMetadata | undefined {
  const meta = findMetadata(map, modelId, providerId, options);
  return meta !== undefined && providerId !== undefined && isZeroCostLocalModel(providerId, modelId)
    ? freeToRun(meta)
    : meta;
}

/**
 * A model served on this machine costs nothing, whatever a hosted listing of the same model
 * charges.
 */
function freeToRun(meta: ModelsDevMetadata): ModelsDevMetadata {
  return {
    ...meta,
    inputPricePerMillion: 0,
    outputPricePerMillion: 0,
    cacheReadPricePerMillion: 0,
  };
}

function findMetadata(
  map: Map<string, ModelsDevMetadata> | null,
  modelId: string,
  providerId: string | undefined,
  options: { readonly anyProvider?: boolean },
): ModelsDevMetadata | undefined {
  if (!map) {
    return undefined;
  }
  const normalizedModel = modelId.toLowerCase().trim();
  if (providerId) {
    const providerKey = providerId.toLowerCase().trim();
    for (const key of lookupKeys(normalizedModel)) {
      const meta = map.get(`${providerKey}:${key}`);
      if (meta) {
        return meta;
      }
    }
    if (options.anyProvider === false) {
      return undefined;
    }
  }
  for (const key of lookupKeys(modelId)) {
    const meta = map.get(key);
    if (meta) {
      return meta;
    }
  }
  return undefined;
}

/**
 * Look up metadata for a model by id. Optionally scope by provider for correct pricing.
 * Tries exact match then base name (without :tag). Returns undefined if not found or when models.dev is unavailable.
 */
export async function getModelsDevMetadata(
  modelId: string,
  providerId?: string,
): Promise<ModelsDevMetadata | undefined> {
  const map = await getModelsDevMap();
  return getMetadataFromMap(map, modelId, providerId);
}

/**
 * Synchronous cache-only lookup. Returns the metadata if the models-dev map
 * is already cached, or `undefined` when a network fetch would be needed.
 * Use this to avoid async work in hot rendering paths (e.g. cost display).
 */
export function getModelsDevMetadataSync(
  modelId: string,
  providerId?: string,
): ModelsDevMetadata | undefined {
  const cache = activeCache;
  if (
    cache === null ||
    cache.sourceUrl !== resolveApiUrl() ||
    cache.data === null ||
    Date.now() >= cache.expiry
  ) {
    return undefined;
  }
  return getMetadataFromMap(cache.data.metadataMap, modelId, providerId);
}

/**
 * Clear the in-memory cache (e.g. for tests).
 */
export function clearModelsDevCache(): void {
  activeCache = null;
}
