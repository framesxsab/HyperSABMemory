import path from 'node:path';
import ts from 'typescript';
import type { ClaimSourceSnapshot } from './claimVerification.js';
import { queryIdentifiers, tokenizeSearchQuery, tokenizeSearchText } from './hybridSearch.js';

export function wantsImplementationEvidence(query: string): boolean {
  return /^(?:where|which|show|find|locate)\b/i.test(query.trim()) &&
    /\b(?:code|calls?|implement\w*|tests?|defined|evidence)\b/i.test(query);
}

type ImplementationEvidenceResult = {
  code: Array<{
    kind: 'code_observed';
    symbol: string;
    source: { path: string; sha256: string; freshness: 'current'; startLine: number; endLine: number; excerpt: string };
    facts: Array<{ kind: 'call_site' | 'throw_statement'; source: { path: string; sha256: string; freshness: 'current'; startLine: number; endLine: number; excerpt: string } }>;
  }>;
  tests: Array<{
    kind: 'test_defined';
    symbol: string;
    name: string;
    source: { path: string; sha256: string; freshness: 'current'; startLine: number; endLine: number; excerpt: string };
    imports: { path: string; sha256: string; freshness: 'current'; startLine: number; endLine: number; excerpt: string };
    target: { path: string; sha256: string; freshness: 'current'; startLine: number; endLine: number; excerpt: string };
    execution: 'unverified';
  }>;
  limitations: string[];
};

export interface ImplementationEvidenceDiagnostics {
  astParsed: number;
  tsProgramsCreated: number;
  cacheHit: boolean;
}

const MAX_AST_CACHE = 256;
const MAX_EVIDENCE_CACHE = 128;
const NODE_ASSERT_MODULES = new Set(['node:assert', 'node:assert/strict', 'assert', 'assert/strict']);
const NODE_ASSERT_VALUE_METHODS = new Set([
  'ok',
  'equal',
  'strictEqual',
  'deepEqual',
  'deepStrictEqual',
  'notEqual',
  'notStrictEqual',
  'notDeepEqual',
  'notDeepStrictEqual',
  'match',
  'doesNotMatch'
]);
const NODE_ASSERT_WRAPPER_METHODS = new Set(['throws', 'doesNotThrow', 'rejects', 'doesNotReject']);

function unwrapAssertedCall(expr: ts.Expression | undefined, unwrapCallback: boolean): ts.CallExpression | undefined {
  let current = expr;
  while (current && (ts.isParenthesizedExpression(current) || ts.isAwaitExpression(current))) {
    current = current.expression;
  }
  if (!current) return undefined;
  if (ts.isCallExpression(current)) return current;
  if (unwrapCallback && (ts.isArrowFunction(current) || ts.isFunctionExpression(current))) {
    if (!ts.isBlock(current.body)) return unwrapAssertedCall(current.body, false);
    if (current.body.statements.length === 1) {
      const statement = current.body.statements[0];
      if (ts.isExpressionStatement(statement)) return unwrapAssertedCall(statement.expression, false);
      if (ts.isReturnStatement(statement)) return unwrapAssertedCall(statement.expression, false);
    }
  }
  return undefined;
}
const unboundAstCache = new Map<string, ts.SourceFile>();
const evidenceResultCache = new Map<string, ImplementationEvidenceResult>();

function getUnboundAst(sourcePath: string, content: string, sha256: string, diagnostics?: ImplementationEvidenceDiagnostics): ts.SourceFile {
  const key = `${sourcePath}\0${sha256}`;
  const cached = unboundAstCache.get(key);
  if (cached) return cached;
  if (diagnostics) diagnostics.astParsed += 1;
  const ast = ts.createSourceFile(sourcePath, content, ts.ScriptTarget.Latest, true);
  if (unboundAstCache.size >= MAX_AST_CACHE) {
    const oldest = unboundAstCache.keys().next().value;
    if (oldest !== undefined) unboundAstCache.delete(oldest);
  }
  unboundAstCache.set(key, ast);
  return ast;
}

/**
 * Returns the 0-based line index of a top-level or namespaced declaration matching
 * `symbol` exactly in a JS/TS/JSX/TSX source file using the TypeScript AST.
 * Returns -1 when no declaration matches.
 */
export function findDeclarationLineIndex(sourcePath: string, content: string, sha256: string, symbol: string): number {
  if (!symbol || !/\.[cm]?[jt]sx?$/i.test(sourcePath)) return -1;
  const sourceFile = getUnboundAst(sourcePath, content, sha256);
  let foundLine = -1;
  const checkStatements = (statements: ts.NodeArray<ts.Statement>): void => {
    for (const node of statements) {
      if (foundLine >= 0) return;
      if (
        (ts.isFunctionDeclaration(node) ||
          ts.isClassDeclaration(node) ||
          ts.isInterfaceDeclaration(node) ||
          ts.isTypeAliasDeclaration(node) ||
          ts.isEnumDeclaration(node)) &&
        node.name &&
        node.name.text === symbol
      ) {
        foundLine = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line;
        return;
      }
      if (ts.isVariableStatement(node)) {
        for (const decl of node.declarationList.declarations) {
          if (ts.isIdentifier(decl.name) && decl.name.text === symbol) {
            foundLine = sourceFile.getLineAndCharacterOfPosition(decl.getStart(sourceFile)).line;
            return;
          }
        }
      }
      if (ts.isModuleDeclaration(node)) {
        if (ts.isIdentifier(node.name) && node.name.text === symbol) {
          foundLine = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line;
          return;
        }
        if (node.body && ts.isModuleBlock(node.body)) {
          checkStatements(node.body.statements);
        }
      }
    }
  };
  checkStatements(sourceFile.statements);
  return foundLine;
}

function cloneEvidence(result: ImplementationEvidenceResult): ImplementationEvidenceResult {
  return {
    code: result.code.map(item => ({
      ...item,
      source: { ...item.source },
      facts: item.facts.map(fact => ({ ...fact, source: { ...fact.source } }))
    })),
    tests: result.tests.map(item => ({
      ...item,
      source: { ...item.source },
      imports: { ...item.imports },
      target: { ...item.target }
    })),
    limitations: [...result.limitations]
  };
}

