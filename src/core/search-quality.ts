import { matchesQualifiedSymbol, pathMatchStrength, queryPathTokens } from './search-query.js';
import { isCodeFile } from '../utils/language-detection.js';
import type { SearchResult } from '../types/index.js';
import { isTestingRelatedQuery } from '../preflight/query-scope.js';

export interface SearchQualityAssessment {
  status: 'ok' | 'low_confidence';
  confidence: number;
  signals: string[];
  nextSteps?: string[];
}

export function isTestArtifactPath(filePath: string): boolean {
  const normalized = filePath.toLowerCase().replace(/\\/g, '/');
  return (
    normalized.includes('.spec.') ||
    normalized.includes('.test.') ||
    normalized.includes('/e2e/') ||
    normalized.includes('/__tests__/')
  );
}

const LOW_CONFIDENCE_HINT =
  'Low confidence: this search is not evidence that the code is missing. Try one concrete symbol, file, or route, or call get_symbol_references.';

export function assessSearchQuality(
  query: string,
  results: SearchResult[],
  rootPath?: string,
  ignorePathCase?: boolean
): SearchQualityAssessment {
  if (results.length === 0) {
    return {
      status: 'low_confidence',
      confidence: 0,
      signals: ['no results returned'],
      nextSteps: [
        LOW_CONFIDENCE_HINT,
        'Apply search filters (framework/language/componentType/layer).',
        'Use get_symbol_references to find where a specific symbol is used across the codebase.'
      ]
    };
  }

  // A strong symbol match in a different file cannot verify an explicit path.
  const tokens = queryPathTokens(query);
  const paths = tokens.filter((token) => token.includes('/'));
  // Prose excludes mixed-case identifiers such as `parsePacket`.
  const proseWords = query
    .split(/\s+/)
    .filter((word) => /^(?:\p{Lu}?\p{Ll}+|\p{Lo}+)[.,!?]?$/u.test(word));
  // An unquoted word-like basename in prose can name a topic instead of a file.
  // A bare dotted name can be an indexed symbol even when its leaf is a known extension.
  const files = paths.length
    ? paths
    : tokens.filter(
        (token) =>
          isCodeFile(token) &&
          (!proseWords.length ||
            !/^[a-z]+\.[a-z]+$/i.test(token) ||
            ['`', '"', "'"].some((quote) => query.includes(`${quote}${token}${quote}`))) &&
          !matchesQualifiedSymbol(results[0].metadata, [token])
      );
  if (files.length && pathMatchStrength(results[0].filePath, files, rootPath, ignorePathCase) < 2) {
    return {
      status: 'low_confidence',
      confidence: 0,
      signals: ['top result does not match the requested file'],
      nextSteps: ['Check the requested path and its spelling, including letter case.']
    };
  }

  // Dotted identifiers can look like filenames. Accept a matching file,
  // indexed scope, or use of the requested name and its members.
  // Ordinary prose abbreviations are not code symbols.
  const qualified = tokens.filter(
    (token) =>
      !token.includes('/') &&
      token.includes('.') &&
      !isCodeFile(token) &&
      !/^(?:e\.g|i\.e)$/i.test(token)
  );
  if (
    qualified.length &&
    !matchesQualifiedSymbol(results[0].metadata, qualified) &&
    !qualified.every((token) => {
      const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`(?<![\\w$.])${escaped}(?![\\w$])`).test(results[0].snippet ?? '');
    }) &&
    pathMatchStrength(results[0].filePath, qualified, rootPath, ignorePathCase) < 2
  ) {
    return {
      status: 'low_confidence',
      confidence: 0,
      signals: ['top result does not match the requested qualified name'],
      nextSteps: ['Check the enclosing name or search for the unqualified symbol.']
    };
  }

  const topSlice = results.slice(0, Math.min(3, results.length));
  const topScore = results[0].score;
  const secondScore = results[1]?.score ?? topScore;
  const topAverage = topSlice.reduce((sum, result) => sum + result.score, 0) / topSlice.length;
  const topSeparation = Math.max(0, topScore - secondScore);
  const testRatio =
    topSlice.filter((result) => isTestArtifactPath(result.filePath)).length / topSlice.length;
  const queryIsTesting = isTestingRelatedQuery(query);

  const signals: string[] = [];
  if (topScore < 0.3) {
    signals.push(`low top score (${topScore.toFixed(2)})`);
  }
  if (topAverage < 0.32) {
    signals.push(`weak top-${topSlice.length} average (${topAverage.toFixed(2)})`);
  }
  if (topSlice.length > 1 && topSeparation < 0.03) {
    signals.push(`tight top spread (${topSeparation.toFixed(2)})`);
  }
  if (!queryIsTesting && testRatio >= 0.67) {
    signals.push(
      `test artifacts dominate top-${topSlice.length} (${Math.round(testRatio * 100)}%)`
    );
  }

  let confidence = topScore;
  if (topAverage < 0.32) confidence -= 0.08;
  if (topSlice.length > 1 && topSeparation < 0.03) confidence -= 0.05;
  if (!queryIsTesting && testRatio >= 0.67) confidence -= 0.15;
  confidence = Math.max(0, Math.min(1, Number(confidence.toFixed(2))));

  const lowConfidence = signals.length >= 2 || confidence < 0.35;

  return {
    status: lowConfidence ? 'low_confidence' : 'ok',
    confidence,
    signals,
    ...(lowConfidence && {
      nextSteps: [
        LOW_CONFIDENCE_HINT,
        'Apply filters (framework/language/componentType/layer) to narrow candidates.',
        'Use get_symbol_references when the question is about where a symbol or function is used.'
      ]
    })
  };
}
