import type { TSESTree } from '@typescript-eslint/typescript-estree';

/** Resolve a use of a module binding or a global through nested value scopes. */
export function createVisibilityCheck(
  program: TSESTree.Program,
  target: 'module' | 'global'
): (node: TSESTree.Node, name: string) => boolean {
  const { resolve } = createLexicalScope(program, target === 'global');
  return (node, name) => !resolve(node, name);
}

export function createLexicalScope(program: TSESTree.Program, includeModule = true) {
  const parents = new Map<TSESTree.Node, TSESTree.Node>();
  const bindings = new Map<TSESTree.Node, Map<string, TSESTree.Identifier>>();
  const addBinding = (scope: TSESTree.Node | undefined, pattern: TSESTree.Node | null) => {
    if (!scope || !pattern) return;
    let names = bindings.get(scope);
    if (!names) {
      names = new Map();
      bindings.set(scope, names);
    }
    addBindingNames(pattern, names);
  };

  // Collect declarations before resolving uses so a later declaration can shadow a root.
  walkAst(program, (node, parent) => {
    if (parent) parents.set(node, parent);
    switch (node.type) {
      case 'VariableDeclaration': {
        const scope = declarationScope(node, parents, node.kind === 'var');
        for (const { id } of node.declarations) addBinding(scope, id);
        break;
      }
      case 'ImportDeclaration':
        if (node.importKind !== 'type') {
          for (const specifier of node.specifiers) {
            if (specifier.type !== 'ImportSpecifier' || specifier.importKind !== 'type') {
              addBinding(program, specifier.local);
            }
          }
        }
        break;
      case 'TSImportEqualsDeclaration':
        if (node.importKind !== 'type') addBinding(declarationScope(node, parents), node.id);
        break;
      case 'TSEnumDeclaration':
      case 'FunctionDeclaration':
      case 'ClassDeclaration':
        addBinding(declarationScope(node, parents), node.id);
        break;
      case 'TSModuleDeclaration': {
        if (!namespaceHasValue(node)) break;
        let name: TSESTree.Node = node.id;
        while (name.type === 'TSQualifiedName') name = name.left;
        addBinding(declarationScope(node, parents), name);
        break;
      }
      case 'ClassExpression':
        addBinding(node, node.id);
        break;
      case 'CatchClause':
        addBinding(node, node.param);
        break;
    }
    if (
      node.type === 'FunctionDeclaration' ||
      node.type === 'FunctionExpression' ||
      node.type === 'ArrowFunctionExpression'
    ) {
      for (const parameter of node.params) addBinding(node, parameter);
      if (node.type === 'FunctionExpression') addBinding(node, node.id);
    }
  });

  const resolve = (node: TSESTree.Node, name: string): TSESTree.Identifier | undefined => {
    let child = node;
    for (let scope = parents.get(child); scope; scope = parents.get(scope)) {
      if (scope === program && !includeModule) break;
      if (scope.type !== 'SwitchStatement' || child.type === 'SwitchCase') {
        const binding = bindings.get(scope)?.get(name);
        if (binding) return binding;
      }
      child = scope;
    }
  };
  const constSource = (binding: TSESTree.Identifier) => {
    let pattern: TSESTree.Node = binding;
    let property: string | undefined;
    const parent = parents.get(binding);
    if (parent?.type === 'Property' && parent.value === binding) {
      const object = parents.get(parent);
      if (object?.type !== 'ObjectPattern') return undefined;
      const { key } = parent;
      if (!parent.computed && key.type === 'Identifier') property = key.name;
      else if (key.type === 'Literal' && typeof key.value === 'string') property = key.value;
      else return undefined;
      pattern = object;
    }

    const declarator = parents.get(pattern);
    if (
      declarator?.type !== 'VariableDeclarator' ||
      declarator.id !== pattern ||
      !declarator.init
    ) {
      return undefined;
    }
    const declaration = parents.get(declarator);
    if (declaration?.type === 'VariableDeclaration' && declaration.kind === 'const') {
      return { initializer: declarator.init, property };
    }
  };
  return { resolve, constSource, parentOf: (node: TSESTree.Node) => parents.get(node) };
}

