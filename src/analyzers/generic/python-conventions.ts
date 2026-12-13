import type { Node } from 'web-tree-sitter';
import { exceedsTreeSitterParseLimit, withTreeSitterTree } from '../../utils/tree-sitter.js';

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

export interface PythonConventionDiagnostic {
  code: 'fastapi-replay-limit';
  line: number;
  limit: 'events' | 'depth';
  message: string;
}

interface PythonConvention {
  category: string;
  name: string;
  /** The file must belong to this framework (import or package reference). */
  framework: RegExp;
  use: RegExp;
  /** Stricter use test for conventions where the spelling must be import-bound. */
  isUsed?: (
    content: string,
    maskedCode: string,
    diagnostics?: PythonConventionDiagnostic[]
  ) => Promise<boolean>;
  definition?: RegExp;
}

const FASTAPI_DI_MODULES = new Set(['params', 'security', 'param_functions', 'dependencies']);
const FASTAPI_DI_PRIMITIVES = new Set(['Depends', 'Security']);
// Repeated calls can multiply replay work even in small files.
const MAX_REPLAY_EVENTS = 50_000;
// Each nested replay uses the JS stack, and real call chains are far shallower.
const MAX_REPLAY_DEPTH = 500;
type FastApiBinding = 'callable' | 'module' | 'other';
type Branches = ReadonlyMap<number, number>;

interface FastApiScope {
  kind: 'module' | 'class' | 'function';
  parent: FastApiScope | null;
  line: number;
  locals: Set<string>;
  redirects: Map<string, 'global' | 'nonlocal'>;
  bindings: FastApiBindings;
  timeline: FastApiBindings;
  events: FastApiTimelineEvent[];
  definitionBranches: Branches;
}

interface FastApiSite {
  name: string;
  order: number;
  branches: Branches;
  scope: FastApiScope;
}

interface FastApiBindingEvent extends FastApiSite {
  kind: FastApiBinding;
  functionBody?: FastApiScope;
}

type FastApiBindings = Map<string, FastApiBindingEvent[]>;
type FastApiTimelineEvent =
  | { type: 'write'; site: FastApiBindingEvent }
  | { type: 'callee'; site: FastApiSite }
  | { type: 'invoke'; site: FastApiSite; order: number };

function isFastApiModule(moduleName: string): boolean {
  return moduleName === 'fastapi' || moduleName.startsWith('fastapi.');
}

function fastApiImportBinding(imported: string, fromModule?: string): FastApiBinding {
  if (fromModule === undefined) return isFastApiModule(imported) ? 'module' : 'other';

  // Inside the framework's own package the primitive may be imported relatively.
  const fromPackage = fromModule.startsWith('.');
  if (!fromPackage && !isFastApiModule(fromModule)) return 'other';
  if (FASTAPI_DI_PRIMITIVES.has(imported)) return 'callable';
  return fromPackage || FASTAPI_DI_MODULES.has(imported) ? 'module' : 'other';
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
    bind(alias ?? imported.split('.')[0], fastApiImportBinding(imported, fromModule));
  }
}

function callBinding(node: Node | null): Pick<FastApiBindingEvent, 'name' | 'kind'> | null {
  if (node?.type === 'identifier') return { name: node.text, kind: 'callable' };
  const attribute = node?.childForFieldName('attribute');
  if (node?.type !== 'attribute' || !attribute || !FASTAPI_DI_PRIMITIVES.has(attribute.text)) {
    return null;
  }
  while (node?.type === 'attribute') node = node.childForFieldName('object');
  return node?.type === 'identifier' ? { name: node.text, kind: 'module' } : null;
}

function createScope(
  kind: FastApiScope['kind'],
  parent: FastApiScope | null,
  definitionBranches: Branches = new Map(),
  line = 1
): FastApiScope {
  return {
    kind,
    parent,
    line,
    locals: new Set(),
    redirects: new Map(),
    bindings: new Map(),
    timeline: new Map(),
    events: [],
    definitionBranches
  };
}

