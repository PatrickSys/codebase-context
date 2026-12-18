import fs from 'node:fs';
import path from 'node:path';
import { CODEBASE_CONTEXT_DIRNAME } from '../constants/codebase-context.js';
import type { ChunkMetadata } from '../types/index.js';

const bracketedPathSegment = String.raw`(?:\[[\w.-]+\]|\[\[[\w.-]+\]\])`;
const routeGroup = String.raw`\([\w.-]+\)`;
// Capture absolute prefixes and keep bracketed route names within their paths.
// Treat dollar signs as part of dotted identifiers, including at the boundary.
const dottedQueryToken = new RegExp(
  String.raw`(?:(?<![\w./:-])(?:[a-z]:)?/{1,2}|(?<![\w$])(?=[\w$.]|\[|\())` +
    String.raw`(?:[\w.-]+/|${bracketedPathSegment}/|${routeGroup}/)*(?:[\w$][\w.$-]*|${bracketedPathSegment})\.[a-z_$][\w$]*(?![\w$])`,
  'gi'
);

/** Retain the requested spelling until path identity has been checked. */
export function queryPathTokens(query: string): string[] {
  const tokens = new Set<string>();
  for (const match of query.replace(/\\/g, '/').matchAll(dottedQueryToken)) {
    tokens.add(match[0]);
  }
  for (const match of query.matchAll(/\b([a-z][a-z0-9-]*(?:-[a-z0-9]+){2,})\b/gi)) {
    if (match[1].length >= 12) tokens.add(match[1]);
  }
  return [...tokens];
}

/** Probe an existing entry inside the project, even when the root is a mount point. */
export function projectIgnoresCase(rootPath: string): boolean {
  const options = { bigint: true, throwIfNoEntry: false } as const;
  try {
    const alternate = fs.lstatSync(
      path.join(rootPath, CODEBASE_CONTEXT_DIRNAME.toUpperCase()),
      options
    );
    if (!alternate) return false;
    // Two distinct entries (or a symlink to the index) do not imply case folding.
    const index = fs.lstatSync(path.join(rootPath, CODEBASE_CONTEXT_DIRNAME), options);
    return index?.dev === alternate.dev && index.ino === alternate.ino;
  } catch {
    // Preserve distinct paths if the filesystem cannot establish identity.
    return false;
  }
}

function normalizeSearchPath(value: string): string {
  const slash = value.replace(/\\/g, '/');
  const normalized = path.posix.normalize(slash);
  return slash.startsWith('//') && !normalized.startsWith('//') ? `/${normalized}` : normalized;
}

/** Exact project paths outrank whole-segment suffixes and basenames. */
export function pathMatchStrength(
  file: string,
  tokens: string[],
  rootPath?: string,
  ignoreCase = rootPath ? projectIgnoresCase(rootPath) : false
): number {
  if (!tokens.length) return 0;
  const normalizedFile = normalizeSearchPath(file);
  const normalizedRoot = rootPath && normalizeSearchPath(rootPath);
  const normalized =
    normalizedRoot && path.win32.isAbsolute(normalizedFile)
      ? (normalizedRoot.startsWith('/') && !normalizedRoot.startsWith('//')
          ? path.posix
          : path.win32
        )
          .relative(normalizedRoot, normalizedFile)
          .replace(/\\/g, '/')
      : normalizedFile;
  const folded = normalized.toLowerCase();
  const key = ignoreCase ? folded : normalized;
  const base = path.posix.basename(key);
  const stem = base.replace(/\.[^.]+$/, '');
  let strength = 0;
  for (const token of tokens) {
    const normalizedToken = normalizeSearchPath(token);
    const lower = normalizedToken.toLowerCase();
    const requested = ignoreCase ? lower : normalizedToken;
    if (path.win32.isAbsolute(token)) {
      // The parser normalizes separators. An absolute query must match the full path.
      const absolute =
        normalizedRoot && !path.win32.isAbsolute(normalizedFile)
          ? normalizeSearchPath(`${normalizedRoot}/${normalizedFile}`)
          : normalizedFile;
      if ((ignoreCase ? absolute.toLowerCase() : absolute) === requested) return 3;
      continue;
    }
    if (key === requested && key.includes('/')) return 3;
    if (
      base === requested ||
      key.endsWith(`/${requested}`) ||
      (!requested.includes('.') && stem === requested)
    ) {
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

/** Keep a contiguous source window around the earliest line with the most query terms. */
export function queryWindowStart(lines: string[], query: string, limit: number): number {
  if (lines.length <= limit) return 0;
  // Quoting a term should select the same lines as the bare term.
  const unquoted = query.toLowerCase().replace(/[`"'“”‘’]/g, '');
  const words = unquoted.split(/\s+/).filter(Boolean);
  const terms = [...new Set(words.filter((word) => word.length > 3 || words.length === 1))];
  if (!terms.length) return 0;

  let bestLine = 0;
  let bestCount = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].toLowerCase();
    const matches = terms.filter((term) => line.includes(term)).length;
    if (matches > bestCount) {
      bestLine = i;
      bestCount = matches;
      if (matches === terms.length) break;
    }
  }
  return Math.max(0, Math.min(bestLine - Math.floor(limit / 2), lines.length - limit));
}
