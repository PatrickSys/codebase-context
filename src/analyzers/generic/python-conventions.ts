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
// `from <module> import <specifiers>`, where a parenthesized specifier list may span lines.
const PYTHON_FROM_IMPORT = /^[ \t]*from[ \t]+(\.*[\w.]*)[ \t]+import[ \t]+(\([\s\S]*?\)|[^\n]*)/gm;
const PYTHON_PLAIN_IMPORT = /^[ \t]*import[ \t]+([^\n]+)/gm;

interface FastApiBindings {
  /** Local names bound to Depends/Security imports, including `as` aliases. */
  callables: Set<string>;
  /** Local module names through which Depends/Security can be reached (fastapi, params, ...). */
  modules: Set<string>;
  /** `from fastapi import *`: the standard spellings are plausibly bound. */
  starImport: boolean;
}

function parseFastApiBindings(code: string): FastApiBindings {
  const bindings: FastApiBindings = {
    callables: new Set(),
    modules: new Set(),
    starImport: false
  };

  for (const match of code.matchAll(PYTHON_FROM_IMPORT)) {
    const moduleName = match[1];
    const fromFastApi = moduleName === 'fastapi' || moduleName.startsWith('fastapi.');
    // Inside the framework's own package the primitive is imported relatively
    // (`from .params import Depends`), which is still a real binding.
    const fromPackage = moduleName.startsWith('.');
    if (!fromFastApi && !fromPackage) continue;

    for (const rawSpecifier of match[2].replace(/[()]/g, '').split(',')) {
      const specifier = rawSpecifier.trim();
      if (!specifier) continue;
      if (specifier === '*') {
        bindings.starImport = true;
        continue;
      }
      const parsed = /^([\w*]+)(?:[ \t]+as[ \t]+([\w]+))?$/.exec(specifier);
      if (!parsed) continue;
      const imported = parsed[1];
      const local = parsed[2] ?? imported;
      if (FASTAPI_DI_PRIMITIVES.has(imported)) {
        bindings.callables.add(local);
      } else if (fromPackage || FASTAPI_DI_MODULES.has(imported)) {
        bindings.modules.add(local);
      }
    }
  }

  for (const match of code.matchAll(PYTHON_PLAIN_IMPORT)) {
    for (const rawSpecifier of match[1].split(',')) {
      const parsed = /^([\w.]+)(?:[ \t]+as[ \t]+([\w]+))?$/.exec(rawSpecifier.trim());
      if (!parsed) continue;
      const moduleName = parsed[1];
      if (moduleName !== 'fastapi' && !moduleName.startsWith('fastapi.')) continue;
      bindings.modules.add(parsed[2] ?? moduleName.split('.')[0]);
    }
  }

  return bindings;
}

/**
 * A bare `Depends(`/`Security(` counts only when that name was imported from
 * fastapi here; `fastapi.Depends(` and `fa.Depends(` count through the module
 * import. A file that shadows the name with its own import no longer matches.
 */
function usesFastApiDependencyInjection(code: string): boolean {
  const bindings = parseFastApiBindings(code);
  const modules = Array.from(bindings.modules);
  if (
    modules.length > 0 &&
    new RegExp(
      `\\b(?:${modules.join('|')})\\s*\\.\\s*(?:\\w+\\s*\\.\\s*)*(?:Depends|Security)[ \\t]*\\(`
    ).test(code)
  ) {
    return true;
  }

  const callables = new Set(bindings.callables);
  if (bindings.starImport) {
    callables.add('Depends');
    callables.add('Security');
  }
  return (
    callables.size > 0 &&
    new RegExp(`\\b(?:${Array.from(callables).join('|')})[ \\t]*\\(`).test(code)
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
// whichever token starts first.
const PYTHON_NON_CODE =
  /("""|''')[\s\S]*?(?:\1|$)|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|#[^\n]*/g;

/**
 * Blank out comments and string literals, keeping line breaks, so documentation
 * (docstrings, `Doc("...")` text, commented-out code) never counts as an import,
 * a use or a declaration.
 */
function maskPythonNonCode(content: string): string {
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
