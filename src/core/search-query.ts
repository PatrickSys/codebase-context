import path from 'node:path';
import type { ChunkMetadata } from '../types/index.js';

/** Retain the requested spelling until path identity has been checked. */
export function queryPathTokens(query: string): string[] {
  const tokens = new Set<string>();
  for (const match of query
    .replace(/\\/g, '/')
    .matchAll(/\b(?:[a-z0-9_.-]+\/)*[a-z0-9_][a-z0-9_.$-]*\.[a-z_$][a-z0-9_$]*\b/gi)) {
    tokens.add(match[0]);
  }
  for (const match of query.matchAll(/\b([a-z][a-z0-9-]*(?:-[a-z0-9]+){2,})\b/gi)) {
    if (match[1].length >= 12) tokens.add(match[1]);
  }
  return [...tokens];
}

/** Exact project paths outrank basenames. Folded and partial matches are discovery hints only. */
export function pathMatchStrength(file: string, tokens: string[], rootPath?: string): number {
  if (!tokens.length) return 0;
  const relative = rootPath && path.isAbsolute(file) ? path.relative(rootPath, file) : file;
  const normalized = relative.replace(/\\/g, '/');
  const folded = normalized.toLowerCase();
  const key = process.platform === 'win32' ? folded : normalized;
  const base = path.posix.basename(key);
  const stem = base.replace(/\.[^.]+$/, '');
  let strength = 0;
  for (const token of tokens) {
    const lower = token.toLowerCase();
    const requested = process.platform === 'win32' ? lower : token;
    if (key === requested && key.includes('/')) return 3;
    if (base === requested || (!requested.includes('.') && stem === requested)) {
      strength = 2;
    } else if (
      folded.includes(lower) ||
      stem.toLowerCase().includes(lower.replace(/\.[^.]+$/, ''))
    ) {
      strength = Math.max(strength, 1);
    }
  }
  return strength;
}

export function matchesQualifiedSymbol(metadata: ChunkMetadata, tokens: string[]): boolean {
  const parts = metadata?.symbolPath;
  return Array.isArray(parts) && parts.length > 1 && tokens.includes(parts.join('.'));
}