function executionScope(scope: FastApiScope): FastApiScope {
  while (scope.kind === 'class' && scope.parent) scope = scope.parent;
  return scope;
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

function bindingIsVisible(bindingBranches: Branches, callBranches: Branches): boolean {
  for (const [group, arm] of bindingBranches) {
    const currentArm = callBranches.get(group);
    if (currentArm !== undefined && currentArm !== arm) return false;
  }
  return true;
}

function latestBinding(
  byName: FastApiBindings | undefined,
  call: FastApiSite,
  before = Infinity,
  writer?: FastApiScope
): FastApiBindingEvent | undefined {
  const bindings = byName?.get(call.name) ?? [];
  for (let i = bindings.length - 1; i >= 0; i--) {
    const binding = bindings[i];
    if (binding.order >= before || (writer && binding.scope !== writer)) continue;
    if (bindingIsVisible(binding.branches, call.branches)) return binding;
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
      const own =
        scope === call.scope ? latestBinding(owner.bindings, call, before, scope) : undefined;
      return (own ?? latestBinding(owner.bindings, call))?.kind;
    }
    const binding = latestBinding(
      before === Infinity ? owner.bindings : owner.timeline,
      call,
      before
    );
    if (binding || owner !== scope || scope.redirects.has(call.name)) return binding?.kind;
    if (scope.kind === 'function') {
      // Local names are known throughout a function. Free names use the enclosing final state.
      if (scope.locals.has(call.name)) return undefined;
      before = Infinity;
    }
  }
  return undefined;
}

function addBinding(bindings: FastApiBindings, write: FastApiBindingEvent): void {
  const events = bindings.get(write.name);
  if (events) events.push(write);
  else bindings.set(write.name, [write]);
}

interface ReplayBudget {
  remaining: number;
  fallbackWrites: number;
}