export function collectImplementationEvidence(
  query: string,
  sources: Iterable<ClaimSourceSnapshot>,
  diagnostics?: ImplementationEvidenceDiagnostics
): ImplementationEvidenceResult {
  if (diagnostics) {
    diagnostics.astParsed = 0;
    diagnostics.tsProgramsCreated = 0;
    diagnostics.cacheHit = false;
  }
  const terms = new Set(tokenizeSearchQuery(query));
  const identifiers = new Set(queryIdentifiers(query));
  const eligible: ClaimSourceSnapshot[] = [];
  for (const source of sources) {
    if (!source.currentSha256 || !source.content || !/\.[cm]?[jt]sx?$/i.test(source.path) ||
        Buffer.byteLength(source.content) > 256 * 1024 || eligible.length >= 20) continue;
    eligible.push(source);
  }
  const cacheKey = `${query.trim()}\0${eligible.map(source => `${source.path}:${source.currentSha256}`).join('\0')}`;
  const cached = evidenceResultCache.get(cacheKey);
  if (cached) {
    if (diagnostics) diagnostics.cacheHit = true;
    evidenceResultCache.delete(cacheKey);
    evidenceResultCache.set(cacheKey, cached);
    return cloneEvidence(cached);
  }
  const isTest = (file: string) => /(?:^|\/)(?:tests?|__tests__)\//.test(file) || /\.(?:test|spec)\./.test(file);
  const identifierList = [...identifiers];
  const files = new Map<string, { source: ClaimSourceSnapshot; ast: ts.SourceFile }>();
  for (const source of eligible) {
    const content = source.content!;
    if (isTest(source.path) || /\.d\.[cm]?[jt]sx?$/i.test(source.path)) continue;
    if (!content.includes('\\u')) {
      if (identifierList.length && !identifierList.some(id => content.includes(id))) continue;
      if (!/\b(?:function|class)\b/.test(content)) continue;
    }
    files.set(source.path, { source, ast: getUnboundAst(source.path, content, source.currentSha256!, diagnostics) });
  }
  function span(node: ts.Node, sourceOverride?: ClaimSourceSnapshot) {
    const ast = node.getSourceFile();
    const source = sourceOverride ?? files.get(ast.fileName)!.source;
    return {
      path: source.path, sha256: source.currentSha256!, freshness: 'current' as const,
      startLine: ast.getLineAndCharacterOfPosition(node.getStart()).line + 1,
      endLine: ast.getLineAndCharacterOfPosition(node.end - 1).line + 1,
      excerpt: node.getText().slice(0, 320)
    };
  }
  type Location = { node: ts.FunctionDeclaration | ts.MethodDeclaration; name: string; owner?: string };
  const locations = [...files.values()].filter(({ ast }) => !isTest(ast.fileName)).flatMap(({ ast }) =>
    ast.statements.flatMap<Location>(statement => {
      if (ts.isFunctionDeclaration(statement) && statement.body && statement.name) {
        return [{ node: statement, name: statement.name.text }];
      }
      if (!ts.isClassDeclaration(statement) || !statement.name) return [];
      const owner = statement.name.text;
      return statement.members.flatMap(node => ts.isMethodDeclaration(node) && node.body && ts.isIdentifier(node.name)
        ? [{ node, name: node.name.text, owner }] : []);
    })).map(location => ({
      ...location,
      score: identifiers.has(location.name) ? 100 : tokenizeSearchText(location.name).filter(term => terms.has(term)).length
    })).filter(location => location.score > 0 && (!identifiers.size || location.score === 100))
    .sort((a, b) => b.score - a.score).slice(0, 3);

  const code = locations.map(({ node, name, owner }) => {
    const facts: Array<{ kind: 'call_site' | 'throw_statement'; source: ReturnType<typeof span> }> = [];
    function visit(child: ts.Node) {
      if (ts.isCallExpression(child) && (ts.isIdentifier(child.expression) ||
          (ts.isPropertyAccessExpression(child.expression) && child.expression.expression.kind === ts.SyntaxKind.ThisKeyword))) {
        if (facts.filter(fact => fact.kind === 'call_site').length < 5) facts.push({ kind: 'call_site', source: span(child) });
      }
      if (ts.isThrowStatement(child) && facts.filter(fact => fact.kind === 'throw_statement').length < 5) {
        facts.push({ kind: 'throw_statement', source: span(child) });
      }
      ts.forEachChild(child, visit);
    }
    visit(node.body!);
    return { kind: 'code_observed' as const, symbol: owner ? owner + '.' + name : name, source: span(node), facts };
  });

  const tests: ImplementationEvidenceResult['tests'] = [];
  const wantsTests = /\b(?:tests?|evidence)\b/i.test(query);
  if (wantsTests && locations.length) {
    const byStem = new Map<string, string[]>();
    for (const source of eligible) {
      const stem = source.path.replace(/\.[cm]?[jt]sx?$/, '');
      byStem.set(stem, [...(byStem.get(stem) ?? []), source.path]);
    }
    const targetSymbols = [...new Set(locations.map(location => location.owner ?? location.name))];
    const candidateTests: Array<{
      fileName: string;
      source: ClaimSourceSnapshot;
      programAst: ts.SourceFile;
      targetImports: Map<ts.ImportSpecifier, string>;
      importedNames: Map<string, number>;
    }> = [];
    for (const source of eligible) {
      if (!isTest(source.path)) continue;
      const content = source.content!;
      if (!content.includes('import')) continue;
      if (!content.includes('\\u') && !targetSymbols.some(symbol => content.includes(symbol))) continue;
      const astKey = `${source.path}\0${source.currentSha256!}`;
      const cachedAst = unboundAstCache.get(astKey);
      let programAst: ts.SourceFile;
      if (cachedAst) {
        let hasMatchingImport = false;
        for (const statement of cachedAst.statements) {
          if (!ts.isImportDeclaration(statement)) continue;
          const bindings = statement.importClause?.namedBindings;
          if (!bindings || !ts.isNamedImports(bindings)) continue;
          if (!ts.isStringLiteral(statement.moduleSpecifier) || !statement.moduleSpecifier.text.startsWith('.')) continue;
          const stem = path.posix.normalize(path.posix.join(path.posix.dirname(cachedAst.fileName), statement.moduleSpecifier.text)).replace(/\.[cm]?[jt]sx?$/, '');
          const matches = byStem.get(stem);
          if (matches?.length !== 1) continue;
          for (const binding of bindings.elements) {
            if (ts.isTypeOnlyImportDeclaration(binding)) continue;
            if (locations.some(location => location.node.getSourceFile().fileName === matches[0] &&
                (location.owner ?? location.name) === (binding.propertyName ?? binding.name).text)) {
              hasMatchingImport = true;
              break;
            }
          }
          if (hasMatchingImport) break;
        }
        if (!hasMatchingImport) continue;
        if (diagnostics) diagnostics.astParsed += 1;
        programAst = ts.createSourceFile(source.path, content, ts.ScriptTarget.Latest, true);
      } else {
        if (diagnostics) diagnostics.astParsed += 1;
        programAst = ts.createSourceFile(source.path, content, ts.ScriptTarget.Latest, true);
      }
      const targetImports = new Map<ts.ImportSpecifier, string>();
      const importedNames = new Map<string, number>();
      const countImport = (name: ts.Identifier) => {
        importedNames.set(name.text, (importedNames.get(name.text) ?? 0) + 1);
      };
      for (const statement of programAst.statements) {
        if (ts.isImportEqualsDeclaration(statement)) countImport(statement.name);
        if (!ts.isImportDeclaration(statement)) continue;
        const clause = statement.importClause;
        const bindings = clause?.namedBindings;
        if (clause?.name) countImport(clause.name);
        if (bindings && ts.isNamespaceImport(bindings)) countImport(bindings.name);
        if (!bindings || !ts.isNamedImports(bindings)) continue;
        for (const binding of bindings.elements) countImport(binding.name);
        if (!ts.isStringLiteral(statement.moduleSpecifier) || !statement.moduleSpecifier.text.startsWith('.')) continue;
        const stem = path.posix.normalize(path.posix.join(path.posix.dirname(programAst.fileName), statement.moduleSpecifier.text)).replace(/\.[cm]?[jt]sx?$/, '');
        const matches = byStem.get(stem);
        if (matches?.length !== 1) continue;
        for (const binding of bindings.elements) {
          if (ts.isTypeOnlyImportDeclaration(binding)) continue;
          if (locations.some(location => location.node.getSourceFile().fileName === matches[0] &&
              (location.owner ?? location.name) === (binding.propertyName ?? binding.name).text)) {
            targetImports.set(binding, matches[0]);
          }
        }
      }
      if (targetImports.size) {
        candidateTests.push({ fileName: programAst.fileName, source, programAst, targetImports, importedNames });
      } else if (!cachedAst) {
        if (unboundAstCache.size >= MAX_AST_CACHE) {
          const oldest = unboundAstCache.keys().next().value;
          if (oldest !== undefined) unboundAstCache.delete(oldest);
        }
        unboundAstCache.set(astKey, programAst);
      }
    }

    if (candidateTests.length) {
      // Bind names locally across candidate test modules in one program so shadowed imports never link.
      const options = { noLib: true, noResolve: true, allowJs: true };
      const host = ts.createCompilerHost(options);
      const astByFile = new Map(candidateTests.map(item => [item.fileName, item.programAst]));
      host.getSourceFile = file => astByFile.get(file);
      if (diagnostics) diagnostics.tsProgramsCreated += 1;
      const checker = ts.createProgram(candidateTests.map(item => item.fileName), options, host).getTypeChecker();

      for (const { source, programAst, targetImports, importedNames } of candidateTests) {
        if (tests.length >= 4) break;
        type ResolvedImport =
          | { kind: 'named'; specifier: ts.ImportSpecifier; module: ts.Expression; importedName: string }
          | { kind: 'default'; module: ts.Expression; importedName: 'default' }
          | { kind: 'namespace'; module: ts.Expression; importedName: '*' };
        const resolveImportBinding = (name: ts.Identifier): ResolvedImport | undefined => {
          // The checker can recover a symbol for source with duplicate imports.
          if (importedNames.get(name.text) !== 1) return;
          const declarations = checker.getSymbolAtLocation(name)?.declarations;
          const binding = declarations?.[0];
          if (declarations?.length !== 1 || !binding) return;
          if (ts.isImportSpecifier(binding)) {
            if (ts.isTypeOnlyImportDeclaration(binding)) return;
            return {
              kind: 'named',
              specifier: binding,
              module: binding.parent.parent.parent.moduleSpecifier,
              importedName: (binding.propertyName ?? binding.name).text
            };
          }
          if (ts.isImportClause(binding)) {
            if (binding.isTypeOnly || binding.phaseModifier === ts.SyntaxKind.TypeKeyword) return;
            return { kind: 'default', module: binding.parent.moduleSpecifier, importedName: 'default' };
          }
          if (ts.isNamespaceImport(binding)) {
            if (binding.parent.isTypeOnly || binding.parent.phaseModifier === ts.SyntaxKind.TypeKeyword) return;
            return { kind: 'namespace', module: binding.parent.parent.moduleSpecifier, importedName: '*' };
          }
          return;
        };
        const imported = (name: ts.Identifier) => {
          const resolved = resolveImportBinding(name);
          return resolved?.kind === 'named' ? resolved.specifier : undefined;
        };
        const moduleOf = (binding: ts.ImportSpecifier) => binding.parent.parent.parent.moduleSpecifier;
        const extractAssertedCall = (child: ts.CallExpression): ts.CallExpression | undefined => {
          if (ts.isPropertyAccessExpression(child.expression)) {
            const receiver = child.expression.expression;
            if (ts.isCallExpression(receiver) && ts.isIdentifier(receiver.expression)) {
              const expectBinding = imported(receiver.expression);
              const expectModule = expectBinding && moduleOf(expectBinding);
              if (
                expectModule &&
                ts.isStringLiteral(expectModule) &&
                expectModule.text === 'vitest' &&
                (expectBinding!.propertyName ?? expectBinding!.name).text === 'expect' &&
                /^to(?:Be|Equal|Match|Throw|Have|Contain)/.test(child.expression.name.text)
              ) {
                return unwrapAssertedCall(receiver.arguments[0], true);
              }
            }
            if (ts.isIdentifier(receiver)) {
              const assertBinding = resolveImportBinding(receiver);
              const method = child.expression.name.text;
              if (
                assertBinding &&
                (assertBinding.kind === 'default' || assertBinding.kind === 'namespace') &&
                ts.isStringLiteral(assertBinding.module) &&
                NODE_ASSERT_MODULES.has(assertBinding.module.text)
              ) {
                const isWrapper = NODE_ASSERT_WRAPPER_METHODS.has(method);
                if (isWrapper || NODE_ASSERT_VALUE_METHODS.has(method)) {
                  return unwrapAssertedCall(child.arguments[0], isWrapper);
                }
              }
            }
          }
          if (ts.isIdentifier(child.expression)) {
            const assertBinding = resolveImportBinding(child.expression);
            if (assertBinding && ts.isStringLiteral(assertBinding.module) && NODE_ASSERT_MODULES.has(assertBinding.module.text)) {
              if (assertBinding.kind === 'default') return unwrapAssertedCall(child.arguments[0], false);
              if (assertBinding.kind === 'named') {
                const isWrapper = NODE_ASSERT_WRAPPER_METHODS.has(assertBinding.importedName);
                if (isWrapper || NODE_ASSERT_VALUE_METHODS.has(assertBinding.importedName)) {
                  return unwrapAssertedCall(child.arguments[0], isWrapper);
                }
              }
            }
          }
          return undefined;
        };
        const resolveTestCall = (
          node: ts.CallExpression
        ): { testName: string; callback: ts.ArrowFunction | ts.FunctionExpression } | undefined => {
          const nameArg = node.arguments[0];
          const callback = node.arguments[1];
          if (!nameArg || !callback) return undefined;
          if (!ts.isStringLiteral(nameArg) && !ts.isNoSubstitutionTemplateLiteral(nameArg)) return undefined;
          if (!ts.isArrowFunction(callback) && !ts.isFunctionExpression(callback)) return undefined;

          const expr = node.expression;
          if (ts.isIdentifier(expr)) {
            const binding = imported(expr);
            const mod = binding && moduleOf(binding);
            if (
              mod && ts.isStringLiteral(mod) &&
              ['vitest', 'node:test'].includes(mod.text) &&
              ['it', 'test'].includes((binding!.propertyName ?? binding!.name).text)
            ) {
              return { testName: nameArg.text, callback };
            }
            return undefined;
          }

          let helperAccess: ts.PropertyAccessExpression | undefined;
          if (ts.isCallExpression(expr) && expr.arguments.length >= 1 && ts.isPropertyAccessExpression(expr.expression)) {
            helperAccess = expr.expression;
          } else if (ts.isTaggedTemplateExpression(expr) && ts.isPropertyAccessExpression(expr.tag)) {
            helperAccess = expr.tag;
          }
          if (!helperAccess || helperAccess.name.text !== 'each' || !ts.isIdentifier(helperAccess.expression)) {
            return undefined;
          }
          const binding = imported(helperAccess.expression);
          const mod = binding && moduleOf(binding);
          if (
            mod && ts.isStringLiteral(mod) &&
            mod.text === 'vitest' &&
            ['it', 'test'].includes((binding!.propertyName ?? binding!.name).text)
          ) {
            return { testName: nameArg.text, callback };
          }
          return undefined;
        };
        function visit(node: ts.Node) {
          if (tests.length >= 4) return;
          const testCall = ts.isCallExpression(node) ? resolveTestCall(node) : undefined;
          if (testCall) {
            const { testName, callback } = testCall;
            function assertion(child: ts.Node) {
              if (tests.length >= 4) return;
              const target = ts.isCallExpression(child) ? extractAssertedCall(child) : undefined;
              if (target) {
                const callee = target.expression;
                for (const [index, location] of locations.entries()) {
                  const declaration = ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)
                    ? checker.getSymbolAtLocation(callee.expression)?.valueDeclaration : undefined;
                  const constructor = declaration && ts.isVariableDeclaration(declaration) &&
                    (declaration.parent.flags & ts.NodeFlags.Const) && declaration.initializer && ts.isNewExpression(declaration.initializer)
                    ? declaration.initializer.expression : undefined;
                  const local = location.owner
                    ? ts.isPropertyAccessExpression(callee) && callee.name.text === location.name && constructor
                    : callee;
                  if (!local || !ts.isIdentifier(local)) continue;
                  const targetImport = imported(local);
                  const targetPath = location.node.getSourceFile().fileName;
                  if (!targetImport || targetImports.get(targetImport) !== targetPath ||
                      (targetImport.propertyName ?? targetImport.name).text !== (location.owner ?? location.name)) continue;
                  const exported = ts.isMethodDeclaration(location.node) ? location.node.parent : location.node;
                  if (ts.getModifiers(location.node)?.some(modifier => modifier.kind === ts.SyntaxKind.StaticKeyword)) continue;
                  if (!ts.canHaveModifiers(exported) || !ts.getModifiers(exported)?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword) ||
                      ts.getModifiers(exported)?.some(modifier => modifier.kind === ts.SyntaxKind.DefaultKeyword)) continue;
                  tests.push({ kind: 'test_defined', symbol: code[index].symbol, name: testName.slice(0, 160), source: span(child, source), imports: span(targetImport.parent.parent.parent, source), target: code[index].source, execution: 'unverified' });
                  break;
                }
              }
              ts.forEachChild(child, assertion);
            }
            assertion(callback.body);
            return;
          }
          ts.forEachChild(node, visit);
        }
        visit(programAst);
      }
    }
  }
  const result: ImplementationEvidenceResult = { code, tests, limitations: [
    'Locations and statements are observed in source. Call sites do not establish which branches run or what callees do.',
    'Test links identify an assertion containing a call through a local import. Test execution and behavioral correctness are unverified.'
  ] };
  if (evidenceResultCache.size >= MAX_EVIDENCE_CACHE) {
    const oldest = evidenceResultCache.keys().next().value;
    if (oldest !== undefined) evidenceResultCache.delete(oldest);
  }
  evidenceResultCache.set(cacheKey, result);
  return cloneEvidence(result);
}

