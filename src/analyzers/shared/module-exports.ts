import path from 'path';
import ts from 'typescript';
import { parse, type TSESTree } from '@typescript-eslint/typescript-estree';
import { createLexicalScope, unwrapExpression } from './lexical-scope.js';

const compilerOptions = {
  module: ts.ModuleKind.Preserve,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  allowJs: true
};

function exportName(node: TSESTree.Identifier | TSESTree.StringLiteral): string {
  return node.type === 'Identifier' ? node.name : node.value;
}

export function importedName(specifier: TSESTree.ImportClause): string {
  if (specifier.type === 'ImportDefaultSpecifier') return 'default';
  return specifier.type === 'ImportNamespaceSpecifier' ? '*' : exportName(specifier.imported);
}

interface LocalNamespace {
  file: string;
  program: TSESTree.Program;
}

export type ModuleExport = string | LocalNamespace;

// undefined means there is no value export; null means its origin is unresolved or different.
type Origin = ModuleExport | null | undefined;

export function createModuleExportResolver(
  filePath: string,
  program: TSESTree.Program,
  targetModule: string,
  targetExport: (name: string) => string | undefined = (name) => name
) {
  const entry = path.resolve(filePath);
  const namespaces = new Map<string, LocalNamespace | undefined>([
    [entry, { file: entry, program }]
  ]);
  const scopes = new WeakMap<TSESTree.Program, ReturnType<typeof createLexicalScope>>();
  const modules = ts.createModuleResolutionCache(
    path.dirname(entry),
    (name) => name,
    compilerOptions
  );

  function getNamespace(file: string) {
    if (!namespaces.has(file)) {
      try {
        const source = ts.sys.readFile(file);
        namespaces.set(
          file,
          source === undefined
            ? undefined
            : { file, program: parse(source, { filePath: file, jsx: !/\.[cm]?ts$/i.test(file) }) }
        );
      } catch {
        namespaces.set(file, undefined);
      }
    }
    return namespaces.get(file);
  }

  function getScope(ast: TSESTree.Program) {
    let scope = scopes.get(ast);
    if (!scope) {
      scope = createLexicalScope(ast);
      scopes.set(ast, scope);
    }
    return scope;
  }

  function resolve(from: string, source: string, name: string, active: Set<string>): Origin {
    if (source === targetModule) return targetExport(name);
    if (!/^\.\.?\//.test(source)) return null;
    const resolved = ts.resolveModuleName(source, from, compilerOptions, ts.sys, modules)
      .resolvedModule?.resolvedFileName;
    if (!resolved || /\.d\.[cm]?ts$/i.test(resolved)) return null;
    const namespace = getNamespace(path.resolve(resolved));
    return namespace ? resolveLocalExport(namespace, name, active) : null;
  }

  function resolveLocalExport(
    namespace: LocalNamespace,
    name: string,
    active: Set<string>
  ): Origin {
    if (name === '*') return namespace;
    const { file, program } = namespace;
    const key = JSON.stringify([file, name]);
    if (active.has(key)) return undefined;
    active.add(key);
    try {
      return findExport(file, program, name, active);
    } finally {
      active.delete(key);
    }
  }

  function findExport(
    file: string,
    ast: TSESTree.Program,
    name: string,
    active: Set<string>
  ): Origin {
    const follow = (source: string, imported: string) => resolve(file, source, imported, active);
    function followLocal(local: TSESTree.Node, aliases = new Set<TSESTree.Identifier>()): Origin {
      if (local.type !== 'Identifier') return null;
      const scope = getScope(ast);
      const binding = scope.resolve(local, local.name);
      if (!binding || aliases.has(binding)) return null;
      const specifier = scope.parentOf(binding);
      const constant = scope.constSource(binding);
      if (constant && constant.property === undefined) {
        const value = unwrapExpression(constant.initializer);
        if (value.type === 'Identifier') {
          aliases.add(binding);
          return followLocal(value, aliases);
        }
        if (
          value.type === 'MemberExpression' &&
          !value.computed &&
          value.object.type === 'Identifier' &&
          value.property.type === 'Identifier'
        ) {
          const object = scope.resolve(value.object, value.object.name);
          const namespace = object && scope.parentOf(object);
          const declaration = namespace && scope.parentOf(namespace);
          if (
            namespace?.type === 'ImportNamespaceSpecifier' &&
            declaration?.type === 'ImportDeclaration' &&
            declaration.importKind !== 'type'
          ) {
            return follow(declaration.source.value, value.property.name);
          }
        }
      }
      if (
        specifier?.type !== 'ImportSpecifier' &&
        specifier?.type !== 'ImportDefaultSpecifier' &&
        specifier?.type !== 'ImportNamespaceSpecifier'
      ) {
        return null;
      }
      const declaration = scope.parentOf(specifier);
      if (
        declaration?.type !== 'ImportDeclaration' ||
        declaration.importKind === 'type' ||
        (specifier.type === 'ImportSpecifier' && specifier.importKind === 'type')
      ) {
        return null;
      }
      return follow(declaration.source.value, importedName(specifier));
    }

    const stars: TSESTree.ExportAllDeclaration[] = [];
    let valueDeclaration: TSESTree.ExportNamedDeclaration | undefined;
    for (const statement of ast.body) {
      if (
        statement.type === 'ExpressionStatement' &&
        statement.expression.type === 'AssignmentExpression'
      ) {
        const { left, right, operator } = statement.expression;
        if (
          operator === '=' &&
          left.type === 'MemberExpression' &&
          !left.computed &&
          left.object.type === 'Identifier' &&
          left.object.name === 'module' &&
          left.property.type === 'Identifier' &&
          left.property.name === 'exports' &&
          right.type === 'CallExpression' &&
          right.callee.type === 'Identifier' &&
          right.callee.name === 'require' &&
          right.arguments[0]?.type === 'Literal' &&
          typeof right.arguments[0].value === 'string' &&
          !getScope(ast).resolve(left.object, 'module') &&
          !getScope(ast).resolve(right.callee, 'require')
        ) {
          return follow(right.arguments[0].value, name);
        }
      }
      if (statement.type === 'ExportNamedDeclaration' && statement.exportKind !== 'type') {
        if (statement.declaration) valueDeclaration = statement;
        for (const specifier of statement.specifiers) {
          if (specifier.exportKind !== 'type' && exportName(specifier.exported) === name) {
            return statement.source
              ? follow(statement.source.value, exportName(specifier.local))
              : followLocal(specifier.local);
          }
        }
      } else if (statement.type === 'ExportAllDeclaration' && statement.exportKind !== 'type') {
        if (!statement.exported) stars.push(statement);
        else if (exportName(statement.exported) === name)
          return follow(statement.source.value, '*');
      } else if (statement.type === 'ExportDefaultDeclaration' && name === 'default') {
        return followLocal(statement.declaration);
      }
    }

    if (name === 'default') return undefined;
    // An authored value export takes precedence over any star re-exports.
    if (valueDeclaration) {
      const scope = getScope(ast);
      let definition: TSESTree.Node | undefined = scope.resolve(valueDeclaration, name);
      while (definition) {
        if (definition.type === 'ExportNamedDeclaration') {
          const local = scope.resolve(valueDeclaration, name);
          return local ? followLocal(local) : null;
        }
        definition = scope.parentOf(definition);
      }
    }
    let origin: Origin;
    for (const star of stars) {
      const candidate = follow(star.source.value, name);
      if (candidate === undefined) continue;
      if (candidate === null || (origin !== undefined && origin !== candidate)) return null;
      origin = candidate;
    }
    return origin;
  }

  return {
    resolveImport: (source: string, name: string): ModuleExport | undefined =>
      resolve(entry, source, name, new Set()) ?? undefined,
    resolveMember: (
      namespace: ModuleExport | undefined,
      name: string
    ): ModuleExport | undefined => {
      if (namespace === '*') return targetExport(name);
      if (typeof namespace === 'object') {
        return resolveLocalExport(namespace, name, new Set()) ?? undefined;
      }
    }
  };
}