function declarationScope(
  declaration: TSESTree.Node,
  parents: ReadonlyMap<TSESTree.Node, TSESTree.Node>,
  isVar = false
): TSESTree.Node | undefined {
  for (let scope = parents.get(declaration); scope; scope = parents.get(scope)) {
    if (scope.type === 'Program' || scope.type === 'StaticBlock' || scope.type === 'TSModuleBlock')
      return scope;
    if (isVar) {
      if (
        scope.type === 'FunctionDeclaration' ||
        scope.type === 'FunctionExpression' ||
        scope.type === 'ArrowFunctionExpression'
      ) {
        // Function-body vars do not shadow uses in that function's parameter defaults.
        return scope.body;
      }
    } else if (
      scope.type === 'BlockStatement' ||
      scope.type === 'ForStatement' ||
      scope.type === 'ForInStatement' ||
      scope.type === 'ForOfStatement' ||
      scope.type === 'SwitchStatement'
    ) {
      return scope;
    }
  }
  return undefined;
}

function addBindingNames(pattern: TSESTree.Node, names: Map<string, TSESTree.Identifier>): void {
  switch (pattern.type) {
    case 'Identifier':
      names.set(pattern.name, pattern);
      break;
    case 'AssignmentPattern':
      addBindingNames(pattern.left, names);
      break;
    case 'RestElement':
      addBindingNames(pattern.argument, names);
      break;
    case 'ArrayPattern':
      for (const element of pattern.elements) {
        if (element) addBindingNames(element, names);
      }
      break;
    case 'ObjectPattern':
      for (const property of pattern.properties) {
        addBindingNames(property.type === 'Property' ? property.value : property, names);
      }
      break;
    case 'TSParameterProperty':
      addBindingNames(pattern.parameter, names);
      break;
  }
}

function namespaceHasValue(node: TSESTree.Node): boolean {
  switch (node.type) {
    case 'TSModuleDeclaration':
      return (
        node.kind !== 'global' &&
        node.id.type !== 'Literal' &&
        (node.body?.body.some(namespaceHasValue) ?? false)
      );
    case 'ExportNamedDeclaration':
      return (
        node.exportKind !== 'type' &&
        (node.declaration
          ? namespaceHasValue(node.declaration)
          : node.specifiers.some((specifier) => specifier.exportKind !== 'type'))
      );
    case 'ExportAllDeclaration':
      return node.exportKind !== 'type';
    case 'ImportDeclaration':
    case 'TSImportEqualsDeclaration':
      return node.importKind !== 'type';
    case 'TSInterfaceDeclaration':
    case 'TSTypeAliasDeclaration':
    case 'EmptyStatement':
      return false;
    default:
      return true;
  }
}

export function unwrapExpression(node: TSESTree.Node): TSESTree.Node {
  while (
    node.type === 'TSAsExpression' ||
    node.type === 'TSSatisfiesExpression' ||
    node.type === 'TSNonNullExpression' ||
    node.type === 'TSTypeAssertion'
  ) {
    node = node.expression;
  }
  return node;
}

export function walkAst(
  root: TSESTree.Node | TSESTree.Node[],
  visit: (node: TSESTree.Node, parent: TSESTree.Node | null) => void
): void {
  const pending: Array<{ node: TSESTree.Node; parent: TSESTree.Node | null }> = [];
  if (Array.isArray(root)) {
    for (const node of root) {
      pending.push({ node, parent: null });
    }
  } else {
    pending.push({ node: root, parent: null });
  }

  const visited = new Set<TSESTree.Node>();
  while (pending.length > 0) {
    const next = pending.pop();
    if (!next || visited.has(next.node)) {
      continue;
    }
    visited.add(next.node);
    visit(next.node, next.parent);

    for (const child of getChildNodes(next.node)) {
      pending.push({ node: child, parent: next.node });
    }
  }
}

function getChildNodes(node: TSESTree.Node): TSESTree.Node[] {
  const children: TSESTree.Node[] = [];
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const item of value) {
        if (isNode(item)) {
          children.push(item);
        }
      }
    } else if (isNode(value)) {
      children.push(value);
    }
  }
  return children;
}

function isNode(value: unknown): value is TSESTree.Node {
  return value !== null && typeof value === 'object' && 'type' in value;
}
