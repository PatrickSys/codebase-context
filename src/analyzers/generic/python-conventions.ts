import type { Node } from 'web-tree-sitter';
import { withTreeSitterTree } from '../../utils/tree-sitter.js';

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
  isUsed?: (root: Node) => boolean;
  definition?: RegExp;
}

const FASTAPI_DI_MODULES = new Set(['params', 'security', 'param_functions', 'dependencies']);
const FASTAPI_DI_PRIMITIVES = new Set(['Depends', 'Security']);
type FastApiBinding = 'callable' | 'module' | 'other';
type Branches = ReadonlyMap<number, number>;

interface FastApiScope {
  kind: 'module' | 'class' | 'function';
  parent: FastApiScope | null;
  locals: Set<string>;
  redirects: Map<string, 'global' | 'nonlocal'>;
  bindings: Map<string, FastApiBindingEvent[]>;
}

interface FastApiEvent {
  name: string;
  kind: FastApiBinding;
  order: number;
  branches: Branches;
}

interface FastApiBindingEvent extends FastApiEvent {
  scope: FastApiScope;
}

function isFastApiModule(moduleName: string): boolean {
  return moduleName === 'fastapi' || moduleName.startsWith('fastapi.');
}

function namedChildren(node: Node | null): Node[] {
  return node?.namedChildren.filter((child) => child !== null) ?? [];
}

function recordImport(node: Node, bind: (name: string, kind: FastApiBinding) => void): void {
  const fromModule = node.childForFieldName('module_name')?.text;
  if (namedChildren(node).some((child) => child.type === 'wildcard_import')) {
    if (fromModule && isFastApiModule(fromModule)) {
      for (const name of FASTAPI_DI_PRIMITIVES) bind(name, 'callable');
    }
    return;
  }

  for (const specifier of node.childrenForFieldName('name')) {
    if (!specifier || specifier.hasError) continue;
    const imported = (specifier.childForFieldName('name') ?? specifier).text;
    const alias = specifier.childForFieldName('alias')?.text;
    let kind: FastApiBinding = 'other';
    if (fromModule === undefined) {
      if (isFastApiModule(imported)) kind = 'module';
    } else {
      // Inside the framework's own package the primitive may be imported relatively.
      const fromPackage = fromModule.startsWith('.');
      if (fromPackage || isFastApiModule(fromModule)) {
        if (FASTAPI_DI_PRIMITIVES.has(imported)) kind = 'callable';
        else if (fromPackage || FASTAPI_DI_MODULES.has(imported)) kind = 'module';
      }
    }
    bind(alias ?? imported.split('.')[0], kind);
  }
}

function callBinding(node: Node | null): Pick<FastApiEvent, 'name' | 'kind'> | null {
  if (node?.type === 'identifier') return { name: node.text, kind: 'callable' };
  const attribute = node?.childForFieldName('attribute');
  if (node?.type !== 'attribute' || !attribute || !FASTAPI_DI_PRIMITIVES.has(attribute.text)) {
    return null;
  }
  while (node?.type === 'attribute') node = node.childForFieldName('object');
  return node?.type === 'identifier' ? { name: node.text, kind: 'module' } : null;
}

function createScope(kind: FastApiScope['kind'], parent: FastApiScope | null): FastApiScope {
  return { kind, parent, locals: new Set(), redirects: new Map(), bindings: new Map() };
}

function bindingScope(
  scope: FastApiScope,
  name: string,
  module: FastApiScope
): FastApiScope | null {
  switch (scope.redirects.get(name)) {
    case 'global':
      return module;
    case 'nonlocal':
      for (let parent = scope.parent; parent; parent = parent.parent) {
        if (parent.kind === 'function' && parent.locals.has(name) && !parent.redirects.has(name)) {
          return parent;
        }
      }
      return null;
    default:
      return scope;
  }
}

