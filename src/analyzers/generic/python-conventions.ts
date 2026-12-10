/**
 * Team-convention signals for Python files.
 *
 * Python is indexed by the generic analyzer, which otherwise reports no patterns, so
 * `get_team_patterns` had nothing to rank for Python repositories. Each convention
 * names a framework primitive: files that use it are examples, and a file that
 * declares the primitive itself (the framework's own source, or a vendored copy) is
 * marked as its definition so it can rank first.
 */

export interface PythonConventionPattern {
  category: string;
  name: string;
  /** The file declares the convention's primitive, not only a use of it. */
  definition?: boolean;
}

interface PythonConvention {
  category: string;
  name: string;
  /** The file must belong to this framework (import or package reference). */
  framework: RegExp;
  use: RegExp;
  /** Stricter use test for conventions where the spelling must be import-bound. */
  isUsed?: (code: string) => boolean;
  definition?: RegExp;
}

const FASTAPI_DI_MODULES = new Set(['params', 'security', 'param_functions', 'dependencies']);
const FASTAPI_DI_PRIMITIVES = new Set(['Depends', 'Security']);
// `from <module> import <specifiers>` (a parenthesized list may span lines) or
// `import <modules>`, in source order.
const PYTHON_IMPORT =
  /^[ \t]*(?:from[ \t]+(\.*[\w.]*)[ \t]+import[ \t]+(\([\s\S]*?\)|[^\n]*)|import[ \t]+([^\n]+))/gm;

/** What a local name was last imported as: a FastAPI DI callable, a FastAPI module, or other. */
type FastApiBinding = 'callable' | 'module' | 'other';

function isFastApiModule(moduleName: string): boolean {
  return moduleName === 'fastapi' || moduleName.startsWith('fastapi.');
}

/**
 * Top-level imports can replace earlier bindings. Indented imports can bind a new
 * name or replace an earlier binding with a FastAPI callable or module.
 * Returns whether `from fastapi import *` appears too.
 */
function parseFastApiBindings(code: string): {
  names: Map<string, FastApiBinding>;
  starImport: boolean;
} {
  const names = new Map<string, FastApiBinding>();
  let starImport = false;
  // Join explicit line continuations so `from fastapi import \` + `Depends` parses.
  const joined = code.replace(/\\[ \t]*\r?\n/g, ' ');

  for (const match of joined.matchAll(PYTHON_IMPORT)) {
    const indented = /^[ \t]/.test(match[0]);
    const fromModule = match[1];
    if (fromModule !== undefined) {
      // Inside the framework's own package the primitive is imported relatively
      // (`from .params import Depends`), which is still a real binding.
      const fromPackage = fromModule.startsWith('.');
      const trusted = fromPackage || isFastApiModule(fromModule);
      for (const rawSpecifier of match[2].replace(/[()]/g, '').split(',')) {
        const specifier = rawSpecifier.trim();
        if (specifier === '*') {
          if (isFastApiModule(fromModule)) starImport = true;
          continue;
        }
        const parsed = /^(\w+)(?:[ \t]+as[ \t]+(\w+))?$/.exec(specifier);
        if (!parsed) continue;
        const local = parsed[2] ?? parsed[1];
        let kind: FastApiBinding = 'other';
        if (trusted) {
          if (FASTAPI_DI_PRIMITIVES.has(parsed[1])) kind = 'callable';
          else if (fromPackage || FASTAPI_DI_MODULES.has(parsed[1])) kind = 'module';
        }
        if (indented && kind === 'other' && names.has(local)) continue;
        names.set(local, kind);
      }
      continue;
    }

    for (const rawSpecifier of match[3].split(',')) {
      const parsed = /^([\w.]+)(?:[ \t]+as[ \t]+(\w+))?$/.exec(rawSpecifier.trim());
      if (!parsed) continue;
      const local = parsed[2] ?? parsed[1].split('.')[0];
      const kind = isFastApiModule(parsed[1]) ? 'module' : 'other';
      if (indented && kind === 'other' && names.has(local)) continue;
      names.set(local, kind);
    }
  }

  return { names, starImport };
}

/**
 * A bare `Depends(`/`Security(` counts only when that name is bound to FastAPI's
 * primitive here; `fastapi.Depends(`, `fa.Depends(` and `params.Depends(` count
 * through a FastAPI module binding. A member call such as `client.Inject(` never
 * uses the imported name. Later top-level imports can replace any binding, and
 * indented imports can replace a binding only with a FastAPI callable or module.
 */
