import { Injectable, Optional } from '@nestjs/common';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import type { InferenceBackend, LoadModelOptions } from './backend.interface';
import type { BackendHealthStatus, BackendResidency, BackendModelInfo, CuratedModel, PullProgress } from '@ci-hub/common/types';
import { KV_CACHE_SCALE } from './lemonade-kv-cache.util';
import axios from 'axios';
// Shared with the Lemonade backend: both mount the same AMD device nodes and
// so need the same host GIDs. See that module for the full rationale.
import { type DeviceGroupProbe, resolveAmdDeviceGroupIds } from './amd-device-groups.util';
import { QUARANTINE_STRIKES, ServingQuarantine } from './serving-quarantine';
import { type ContextCost, estimateContextCost, parseModelGeometry } from '../model-geometry.util';
import { canonicalModelId, sameModelId } from '@/common/helpers/hub-pool';
import { CURATED_MODELS } from '../catalog/curated-models';
import { isOllamaTagForCatalogModel } from '../model-availability.util';

/**
 * Ollama's own default `keep_alive`, the one a model loaded with none gets while `OLLAMA_KEEP_ALIVE`
 * is unset. What an unpinned model is set to when this node states no keep-alive of its own
 * (`inferenceOllamaKeepAlive`): the API does not say what the daemon runs.
 */
const OLLAMA_DEFAULT_KEEP_ALIVE = '5m';

/**
 * Whether `/api/ps` says the model is held until told otherwise (`keep_alive: -1`). Ollama 0.22.0
 * reports that as an expiry in 2319; older releases sent a zero-value time. `listResident` turns
 * both into null. A century out is neither a real expiry nor a typo.
 */
function heldForever(expiresAt: string | null | undefined): boolean {
  if (!expiresAt || expiresAt.startsWith('0001-01-01')) return true;
  const at = Date.parse(expiresAt);
  return !Number.isFinite(at) || at - Date.now() > 100 * 365 * 24 * 60 * 60 * 1000;
}

/**
 * How long a reading of `/api/version` stands before the health probe reads it again. The probe runs
 * every few seconds. The version changes only when Ollama itself is replaced.
 */
const VERSION_TTL_MS = 60_000;

/**
 * What an Ollama built from source without a release version reports (`version.Version`'s default).
 * Ollama skips its own `requires` check for it (`checkPullRequires` in `server/images.go`). Its registry
 * lets it pull too (ollama/ollama#6293). So it filters nothing.
 */
const OLLAMA_UNRELEASED_VERSION = '0.0.0';

/** MAJOR.MINOR.PATCH of an Ollama version (`0.40.21`, `v0.40.0-rc0`, `0.40.0-rc0-1-g75b9527`), or null when it has none. */
function releaseNumbers(version: string): [number, number, number] | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+]|$)/.exec(version.trim());
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

/**
 * Whether Ollama `version` may download a build that `requires` `minimum`, by Ollama's own check
 * (`checkPullRequires` in its `server/images.go`): release numbers are compared and a pre-release counts
 * as its release, so `0.30.9-rc1` downloads what `0.30.9` does (Ollama 0.40.0 and newer, ollama/ollama#18790).
 * A version without release numbers counts as new enough: the Hub does not hide rows on a guess.
 */
export function ollamaVersionAtLeast(version: string, minimum: string): boolean {
  const have = releaseNumbers(version);
  const need = releaseNumbers(minimum);
  if (!have || !need) return true;
  return (have[0] - need[0] || have[1] - need[1] || have[2] - need[2]) >= 0;
}

/** Each catalog Ollama tag's `requirements.minEngineVersion`, keyed by {@link canonicalModelId}. */
let minimumByTag: Map<string, string> | null = null;

/** Every catalog `backendModelId`, for the longest-match rule of {@link isOllamaTagForCatalogModel}. */
let catalogModelIds: string[] | null = null;

/**
 * Whether Ollama's tag `listed` holds catalog `modelId`, under the rule the Hub's installed checks use
 * (`isCatalogModelInstalled`): a quantized pull such as `gemma3:4b-it-qat` counts as the catalog's
 * `gemma3:4b` unless another catalog row spells that tag out.
 */
function listedTagHolds(listed: string, modelId: string): boolean {
  catalogModelIds ??= CURATED_MODELS.map((model) => model.backendModelId);
  return sameModelId(listed, modelId) || isOllamaTagForCatalogModel(listed, modelId, catalogModelIds);
}

/** The oldest Ollama that can download `modelId`, from the catalog; undefined for a tag it names none for. */
export function minimumOllamaFor(modelId: string): string | undefined {
  if (!minimumByTag) {
    minimumByTag = new Map();
    for (const model of CURATED_MODELS) {
      const minimum = model.requirements.minEngineVersion;
      if (model.backend === 'ollama' && minimum) minimumByTag.set(canonicalModelId(model.backendModelId), minimum);
    }
  }
  return minimumByTag.get(canonicalModelId(modelId));
}

