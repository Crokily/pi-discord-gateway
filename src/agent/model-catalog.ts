import { execFile, spawnSync } from 'node:child_process';
import { SettingsManager } from '@earendil-works/pi-coding-agent';
import { minimatch } from 'minimatch';
import { config, currentPiBin } from '../config.js';
import { THINKING_LEVELS, type ThinkingLevel } from '../types.js';
import { hermitLevels } from './hermit-thinking.js';
import { resolvePiSpawn } from './pi-spawn.js';

const CACHE_TTL_MS = 30_000;
// A hung `pi --list-models` (broken wrapper, stuck provider lookup) must not
// block gateway startup or the event loop indefinitely.
const LIST_MODELS_TIMEOUT_MS = 15_000;
const modelVersionOrder = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

export interface AvailableModelInfo {
  ref: string;
  provider: string;
  id: string;
  name: string;
  reasoning: boolean;
  supportsXhigh: boolean;
}

interface ModelCache {
  loadedAt: number;
  cwd: string;
  models: AvailableModelInfo[];
}

const cacheByCwd = new Map<string, ModelCache>();
const refreshesByCwd = new Map<string, Promise<ModelCache>>();
const lastFailedRefreshByCwd = new Map<string, number>();
const FAILED_REFRESH_RETRY_MS = 1_000;

export interface ModelListOptions {
  forceRefresh?: boolean;
  allowStale?: boolean;
  cwd?: string;
  /** Fail a model mutation instead of trusting a stale catalog after CLI failure. */
  requireSuccess?: boolean;
}

export function listAvailableModels(options?: ModelListOptions): AvailableModelInfo[] {
  const cwd = options?.cwd ?? process.cwd();
  // Explicit synchronous refresh is reserved for CLI setup and pre-connect startup.
  // A live message/status request must never synchronously start a pi subprocess.
  if (options?.forceRefresh) return loadModelCatalog(true, cwd, false).models;
  const cached = cacheByCwd.get(cwd);
  if (!cached || (!options?.allowStale && isModelCatalogStale(cwd))) {
    void refreshModelCatalog({ cwd }).catch(() => {});
  }
  return cached?.models ?? [];
}

/** Non-blocking discovery for every live Discord request, with one refresh per cwd. */
export async function refreshModelCatalog(
  options?: ModelListOptions,
): Promise<AvailableModelInfo[]> {
  const cwd = options?.cwd ?? process.cwd();
  const catalog = await loadModelCatalogAsync(
    options?.forceRefresh ?? false,
    cwd,
    options?.allowStale ?? false,
  );
  if (options?.requireSuccess && lastFailedRefreshByCwd.has(cwd)) {
    throw new Error('Could not verify available models with pi');
  }
  return catalog.models;
}

export function hasCachedModelCatalog(cwd: string): boolean {
  return cacheByCwd.has(cwd);
}

export function isModelCatalogStale(cwd: string): boolean {
  const cached = cacheByCwd.get(cwd);
  return !cached || Date.now() - cached.loadedAt >= CACHE_TTL_MS;
}

/**
 * Return the models exposed by pi's configured enabledModels scope.
 * An absent or empty scope preserves the existing all-available-models behavior.
 */
export async function listSelectableModels(
  options?: ModelListOptions,
): Promise<AvailableModelInfo[]> {
  const cwd = options?.cwd ?? process.cwd();
  const catalog = await loadModelCatalogAsync(
    options?.forceRefresh ?? false,
    cwd,
    options?.allowStale ?? false,
  );
  if (options?.requireSuccess && lastFailedRefreshByCwd.has(cwd)) {
    throw new Error('Could not verify available models with pi');
  }
  const settingsManager = SettingsManager.create(cwd);
  const patterns = settingsManager.getEnabledModels();

  if (!patterns?.length) {
    return catalog.models;
  }

  return resolveEnabledModelScope(patterns, catalog.models);
}

export function resolveModelReference(
  ref: string,
  models = listAvailableModels(),
): AvailableModelInfo | undefined {
  const raw = ref.trim();
  if (!raw) return undefined;

  const lower = raw.toLowerCase();
  const normalized = normalize(raw);

  // 1) Exact canonical ref
  let match = models.find((m) => m.ref.toLowerCase() === lower);
  if (match) return match;

  // 2) Exact id / exact name
  match = models.find((m) => m.id.toLowerCase() === lower || m.name.toLowerCase() === lower);
  if (match) return match;

  // 3) Exact normalized match (handles 4.6 vs 4-6)
  match = models.find(
    (m) =>
      normalize(m.ref) === normalized ||
      normalize(m.id) === normalized ||
      normalize(m.name) === normalized,
  );
  if (match) return match;

  // 4) Partial normalized match
  const partialMatches = models.filter(
    (m) =>
      normalize(m.ref).includes(normalized) ||
      normalize(m.id).includes(normalized) ||
      normalize(m.name).includes(normalized),
  );

  if (partialMatches.length === 0) return undefined;

  // Prefer exact startsWith on canonical ref, otherwise the first sorted match.
  partialMatches.sort(
    (a, b) => scoreModelMatch(b, raw) - scoreModelMatch(a, raw) || a.ref.localeCompare(b.ref),
  );
  return partialMatches[0];
}