function buildTimeline(
  root: FastApiScope,
  module: FastApiScope,
  owners: ReadonlyMap<FastApiBindingEvent, FastApiScope>,
  escapingWrites: ReadonlyMap<FastApiScope, FastApiBindingEvent[]>,
  reportFallback: (scope: FastApiScope, limit: PythonConventionDiagnostic['limit']) => void
): void {
  // Each replay has fresh local bindings. Calls can also change an active enclosing scope.
  const active = new Map<FastApiScope, Map<FastApiScope, FastApiBindings>>();
  const rootBindings = new Map<FastApiScope, FastApiBindings>();
  const enclosing = new Map<FastApiScope, FastApiBindings>();
  // Repeated calls to the same entry share a budget. Separate entries can replay independently.
  const callBudgets = new Map<FastApiScope, ReplayBudget>();

  function findFunction(call: FastApiSite): FastApiScope | undefined {
    for (let scope: FastApiScope | null = call.scope; scope; scope = scope.parent) {
      const owner = bindingScope(scope, call.name, module);
      if (!owner) return undefined;
      const frame = active.get(executionScope(owner));
      const binding = frame
        ? latestBinding(frame.get(owner), call)
        : (latestBinding(enclosing.get(owner), call) ?? latestBinding(owner.timeline, call));
      if (binding || owner !== scope || scope.redirects.has(call.name)) {
        return binding?.functionBody;
      }
      if (scope.kind === 'function' && scope.locals.has(call.name)) return undefined;
    }
    return undefined;
  }

  type Activation = Pick<FastApiSite, 'order' | 'branches'>;

  function callBudget(callee: FastApiScope): ReplayBudget {
    let budget = callBudgets.get(callee);
    if (!budget) {
      budget = { remaining: MAX_REPLAY_EVENTS, fallbackWrites: MAX_REPLAY_EVENTS };
      callBudgets.set(callee, budget);
    }
    return budget;
  }

  function branchesAtCall(
    execution: FastApiScope,
    site: FastApiSite,
    activation?: Activation
  ): Branches {
    // Replace definition-site arms with call-site arms while retaining the body's own arms.
    return activation
      ? new Map([
          ...activation.branches,
          ...[...site.branches].filter(([group]) => !execution.definitionBranches.has(group))
        ])
      : site.branches;
  }

  function replayWrite(site: FastApiBindingEvent, branches: Branches, order: number): void {
    const owner = owners.get(site);
    if (!owner) return;
    const frame = active.get(executionScope(owner)) ?? enclosing;
    const bindings = frame.get(owner) ?? new Map();
    frame.set(owner, bindings);
    addBinding(bindings, { ...site, branches, order });
  }

  function replayCall(callee: FastApiScope, activation: Activation, budget: ReplayBudget): void {
    if (active.has(callee)) return;
    const depth = active.size - Number(root === module);
    if (depth < MAX_REPLAY_DEPTH && callee.events.length <= budget.remaining) {
      // Reserve the callee's own events up front. Descendants can use the remaining budget
      // without preventing this frame from finishing its own statements.
      budget.remaining -= callee.events.length;
      run(callee, activation, budget);
      return;
    }

    reportFallback(callee, depth >= MAX_REPLAY_DEPTH ? 'depth' : 'events');
    // Only direct writes to enclosing scopes can affect the caller in source-order mode.
    // Pre-index and cap these writes so repeated fallback cannot re-expand the call tree.
    for (const site of escapingWrites.get(callee) ?? []) {
      if (budget.fallbackWrites === 0) break;
      budget.fallbackWrites--;
      replayWrite(site, branchesAtCall(callee, site, activation), activation.order);
    }
  }

  function run(
    execution: FastApiScope,
    activation?: Activation,
    budget?: ReplayBudget,
    sourceOrder = false
  ): void {
    active.set(execution, execution === root ? rootBindings : new Map());
    const callees = new Map<FastApiSite, FastApiScope>();
    try {
      for (const event of execution.events) {
        const { site } = event;
        if (event.type === 'write') {
          replayWrite(
            event.site,
            branchesAtCall(execution, site, activation),
            activation?.order ?? site.order
          );
        } else if (sourceOrder) {
          continue;
        } else if (event.type === 'callee') {
          const branches = branchesAtCall(execution, site, activation);
          const callee = findFunction({ ...site, branches });
          if (callee) callees.set(site, callee);
        } else {
          const callee = callees.get(site);
          if (!callee) continue;
          callees.delete(site);
          const call = {
            order: activation?.order ?? event.order,
            branches: branchesAtCall(execution, site, activation)
          };
          replayCall(callee, call, budget ?? callBudget(callee));
        }
      }
    } finally {
      active.delete(execution);
    }
  }

  const sourceOrder = root !== module && root.events.length > MAX_REPLAY_EVENTS;
  if (sourceOrder) reportFallback(root, 'events');
  run(root, undefined, undefined, sourceOrder);
  for (const [owner, bindings] of rootBindings) owner.timeline = bindings;
}