// --- Phase 1: Opt-in Surgical Edit Slice static AST resolution (ESM + static CJS) ---

export const SURGICAL_SLICE_LIMITS = {
  maxCandidatePaths: 64,
  maxParsedFiles: 20,
  maxFileBytes: 256 * 1024,
  maxTotalBytes: 1024 * 1024,
  maxImportDepth: 2,
  deadlineMs: 150
} as const;

export const SURGICAL_RESOLVER_VERSION = 'hsm-ast-slice-v1';

export type SurgicalEdgeKind =
  | 'import'
  | 'reexport'
  | 'call'
  | 'return_field_access'
  | 'test_entry'
  | 'assertion';

export interface SurgicalEdge {
  kind: SurgicalEdgeKind;
  symbol: string;
  fromSymbol?: string;
  fromPath: string;
  fromSha256: string;
  fromStartLine: number;
  fromEndLine: number;
  toPath: string;
  toSha256: string;
  toStartLine: number;
  toEndLine: number;
  snippet: string;
  resolverVersion: string;
  execution?: 'unverified';
}

export interface SurgicalUnresolved {
  path: string;
  line: number;
  specifier: string;
  reason: 'dynamic_require' | 'ambiguous_extension' | 'computed_export' | 'shadowed_or_reassigned' | 'missing_target' | 'budget_exceeded';
}