export async function autocompleteModels(
  query: string,
  limit = 25,
  options?: ModelListOptions,
): Promise<AvailableModelInfo[]> {
  const models = await listSelectableModels(options);
  const trimmed = query.trim();
  if (!trimmed) {
    // Discord accepts at most 25 autocomplete choices. Alphabetical order hides
    // newly-added model generations once the catalog grows past that limit, so
    // show newer model IDs first while retaining a deterministic ref tie-break.
    return [...models]
      .sort((a, b) => modelVersionOrder.compare(b.id, a.id) || a.ref.localeCompare(b.ref))
      .slice(0, limit);
  }

  const normalized = normalize(trimmed);
  return models
    .filter(
      (m) =>
        normalize(m.ref).includes(normalized) ||
        normalize(m.id).includes(normalized) ||
        normalize(m.name).includes(normalized),
    )
    .sort(
      (a, b) =>
        scoreModelMatch(b, trimmed) - scoreModelMatch(a, trimmed) || a.ref.localeCompare(b.ref),
    )
    .slice(0, limit);
}

export function isThinkingLevel(value: string): value is ThinkingLevel {
  return (THINKING_LEVELS as readonly string[]).includes(value);
}

export function thinkingChoices(model?: AvailableModelInfo): readonly ThinkingLevel[] {
  const levels = model && hermitLevels(model.ref);
  if (levels) return model.reasoning ? levels : [];
  return THINKING_LEVELS.filter(
    (level) =>
      level !== 'max' &&
      (!model ||
        level === 'off' ||
        (model.reasoning && (level !== 'xhigh' || model.supportsXhigh))),
  );
}

export interface ThinkingResolution {
  requested: ThinkingLevel;
  effective: ThinkingLevel;
  adjusted: boolean;
  reason?: 'non_reasoning' | 'xhigh_to_high';
}

export function resolveThinkingForModel(
  model: AvailableModelInfo | undefined,
  desired: ThinkingLevel,
): ThinkingResolution {
  if (!model || hermitLevels(model.ref)) {
    return { requested: desired, effective: desired, adjusted: false };
  }

  if (!model.reasoning && desired !== 'off') {
    return {
      requested: desired,
      effective: 'off',
      adjusted: true,
      reason: 'non_reasoning',
    };
  }

  if (desired === 'xhigh' && !model.supportsXhigh) {
    return {
      requested: desired,
      effective: 'high',
      adjusted: true,
      reason: 'xhigh_to_high',
    };
  }

  return { requested: desired, effective: desired, adjusted: false };
}

export function toModelChoiceName(model: AvailableModelInfo): string {
  const label = model.name && model.name !== model.id ? `${model.ref} — ${model.name}` : model.ref;
  return label.length > 100 ? `${label.slice(0, 97)}...` : label;
}

function resolveEnabledModelScope(
  patterns: string[],
  models: AvailableModelInfo[],
): AvailableModelInfo[] {
  const scopedModels: AvailableModelInfo[] = [];

  for (const pattern of patterns) {
    if (hasGlobCharacters(pattern)) {
      const globPattern = stripThinkingLevel(pattern);
      const matches = models.filter((model) =>
        [`${model.provider}/${model.id}`, model.id].some((ref) =>
          minimatch(ref, globPattern, { nocase: true }),
        ),
      );

      for (const model of matches) {
        addUniqueModel(scopedModels, model);
      }
      continue;
    }

    const model = resolveScopePattern(pattern, models);
    if (model) {
      addUniqueModel(scopedModels, model);
    }
  }

  return scopedModels;
}

function resolveScopePattern(
  pattern: string,
  models: AvailableModelInfo[],
): AvailableModelInfo | undefined {
  const exact = findExactScopeMatch(pattern, models);
  if (exact) return exact;

  const partialMatches = models.filter(
    (model) =>
      model.id.toLowerCase().includes(pattern.toLowerCase()) ||
      model.name?.toLowerCase().includes(pattern.toLowerCase()),
  );
  if (partialMatches.length > 0) {
    const aliases = partialMatches.filter((model) => !/-\d{8}$/.test(model.id));
    return (aliases.length > 0 ? aliases : partialMatches).sort((a, b) =>
      b.id.localeCompare(a.id),
    )[0];
  }

  const colonIndex = pattern.lastIndexOf(':');
  if (colonIndex !== -1) {
    return resolveScopePattern(pattern.slice(0, colonIndex), models);
  }

  return undefined;
}