function usesFastApiDependencyInjection(
  root: Node,
  diagnostics?: PythonConventionDiagnostic[]
): boolean {
  const module = createScope('module', null);
  const executions = [module];
  const writes: FastApiBindingEvent[] = [];
  const calls: FastApiBindingEvent[] = [];
  let order = 0;

  function visit(node: Node, scope: FastApiScope, branches: Branches): void {
    const bind = (
      name: string,
      kind: FastApiBinding = 'other',
      owner = scope,
      functionBody?: FastApiScope
    ) => {
      owner.locals.add(name);
      const site = { name, kind, scope: owner, order: order++, branches, functionBody };
      writes.push(site);
      executionScope(owner).events.push({ type: 'write', site });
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
          const fn = createScope('function', parent, branches, node.startPosition.row + 1);
          executions.push(fn);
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
          if (name) bind(name.text, 'other', scope, fn);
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
        if (
          node.type === 'assignment' &&
          target?.type === 'identifier' &&
          !node.childForFieldName('right')
        ) {
          if (scope.kind === 'function') scope.locals.add(target.text);
        } else if (target) visitTarget(target);
        if (body) visit(body, scope, branches);
        if (alternative) visit(alternative, scope, branches);
        return;
      }
      case 'call': {
        const callee = node.childForFieldName('function');
        if (callee) visit(callee, scope, branches);
        const binding = callBinding(callee);
        const call = binding && { ...binding, scope, order: order++, branches };
        if (call) calls.push(call);
        const namedCall = call && callee?.type === 'identifier';
        const events = executionScope(scope).events;
        if (namedCall) events.push({ type: 'callee', site: call });
        const args = node.childForFieldName('arguments');
        if (args) visit(args, scope, branches);
        if (namedCall) events.push({ type: 'invoke', site: call, order: order++ });
        return;
      }
    }

    for (const child of namedChildren(node)) visit(child, scope, branches);
  }

  visit(root, module, new Map());
  // Redirects can follow a binding in the tree. Resolve them after collecting every scope.
  const owners = new Map<FastApiBindingEvent, FastApiScope>();
  const scopesByExecution = new Map<FastApiScope, Set<FastApiScope>>();
  const deferredExecutions = new Set<FastApiScope>();
  const escapingWrites = new Map<FastApiScope, FastApiBindingEvent[]>();
  for (const write of writes) {
    const owner = bindingScope(write.scope, write.name, module);
    if (!owner) continue;
    owners.set(write, owner);
    addBinding(owner.bindings, write);
    const execution = executionScope(owner);
    const scopes = scopesByExecution.get(execution) ?? new Set();
    scopes.add(owner);
    scopesByExecution.set(execution, scopes);
    const writer = executionScope(write.scope);
    if (writer !== execution) {
      deferredExecutions.add(execution);
      const escaping = escapingWrites.get(writer) ?? [];
      escaping.push(write);
      escapingWrites.set(writer, escaping);
    }
  }
  const reported = new Set<string>();
  function reportFallback(scope: FastApiScope, limit: PythonConventionDiagnostic['limit']): void {
    if (!diagnostics) return;
    const key = `${scope.line}:${limit}`;
    if (reported.has(key)) return;
    reported.add(key);
    diagnostics.push({
      code: 'fastapi-replay-limit',
      line: scope.line,
      limit,
      message:
        'FastAPI binding replay used source order here. Global and nonlocal effects may be incomplete.'
    });
  }
  for (const execution of executions) {
    if (deferredExecutions.has(execution)) {
      buildTimeline(execution, module, owners, escapingWrites, reportFallback);
      continue;
    }
    // Source order is exact without deferred writes.
    for (const owner of scopesByExecution.get(execution) ?? []) {
      owner.timeline = owner.bindings;
    }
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

const PYTHON_IMPORT =
  /^(?:from[ \t]+(\.*[\w.]*)[ \t]+import[ \t]+(\([\s\S]*?\)|[^\n]*)|import[ \t]+([^\n]+))/;
const PYTHON_SCOPE_HEADER = /^(?:async[ \t]+)?(def|class)[ \t]+[\p{XID_Start}_]\p{XID_Continue}*/u;
const PYTHON_BLOCK_HEADER =
  /^((?:async[ \t]+)?(?:with|for)|if|elif|else|try|except|finally|while)(?!\p{XID_Continue})/u;
const PYTHON_DELIMITER =
  /(?<!\p{XID_Continue})(?:lambda|for)(?!\p{XID_Continue})|[()[\]{},;]|:(?!=)/gu;
// Consume dotted names and their trailing whitespace even when there is no call.
const PYTHON_CALL_CANDIDATE = /(?:(\.)\s*)?\b(\w+)(?:\s*\.\s*(\w+))*\s*(\()?/g;

interface FastApiTextBinding {
  kind: FastApiBinding;
  branches: Branches;
}

type FastApiTextBindings = Map<string, FastApiTextBinding[]>;

interface FastApiImportScope {
  indent: number;
  kind: 'module' | 'class' | 'function';
  parent: FastApiImportScope | null;
  locals: Set<string>;
  priorImports: FastApiTextBindings;
  finalImports: FastApiTextBindings;
}

function createTextScope(
  indent: number,
  kind: FastApiImportScope['kind'],
  parent: FastApiImportScope | null,
  locals = new Set<string>()
): FastApiImportScope {
  return { indent, kind, parent, locals, priorImports: new Map(), finalImports: new Map() };
}

function parseTextImports(statement: string): Map<string, FastApiBinding> | undefined {
  const match = PYTHON_IMPORT.exec(statement);
  if (!match) return undefined;

  const bindings = new Map<string, FastApiBinding>();
  const [, fromModule, fromSpecifiers, importSpecifiers] = match;
  const specifiers =
    fromModule === undefined ? importSpecifiers : fromSpecifiers.replace(/[()]/g, '');
  for (const rawSpecifier of specifiers.split(',')) {
    const specifier = rawSpecifier.trim();
    if (specifier === '*') {
      if (fromModule !== undefined && isFastApiModule(fromModule)) {
        for (const name of FASTAPI_DI_PRIMITIVES) bindings.set(name, 'callable');
      }
      continue;
    }
    const parsed =
      fromModule === undefined
        ? /^([\w.]+)(?:[ \t]+as[ \t]+(\w+))?$/.exec(specifier)
        : /^(\w+)(?:\s+as\s+(\w+))?$/.exec(specifier);
    if (!parsed) continue;
    const [, imported, alias] = parsed;
    const localName = alias ?? imported.split('.')[0];
    bindings.set(localName, fastApiImportBinding(imported, fromModule));
  }
  return bindings;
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

type PythonDelimiter =
  | { kind: 'punctuation'; index: number; token: string; depth: number }
  | { kind: 'lambda-body'; index: number; names: Set<string> }
  | { kind: 'lambda-end'; index: number };

function bindTextParameter(code: string, start: number, names: Set<string>): void {
  const name = /^\s*(?:\*{1,2}\s*)?([\p{XID_Start}_]\p{XID_Continue}*)/u.exec(
    code.slice(start)
  )?.[1];
  if (name) names.add(name);
}

// Strings and comments are already masked. Track lambda colons and parameter commas
// separately from the delimiters of the surrounding function, block, or expression.
function* pythonDelimiters(code: string): Iterable<PythonDelimiter> {
  const lambdas: Array<{ depth: number; inBody: boolean; names: Set<string> }> = [];
  let depth = 0;
  for (const { 0: token, index } of code.matchAll(PYTHON_DELIMITER)) {
    if (token === 'lambda') {
      const names = new Set<string>();
      bindTextParameter(code, index + token.length, names);
      lambdas.push({ depth, inBody: false, names });
      continue;
    }
    if ('([{'.includes(token)) {
      yield { kind: 'punctuation', index, token, depth };
      depth++;
      continue;
    }

    let lambda = lambdas.at(-1);
    while (lambda?.depth === depth && lambda.inBody) {
      lambdas.pop();
      yield { kind: 'lambda-end', index };
      lambda = lambdas.at(-1);
    }
    if (lambda?.depth === depth) {
      if (token === ':') {
        lambda.inBody = true;
        yield { kind: 'lambda-body', index, names: lambda.names };
        continue;
      }
      if (token === ',') {
        bindTextParameter(code, index + 1, lambda.names);
        continue;
      }
    }
    if (')]}'.includes(token)) depth--;
    yield { kind: 'punctuation', index, token, depth };
  }
}

function pythonHeaderColon(statement: string, parameters?: Set<string>): number {
  let inParameters = false;
  for (const delimiter of pythonDelimiters(statement)) {
    if (delimiter.kind !== 'punctuation') continue;
    const { token, depth, index } = delimiter;
    if (depth === 0 && token === ':') return index;
    if (parameters && depth === 0 && token === '(') {
      inParameters = true;
      bindTextParameter(statement, index + 1, parameters);
    } else if (depth === 0 && token === ')') {
      parameters = undefined;
      inParameters = false;
    } else if (parameters && inParameters && depth === 1 && token === ',') {
      bindTextParameter(statement, index + 1, parameters);
    }
  }
  return statement.length;
}

function* pythonSimpleStatements(suite: string): Iterable<string> {
  let start = 0;
  if (suite.includes(';')) {
    for (const delimiter of pythonDelimiters(suite)) {
      if (delimiter.kind === 'punctuation' && delimiter.token === ';' && delimiter.depth === 0) {
        yield suite.slice(start, delimiter.index).trimStart();
        start = delimiter.index + 1;
      }
    }
  }
  yield suite.slice(start).trimStart();
}

function addTextBinding(
  imports: FastApiTextBindings,
  name: string,
  binding: FastApiTextBinding
): void {
  const writes = imports.get(name);
  if (writes) writes.push(binding);
  else imports.set(name, [binding]);
}

function latestTextBinding(
  writes: FastApiTextBinding[] | undefined,
  branches: Branches
): FastApiTextBinding | undefined {
  if (!writes) return undefined;
  for (let i = writes.length - 1; i >= 0; i--) {
    if (bindingIsVisible(writes[i].branches, branches)) return writes[i];
  }
  return undefined;
}

function resolveTextImport(
  scope: FastApiImportScope,
  name: string,
  branches: Branches
): FastApiBinding | undefined {
  let deferred = false;
  for (let current: FastApiImportScope | null = scope; current; current = current.parent) {
    // Free names in a function body use the enclosing scope's final bindings.
    const imports = deferred ? current.finalImports : current.priorImports;
    const binding = latestTextBinding(imports.get(name), branches);
    if (binding) return binding.kind;
    if (current.kind === 'function') {
      if (current.locals.has(name)) return undefined;
      deferred = true;
    }
  }
  return undefined;
}

function hasFastApiTextCall(code: string, scope: FastApiImportScope, branches: Branches): boolean {
  for (const [, leadingDot, name, attribute, call] of code.matchAll(PYTHON_CALL_CANDIDATE)) {
    if (!call || leadingDot || (attribute && !FASTAPI_DI_PRIMITIVES.has(attribute))) continue;
    if (resolveTextImport(scope, name, branches) === (attribute ? 'module' : 'callable'))
      return true;
  }
  return false;
}

function hasFastApiTextCallInExpression(
  statement: string,
  scope: FastApiImportScope,
  branches: Branches
): boolean {
  if (!statement.includes('lambda')) return hasFastApiTextCall(statement, scope, branches);
  const scopes = [scope];
  let start = 0;
  for (const delimiter of pythonDelimiters(statement)) {
    if (delimiter.kind === 'punctuation') continue;
    const current = scopes[scopes.length - 1];
    if (hasFastApiTextCall(statement.slice(start, delimiter.index), current, branches)) return true;
    start = delimiter.index;
    if (delimiter.kind === 'lambda-body') {
      const parent = current.kind === 'class' ? current.parent : current;
      scopes.push(createTextScope(current.indent, 'function', parent, delimiter.names));
      start++;
    } else {
      scopes.pop();
    }
  }
  return hasFastApiTextCall(statement.slice(start), scopes[scopes.length - 1], branches);
}

// Keep the import-based detector for files outside the Tree-sitter byte budget.
function usesFastApiDependencyInjectionWithoutTree(code: string): boolean {
  const scopes = [createTextScope(-1, 'module', null)];
  const branchFrames: Array<{ indent: number; group: number; branches: Branches }> = [];
  const noBranches: Branches = new Map();
  const statements: Array<
    { scope: FastApiImportScope; branches: Branches } & (
      | { code: string }
      | { imports: Map<string, FastApiBinding> }
    )
  > = [];
  const recordStatement = (code: string, scope: FastApiImportScope, branches: Branches): void => {
    if (!code) return;
    const imports = parseTextImports(code);
    if (!imports) {
      statements.push({ scope, branches, code });
      return;
    }
    for (const [name, kind] of imports) {
      scope.locals.add(name);
      addTextBinding(scope.finalImports, name, { kind, branches });
    }
    statements.push({ scope, branches, imports });
  };
  for (const { indent, statement } of pythonLogicalLines(code)) {
    let scope = scopes[scopes.length - 1];
    while (indent <= scope.indent) {
      scopes.pop();
      scope = scopes[scopes.length - 1];
    }
    let previousBranch: (typeof branchFrames)[number] | undefined;
    while (branchFrames.length && indent <= branchFrames[branchFrames.length - 1].indent) {
      previousBranch = branchFrames.pop();
    }
    const branches = branchFrames.at(-1)?.branches ?? noBranches;
    const header = PYTHON_SCOPE_HEADER.exec(statement);
    const block = PYTHON_BLOCK_HEADER.exec(statement)?.[1];
    if (!header && !block) {
      recordStatement(statement, scope, branches);
      continue;
    }

    let bodyBranches = branches;
    const arm = statements.length;
    if (block === 'if' || block === 'try') {
      // The try body is also visible from its handlers and else clause.
      if (block === 'if') bodyBranches = new Map(branches).set(arm, arm);
      branchFrames.push({ indent, group: arm, branches: bodyBranches });
    } else if (
      previousBranch?.indent === indent &&
      (block === 'elif' || block === 'else' || block === 'except')
    ) {
      bodyBranches = new Map(branches).set(previousBranch.group, arm);
      branchFrames.push({ indent, group: previousBranch.group, branches: bodyBranches });
    }

    const bodyScope = header
      ? createTextScope(
          indent,
          header[1] === 'class' ? 'class' : 'function',
          scope.kind === 'class' ? scope.parent : scope
        )
      : scope;
    // Defaults and annotations belong to the enclosing scope, like decorators.
    const tail = header ? statement.slice(header[0].length) : statement;
    const colon = pythonHeaderColon(tail, header?.[1] === 'def' ? bodyScope.locals : undefined);
    const headerBranches = block === 'elif' || block === 'except' ? bodyBranches : branches;
    statements.push({ scope, branches: headerBranches, code: tail.slice(0, colon) });
    if (header) scopes.push(bodyScope);
    for (const bodyStatement of pythonSimpleStatements(tail.slice(colon + 1))) {
      recordStatement(bodyStatement, bodyScope, bodyBranches);
    }
  }

  // Replay imports in source order for expressions evaluated immediately in their scope.
  return statements.some((statement) => {
    const { scope, branches } = statement;
    if ('code' in statement) return hasFastApiTextCallInExpression(statement.code, scope, branches);
    for (const [name, kind] of statement.imports) {
      addTextBinding(scope.priorImports, name, { kind, branches });
    }
    return false;
  });
}

async function detectFastApiDependencyInjection(
  content: string,
  maskedCode: string,
  diagnostics?: PythonConventionDiagnostic[]
): Promise<boolean> {
  const detected = await withTreeSitterTree(content, 'python', (root) =>
    usesFastApiDependencyInjection(root, diagnostics)
  );
  return (
    detected ??
    (exceedsTreeSitterParseLimit(content) && usesFastApiDependencyInjectionWithoutTree(maskedCode))
  );
}

const CONVENTIONS: readonly PythonConvention[] = [
  {
    category: 'dependencyInjection',
    name: 'FastAPI Depends()',
    framework: /\bfastapi\b/,
    use: /\b(?:Depends|Security)\s*\(/,
    isUsed: detectFastApiDependencyInjection,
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

export async function detectPythonConventions(
  content: string,
  diagnostics?: PythonConventionDiagnostic[]
): Promise<PythonConventionPattern[]> {
  const detected: PythonConventionPattern[] = [];
  const code = maskPythonNonCode(content);
  for (const convention of CONVENTIONS) {
    if (!convention.framework.test(code)) continue;
    const definition = convention.definition?.test(code) ?? false;
    if (!definition) {
      const candidate =
        convention.use.test(code) || (convention.isUsed && hasAliasedFastApiCall(code));
      if (!candidate) continue;
      if (convention.isUsed && !(await convention.isUsed(content, code, diagnostics))) continue;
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
