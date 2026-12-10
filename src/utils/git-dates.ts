/**
 * Git Date Utility
 * Extracts file commit dates from git history for pattern momentum analysis
 */

import { execFile } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);
const commitDateCache = new Map<string, Map<string, Date>>();

// The header text alone cannot frame a commit: every string without a NUL can
// be a file name, so a path named `:::marker.ts` would read as a header.
const COMMIT_HEADER_PREFIX = ':::';

function normalizeRootPath(rootPath: string): string {
  return rootPath.replace(/\\/g, '/').toLowerCase();
}

export function clearFileCommitDatesCache(rootPath?: string): void {
  if (rootPath) {
    commitDateCache.delete(normalizeRootPath(rootPath));
    return;
  }

  commitDateCache.clear();
}

/**
 * Get the last commit date for each file in the repository.
 * Uses a single git command to efficiently extract all file dates.
 *
 * @param rootPath - Root path of the git repository
 * @returns Map of relative file paths to their last commit date
 */
export async function getFileCommitDates(rootPath: string): Promise<Map<string, Date>> {
  const cacheKey = normalizeRootPath(rootPath);
  const cached = commitDateCache.get(cacheKey);
  if (cached) {
    if (process.env.CODEBASE_CONTEXT_DEBUG) {
      console.error(`[git-dates] Cache hit for ${cacheKey}`);
    }
    return new Map(cached);
  }

  let fileDates = new Map<string, Date>();

  try {
    // Single git command to get all file dates.
    // -z prints each path as-is and NUL-terminated. Without it Git quotes and
    // escapes "unusual" paths (e.g. "caf\303\251.ts" for café.ts), which then
    // never match the indexer's paths.
    // %x00 before the header makes every commit start with an empty field,
    // which a path can never be (see parseFileCommitDates). Run git without a
    // shell so cmd.exe never reads `%x00:::%` as a variable reference.
    const { stdout } = await execFileAsync(
      'git',
      ['log', '-z', '--relative', '--format=%x00:::%cd', '--name-only', '--date=iso-strict'],
      {
        cwd: rootPath,
        encoding: 'utf8',
        maxBuffer: 50 * 1024 * 1024 // 50MB buffer for large repos
      }
    );

    fileDates = parseFileCommitDates(stdout);

    console.error(`[git-dates] Loaded commit dates for ${fileDates.size} files`);
  } catch (error) {
    // Not a git repo or git not available - graceful fallback
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('not a git repository') || message.includes('ENOENT')) {
      console.error('[git-dates] Not a git repository, skipping temporal analysis');
    } else {
      console.error(`[git-dates] Failed to get git dates: ${message}`);
    }
  }

  commitDateCache.set(cacheKey, new Map(fileDates));
  return fileDates;
}

/**
 * Parse `git log -z --format="%x00:::%cd" --name-only` output, newest commit first.
 *
 * Captured layout of two commits, one path for the newer and three for the older:
 *   \0 :::DATE \0 \n first.ts \0 ... \0 :::DATE \0 \n a.ts \0 b.ts \0
 * Every commit header is the field right after the empty field that the
 * format's leading NUL produces, and a path is never empty, so the frame is
 * unambiguous even when a path is named `:::2025-01-01T00:00:00Z`.
 *
 * Paths are kept exactly as Git prints them. Only the single "\n" Git writes
 * before a commit's first path is dropped; a name that starts with a newline
 * keeps its own one.
 *
 * @returns Map of each path to the date of the newest commit that touched it
 */
export function parseFileCommitDates(output: string): Map<string, Date> {
  const fileDates = new Map<string, Date>();
  const fields = output.split('\0');
  let currentDate: Date | null = null;
  let firstPathOfCommit = false;

  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index];
    const afterHeaderMarker = index > 0 && fields[index - 1] === '';

    if (afterHeaderMarker && field.startsWith(COMMIT_HEADER_PREFIX)) {
      currentDate = new Date(field.slice(COMMIT_HEADER_PREFIX.length).trim());
      firstPathOfCommit = true;
      continue;
    }

    // Only the separator before a commit's first path is dropped; any other
    // leading newline belongs to the file name.
    const filePath = firstPathOfCommit ? field.replace(/^\n/, '') : field;
    firstPathOfCommit = false;

    if (filePath && currentDate && !fileDates.has(filePath)) {
      fileDates.set(filePath, currentDate);
    }
  }

  return fileDates;
}

/**
 * Calculate pattern trend based on file date.
 *
 * @param newestDate - The most recent file date using this pattern
 * @returns Trend classification
 */
export function calculateTrend(
  newestDate: Date | undefined
): 'Rising' | 'Declining' | 'Stable' | undefined {
  if (!newestDate) return undefined;

  const now = new Date();
  const daysDiff = Math.floor((now.getTime() - newestDate.getTime()) / (1000 * 60 * 60 * 24));

  if (daysDiff <= 60) return 'Rising';
  if (daysDiff >= 180) return 'Declining';
  return 'Stable';
}