export interface SurgicalSymbolExport {
  name: string;
  startLine: number;
  endLine: number;
  snippet: string;
  reexportFrom?: { specifier: string; symbol: string; line: number };
}

export interface SurgicalModuleImport {
  localName: string;
  importedName: string;
  specifier: string;
  line: number;
  endLine: number;
  kind: 'esm_named' | 'esm_reexport' | 'cjs_destructured' | 'cjs_prop' | 'cjs_inline';
}

export interface ParsedModuleSummary {
  path: string;
  sha256: string;
  ast: ts.SourceFile;
  exports: SurgicalSymbolExport[];
  imports: SurgicalModuleImport[];
  calls: Array<{ callee: string; property?: string; line: number; endLine: number; snippet: string }>;
  returnFields: Array<{ object: string; field: string; line: number; snippet: string }>;
  assertions: Array<{ name: string; callees: string[]; directCallees: string[]; line: number; endLine: number; snippet: string }>;
  unresolved: SurgicalUnresolved[];
}

function lineRange(ast: ts.SourceFile, node: ts.Node): { startLine: number; endLine: number } {
  const start = node.getStart(ast);
  const end = Math.max(start, node.end - 1);
  return {
    startLine: ast.getLineAndCharacterOfPosition(start).line + 1,
    endLine: ast.getLineAndCharacterOfPosition(end).line + 1
  };
}

