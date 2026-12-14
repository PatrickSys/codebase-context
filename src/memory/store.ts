import { promises as fs } from 'fs';
import path from 'path';
import type { Memory, MemoryCategory, MemoryScope, MemoryType } from '../types/index.js';
import { atomicWrite } from '../utils/atomic-write.js';
import { withMemoryWriteLock } from './write-lock.js';

type RawMemory = Partial<{
  id: unknown;
  type: unknown;
  category: unknown;
  memory: unknown;
  decision: unknown;
  reason: unknown;
  date: unknown;
  source: unknown;
  scope: unknown;
}>;

export type MemoryFilters = {
  category?: MemoryCategory;
  type?: MemoryType;
  query?: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function normalizePathLike(value: string): string {
  // 2.3.0 removed one prefix on input and one more when computing the ID.
  return value.replace(/\\/g, '/').replace(/^\.\//, '');
}

function parseMemoryScope(
  raw: unknown,
  options?: { allowEmptyFile: boolean }
): MemoryScope | undefined {
  if (!isRecord(raw)) return undefined;
  const { kind, file, symbol } = raw;
  if (kind === 'global') return { kind };
  if (typeof file !== 'string') return undefined;
  if (!file.trim() && !(options?.allowEmptyFile && file === '')) return undefined;
  if (kind === 'file') return { kind, file };
  if (kind === 'symbol' && typeof symbol === 'string' && symbol.trim()) {
    return { kind, file, symbol: symbol.trim() };
  }
  return undefined;
}

export function normalizeMemoryScope(raw: unknown): MemoryScope | undefined {
  const scope = parseMemoryScope(raw);
  if (!scope || scope.kind === 'global') return scope;
  const file = normalizePathLike(scope.file.trim());
  return file ? { ...scope, file } : undefined;
}

export function normalizeMemory(raw: unknown): Memory | null {
  if (!isRecord(raw)) return null;
  const m = raw as RawMemory;

  const id = typeof m.id === 'string' ? m.id : undefined;
  const type = typeof m.type === 'string' ? (m.type as MemoryType) : 'decision';
  const category = typeof m.category === 'string' ? (m.category as MemoryCategory) : undefined;
  const memory =
    typeof m.memory === 'string'
      ? m.memory
      : typeof m.decision === 'string'
        ? m.decision
        : undefined;
  const reason = typeof m.reason === 'string' ? m.reason : undefined;
  const date = typeof m.date === 'string' ? m.date : undefined;

  // Older writers acknowledged empty strings. Keep those records on later rewrites.
  if (!id || !category || memory === undefined || reason === undefined || !date) return null;

  const source = m.source === 'git' ? ('git' as const) : undefined;
  // Stored paths already went through input normalization. Repeating it can erase the path.
  const scope = parseMemoryScope(m.scope, { allowEmptyFile: true });
  if (m.scope !== undefined && !scope) return null;
  // 2.3.0 could rewrite a stored path to an empty string. Keep the original ID.
  const hasScope = scope && (scope.kind === 'global' || scope.file !== '');
  return {
    id,
    type,
    category,
    memory,
    reason,
    date,
    ...(source && { source }),
    ...(hasScope && { scope })
  };
}

export function normalizeMemories(raw: unknown): Memory[] {
  if (!Array.isArray(raw)) return [];
  const out: Memory[] = [];
  for (const item of raw) {
    const normalized = normalizeMemory(item);
    if (normalized) out.push(normalized);
  }
  return out;
}

async function loadMemoriesFile(memoryPath: string): Promise<Memory[]> {
  const content = await fs.readFile(memoryPath, 'utf-8').catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return undefined;
    }
    throw error;
  });
  if (content === undefined) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(content);
  } catch (cause) {
    throw new SyntaxError('Invalid JSON in memory.json.', { cause });
  }
  if (!Array.isArray(raw)) throw new Error('Memory file must contain an array.');
  const memories = normalizeMemories(raw);
  if (memories.length !== raw.length) throw new Error('Invalid entry in memory.json.');
  return memories;
}

export function readMemoriesFile(
  memoryPath: string,
  options?: { strict: boolean }
): Promise<Memory[]> {
  // Explicit reads surface errors. Optional memory enrichment can still proceed without a store.
  const result = loadMemoriesFile(memoryPath);
  return options?.strict ? result : result.catch(() => []);
}

function writeMemoryContents(memoryPath: string, memories: Memory[]): Promise<void> {
  return atomicWrite(memoryPath, JSON.stringify(memories, null, 2));
}

const pendingMemoryMutations = new Map<string, Promise<unknown>>();

async function mutateMemoryFile<T>(memoryPath: string, operation: () => Promise<T>): Promise<T> {
  const key = path.resolve(memoryPath);
  const previous = pendingMemoryMutations.get(key) ?? Promise.resolve();
  const run = () => withMemoryWriteLock(key, operation);
  const current = previous.then(run, run);
  pendingMemoryMutations.set(key, current);
  try {
    return await current;
  } finally {
    if (pendingMemoryMutations.get(key) === current) pendingMemoryMutations.delete(key);
  }
}

export function writeMemoriesFile(memoryPath: string, memories: Memory[]): Promise<void> {
  return mutateMemoryFile(memoryPath, () => writeMemoryContents(memoryPath, memories));
}