/** Why an Ollama too old for `modelId` is not asked to download it. Plain text: it ends up in a toast. */
export function ollamaTooOldReason(version: string, modelId: string, minimum: string): string {
  return `Ollama ${version} is too old to download ${modelId}, which needs Ollama ${minimum} or newer. Update Ollama, or choose another model.`;
}

/** Candidate Ollama URLs ordered by likelihood inside a Docker container. */
const OLLAMA_FALLBACK_URLS = [
  'http://host.docker.internal:11434',
  'http://172.17.0.1:11434', // default Docker bridge gateway (Linux)
  'http://localhost:11434',
];

/** Extra deployment hints beyond the shared `{ rocmReady, unifiedMemory }` pair. */
export interface OllamaComposeOptions {
  rocmReady?: boolean;
  unifiedMemory?: boolean;
  /**
   * Numeric host GIDs owning `/dev/kfd` and `/dev/dri/*`; derived from `/dev` when omitted.
   * Supply these when generating the config somewhere other than the GPU host, where the
   * device nodes cannot be statted.
   */
  groupIds?: number[];
  /** Test seam for {@link resolveAmdDeviceGroupIds}. */
  deviceProbe?: DeviceGroupProbe;
}

@Injectable()
export class OllamaBackend implements InferenceBackend {
  readonly type = 'ollama' as const;
  private configuredUrl: string;
  /** Resolved URL after probing — updated once on first successful contact. */
  private resolvedUrl: string;
  private urlResolved = false;
  /**
   * Models this Ollama has listed but failed to serve. `/api/tags` cannot answer that question and
   * the only thing that can — asking it to generate — is exactly what a health poll must not do,
   * so the answer is accumulated from the requests that ran anyway. See {@link ServingQuarantine}.
   */
  private readonly quarantine = new ServingQuarantine();

  /**
   * `/api/show` + `/api/tags` describe files on disk and change only on a pull, so one read per
   * model per few minutes is plenty. Keyed by the exact tag asked for.
   */
  private readonly geometryCache = new Map<string, { at: number; cost: ContextCost | null }>();

  private static readonly GEOMETRY_TTL_MS = 5 * 60 * 1000;

  /** `/api/version` as last read at `url`; see {@link serverVersion}. */
  private engineVersion: { url: string; version: string; readAt: number } | null = null;
  /** The version read in flight, if any, so probes that arrive together send one request. */
  private versionRead: { url: string; promise: Promise<void> } | null = null;
  /** What `/api/tags` listed at `url` on the last health probe; see {@link offersModel}. */
  private onDisk: { url: string; ids: readonly string[] } | null = null;

  constructor(
    private readonly logger: LoggerService,
    @Optional() private readonly configuration?: ConfigurationService,
  ) {
    // OLLAMA_URL is injected by docker-compose as http://host.docker.internal:11434 (the Hub
    // container reaches the host's native Ollama over the host-gateway bridge). When the backend
    // runs directly on the host (`pnpm dev`), there is no compose env and no ci-hub-ollama
    // container, so default to the loopback address where a host Ollama listens.
    this.configuredUrl = process.env.OLLAMA_URL || 'http://localhost:11434';
    this.resolvedUrl = this.configuredUrl;
  }

  /**
   * Probe the configured URL and, on failure, try well-known fallback addresses.
   * Once a reachable URL is found it is cached for the lifetime of the process.
   */
  private async resolveUrl(): Promise<string> {
    if (this.urlResolved) return this.resolvedUrl;

    // Try configured URL first
    if (await this.probe(this.configuredUrl)) {
      this.urlResolved = true;
      return this.resolvedUrl;
    }

    // Try fallbacks (skip the configured one since we already tried it)
    for (const candidate of OLLAMA_FALLBACK_URLS) {
      if (candidate === this.configuredUrl) continue;
      if (await this.probe(candidate)) {
        this.logger.info(`[Ollama] Configured URL ${this.configuredUrl} unreachable — discovered Ollama at ${candidate}`);
        this.resolvedUrl = candidate;
        this.urlResolved = true;
        return this.resolvedUrl;
      }
    }

    // Nothing reachable — keep using configuredUrl so callers get meaningful errors
    this.logger.warn(`[Ollama] Could not reach Ollama at ${this.configuredUrl} or any fallback address`);
    return this.resolvedUrl;
  }

  private async probe(url: string): Promise<boolean> {
    try {
      const response = await axios.get(`${url}/api/version`, { timeout: 3000 });
      this.noteVersion(url, response?.data?.version);
      return true;
    } catch {
      return false;
    }
  }

  private noteVersion(url: string, version: unknown): void {
    if (typeof version === 'string' && version.trim()) this.engineVersion = { url, version: version.trim(), readAt: Date.now() };
  }