function latestBinding(
  scope: FastApiScope,
  call: FastApiEvent,
  before: number,
  writer?: FastApiScope
): FastApiBinding | undefined {
  const bindings = scope.bindings.get(call.name) ?? [];
  for (let i = bindings.length - 1; i >= 0; i--) {
    const binding = bindings[i];
    if (binding.order >= before || (writer && binding.scope !== writer)) continue;
    const visible = [...binding.branches].every(([group, arm]) => {
      const currentArm = call.branches.get(group);
      return currentArm === undefined || currentArm === arm;
    });
    if (visible) return binding.kind;
  }
  return undefined;
}

function resolveFastApiBinding(
  call: FastApiBindingEvent,
  module: FastApiScope
): FastApiBinding | undefined {
  let before = call.order;
  for (let scope: FastApiScope | null = call.scope; scope; scope = scope.parent) {
    const owner = bindingScope(scope, call.name, module);
    if (!owner) return undefined;
    if (owner !== scope && scope.kind === 'function') {
      // A global or nonlocal name is read when the function runs: after the function's own
      // earlier writes, otherwise in the owner's final state.
      const own = scope === call.scope ? latestBinding(owner, call, before, scope) : undefined;
      return own ?? latestBinding(owner, call, Infinity);
    }
    const binding = latestBinding(owner, call, before);
    if (binding || owner !== scope || scope.redirects.has(call.name)) return binding;
    if (scope.kind === 'function') {
      // Local names are known throughout a function. Free names use the enclosing final state.
      if (scope.locals.has(call.name)) return undefined;
      before = Infinity;
    }
  }
  return undefined;
}