function usesFastApiDependencyInjection(code: string): boolean {
  const { names, starImport } = parseFastApiBindings(code);
  const bound = (kind: FastApiBinding): string[] =>
    [...names].filter(([, binding]) => binding === kind).map(([name]) => name);

  const modules = bound('module');
  if (
    modules.length > 0 &&
    new RegExp(
      `(?<!\\.\\s*)\\b(?:${modules.join('|')})\\s*\\.\\s*(?:\\w+\\s*\\.\\s*)*(?:Depends|Security)\\s*\\(`
    ).test(code)
  ) {
    return true;
  }

  const callables = new Set(bound('callable'));
  if (starImport) {
    for (const primitive of FASTAPI_DI_PRIMITIVES) {
      if (!names.has(primitive)) callables.add(primitive);
    }
  }
  return (
    callables.size > 0 &&
    new RegExp(`(?<!\\.\\s*)\\b(?:${[...callables].join('|')})\\s*\\(`).test(code)
  );
}

const CONVENTIONS: readonly PythonConvention[] = [
  {
    category: 'dependencyInjection',
    name: 'FastAPI Depends()',
    framework: /\bfastapi\b/,
    use: /\b(?:Depends|Security)\s*\(/,
    isUsed: usesFastApiDependencyInjection,
    definition: /^[ \t]*(?:def|class)[ \t]+(?:Depends|Security)\b/m
  },
  {
    category: 'routing',
    name: 'FastAPI APIRouter',
    framework: /\bfastapi\b/,
    use: /\bAPIRouter\s*\(|\.include_router\s*\(/,
    definition: /^[ \t]*(?:class[ \t]+APIRouter\b|def[ \t]+include_router[ \t]*\()/m
  },
  {
    category: 'dependencyInjection',
    name: 'dependency-injector containers',
    framework: /\bdependency_injector\b/,
    use: /\bproviders\.\w+\s*\(|\bProvide\s*\[/
  },
  {
    category: 'routing',
    name: 'Flask Blueprint',
    framework: /\bflask\b/,
    use: /\bBlueprint\s*\(|\.register_blueprint\s*\(/,
    definition: /^[ \t]*(?:class[ \t]+Blueprint\b|def[ \t]+register_blueprint[ \t]*\()/m
  },
  {
    category: 'routing',
    name: 'Django URLconf',
    framework: /\bdjango\b/,
    use: /^[ \t]*urlpatterns[ \t]*(?::[^=\n]*)?=/m
  }
];

// Triple-quoted strings (to the end of the file when unterminated), one-line strings
// and comments. A `#` inside a string, or a quote inside a comment, is consumed by
// whichever token starts first. Inside a triple-quoted string a backslash escapes the
// next character, so an escaped triple quote (`\"""`) never ends it.
const PYTHON_NON_CODE =
  /("""|''')(?:[^\\]|\\[\s\S]?)*?(?:\1|$)|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|#[^\n]*/g;

/**
 * Blank out comments and string literals, keeping line breaks, so documentation
 * (docstrings, `Doc("...")` text, commented-out code) never counts as an import,
 * a use or a declaration.
 *
 * Offsets and line breaks are preserved, so callers can match on the masked copy
 * and slice the corresponding text out of the original.
 */
export function maskPythonNonCode(content: string): string {
  return content.replace(PYTHON_NON_CODE, (token) => token.replace(/[^\n]/g, ' '));
}

export function detectPythonConventions(content: string): PythonConventionPattern[] {
  const detected: PythonConventionPattern[] = [];
  const code = maskPythonNonCode(content);
  for (const convention of CONVENTIONS) {
    if (!convention.framework.test(code)) continue;
    const definition = convention.definition?.test(code) ?? false;
    const used = convention.isUsed ? convention.isUsed(code) : convention.use.test(code);
    if (!definition && !used) continue;
    detected.push({
      category: convention.category,
      name: convention.name,
      ...(definition && { definition: true })
    });
  }
  return detected;
}

export function pythonConventionSnippetPattern(
  category: string,
  name: string,
  options?: { definition?: boolean }
): RegExp | null {
  const convention = CONVENTIONS.find(
    (entry) => entry.category === category && entry.name === name
  );
  if (!convention) return null;
  return (options?.definition && convention.definition) || convention.use;
}