  /**
   * Read `/api/version` again when the last reading is older than {@link VERSION_TTL_MS} or was taken at
   * another address, or whatever its age when `force` is set. Never throws: a read that fails keeps the
   * last reading. The tags read beside it say whether Ollama answers at all.
   */
  private refreshVersion(url: string, force = false): Promise<void> {
    const last = this.engineVersion;
    if (!force && last && last.url === url && Date.now() - last.readAt < VERSION_TTL_MS) return Promise.resolve();
    if (this.versionRead?.url === url) return this.versionRead.promise;
    const promise = axios
      .get(`${url}/api/version`, { timeout: 5000 })
      .then((response) => this.noteVersion(url, response?.data?.version))
      .catch(() => undefined)
      .finally(() => {
        if (this.versionRead?.promise === promise) this.versionRead = null;
      });
    this.versionRead = { url, promise };
    return promise;
  }

  /** The version Ollama reported at the address the Hub uses now, or null before one has been read there. */
  serverVersion(): string | null {
    return this.engineVersion?.url === this.resolvedUrl ? this.engineVersion.version : null;
  }

  /**
   * Read `/api/version` now, past the minute a reading stands. A refusal that names the version calls
   * this first. The refusal asks the operator to update Ollama, so the retry that follows must not be
   * refused again on the reading from before the update. Never throws.
   */
  async refreshServerVersion(): Promise<void> {
    const before = this.engineVersion;
    const url = await this.resolveUrl();
    // A URL resolved just now was probed through `/api/version`, which noted the version.
    if (this.engineVersion !== before && this.engineVersion?.url === url) return;
    await this.refreshVersion(url, true);
  }

  /**
   * Whether this Ollama can supply `modelId`: it has it on disk, or it is new enough to download it.
   * Ollama's registry refuses a build whose config `requires` a newer Ollama with HTTP 412, so a tag
   * the catalog gives a `minEngineVersion` above this Ollama's version is not offered. Null until the
   * version has been read. Null as well for a build that reports {@link OLLAMA_UNRELEASED_VERSION}, so
   * callers keep their old behaviour instead of hiding rows.
   */
  offersModel(modelId: string): boolean | null {
    const version = this.serverVersion();
    if (!version || version === OLLAMA_UNRELEASED_VERSION) return null;
    if (this.onDisk?.url === this.resolvedUrl && this.onDisk.ids.some((id) => listedTagHolds(id, modelId))) return true;
    const minimum = minimumOllamaFor(modelId);
    return !minimum || ollamaVersionAtLeast(version, minimum);
  }

  /** Reset resolved URL so the next call re-probes. Called when a request fails with a network error. */
  private invalidateResolvedUrl(): void {
    this.urlResolved = false;
    this.resolvedUrl = this.configuredUrl;
  }

  /** URL exposed to app containers and external callers (compose / env contract). */
  getBaseUrl(): string {
    // Return the resolved URL if we've found one, otherwise the configured one.
    return this.resolvedUrl;
  }

  /** Ollama runs without an API key by default. */
  getApiKey(): string | undefined {
    return undefined;
  }

