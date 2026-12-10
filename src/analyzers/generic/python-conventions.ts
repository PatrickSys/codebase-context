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
// Match an import at the start of a logical line, including parenthesized specifiers.
const PYTHON_IMPORT =
  /^(?:from[ \t]+(\.*[\w.]*)[ \t]+import[ \t]+(\([\s\S]*?\)|[^\n]*)|import[ \t]+([^\n]+))/;
const PYTHON_SCOPE_HEADER = /^(?:async[ \t]+)?(def|class)[ \t]+\w+/;
const PYTHON_DI_CALL = /(?<!\.\s*)\b(\w+)(?:\s*\.\s*(?:\w+\s*\.\s*)*(Depends|Security))?\s*\(/g;

/** What a local name was last imported as: a FastAPI DI callable, a FastAPI module, or other. */
type FastApiBinding = 'callable' | 'module' | 'other';

interface FastApiScope {
  indent: number;
  isClass: boolean;
  parent: FastApiScope | null;
  names: Map<string, FastApiBinding>;
  starImport: boolean;
}

function isFastApiModule(moduleName: string): boolean {
  return moduleName === 'fastapi' || moduleName.startsWith('fastapi.');
}

/** Records the names an import statement binds in `scope`; false for other statements. */
function parseFastApiBindings(statement: string, scope: FastApiScope): boolean {
  const match = PYTHON_IMPORT.exec(statement);
  if (!match) return false;

  const fromModule = match[1];
  if (fromModule !== undefined) {
    // Inside the framework's own package the primitive may be imported relatively.
    const fromPackage = fromModule.startsWith('.');
    const trusted = fromPackage || isFastApiModule(fromModule);
    for (const rawSpecifier of match[2].replace(/[()]/g, '').split(',')) {
      const specifier = rawSpecifier.trim();
      if (specifier === '*') {
        if (isFastApiModule(fromModule)) scope.starImport = true;
        continue;
      }
      const parsed = /^(\w+)(?:\s+as\s+(\w+))?$/.exec(specifier);
      if (!parsed) continue;
      const local = parsed[2] ?? parsed[1];
      let kind: FastApiBinding = 'other';
      if (trusted) {
        if (FASTAPI_DI_PRIMITIVES.has(parsed[1])) kind = 'callable';
        else if (fromPackage || FASTAPI_DI_MODULES.has(parsed[1])) kind = 'module';
      }
      scope.names.set(local, kind);
    }
  } else {
    for (const rawSpecifier of match[3].split(',')) {
      const parsed = /^([\w.]+)(?:[ \t]+as[ \t]+(\w+))?$/.exec(rawSpecifier.trim());
      if (!parsed) continue;
      const local = parsed[2] ?? parsed[1].split('.')[0];
      const kind = isFastApiModule(parsed[1]) ? 'module' : 'other';
      scope.names.set(local, kind);
    }
  }
  return true;
}

function* pythonLogicalLines(code: string): Iterable<{ indent: number; statement: string }> {
  let indent = 0;
  let statement = '';
  let depth = 0;
  for (const line of code.replace(/\\[ \t]*\r?\n/g, ' ').split(/\r?\n/)) {
    const content = line.trim();
    if (!content) continue;
    if (!statement) {
      indent = 0;
      for (const character of line.match(/^[ \t]*/)?.[0] ?? '') {
        indent += character === '\t' ? 8 - (indent % 8) : 1;
      }
    }
    statement += content;
    for (const bracket of content.match(/[()[\]{}]/g) ?? []) {
      depth += '([{'.includes(bracket) ? 1 : -1;
    }
    if (depth > 0) {
      statement += '\n';
      continue;
    }
    yield { indent, statement };
    statement = '';
    depth = 0;
  }
}

function resolveFastApiBinding(scope: FastApiScope, name: string): FastApiBinding | undefined {
  for (let current: FastApiScope | null = scope; current; current = current.parent) {
    const explicit = current.names.get(name);
    if (explicit) return explicit;
    if (current.starImport && FASTAPI_DI_PRIMITIVES.has(name)) return 'callable';
  }
  return undefined;
}

/**
 * A `Depends(`/`Security(` call, bare or through a FastAPI module (`fastapi.Depends(`),
 * counts only when its name resolves to FastAPI in the call site's scope: the function
 * body, then enclosing function bodies, then the module. Imports inside module-level
 * `if`/`try` blocks are module bindings, the last import of a name in a scope wins, and
 * a class body is not visible from its methods.
 */
function usesFastApiDependencyInjection(code: string): boolean {
  const scopes: FastApiScope[] = [
    { indent: -1, isClass: false, parent: null, names: new Map(), starImport: false }
  ];
  const statements: Array<{ scope: FastApiScope; code: string }> = [];

  for (const { indent, statement } of pythonLogicalLines(code)) {
    let scope = scopes[scopes.length - 1];
    while (indent <= scope.indent) {
      scopes.pop();
      scope = scopes[scopes.length - 1];
    }
    if (parseFastApiBindings(statement, scope)) continue;

    // Defaults and annotations belong to the enclosing scope, like decorators.
    const header = PYTHON_SCOPE_HEADER.exec(statement);
    statements.push({ scope, code: header ? statement.slice(header[0].length) : statement });
    if (header) {
      scopes.push({
        indent,
        isClass: header[1] === 'class',
        // A class's bindings are visible in its body but not in its child scopes.
        parent: scope.isClass ? scope.parent : scope,
        names: new Map(),
        starImport: false
      });
    }
  }

  return statements.some(({ scope, code: statement }) => {
    for (const [, name, attribute] of statement.matchAll(PYTHON_DI_CALL)) {
      const expected = attribute ? 'module' : 'callable';
      if (resolveFastApiBinding(scope, name) === expected) return true;
    }
    return false;
  });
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
