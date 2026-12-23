import type { CodeChunk } from '../types/index.js';
import { isTestFile } from '../utils/language-detection.js';

/**
 * Choose which chunks stay searchable when a project exceeds its chunk limit.
 * Source files go before test files, and files take turns, so one large file
 * cannot push the rest of the project out of search. Keeps the input order.
 */
export function selectSearchableChunks<T extends CodeChunk>(chunks: T[], limit: number): T[] {
  if (chunks.length <= limit) return chunks;

  const source = new Map<string, T[]>();
  const tests = new Map<string, T[]>();
  for (const chunk of chunks) {
    const file = chunk.relativePath || chunk.filePath;
    const group = isTestFile(file) ? tests : source;
    const fileChunks = group.get(file);
    if (fileChunks) fileChunks.push(chunk);
    else group.set(file, [chunk]);
  }

  const selected = new Set<T>();
  for (const group of [source, tests]) {
    const files = [...group.values()];
    const deepest = files.reduce((max, fileChunks) => Math.max(max, fileChunks.length), 0);
    for (let turn = 0; turn < deepest && selected.size < limit; turn++) {
      for (const fileChunks of files) {
        if (selected.size >= limit) break;
        if (turn < fileChunks.length) selected.add(fileChunks[turn]);
      }
    }
  }
  return chunks.filter((chunk) => selected.has(chunk));
}