  /**
   * Reachability plus inventory — and, separately, which of that inventory this Ollama has been
   * caught unable to serve.
   *
   * `running`/`healthy` still mean only "the daemon answered", and `modelsLoaded` still means only
   * "on disk": both are what `/api/tags` can actually tell us, and the Hub's install and pull
   * decisions depend on them keeping that meaning. What changed is that they are no longer the
   * whole health contract. `/api/tags` will list a model whose every `/api/generate` returns
   * `model failed to load` — a real fleet node did exactly that — so callers choosing where to send
   * work must subtract {@link BackendHealthStatus.unservableModels} before they route.
   */
  async healthCheck(): Promise<BackendHealthStatus> {
    try {
      const url = await this.resolveUrl();
      // Beside the tags, so the version read (at most once a minute) never lengthens the probe.
      const [response] = await Promise.all([axios.get(`${url}/api/tags`, { timeout: 5000 }), this.refreshVersion(url)]);
      const models = response.data?.models ?? [];
      this.onDisk = { url, ids: models.map((m: { name: string }) => m.name) };
      // Residency is not a successful answer. A model that loads and then fails every request
      // is in /api/ps the whole time, so releasing it there skipped the backoff. Only a
      // completed request (or a load that actually returns) clears the quarantine.
      const unservableModels = this.quarantine.list();
      return {
        running: true,
        healthy: true,
        modelsLoaded: models.map((m: { name: string }) => m.name),
        // Omitted rather than empty, so a node with nothing withheld reports exactly what it did
        // before this signal existed.
        ...(unservableModels.length > 0 ? { unservableModels } : {}),
      };
    } catch (err) {
      this.invalidateResolvedUrl();
      return {
        running: false,
        healthy: false,
        modelsLoaded: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * Ollama reports fully-qualified tags (`gemma3:1b`); callers may hold either that or the bare name,
   * which means `:latest`. Not a prefix match: `qwen3` is not `qwen3:8b`, and a pin that took one for
   * the other recorded a model Ollama did not hold (see {@link setResidentKeepAlive}).
   */
  private matchesModel(reportedName: string, modelId: string): boolean {
    return sameModelId(reportedName, modelId);
  }

  /**
   * Record that a request for `modelId` failed in a way that says this engine cannot serve it —
   * the caller's own verdict, since the engine will not volunteer one. Callers should pass only
   * server-side rejections: a connection error means the whole daemon is unreachable, which
   * `healthCheck` already reports, and holding a model responsible for it would outlive the outage.
   */
  noteServingFailure(modelId: string, reason: string): boolean {
    return this.recordServingFailure(modelId, reason);
  }

  /**
   * Record that `modelId` was served. Clears its strikes and its backoff — recovery must not have
   * to wait out a penalty. True when the model was withheld until this call, which is the only
   * case a routing-side cache of `healthCheck()` has to be told about; clearing strikes that had
   * not reached the threshold changes nothing routing could see.
   */
  noteServingSuccess(modelId: string): boolean {
    const wasWithheld = this.quarantine.isWithheld(modelId);
    if (this.quarantine.recordSuccess(modelId)) {
      this.logger.info(`[Ollama] Model ${modelId} served again — no longer withheld from routing`);
    }
    return wasWithheld;
  }

  /** True on the observation that withheld the model, false for a strike that did not reach the threshold. */
  private recordServingFailure(modelId: string, reason: string, weight?: number): boolean {
    const decision = this.quarantine.recordFailure(modelId, reason, weight);
    if (decision.withheld) {
      this.logger.warn(
        `[Ollama] Model ${modelId} is listed by /api/tags but failed to serve (${reason}); withholding it from routing for ${Math.round(decision.forMs / 1000)}s`,
      );
      return true;
    }
    this.logger.debug(`[Ollama] Model ${modelId} failed to serve (${reason}); strike ${decision.strikes} of ${QUARANTINE_STRIKES}`);
    return false;
  }

  /**
   * What one token of context costs this model on this engine, for the context ladder — from
   * `/api/show`'s attention geometry, tightened by `/api/ps` when the model happens to be loaded.
   * Null when the engine cannot describe the model (not pulled, unreachable, no geometry); the
   * ladder then keeps its fixed heuristic. Never throws.
   */
  /**
   * The share of the 16-bit KV cost an Ollama model costs here: the scale of the cache this node's Ollama
   * runs, as the operator stated it (`inferenceOllamaKvCacheType`, the daemon's `OLLAMA_KV_CACHE_TYPE`,
   * which the API does not expose). Server-wide, so the same for every model; 1 when not stated.
   */
  kvCacheScale(model: CuratedModel): number {
    if (model.backend !== 'ollama') return 1;
    let stated: string | null | undefined;
    try {
      stated = this.configuration?.getInferencePreferences()?.ollamaKvCacheType;
    } catch {
      return 1;
    }
    return stated === 'q8_0' || stated === 'q4_0' ? KV_CACHE_SCALE[stated] : 1;
  }

  async contextCostForModel(modelId: string): Promise<ContextCost | null> {
    const cached = this.geometryCache.get(modelId);
    if (cached && Date.now() - cached.at < OllamaBackend.GEOMETRY_TTL_MS) {
      return cached.cost;
    }
    let cost: ContextCost | null = null;
    try {
      const url = await this.resolveUrl();
      const [show, tags, resident] = await Promise.all([
        axios.post(`${url}/api/show`, { model: modelId }, { timeout: 10000 }),
        this.listModels(),
        this.listResident(),
      ]);
      const geometry = parseModelGeometry(show.data?.model_info as Record<string, unknown> | undefined);
      const onDisk = tags.find((m) => sameModelId(m.id, modelId));
      const loaded = resident.models?.find((m) => sameModelId(m.id, modelId));
      const sighting =
        loaded && loaded.contextLength != null && loaded.engineGpuBytes != null
          ? { contextLength: loaded.contextLength, vramBytes: loaded.engineGpuBytes }
          : null;
      cost = estimateContextCost({ geometry, weightBytes: onDisk?.size ?? null, sighting });
      if (cost) {
        this.logger.debug(
          `[Ollama] ${modelId}: ${cost.kvMbPerToken.toFixed(4)} MB per token of context (${cost.source}` +
            `${cost.weightMb == null ? '' : `, weights ${Math.round(cost.weightMb)} MB`})`,
        );
      }
    } catch (err) {
      this.logger.debug(`[Ollama] Could not describe ${modelId} for context sizing: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.geometryCache.set(modelId, { at: Date.now(), cost });
    return cost;
  }

  /**
   * The context window Ollama currently holds `modelId` at, from `/api/ps` `context_length`, or
   * null when the model is not resident or the engine cannot be asked. Never cached: it changes
   * with every load, which is exactly what a handout compares itself against (see
   * `describeContextHandout`). Note it is whatever the LAST request asked for, not the daemon's
   * `OLLAMA_CONTEXT_LENGTH` — the API does not expose that — so it says "this handout will reload
   * the model", never "this is the right size". Never throws.
   */
  async residentContextLength(modelId: string): Promise<number | null> {
    const resident = await this.listResident();
    const loaded = resident.models?.find((m) => sameModelId(m.id, modelId));
    return loaded?.contextLength != null && loaded.contextLength > 0 ? loaded.contextLength : null;
  }

  async listModels(): Promise<BackendModelInfo[]> {
    try {
      const url = await this.resolveUrl();
      const response = await axios.get(`${url}/api/tags`, { timeout: 10000 });
      const models = response.data?.models ?? [];
      return models.map((m: { name: string; size: number; details?: { family?: string } }) => ({
        id: m.name,
        name: m.name,
        size: m.size || 0,
        // Hardcoded, and it means "in this engine's inventory", NOT resident in VRAM:
        // `/api/tags` lists what is on disk and says nothing about what is loaded. Residency
        // is only knowable from `/api/ps`.
        // Callers that surface this to a user must not call it "loaded".
        loaded: true,
      }));
    } catch {
      this.invalidateResolvedUrl();
      return [];
    }
  }

  /**
   * Download `modelId`, reporting each progress line. When `signal` aborts, the Hub hangs up and this
   * rejects with "Stopped downloading <model>". Ollama stops a blob's download once no client waits on
   * it but keeps what it fetched (`<blob>-partial` and `-partial-<n>` beside its blobs): the next pull
   * of the model resumes from there. Ollama deletes them on its next start once they are an hour
   * old (`PruneLayers`, unless `OLLAMA_NOPRUNE` is set).
   */
  async pullModel(modelId: string, onProgress?: (progress: PullProgress) => void, signal?: AbortSignal): Promise<void> {
    const stopped = () => new Error(`Stopped downloading ${modelId}`);
    if (signal?.aborted) throw stopped();
    this.logger.info(`[Ollama] Pulling model: ${modelId}`);
    const minimum = minimumOllamaFor(modelId);
    if (minimum && this.offersModel(modelId) === false) {
      // Refused here rather than sent: the registry's 412 reaches the Hub only after the request.
      // Read again first, so an Ollama updated within the last minute is not refused on the old reading.
      await this.refreshServerVersion();
      const version = this.serverVersion();
      if (version && this.offersModel(modelId) === false) throw new Error(ollamaTooOldReason(version, modelId, minimum));
    }

    try {
      const url = await this.resolveUrl();
      // With the signal, axios closes the connection on abort, before or after Ollama has answered.
      const response = await axios.post(
        `${url}/api/pull`,
        { name: modelId, stream: true },
        { responseType: 'stream', timeout: 0, ...(signal ? { signal } : {}) },
      );

      await new Promise<void>((resolve, reject) => {
        // Ollama's /api/pull streams NDJSON with HTTP 200 even on failure: a failed pull is
        // delivered as a line like {"error":"pull model manifest: 412: ..."} rather than an HTTP
        // error, and a successful pull terminates with {"status":"success"}. We must inspect the
        // stream — resolving purely on 'end' reports a failed pull as success.
        let streamError: string | null = null;
        let sawSuccess = false;

        const handleLine = (line: string) => {
          let data: { status?: string; error?: string; digest?: string; total?: number; completed?: number };
          try {
            data = JSON.parse(line);
          } catch {
            return; // Ignore parse errors in stream
          }

          if (typeof data.error === 'string' && data.error.length > 0) {
            streamError = data.error;
            return;
          }

          if (data.status === 'success') {
            sawSuccess = true;
          }

          const total = data.total || 0;
          const completed = data.completed || 0;
          const percent = total > 0 ? Math.round((completed / total) * 100) : 0;
          onProgress?.({
            status: data.status || 'pulling',
            digest: data.digest,
            total,
            completed,
            percent,
          });
        };

        // A single JSON object can be split across chunk boundaries, so buffer partial lines
        // and only parse complete (newline-terminated) ones — otherwise a split `success`/`error`
        // line would be dropped and silently flip the resolve/reject decision.
        let buffer = '';
        response.data.on('data', (chunk: Buffer) => {
          buffer += chunk.toString();
          const segments = buffer.split('\n');
          // The last segment may be an incomplete line — keep it buffered for the next chunk.
          buffer = segments.pop() ?? '';
          for (const segment of segments) {
            const line = segment.trim();
            if (line) handleLine(line);
          }
        });
        response.data.on('end', () => {
          const remaining = buffer.trim();
          if (remaining) handleLine(remaining);
          if (streamError) {
            reject(new Error(streamError));
            return;
          }
          if (!sawSuccess) {
            reject(new Error(`Ollama pull stream ended without a success status for ${modelId}`));
            return;
          }
          this.logger.info(`[Ollama] Model pulled: ${modelId}`);
          resolve();
        });
        response.data.on('error', (streamErr: Error) => {
          if (signal?.aborted) {
            reject(stopped());
            return;
          }
          this.logger.error(`[Ollama] Pull stream failed for ${modelId}: ${streamErr.message}`);
          reject(streamErr);
        });
      });
    } catch (err) {
      if (signal?.aborted) {
        // Asked for, not a failure: Ollama is still there at the same address.
        this.logger.info(`[Ollama] Stopped downloading ${modelId}`);
        throw stopped();
      }
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`[Ollama] Pull failed for ${modelId}: ${msg}`);
      this.invalidateResolvedUrl();
      throw err;
    }
  }

  async loadModel(modelId: string, options?: LoadModelOptions): Promise<void> {
    const window = options?.embedding || !options?.contextLength ? null : options.contextLength;
    this.logger.info(`[Ollama] Loading model: ${modelId}${window ? ` at num_ctx ${window}` : ''}`);
    try {
      const url = await this.resolveUrl();
      if (options?.embedding) {
        await axios.post(`${url}/api/embed`, { model: modelId, input: '', keep_alive: -1 }, { timeout: 120000 });
      } else {
        // `num_ctx` holds only until a request names a different one — or names none, which reloads
        // at Ollama's own default (measured 2026-09-29: an 8192 load went to 32768 on the next `/v1`
        // call). So the router sends the window of the request the load is for — none at all for a
        // `/v1` one — and its own handout window only for an operator's pin or load.
        const body = { model: modelId, prompt: '', keep_alive: -1, ...(window ? { options: { num_ctx: window } } : {}) };
        await axios.post(`${url}/api/generate`, body, { timeout: 120000 });
      }
      this.logger.info(`[Ollama] Model loaded and pinned: ${modelId}`);
      // The strongest proof available that this model serves here — it just did the hard part.
      this.noteServingSuccess(modelId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`[Ollama] Failed to load model ${modelId}: ${msg}`);
      // A load that the *engine* rejected is decisive on its own: this request asked it to do
      // nothing but load the model, so there is no other reading. A transport failure is not —
      // that is the daemon being unreachable, which healthCheck reports, and pinning it on the
      // model would outlive the outage.
      if (axios.isAxiosError(err) && err.response) {
        this.recordServingFailure(modelId, `load returned HTTP ${err.response.status}`, QUARANTINE_STRIKES);
      }
      this.invalidateResolvedUrl();
      throw err;
    }
  }

  /**
   * How long Ollama keeps a model it already holds: `pinned` is `keep_alive: -1`, `default` is the
   * daemon's keep-alive when the operator stated it (`defaultSeconds`, from `inferenceOllamaKeepAlive`)
   * and {@link OLLAMA_DEFAULT_KEEP_ALIVE} when not. Every Hub load holds a model at -1 (see {@link loadModel}), so
   * after an unpin it stayed in memory, `ollama ps` saying Forever, until something unloaded it. And a
   * pin of a model already in memory loaded nothing, so a model Ollama had loaded with its usual
   * expiry stayed on it, pinned or not.
   *
   * Only for a model `/api/ps` lists, because the same empty request for one that is not in memory
   * would load it. For a text model it names the window the model is resident at, because a request
   * that names none reloads it at Ollama's default (see {@link loadModel}). An embedder's load names no
   * window, so its request names none either. It names the keep_alive too: a request
   * that names none leaves a loaded model's as it is, which on Ollama 0.22.0 kept an unpinned model at
   * Forever. A model already on the asked-for side (held, or with a finite expiry) gets no request.
   */
  async setResidentKeepAlive(
    modelId: string,
    keep: 'pinned' | 'default',
    options?: { embedding?: boolean; defaultSeconds?: number | null },
  ): Promise<'set' | 'not-resident' | 'unreachable'> {
    const residency = await this.listResident();
    if (residency.models === null) {
      this.logger.warn(`[Ollama] Could not set ${modelId}'s keep_alive: /api/ps did not answer (${residency.error ?? 'unreachable'})`);
      return 'unreachable';
    }
    const resident = residency.models.find((m) => sameModelId(m.id, modelId));
    if (!resident) {
      return 'not-resident';
    }
    const stated = options?.defaultSeconds;
    const keepAlive = keep === 'pinned' ? -1 : typeof stated === 'number' ? stated : OLLAMA_DEFAULT_KEEP_ALIVE;
    if (heldForever(resident.expiresAt) === (keepAlive === -1)) {
      return 'set';
    }
    const url = await this.resolveUrl();
    // Like the load each request matches: a text model's names the window it runs at, an embedder's
    // names none (see loadModel). A request whose options differ from its load reloads it.
    const window =
      !options?.embedding && resident.contextLength && resident.contextLength > 0 ? { options: { num_ctx: resident.contextLength } } : {};
    try {
      if (options?.embedding) {
        await axios.post(`${url}/api/embed`, { model: resident.id, input: '', keep_alive: keepAlive, ...window }, { timeout: 30000 });
      } else {
        await axios.post(`${url}/api/generate`, { model: resident.id, prompt: '', keep_alive: keepAlive, ...window }, { timeout: 30000 });
      }
    } catch (err) {
      // Like a failed load or unload: the next call re-resolves the daemon's URL.
      this.invalidateResolvedUrl();
      throw err;
    }
    this.logger.info(`[Ollama] ${resident.id} now has keep_alive ${keepAlive}`);
    return 'set';
  }

  async unloadModel(modelId: string, options?: { embedding?: boolean }): Promise<void> {
    this.logger.info(`[Ollama] Unloading model: ${modelId}`);
    try {
      await this.requestUnload(await this.resolveUrl(), modelId, options);
      this.logger.info(`[Ollama] Model unloaded: ${modelId}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`[Ollama] Failed to unload model ${modelId}: ${msg}`);
      this.invalidateResolvedUrl();
      throw err;
    }
  }

  /** Ollama has no unload call, only a request with `keep_alive: 0`, which can load a model that is not in memory first. */
  private async requestUnload(url: string, modelId: string, options?: { embedding?: boolean }): Promise<void> {
    if (options?.embedding) {
      await axios.post(`${url}/api/embed`, { model: modelId, input: '', keep_alive: 0 }, { timeout: 30000 });
    } else {
      await axios.post(`${url}/api/generate`, { model: modelId, prompt: '', keep_alive: 0 }, { timeout: 30000 });
    }
  }

  /** The names in `/api/ps` at `OLLAMA_URL` alone. It tries no fallback. A failure resolves nothing anew. */
  async residentAtConfiguredEndpoint(): Promise<string[] | null> {
    try {
      const response = await axios.get(`${this.configuredUrl}/api/ps`, { timeout: 5000 });
      const models: unknown = response.data?.models;
      if (!Array.isArray(models)) return null;
      return models.map((model: { name?: unknown; model?: unknown }) => String(model?.name ?? model?.model ?? '')).filter(Boolean);
    } catch {
      return null;
    }
  }

  async unloadAtConfiguredEndpoint(modelId: string, options?: { embedding?: boolean }): Promise<void> {
    this.logger.info(`[Ollama] Unloading model at ${this.configuredUrl}: ${modelId}`);
    await this.requestUnload(this.configuredUrl, modelId, options);
    this.logger.info(`[Ollama] Model unloaded: ${modelId}`);
  }

  /**
   * What Ollama currently holds in memory, from `/api/ps`.
   *
   * This is the one engine in the fleet that will state residency directly, and the gap it
   * closes is not small: measured on a live node, `/api/tags` listed 11 models while
   * `/api/ps` reported zero resident.
   *
   * `size_vram` is carried as `engineGpuBytes`, NOT as VRAM. It is the scheduler's
   * GPU-backend allocation: on beta-max ollama reported 7319 MiB for a 9B model on a card
   * with 2048 MB of VRAM, the remainder living in host RAM through GTT. See the field's doc.
   *
   * A failure is `unreachable` with `models: null`, never an empty list: "the engine did not
   * answer" and "the engine has nothing loaded" must not collapse into the same reading.
   */
  async listResident(): Promise<BackendResidency> {
    try {
      const url = await this.resolveUrl();
      const response = await axios.get(`${url}/api/ps`, { timeout: 5000 });
      const models = (response.data?.models ?? []) as {
        name?: string;
        model?: string;
        size?: number;
        size_vram?: number;
        expires_at?: string;
        context_length?: number;
        details?: { quantization_level?: string };
      }[];

      return {
        backend: this.type,
        source: 'measured',
        models: models.map((entry) => ({
          id: entry.name ?? entry.model ?? 'unknown',
          engineGpuBytes: typeof entry.size_vram === 'number' ? entry.size_vram : null,
          totalBytes: typeof entry.size === 'number' ? entry.size : null,
          // A pinned model (`keep_alive: -1`) has no expiry: older Ollama sends the zero time,
          // 0.22.0 and later a date in 2319. Passed on, the far date reads "Unloads in 106751 d".
          expiresAt: entry.expires_at && !heldForever(entry.expires_at) ? entry.expires_at : null,
          contextLength: typeof entry.context_length === 'number' ? entry.context_length : null,
          quantization: entry.details?.quantization_level ?? null,
        })),
      };
    } catch (err) {
      this.invalidateResolvedUrl();

      return {
        backend: this.type,
        source: 'unreachable',
        models: null,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async isModelLoaded(modelId: string): Promise<boolean> {
    try {
      const url = await this.resolveUrl();
      const response = await axios.get(`${url}/api/ps`, { timeout: 5000 });
      const models = response.data?.models ?? [];
      return models.some((m: { name: string }) => this.matchesModel(m.name, modelId));
    } catch {
      this.invalidateResolvedUrl();
      return false;
    }
  }

  /**
   * `options.rocmReady` selects the AMD GPU-runtime variant: the `:rocm` tag when /dev/kfd
   * passthrough is confirmed working, otherwise the default tag. The default tag isn't CPU-only
   * on AMD — Ollama bundles a Vulkan (RADV/Mesa) ggml backend in it that auto-activates whenever
   * GPU devices are passed through (no separate "vulkan" tag exists), so it's the correct choice
   * for AMD hosts where ROCm isn't ready yet. See https://docs.ollama.com/docker#vulkan-support.
   */
  getDockerImage(options?: { rocmReady?: boolean }): string {
    return options?.rocmReady ? 'ollama/ollama:rocm' : 'ollama/ollama:latest';
  }

  /**
   * `options.rocmReady` mirrors HardwareProfile.gpu.hostRocmKfdAvailable — pass it through so the
   * `amd` branch below picks the matching image (see getDockerImage). `options.unifiedMemory`
   * mirrors HardwareProfile.gpu.unifiedMemory (true for the Strix Halo APU): when set alongside a
   * not-ready rocmReady, it forces llama.cpp's Vulkan backend to allocate from GTT/system RAM
   * instead of the small carved-out VRAM window unified-memory APUs expose by default — mirroring
   * the community amd-strix-halo-toolboxes / llama-vulkan-strix setups. Discrete AMD GPUs have
   * real dedicated VRAM, so this must NOT be set for them.
   *
   * `options.groupIds` / `options.deviceProbe` only affect the `amd` branch; see the comment
   * there for why group *names* cannot be used.
   */
  getComposeConfig(gpuVendor: string, options?: OllamaComposeOptions): Record<string, unknown> {
    const base: Record<string, unknown> = {
      image: this.getDockerImage(options),
      container_name: 'ci-hub-ollama',
      restart: 'unless-stopped',
      ports: ['11434:11434'],
      volumes: ['ollama-data:/root/.ollama'],
    };

    if (gpuVendor === 'nvidia') {
      base.deploy = {
        resources: {
          reservations: { devices: [{ capabilities: ['gpu'], count: 'all' }] },
        },
      };
      base.runtime = 'nvidia';
    } else if (gpuVendor === 'amd') {
      base.devices = ['/dev/kfd', '/dev/dri'];

      // `group_add: ['video', 'render']` is a silent failure: Docker resolves those *names*
      // against the **container's** /etc/group (render is typically GID 109), not the host's,
      // where the group owning /dev/kfd and /dev/dri/renderD128 is site-specific — 990 across
      // the Strix Halo fleet, with video at 44. The container joined a group granting nothing
      // and every GPU device open failed with EACCES, which on this backend reads as Ollama
      // silently running on CPU. Stat the nodes the service actually mounts instead.
      const groupIds = options?.groupIds ?? resolveAmdDeviceGroupIds(options?.deviceProbe);
      if (groupIds.length > 0) {
        base.group_add = groupIds.map(String);
      } else {
        // Degrade like Lemonade rather than throw. Ollama is
        // the default backend and the most widely deployed, it serves perfectly well on CPU, and
        // its container runs as root (note the /root/.ollama volume) where Docker's default
        // CAP_DAC_OVERRIDE means group membership is not the only path to the device nodes. This
        // method is itself built on degrading rather than failing — an AMD host without working
        // ROCm passthrough gets the Vulkan-bundled default tag out of getDockerImage above, not
        // an error — so throwing here would contradict its own posture, and would
        // turn "the GPU may be unavailable" into "no config at all" for any caller evaluating
        // this away from the GPU host. What it never does is emit the names: a group that
        // silently grants nothing is worse than no group at all.
        this.logger.warn(
          '[Ollama] Could not derive host GIDs for /dev/kfd and /dev/dri, so the AMD compose config omits group_add. ' +
            'If the container is run as a non-root user it will fail to open the GPU devices and fall back to CPU — ' +
            'generate this on the GPU host, or pass groupIds explicitly.',
        );
      }

      if (!options?.rocmReady && options?.unifiedMemory) {
        base.environment = { GGML_VK_PREFER_HOST_MEMORY: '1' };
      }
    }

    return base;
  }
}