function usesFastApiDependencyInjection(root: Node): boolean {
  const module = createScope('module', null);
  const writes: FastApiBindingEvent[] = [];
  const calls: FastApiBindingEvent[] = [];

  function visit(node: Node, scope: FastApiScope, branches: Branches): void {
    const bind = (name: string, kind: FastApiBinding = 'other', owner = scope) => {
      owner.locals.add(name);
      writes.push({ name, kind, scope: owner, order: writes.length, branches });
    };

    const visitTarget = (target: Node, owner = scope): void => {
      switch (target.type) {
        case 'identifier':
          bind(target.text, 'other', owner);
          break;
        case 'pattern_list':
        case 'expression_list':
        case 'tuple_pattern':
        case 'list_pattern':
        case 'list_splat_pattern':
        case 'dictionary_splat_pattern':
        case 'as_pattern_target':
        case 'tuple':
        case 'list':
        case 'parenthesized_expression':
          for (const child of namedChildren(target)) visitTarget(child, owner);
          break;
        default:
          // Attribute and subscript targets may evaluate calls but do not bind names.
          visit(target, scope, branches);
      }
    };

    switch (node.type) {
      case 'ERROR':
        return;
      case 'import_statement':
      case 'import_from_statement':
        recordImport(node, bind);
        return;
      case 'global_statement':
      case 'nonlocal_statement': {
        const redirect = node.type === 'global_statement' ? 'global' : 'nonlocal';
        for (const name of namedChildren(node)) {
          if (name.type === 'identifier') scope.redirects.set(name.text, redirect);
        }
        return;
      }
      case 'class_definition':
      case 'function_definition':
      case 'lambda': {
        const name = node.childForFieldName('name');
        const body = node.childForFieldName('body');
        if (!body) return;

        if (node.type === 'class_definition') {
          const bases = node.childForFieldName('superclasses');
          if (bases) visit(bases, scope, branches);
          visit(body, createScope('class', scope), branches);
          if (name) bind(name.text);
        } else {
          let parent = scope;
          while (parent.kind === 'class' && parent.parent) parent = parent.parent;
          const fn = createScope('function', parent);
          const parameters = node.childForFieldName('parameters');
          for (const parameter of namedChildren(parameters)) {
            const target =
              parameter.childForFieldName('name') ??
              (parameter.type === 'typed_parameter' ? parameter.firstNamedChild : parameter);
            const annotation = parameter.childForFieldName('type');
            const value = parameter.childForFieldName('value');
            if (value) visit(value, scope, branches);
            if (annotation) visit(annotation, scope, branches);
            if (target) visitTarget(target, fn);
          }
          const returnType = node.childForFieldName('return_type');
          if (returnType) visit(returnType, scope, branches);
          if (name) bind(name.text);
          visit(body, fn, branches);
        }
        return;
      }
      case 'if_statement':
      case 'try_statement':
        for (const child of namedChildren(node)) {
          const isAlternative =
            child.type === 'elif_clause' ||
            child.type === 'else_clause' ||
            child.type === 'except_clause' ||
            (node.type === 'if_statement' && child.type === 'block');
          // Try handlers and else share the try body's bindings, with separate arms.
          const childBranches = isAlternative ? new Map(branches).set(node.id, child.id) : branches;
          visit(child, scope, childBranches);
        }
        return;
      case 'assignment':
      case 'augmented_assignment':
      case 'named_expression':
      case 'for_statement':
      case 'as_pattern':
      case 'delete_statement': {
        const target =
          node.childForFieldName('left') ??
          node.childForFieldName('name') ??
          node.childForFieldName('alias');
        const body = node.childForFieldName('body');
        const alternative = node.childForFieldName('alternative');
        for (const child of namedChildren(node)) {
          if (node.type === 'delete_statement') visitTarget(child);
          else if (
            child.id !== target?.id &&
            child.id !== body?.id &&
            child.id !== alternative?.id
          ) {
            visit(child, scope, branches);
          }
        }
        if (target) visitTarget(target);
        if (body) visit(body, scope, branches);
        if (alternative) visit(alternative, scope, branches);
        return;
      }
      case 'call': {
        const callee = node.childForFieldName('function');
        if (callee) visit(callee, scope, branches);
        const binding = callBinding(callee);
        if (binding) calls.push({ ...binding, scope, order: writes.length, branches });
        const args = node.childForFieldName('arguments');
        if (args) visit(args, scope, branches);
        return;
      }
    }

    for (const child of namedChildren(node)) visit(child, scope, branches);
  }

  visit(root, module, new Map());
  // Redirects can follow a binding in the tree. Resolve them after collecting every scope.
  for (const write of writes) {
    const owner = bindingScope(write.scope, write.name, module);
    if (!owner) continue;
    const bindings = owner.bindings.get(write.name);
    if (bindings) bindings.push(write);
    else owner.bindings.set(write.name, [write]);
  }
  return calls.some((call) => resolveFastApiBinding(call, module) === call.kind);
}

function hasAliasedFastApiCall(code: string): boolean {
  // The convention's snippet regex only knows the primitive names.
  const aliases = new Set<string>();
  for (const [, alias] of code.matchAll(/\b(?:Depends|Security)\s+as\s+([A-Za-z_]\w*)/g)) {
    aliases.add(alias);
  }
  if (aliases.size === 0) return false;
  for (const [, name] of code.matchAll(/\b([A-Za-z_]\w*)\s*\(/g)) {
    if (aliases.has(name)) return true;
  }
  return false;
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

export async function detectPythonConventions(content: string): Promise<PythonConventionPattern[]> {
  const detected: PythonConventionPattern[] = [];
  const code = maskPythonNonCode(content);
  for (const convention of CONVENTIONS) {
    if (!convention.framework.test(code)) continue;
    const definition = convention.definition?.test(code) ?? false;
    if (!definition) {
      const candidate =
        convention.use.test(code) || (convention.isUsed && hasAliasedFastApiCall(code));
      if (!candidate) continue;
      // Without a syntax tree we cannot claim a FastAPI DI use.
      if (convention.isUsed && !(await withTreeSitterTree(content, 'python', convention.isUsed))) {
        continue;
      }
    }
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