function findExactScopeMatch(
  pattern: string,
  models: AvailableModelInfo[],
): AvailableModelInfo | undefined {
  const normalized = pattern.trim().toLowerCase();
  const canonicalMatches = models.filter(
    (model) => `${model.provider}/${model.id}`.toLowerCase() === normalized,
  );
  if (canonicalMatches.length === 1) return canonicalMatches[0];
  if (canonicalMatches.length > 1) return undefined;

  const idMatches = models.filter((model) => model.id.toLowerCase() === normalized);
  return idMatches.length === 1 ? idMatches[0] : undefined;
}

function stripThinkingLevel(pattern: string): string {
  const colonIndex = pattern.lastIndexOf(':');
  if (colonIndex === -1) return pattern;

  const suffix = pattern.slice(colonIndex + 1);
  return isThinkingLevel(suffix) ? pattern.slice(0, colonIndex) : pattern;
}

function hasGlobCharacters(pattern: string): boolean {
  return pattern.includes('*') || pattern.includes('?') || pattern.includes('[');
}

function addUniqueModel(models: AvailableModelInfo[], candidate: AvailableModelInfo): void {
  if (!models.some((model) => model.provider === candidate.provider && model.id === candidate.id)) {
    models.push(candidate);
  }
}

function loadModelCatalog(forceRefresh: boolean, cwd: string, allowStale: boolean): ModelCache {
  const now = Date.now();
  const cached = cacheByCwd.get(cwd);

  if (!forceRefresh && cached && (allowStale || now - cached.loadedAt < CACHE_TTL_MS)) {
    return cached;
  }

  // pi-coding-agent 0.84.x no longer exposes the old synchronous AuthStorage ->
  // ModelRegistry construction path from the package root. piscord's CLI
  // model-list parser is synchronous and already mirrors the actual pi
  // invocation, so use it as the startup-safe source of selectable models.
  const sdkModels: AvailableModelInfo[] = [];
  const cliModels = listModelsFromPiCli(currentPiBin(), cwd);
  const models = mergeModelMetadata(cliModels ?? sdkModels, sdkModels).sort((a, b) =>
    a.ref.localeCompare(b.ref),
  );

  const refreshed = { loadedAt: now, cwd, models };
  cacheByCwd.set(cwd, refreshed);
  return refreshed;
}

function modelListCommand(piBin: string): { bin: string; args: string[] } {
  const cliArgs = ['--list-models'];
  // Match the agent invocation so models registered by PI_EXTRA_FLAGS
  // extensions are discovered too.
  if (config.piExtraFlags) cliArgs.push(...config.piExtraFlags.split(/\s+/).filter(Boolean));
  return resolvePiSpawn(piBin, cliArgs);
}

async function loadModelCatalogAsync(
  forceRefresh: boolean,
  cwd: string,
  allowStale: boolean,
): Promise<ModelCache> {
  const cached = cacheByCwd.get(cwd);
  if (!forceRefresh && cached && allowStale) {
    // Keep Discord autocomplete responsive, but do not freeze the catalog forever
    // after credentials or extensions change. The in-flight map and failure
    // cooldown below bound repeated refreshes from successive keystrokes.
    if (isModelCatalogStale(cwd)) {
      void loadModelCatalogAsync(false, cwd, false).catch(() => {});
    }
    return cached;
  }
  if (!forceRefresh && cached && !isModelCatalogStale(cwd)) return cached;
  const inflight = refreshesByCwd.get(cwd);
  if (inflight) return inflight;
  if (
    !forceRefresh &&
    Date.now() - (lastFailedRefreshByCwd.get(cwd) ?? 0) < FAILED_REFRESH_RETRY_MS
  ) {
    return cached ?? { cwd, loadedAt: 0, models: [] };
  }

  const refresh = (async (): Promise<ModelCache> => {
    const models = await listModelsFromPiCliAsync(currentPiBin(), cwd);
    if (!models) {
      lastFailedRefreshByCwd.set(cwd, Date.now());
      return cacheByCwd.get(cwd) ?? { cwd, loadedAt: 0, models: [] };
    }
    const updated = {
      cwd,
      loadedAt: Date.now(),
      models: models.sort((a, b) => a.ref.localeCompare(b.ref)),
    };
    cacheByCwd.set(cwd, updated);
    lastFailedRefreshByCwd.delete(cwd);
    return updated;
  })();
  refreshesByCwd.set(cwd, refresh);
  try {
    return await refresh;
  } finally {
    if (refreshesByCwd.get(cwd) === refresh) refreshesByCwd.delete(cwd);
  }
}