export async function appendMemoryFile(
  memoryPath: string,
  memory: Memory
): Promise<{ status: 'added' | 'duplicate'; memory: Memory }> {
  for (const field of ['id', 'type', 'category', 'memory', 'reason', 'date'] as const) {
    const value = memory[field];
    if (typeof value !== 'string' || !value.trim()) {
      throw new Error(`Memory field "${field}" must be a non-blank string.`);
    }
  }
  if (memory.scope !== undefined && !parseMemoryScope(memory.scope)) {
    throw new Error('Invalid memory scope.');
  }

  return mutateMemoryFile(memoryPath, async () => {
    const existing = await loadMemoriesFile(memoryPath);
    const found = existing.find((m) => m.id === memory.id);
    if (found) return { status: 'duplicate', memory: found };
    existing.push(memory);
    await writeMemoryContents(memoryPath, existing);
    return { status: 'added', memory };
  });
}

export async function removeMemory(
  memoryPath: string,
  id: string,
  options?: { strict: boolean }
): Promise<{ status: 'removed' | 'not_found' }> {
  return mutateMemoryFile(memoryPath, async () => {
    const existing = await readMemoriesFile(memoryPath, options);
    const index = existing.findIndex((m) => m.id === id);
    if (index === -1) return { status: 'not_found' };
    existing.splice(index, 1);
    await writeMemoryContents(memoryPath, existing);
    return { status: 'removed' };
  });
}

export function filterMemories(memories: Memory[], filters: MemoryFilters): Memory[] {
  const { category, type, query } = filters;
  let filtered = memories;

  if (type) filtered = filtered.filter((m) => m.type === type);
  if (category) filtered = filtered.filter((m) => m.category === category);

  if (query) {
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (terms.length > 0) {
      filtered = filtered.filter((m) => {
        const haystack = `${m.memory} ${m.reason} ${formatMemoryScopeText(m.scope)}`.toLowerCase();
        return terms.some((t) => haystack.includes(t));
      });
    }
  }

  return filtered;
}

export function sortMemoriesByRecency(memories: Memory[]): Memory[] {
  const withIndex = memories.map((m, i) => ({ m, i }));
  withIndex.sort((a, b) => {
    const ad = Date.parse(a.m.date);
    const bd = Date.parse(b.m.date);
    const aTime = Number.isFinite(ad) ? ad : 0;
    const bTime = Number.isFinite(bd) ? bd : 0;
    if (aTime !== bTime) return bTime - aTime;
    return a.i - b.i;
  });
  return withIndex.map((x) => x.m);
}

/**
 * Half-life in days per memory type.
 * Convention memories never decay (Infinity).
 * Decisions may be revisited. Gotchas and failures get fixed.
 */
const HALF_LIFE_DAYS: Record<string, number> = {
  convention: Infinity,
  decision: 180,
  gotcha: 90,
  failure: 90
};

export interface MemoryWithConfidence extends Memory {
  effectiveConfidence: number;
  stale: boolean;
}

/**
 * Compute confidence decay: confidence = 2^(-age_days / half_life)
 * Conventions never decay. Memories below 0.3 are flagged stale.
 */
export function computeConfidence(
  memory: Memory,
  now?: Date
): { effectiveConfidence: number; stale: boolean } {
  const halfLife = HALF_LIFE_DAYS[memory.type] ?? 180;
  if (!Number.isFinite(halfLife)) {
    return { effectiveConfidence: 1.0, stale: false };
  }
  const memDate = Date.parse(memory.date);
  if (!Number.isFinite(memDate)) {
    return { effectiveConfidence: 0, stale: true };
  }
  const ageDays = ((now ?? new Date()).getTime() - memDate) / (1000 * 60 * 60 * 24);
  const confidence = Math.pow(2, -ageDays / halfLife);
  const rounded = Math.round(confidence * 100) / 100;
  return { effectiveConfidence: rounded, stale: rounded < 0.3 };
}

/**
 * Enrich an array of memories with confidence decay metadata.
 */
export function withConfidence(memories: Memory[], now?: Date): MemoryWithConfidence[] {
  return memories.map((m) => ({
    ...m,
    ...computeConfidence(m, now)
  }));
}

export function formatMemoryScopeText(scope?: MemoryScope): string {
  if (!scope || scope.kind === 'global') return '';
  if (scope.kind === 'file') {
    return scope.file;
  }
  return `${scope.file} ${scope.symbol}`;
}

export function buildMemoryIdentityParts(memory: {
  type: MemoryType;
  category: MemoryCategory;
  memory: string;
  reason: string;
  scope?: MemoryScope;
}): string {
  const scopePart =
    !memory.scope || memory.scope.kind === 'global'
      ? 'global'
      : memory.scope.kind === 'file'
        ? `file:${normalizePathLike(memory.scope.file)}`
        : `symbol:${normalizePathLike(memory.scope.file)}:${memory.scope.symbol}`;
  return `${memory.type}:${memory.category}:${memory.memory}:${memory.reason}:${scopePart}`;
}

export function applyUnfilteredLimit(
  memories: Memory[],
  filters: MemoryFilters,
  limit: number
): { memories: Memory[]; truncated: boolean; totalCount: number } {
  const totalCount = memories.length;
  const hasFilters = Boolean(
    filters.category || filters.type || (filters.query && filters.query.trim())
  );
  if (hasFilters || totalCount <= limit) {
    return { memories, truncated: false, totalCount };
  }
  const sorted = sortMemoriesByRecency(memories);
  return { memories: sorted.slice(0, limit), truncated: true, totalCount };
}