function safeSnippet(ast: ts.SourceFile, node: ts.Node, maxLen = 140): string {
  const raw = node.getText(ast).replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return raw.length > maxLen ? `${raw.slice(0, maxLen - 3)}...` : raw;
}

function isRelativeSpecifier(spec: string): boolean {
  return spec.startsWith('./') || spec.startsWith('../') || spec === '.' || spec === '..';
}

function unwrapExpr(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current)) {
    current = current.expression;
  }
  return current;
}

function isStaticRequireCall(node: ts.Node): string | 'dynamic' | null {
  if (!ts.isCallExpression(node)) return null;
  if (!ts.isIdentifier(node.expression) || node.expression.text !== 'require') return null;
  if (node.arguments.length !== 1) return 'dynamic';
  const arg = unwrapExpr(node.arguments[0]);
  if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) {
    return arg.text;
  }
  return 'dynamic';
}

export function resolveRelativeModulePath(
  fromFile: string,
  specifier: string,
  availablePaths: ReadonlySet<string>
): { resolved: string } | { unresolved: 'ambiguous_extension' | 'missing_target' } {
  if (!isRelativeSpecifier(specifier)) return { unresolved: 'missing_target' };
  const fromDir = path.posix.dirname(fromFile);
  const base = path.posix.normalize(path.posix.join(fromDir, specifier)).replace(/^\.\//, '');

  const exactCandidates: string[] = [];
  if (/\.[cm]?[jt]sx?$/i.test(base) && availablePaths.has(base)) {
    return { resolved: base };
  }
  const exts = ['.js', '.cjs', '.mjs', '.ts', '.tsx', '.jsx'];
  for (const ext of exts) {
    const candidate = base + ext;
    if (availablePaths.has(candidate)) exactCandidates.push(candidate);
  }
  if (exactCandidates.length > 1) return { unresolved: 'ambiguous_extension' };
  if (exactCandidates.length === 1) return { resolved: exactCandidates[0] };

  const indexCandidates: string[] = [];
  for (const ext of exts) {
    const candidate = path.posix.join(base, `index${ext}`);
    if (availablePaths.has(candidate)) indexCandidates.push(candidate);
  }
  if (indexCandidates.length > 1) return { unresolved: 'ambiguous_extension' };
  if (indexCandidates.length === 1) return { resolved: indexCandidates[0] };

  return { unresolved: 'missing_target' };
}

/**
 * Reuses the cached TypeScript parser to extract static ESM + CommonJS exports,
 * imports, calls, return-field accesses, and test assertion spans without creating
 * a new parser or executing any workspace code.
 */
export function parseModuleForSurgicalSlice(
  sourcePath: string,
  content: string,
  sha256: string,
  diagnostics?: ImplementationEvidenceDiagnostics
): ParsedModuleSummary {
  const ast = getUnboundAst(sourcePath, content, sha256, diagnostics);
  const exports: SurgicalSymbolExport[] = [];
  const imports: SurgicalModuleImport[] = [];
  const calls: ParsedModuleSummary['calls'] = [];
  const returnFields: ParsedModuleSummary['returnFields'] = [];
  const assertions: ParsedModuleSummary['assertions'] = [];
  const unresolved: SurgicalUnresolved[] = [];
  const localBindingCounts = new Map<string, number>();

  const trackLocal = (name: string) => {
    localBindingCounts.set(name, (localBindingCounts.get(name) ?? 0) + 1);
  };

  for (const stmt of ast.statements) {
    // ESM named imports
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const spec = stmt.moduleSpecifier.text;
      const clause = stmt.importClause;
      const range = lineRange(ast, stmt);
      if (clause && !clause.isTypeOnly && clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        for (const el of clause.namedBindings.elements) {
          if (el.isTypeOnly) continue;
          const importedName = (el.propertyName ?? el.name).text;
          const localName = el.name.text;
          trackLocal(localName);
          imports.push({ localName, importedName, specifier: spec, line: range.startLine, endLine: range.endLine, kind: 'esm_named' });
        }
      }
      continue;
    }

    // ESM re-export: export { a, b as c } from './x'
    if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const spec = stmt.moduleSpecifier.text;
      const range = lineRange(ast, stmt);
      if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) {
          if (el.isTypeOnly) continue;
          const importedName = (el.propertyName ?? el.name).text;
          const exportedName = el.name.text;
          imports.push({ localName: exportedName, importedName, specifier: spec, line: range.startLine, endLine: range.endLine, kind: 'esm_reexport' });
          exports.push({ name: exportedName, startLine: range.startLine, endLine: range.endLine, snippet: safeSnippet(ast, stmt), reexportFrom: { specifier: spec, symbol: importedName, line: range.startLine } });
        }
      }
      continue;
    }

    // ESM exported function / class / const
    if (ts.isFunctionDeclaration(stmt) && stmt.name && ts.getModifiers(stmt)?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) {
      const range = lineRange(ast, stmt);
      exports.push({ name: stmt.name.text, startLine: range.startLine, endLine: range.endLine, snippet: safeSnippet(ast, stmt) });
    } else if (ts.isClassDeclaration(stmt) && stmt.name && ts.getModifiers(stmt)?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) {
      const range = lineRange(ast, stmt);
      exports.push({ name: stmt.name.text, startLine: range.startLine, endLine: range.endLine, snippet: safeSnippet(ast, stmt) });
    } else if (ts.isVariableStatement(stmt)) {
      const isExported = Boolean(ts.getModifiers(stmt)?.some(m => m.kind === ts.SyntaxKind.ExportKeyword));
      for (const decl of stmt.declarationList.declarations) {
        if (isExported && ts.isIdentifier(decl.name)) {
          const range = lineRange(ast, stmt);
          exports.push({ name: decl.name.text, startLine: range.startLine, endLine: range.endLine, snippet: safeSnippet(ast, decl) });
        }
        if (!decl.initializer) continue;
        const init = unwrapExpr(decl.initializer);
        const range = lineRange(ast, decl);
        // CJS destructured require: const { a, b: c } = require('./x')
        const reqDirect = isStaticRequireCall(init);
        if (reqDirect === 'dynamic') {
          unresolved.push({ path: sourcePath, line: range.startLine, specifier: '<dynamic>', reason: 'dynamic_require' });
        } else if (typeof reqDirect === 'string') {
          if (ts.isObjectBindingPattern(decl.name)) {
            for (const el of decl.name.elements) {
              if (el.dotDotDotToken || !ts.isIdentifier(el.name)) continue;
              const importedName = el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : el.name.text;
              const localName = el.name.text;
              trackLocal(localName);
              imports.push({ localName, importedName, specifier: reqDirect, line: range.startLine, endLine: range.endLine, kind: 'cjs_destructured' });
            }
          } else if (ts.isIdentifier(decl.name)) {
            trackLocal(decl.name.text);
          }
        } else if (ts.isPropertyAccessExpression(init) && ts.isIdentifier(init.name)) {
          const reqObj = isStaticRequireCall(unwrapExpr(init.expression));
          if (reqObj === 'dynamic') {
            unresolved.push({ path: sourcePath, line: range.startLine, specifier: '<dynamic>', reason: 'dynamic_require' });
          } else if (typeof reqObj === 'string' && ts.isIdentifier(decl.name)) {
            trackLocal(decl.name.text);
            imports.push({ localName: decl.name.text, importedName: init.name.text, specifier: reqObj, line: range.startLine, endLine: range.endLine, kind: 'cjs_prop' });
          }
        }
      }
    }

    // CJS exports.foo = ... / module.exports.foo = ... / module.exports = { ... }
    if (ts.isExpressionStatement(stmt) && ts.isBinaryExpression(stmt.expression) && stmt.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const lhs = stmt.expression.left;
      const rhs = unwrapExpr(stmt.expression.right);
      const range = lineRange(ast, stmt);
      if (ts.isElementAccessExpression(lhs) && (
        (ts.isIdentifier(lhs.expression) && lhs.expression.text === 'exports') ||
        (ts.isPropertyAccessExpression(lhs.expression) && ts.isIdentifier(lhs.expression.expression) && lhs.expression.expression.text === 'module' && lhs.expression.name.text === 'exports')
      )) {
        unresolved.push({ path: sourcePath, line: range.startLine, specifier: safeSnippet(ast, lhs, 60), reason: 'computed_export' });
        continue;
      }
      if (ts.isPropertyAccessExpression(lhs)) {
        const isExportsProp = ts.isIdentifier(lhs.expression) && lhs.expression.text === 'exports';
        const isModuleExportsProp = ts.isPropertyAccessExpression(lhs.expression) &&
          ts.isIdentifier(lhs.expression.expression) && lhs.expression.expression.text === 'module' &&
          lhs.expression.name.text === 'exports';
        if (isExportsProp || isModuleExportsProp) {
          const exportName = lhs.name.text;
          let reexportFrom: SurgicalSymbolExport['reexportFrom'];
          if (ts.isPropertyAccessExpression(rhs) && ts.isIdentifier(rhs.name)) {
            const reqSpec = isStaticRequireCall(unwrapExpr(rhs.expression));
            if (typeof reqSpec === 'string') {
              reexportFrom = { specifier: reqSpec, symbol: rhs.name.text, line: range.startLine };
              imports.push({ localName: exportName, importedName: rhs.name.text, specifier: reqSpec, line: range.startLine, endLine: range.endLine, kind: 'cjs_prop' });
            } else if (reqSpec === 'dynamic') {
              unresolved.push({ path: sourcePath, line: range.startLine, specifier: '<dynamic>', reason: 'dynamic_require' });
            }
          }
          exports.push({ name: exportName, startLine: range.startLine, endLine: range.endLine, snippet: safeSnippet(ast, stmt), ...(reexportFrom ? { reexportFrom } : {}) });
        } else if (ts.isIdentifier(lhs.expression) && lhs.expression.text === 'module' && lhs.name.text === 'exports' && ts.isObjectLiteralExpression(rhs)) {
          for (const prop of rhs.properties) {
            if (ts.isShorthandPropertyAssignment(prop)) {
              exports.push({ name: prop.name.text, startLine: range.startLine, endLine: range.endLine, snippet: safeSnippet(ast, prop) });
            } else if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name)) {
              exports.push({ name: prop.name.text, startLine: range.startLine, endLine: range.endLine, snippet: safeSnippet(ast, prop) });
            } else if (ts.isPropertyAssignment(prop) && ts.isComputedPropertyName(prop.name)) {
              unresolved.push({ path: sourcePath, line: range.startLine, specifier: safeSnippet(ast, prop.name, 40), reason: 'computed_export' });
            }
          }
        }
      }
    }
  }

  // Track top-level duplicate bindings and lexical scope shadowing (parameters & inner locals).
  const shadowedLocals = new Set<string>();
  for (const [name, count] of localBindingCounts) {
    if (count > 1) shadowedLocals.add(name);
  }
  const importLocalNames = new Set(imports.map(i => i.localName));

  const collectBindingNames = (name: ts.BindingName, out: Set<string>) => {
    if (ts.isIdentifier(name)) {
      out.add(name.text);
    } else if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
      for (const el of name.elements) {
        if (ts.isBindingElement(el)) collectBindingNames(el.name, out);
      }
    }
  };

  const collectScopeDeclarations = (node: ts.Node): Set<string> => {
    const locals = new Set<string>();
    if (ts.isFunctionLike(node)) {
      for (const param of node.parameters) {
        collectBindingNames(param.name, locals);
      }
      if ((ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)) && node.name) {
        locals.add(node.name.text);
      }
    }
    const body = ts.isFunctionLike(node) && 'body' in node ? (node as ts.FunctionLikeDeclarationBase).body : node;
    if (body && ts.isBlock(body)) {
      for (const st of body.statements) {
        if (ts.isVariableStatement(st)) {
          for (const decl of st.declarationList.declarations) {
            collectBindingNames(decl.name, locals);
          }
        } else if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) && st.name) {
          locals.add(st.name.text);
        }
      }
    }
    if (ts.isCatchClause(node) && node.variableDeclaration) {
      collectBindingNames(node.variableDeclaration.name, locals);
    }
    return locals;
  };

  const collectExprCallees = (node: ts.Node, shadowed: ReadonlySet<string>, out: Set<string>) => {
    if (ts.isCallExpression(node)) {
      if (ts.isIdentifier(node.expression) && !shadowed.has(node.expression.text)) {
        out.add(node.expression.text);
      } else if (ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression)) {
        if (!shadowed.has(node.expression.expression.text)) {
          out.add(`${node.expression.expression.text}.${node.expression.name.text}`);
        }
      }
    } else if (ts.isIdentifier(node) && importLocalNames.has(node.text) && !shadowed.has(node.text)) {
      // Only direct identifiers passed inside an assertion arg can reference an imported value.
    }
    ts.forEachChild(node, child => collectExprCallees(child, shadowed, out));
  };

  const isShadowed = (name: string, scopeStack: ReadonlySet<string>[]) => {
    if (shadowedLocals.has(name)) return true;
    for (let i = scopeStack.length - 1; i >= 0; i -= 1) {
      if (scopeStack[i].has(name)) return true;
    }
    return false;
  };

  const mergeScope = (scopeStack: ReadonlySet<string>[]): Set<string> => {
    const merged = new Set<string>(shadowedLocals);
    for (const s of scopeStack) {
      for (const n of s) merged.add(n);
    }
    return merged;
  };

  const visit = (node: ts.Node, inTestName: string | undefined, scopeStack: ReadonlySet<string>[]) => {
    const createsScope = ts.isFunctionLike(node) || ts.isBlock(node) || ts.isCatchClause(node);
    const nextStack = createsScope ? [...scopeStack, collectScopeDeclarations(node)] : scopeStack;

    // Detect node:test / vitest test('name', () => { ... })
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      (node.expression.text === 'test' || node.expression.text === 'it') &&
      node.arguments.length >= 2 &&
      (ts.isStringLiteral(node.arguments[0]) || ts.isNoSubstitutionTemplateLiteral(node.arguments[0])) &&
      (ts.isArrowFunction(node.arguments[1]) || ts.isFunctionExpression(node.arguments[1]))
    ) {
      const testName = node.arguments[0].text.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 100);
      const testFn = node.arguments[1];
      const testLocals = collectScopeDeclarations(testFn);
      const fnScope = [...nextStack, testLocals];
      // Track local variables assigned directly from calling an imported callee (const out = f(...)).
      const varSourceCallees = new Map<string, string[]>();
      const recordVarSources = (child: ts.Node, stack: ReadonlySet<string>[]) => {
        if (ts.isVariableDeclaration(child) && ts.isIdentifier(child.name) && child.initializer) {
          const initCallees = new Set<string>();
          collectExprCallees(child.initializer, mergeScope(stack), initCallees);
          if (initCallees.size > 0) {
            varSourceCallees.set(child.name.text, [...initCallees]);
          }
        }
        const cs = ts.isFunctionLike(child) || ts.isBlock(child) ? [...stack, collectScopeDeclarations(child)] : stack;
        ts.forEachChild(child, gc => recordVarSources(gc, cs));
      };
      recordVarSources(testFn, fnScope);

      const walkAssertions = (child: ts.Node, stack: ReadonlySet<string>[]) => {
        const cs = ts.isFunctionLike(child) || ts.isBlock(child) ? [...stack, collectScopeDeclarations(child)] : stack;
        if (
          ts.isCallExpression(child) &&
          ts.isPropertyAccessExpression(child.expression) &&
          ts.isIdentifier(child.expression.expression) &&
          (child.expression.expression.text === 'assert' || child.expression.expression.text === 'expect')
        ) {
          const merged = mergeScope(cs);
          const direct = new Set<string>();
          const indirect = new Set<string>();
          for (const arg of child.arguments) {
            collectExprCallees(arg, merged, direct);
            const scanIds = (n: ts.Node) => {
              if (ts.isIdentifier(n) && varSourceCallees.has(n.text)) {
                for (const srcCallee of varSourceCallees.get(n.text)!) indirect.add(srcCallee);
              }
              ts.forEachChild(n, scanIds);
            };
            scanIds(arg);
          }
          // Only attach assertions that actually exercise a proven callee directly or via a local binding!
          const allCallees = [...new Set([...direct, ...indirect])];
          if (allCallees.length > 0) {
            const ar = lineRange(ast, child);
            assertions.push({
              name: testName,
              callees: allCallees,
              directCallees: [...direct],
              line: ar.startLine,
              endLine: ar.endLine,
              snippet: safeSnippet(ast, child, 120)
            });
          }
          return;
        }
        // Also support expect(fn(...)).toEqual(...)
        if (
          ts.isCallExpression(child) &&
          ts.isPropertyAccessExpression(child.expression) &&
          ts.isCallExpression(child.expression.expression) &&
          ts.isIdentifier(child.expression.expression.expression) &&
          child.expression.expression.expression.text === 'expect'
        ) {
          const merged = mergeScope(cs);
          const direct = new Set<string>();
          const indirect = new Set<string>();
          for (const arg of child.expression.expression.arguments) {
            collectExprCallees(arg, merged, direct);
            const scanIds = (n: ts.Node) => {
              if (ts.isIdentifier(n) && varSourceCallees.has(n.text)) {
                for (const srcCallee of varSourceCallees.get(n.text)!) indirect.add(srcCallee);
              }
              ts.forEachChild(n, scanIds);
            };
            scanIds(arg);
          }
          const allCallees = [...new Set([...direct, ...indirect])];
          if (allCallees.length > 0) {
            const ar = lineRange(ast, child);
            assertions.push({
              name: testName,
              callees: allCallees,
              directCallees: [...direct],
              line: ar.startLine,
              endLine: ar.endLine,
              snippet: safeSnippet(ast, child, 120)
            });
          }
          return;
        }
        ts.forEachChild(child, gc => walkAssertions(gc, cs));
      };
      walkAssertions(testFn, fnScope);
      visit(testFn, testName, nextStack);
      return;
    }

    if (ts.isCallExpression(node)) {
      const reqInline = isStaticRequireCall(node);
      if (reqInline === 'dynamic' && !inTestName) {
        const range = lineRange(ast, node);
        unresolved.push({ path: sourcePath, line: range.startLine, specifier: '<dynamic>', reason: 'dynamic_require' });
      }
      // Inline CJS: require('./foo').bar(...)
      if (ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.name)) {
        const reqSpec = isStaticRequireCall(unwrapExpr(node.expression.expression));
        if (typeof reqSpec === 'string') {
          const range = lineRange(ast, node);
          imports.push({
            localName: node.expression.name.text,
            importedName: node.expression.name.text,
            specifier: reqSpec,
            line: range.startLine,
            endLine: range.endLine,
            kind: 'cjs_inline'
          });
          calls.push({ callee: node.expression.name.text, line: range.startLine, endLine: range.endLine, snippet: safeSnippet(ast, node, 120) });
        } else if (ts.isIdentifier(node.expression.expression)) {
          // Only record member call if receiver itself is NOT shadowed.
          if (!isShadowed(node.expression.expression.text, nextStack)) {
            const range = lineRange(ast, node);
            calls.push({
              callee: node.expression.expression.text,
              property: node.expression.name.text,
              line: range.startLine,
              endLine: range.endLine,
              snippet: safeSnippet(ast, node, 120)
            });
          }
        }
      } else if (ts.isIdentifier(node.expression)) {
        const range = lineRange(ast, node);
        if (isShadowed(node.expression.text, nextStack)) {
          if (importLocalNames.has(node.expression.text)) {
            unresolved.push({ path: sourcePath, line: range.startLine, specifier: node.expression.text, reason: 'shadowed_or_reassigned' });
          }
        } else {
          calls.push({ callee: node.expression.text, line: range.startLine, endLine: range.endLine, snippet: safeSnippet(ast, node, 120) });
        }
      }
    }

    if (ts.isPropertyAccessExpression(node) && !ts.isCallExpression(node.parent)) {
      if (ts.isIdentifier(node.expression) && ['result', 'row', 'event', 'message', 'claim'].includes(node.expression.text)) {
        const range = lineRange(ast, node);
        returnFields.push({
          object: node.expression.text,
          field: node.name.text,
          line: range.startLine,
          snippet: safeSnippet(ast, node.parent && ts.isVariableDeclaration(node.parent) ? node.parent : node, 100)
        });
      }
    }

    ts.forEachChild(node, child => visit(child, inTestName, nextStack));
  };
  visit(ast, undefined, []);

  return { path: sourcePath, sha256, ast, exports, imports, calls, returnFields, assertions, unresolved };
}