function listModelsFromPiCliAsync(
  piBin: string,
  cwd: string,
): Promise<AvailableModelInfo[] | undefined> {
  const { bin, args } = modelListCommand(piBin);
  return new Promise((resolve) => {
    execFile(
      bin,
      args,
      {
        cwd,
        env: process.env,
        encoding: 'utf8',
        maxBuffer: 10 * 1024 * 1024,
        timeout: LIST_MODELS_TIMEOUT_MS,
      },
      (error, stdout) => resolve(error || !stdout ? undefined : parsePiModelList(stdout)),
    );
  });
}

function listModelsFromPiCli(piBin: string, cwd: string): AvailableModelInfo[] | undefined {
  const { bin, args } = modelListCommand(piBin);
  const result = spawnSync(bin, args, {
    cwd,
    env: process.env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 10 * 1024 * 1024,
    timeout: LIST_MODELS_TIMEOUT_MS,
  });

  if (result.error || result.status !== 0 || !result.stdout) {
    return undefined;
  }

  return parsePiModelList(result.stdout);
}

interface ModelTableHeader {
  providerIndex: number;
  modelIndex: number;
  thinkingIndex: number;
  rowsStart: number;
}

// Extensions or hooks loaded by --list-models can write banners to stdout
// before the table, so scan for the header row instead of assuming it is the
// first line.
function findModelTableHeader(lines: string[]): ModelTableHeader | undefined {
  for (const [index, line] of lines.entries()) {
    const headers = line.split(/\s+/);
    const providerIndex = headers.indexOf('provider');
    const modelIndex = headers.indexOf('model');
    const thinkingIndex = headers.indexOf('thinking');
    if (providerIndex !== -1 && modelIndex !== -1 && thinkingIndex !== -1) {
      return { providerIndex, modelIndex, thinkingIndex, rowsStart: index + 1 };
    }
  }
  return undefined;
}

export function parsePiModelList(output: string): AvailableModelInfo[] {
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const header = findModelTableHeader(lines);
  if (!header) return [];

  return lines.slice(header.rowsStart).flatMap((line) => {
    const columns = line.split(/\s+/);
    const provider = columns[header.providerIndex];
    const id = columns[header.modelIndex];
    if (!provider || !id) return [];

    const reasoning = columns[header.thinkingIndex]?.toLowerCase() === 'yes';
    return [
      {
        ref: `${provider}/${id}`,
        provider,
        id,
        name: id,
        reasoning,
        // The text table exposes only yes/no thinking support. Let pi perform
        // model-specific clamping for CLI-only models unknown to the bundled SDK.
        supportsXhigh: reasoning,
      },
    ];
  });
}

function mergeModelMetadata(
  sourceModels: AvailableModelInfo[],
  sdkModels: AvailableModelInfo[],
): AvailableModelInfo[] {
  const sdkByRef = new Map(sdkModels.map((model) => [model.ref.toLowerCase(), model]));
  return sourceModels.map((model) => {
    const sdkModel = sdkByRef.get(model.ref.toLowerCase());
    return sdkModel
      ? {
          ...model,
          name: sdkModel.name,
          supportsXhigh: sdkModel.supportsXhigh,
        }
      : model;
  });
}

function normalize(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function scoreModelMatch(model: AvailableModelInfo, rawQuery: string): number {
  const query = rawQuery.trim().toLowerCase();
  const normalizedQuery = normalize(rawQuery);
  if (!query) return 0;

  let score = 0;
  if (model.ref.toLowerCase() === query) score += 1000;
  if (model.id.toLowerCase() === query) score += 900;
  if (model.name.toLowerCase() === query) score += 800;
  if (normalize(model.ref) === normalizedQuery) score += 700;
  if (normalize(model.id) === normalizedQuery) score += 650;
  if (normalize(model.name) === normalizedQuery) score += 600;
  if (model.ref.toLowerCase().startsWith(query)) score += 500;
  if (model.id.toLowerCase().startsWith(query)) score += 450;
  if (model.name.toLowerCase().startsWith(query)) score += 400;
  if (normalize(model.ref).includes(normalizedQuery)) score += 100;
  if (normalize(model.id).includes(normalizedQuery)) score += 80;
  if (normalize(model.name).includes(normalizedQuery)) score += 60;
  return score;
}
