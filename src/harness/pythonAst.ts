/**
 * HyperSABMemory — Safe Native Python AST Extractor (Phase 1F.1 / 1F.2)
 *
 * Uses Python's standard-library `ast` module inside an isolated subprocess
 * (`python -I -B -S -c <script>`) with JSON over stdin/stdout.
 * NEVER executes, compiles, or imports analyzed repository code.
 * Gracefully falls back when Python is unavailable or times out.
 */

import { spawnSync } from 'node:child_process';
import * as os from 'node:os';
import * as path from 'node:path';

export const PYTHON_RE = /\.py$/i;
export const PYTHON_TEST_RE = /(?:^|\/)(?:tests?|__tests__)\/|\/test_[^/]+\.py$|^test_[^/]+\.py$|_test\.py$/i;
export const PYTHON_SUBPROCESS_TIMEOUT_MS = 800;
export const MAX_PYTHON_HOPS = 4;
const MAX_PY_AST_CACHE = 256;

export interface PythonExportDef {
  name: string;
  kind: 'def' | 'async_def' | 'class';
  startLine: number;
  endLine: number;
  snippet: string;
}

export interface PythonImportRef {
  localName: string;
  importedName: string;
  module: string;
  level: number;
  line: number;
  endLine: number;
  kind: 'py_import' | 'py_from';
  isReexport: boolean;
}

export interface PythonCallRef {
  callee: string;
  property?: string;
  enclosing?: string;
  shadowed?: boolean;
  line: number;
  endLine: number;
  snippet: string;
}

export interface PythonAssertionRef {
  name: string;
  callees: string[];
  shadowedCallees?: string[];
  line: number;
  endLine: number;
  snippet: string;
}

export interface PythonParsedModule {
  path: string;
  sha256: string;
  exports: PythonExportDef[];
  allExports: string[] | null;
  imports: PythonImportRef[];
  calls: PythonCallRef[];
  assertions: PythonAssertionRef[];
  syntaxError?: string;
}

export interface PythonBatchParseResult {
  available: boolean;
  timedOut: boolean;
  reason?: string;
  executable?: string;
  subprocessMs: number;
  cacheHits: number;
  parsedCount: number;
  modules: Map<string, PythonParsedModule>;
}

const PYTHON_AST_SCRIPT = [
  'import ast, json, sys',
  'def clean(s, n=140):',
  '  s = " ".join("".join(ch if ord(ch) >= 32 and ord(ch) != 127 else " " for ch in s).split())',
  '  return s[:n-3] + "..." if len(s) > n else s',
  'def line_text(lines, lineno):',
  '  return clean(lines[lineno - 1]) if 1 <= lineno <= len(lines) else ""',
  'def names_in(node):',
  '  out = []',
  '  for sub in ast.walk(node):',
  '    if isinstance(sub, ast.Name) and isinstance(sub.ctx, ast.Load):',
  '      out.append(sub.id)',
  '  return sorted(set(out))',
  'def target_names(t):',
  '  out = []',
  '  if isinstance(t, ast.Name): out.append(t.id)',
  '  elif isinstance(t, (ast.Tuple, ast.List)):',
  '    for e in t.elts: out.extend(target_names(e))',
  '  elif isinstance(t, ast.Starred): out.extend(target_names(t.value))',
  '  return out',
  'def collect_scope_locals(stmts, args_node=None):',
  '  locals_set = set()',
  '  nonlocal_or_global = set()',
  '  if args_node is not None:',
  '    for a in list(args_node.posonlyargs) + list(args_node.args) + list(args_node.kwonlyargs):',
  '      locals_set.add(a.arg)',
  '    if args_node.vararg: locals_set.add(args_node.vararg.arg)',
  '    if args_node.kwarg: locals_set.add(args_node.kwarg.arg)',
  '  def scan(node):',
  '    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):',
  '      locals_set.add(node.name)',
  '      return',
  '    if isinstance(node, ast.Lambda): return',
  '    if isinstance(node, (ast.Global, ast.Nonlocal)):',
  '      for nm in node.names: nonlocal_or_global.add(nm)',
  '      return',
  '    if isinstance(node, ast.Assign):',
  '      for tg in node.targets: locals_set.update(target_names(tg))',
  '    elif isinstance(node, ast.AnnAssign):',
  '      locals_set.update(target_names(node.target))',
  '    elif isinstance(node, ast.AugAssign):',
  '      locals_set.update(target_names(node.target))',
  '    elif isinstance(node, (ast.For, ast.AsyncFor)):',
  '      locals_set.update(target_names(node.target))',
  '    elif isinstance(node, (ast.With, ast.AsyncWith)):',
  '      for item in node.items:',
  '        if item.optional_vars is not None: locals_set.update(target_names(item.optional_vars))',
  '    elif isinstance(node, ast.ExceptHandler) and node.name:',
  '      locals_set.add(node.name)',
  '    elif isinstance(node, ast.NamedExpr):',
  '      locals_set.update(target_names(node.target))',
  '    elif isinstance(node, (ast.Import, ast.ImportFrom)):',
  '      for al in node.names:',
  '        if al.name == "*": continue',
  '        locals_set.add(al.asname if al.asname else al.name.split(".")[0])',
  '    for ch in ast.iter_child_nodes(node): scan(ch)',
  '  for st in stmts: scan(st)',
  '  return locals_set - nonlocal_or_global',
  'def parse_one(item):',
  '  rel = item["path"]',
  '  src = item["content"]',
  '  lines = src.splitlines()',
  '  try:',
  '    tree = ast.parse(src, filename=rel)',
  '  except Exception as e:',
  '    return {"path": rel, "exports": [], "allExports": None, "imports": [], "calls": [], "assertions": [], "syntaxError": e.__class__.__name__}',
  '  all_exports = None',
  '  for stmt in tree.body:',
  '    if isinstance(stmt, ast.Assign):',
  '      for tgt in stmt.targets:',
  '        if isinstance(tgt, ast.Name) and tgt.id == "__all__" and isinstance(stmt.value, (ast.List, ast.Tuple)):',
  '          vals = [elt.value for elt in stmt.value.elts if isinstance(elt, ast.Constant) and isinstance(elt.value, str)]',
  '          if len(vals) == len(stmt.value.elts):',
  '            all_exports = sorted(set(vals))',
  '  is_init = rel.endswith("/__init__.py") or rel == "__init__.py"',
  '  exports = []',
  '  imports = []',
  '  import_lines = {}',
  '  mod_rebound = set()',
  '  for stmt in tree.body:',
  '    if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):',
  '      kind = "class" if isinstance(stmt, ast.ClassDef) else ("async_def" if isinstance(stmt, ast.AsyncFunctionDef) else "def")',
  '      end_l = getattr(stmt, "end_lineno", stmt.lineno) or stmt.lineno',
  '      exports.append({"name": stmt.name, "kind": kind, "startLine": stmt.lineno, "endLine": end_l, "snippet": line_text(lines, stmt.lineno)})',
  '      if stmt.name in import_lines and stmt.lineno >= import_lines[stmt.name]: mod_rebound.add(stmt.name)',
  '    elif isinstance(stmt, ast.Import):',
  '      end_l = getattr(stmt, "end_lineno", stmt.lineno) or stmt.lineno',
  '      for alias in stmt.names:',
  '        local = alias.asname if alias.asname else alias.name.split(".")[0]',
  '        import_lines[local] = stmt.lineno',
  '        imports.append({"localName": local, "importedName": "*", "module": alias.name, "level": 0, "line": stmt.lineno, "endLine": end_l, "kind": "py_import", "isReexport": False})',
  '    elif isinstance(stmt, ast.ImportFrom):',
  '      end_l = getattr(stmt, "end_lineno", stmt.lineno) or stmt.lineno',
  '      mod = stmt.module or ""',
  '      lvl = stmt.level or 0',
  '      for alias in stmt.names:',
  '        if alias.name == "*": continue',
  '        local = alias.asname if alias.asname else alias.name',
  '        import_lines[local] = stmt.lineno',
  '        reexp = (all_exports is not None and local in all_exports) or (is_init and all_exports is None and not local.startswith("_"))',
  '        imports.append({"localName": local, "importedName": alias.name, "module": mod, "level": lvl, "line": stmt.lineno, "endLine": end_l, "kind": "py_from", "isReexport": reexp})',
  '    elif isinstance(stmt, ast.Assign):',
  '      for tg in stmt.targets:',
  '        for nm in target_names(tg):',
  '          if nm in import_lines and stmt.lineno >= import_lines[nm]: mod_rebound.add(nm)',
  '    elif isinstance(stmt, (ast.AnnAssign, ast.AugAssign)):',
  '      for nm in target_names(stmt.target):',
  '        if nm in import_lines and stmt.lineno >= import_lines[nm]: mod_rebound.add(nm)',
  '    elif isinstance(stmt, ast.Delete):',
  '      for tg in stmt.targets:',
  '        for nm in target_names(tg):',
  '          if nm in import_lines and stmt.lineno >= import_lines[nm]: mod_rebound.add(nm)',
  '    elif isinstance(stmt, (ast.For, ast.AsyncFor)):',
  '      for nm in target_names(stmt.target):',
  '        if nm in import_lines and stmt.lineno >= import_lines[nm]: mod_rebound.add(nm)',
  '    elif isinstance(stmt, (ast.With, ast.AsyncWith)):',
  '      for wi in stmt.items:',
  '        if wi.optional_vars is not None:',
  '          for nm in target_names(wi.optional_vars):',
  '            if nm in import_lines and stmt.lineno >= import_lines[nm]: mod_rebound.add(nm)',
  '  calls = []',
  '  assertions = []',
  '  def is_shadowed(name, scopes):',
  '    if name in mod_rebound: return True',
  '    for sc in scopes:',
  '      if name in sc: return True',
  '    return False',
  '  def visit(node, enclosing, scopes):',
  '    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):',
  '      cur_enc = node.name if enclosing is None else enclosing',
  '      fn_locals = collect_scope_locals(node.body, node.args)',
  '      for dec in node.decorator_list: visit(dec, cur_enc, scopes)',
  '      for df in list(node.args.defaults) + [d for d in node.args.kw_defaults if d is not None]: visit(df, cur_enc, scopes)',
  '      next_scopes = scopes + [fn_locals]',
  '      for st in node.body: visit(st, cur_enc, next_scopes)',
  '      return',
  '    if isinstance(node, ast.ClassDef):',
  '      cur_enc = node.name if enclosing is None else enclosing',
  '      for dec in node.decorator_list: visit(dec, cur_enc, scopes)',
  '      for base in node.bases: visit(base, cur_enc, scopes)',
  '      for kw in node.keywords: visit(kw.value, cur_enc, scopes)',
  '      cls_locals = collect_scope_locals(node.body)',
  '      for st in node.body:',
  '        if isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef)):',
  '          visit(st, cur_enc, scopes)',
  '        else:',
  '          visit(st, cur_enc, scopes + [cls_locals])',
  '      return',
  '    if isinstance(node, ast.Lambda):',
  '      lam_locals = collect_scope_locals([], node.args)',
  '      for df in list(node.args.defaults) + [d for d in node.args.kw_defaults if d is not None]: visit(df, enclosing, scopes)',
  '      visit(node.body, enclosing, scopes + [lam_locals])',
  '      return',
  '    if isinstance(node, ast.Assert):',
  '      end_l = getattr(node, "end_lineno", node.lineno) or node.lineno',
  '      c_names = names_in(node.test)',
  '      sh = sorted([nm for nm in c_names if is_shadowed(nm, scopes)])',
  '      assertions.append({"name": "assert", "callees": c_names, "shadowedCallees": sh, "line": node.lineno, "endLine": end_l, "snippet": line_text(lines, node.lineno)})',
  '    if isinstance(node, ast.Call):',
  '      end_l = getattr(node, "end_lineno", node.lineno) or node.lineno',
  '      fn = node.func',
  '      if isinstance(fn, ast.Name):',
  '        calls.append({"callee": fn.id, "enclosing": enclosing, "shadowed": is_shadowed(fn.id, scopes), "line": node.lineno, "endLine": end_l, "snippet": line_text(lines, node.lineno)})',
  '      elif isinstance(fn, ast.Attribute) and isinstance(fn.value, ast.Name):',
  '        calls.append({"callee": fn.value.id, "property": fn.attr, "enclosing": enclosing, "shadowed": is_shadowed(fn.value.id, scopes), "line": node.lineno, "endLine": end_l, "snippet": line_text(lines, node.lineno)})',
  '        if fn.attr.startswith("assert") or (fn.value.id == "pytest" and fn.attr == "raises"):',
  '          c_names = []',
  '          for a in node.args:',
  '            c_names.extend(names_in(a))',
  '          c_names = sorted(set(c_names))',
  '          sh = sorted([nm for nm in c_names if is_shadowed(nm, scopes)])',
  '          assertions.append({"name": fn.value.id + "." + fn.attr, "callees": c_names, "shadowedCallees": sh, "line": node.lineno, "endLine": end_l, "snippet": line_text(lines, node.lineno)})',
  '    for child in ast.iter_child_nodes(node):',
  '      visit(child, enclosing, scopes)',
  '  for st in tree.body: visit(st, None, [])',
  '  exports.sort(key=lambda x: (x["startLine"], x["name"]))',
  '  imports.sort(key=lambda x: (x["line"], x["module"], x["importedName"], x["localName"]))',
  '  calls.sort(key=lambda x: (x["line"], x["callee"], x.get("property") or ""))',
  '  assertions.sort(key=lambda x: (x["line"], x["name"]))',
  '  return {"path": rel, "exports": exports, "allExports": all_exports, "imports": imports, "calls": calls, "assertions": assertions}',
  'payload = json.load(sys.stdin)',
  'out = [parse_one(item) for item in payload]',
  'sys.stdout.write(json.dumps(out))'
].join('\n');

const pythonAstCache = new Map<string, PythonParsedModule>();

function buildMinimalEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['SystemRoot', 'WINDIR', 'PATH', 'Path', 'TEMP', 'TMP']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

function cacheGet(key: string): PythonParsedModule | undefined {
  const hit = pythonAstCache.get(key);
  if (!hit) return undefined;
  pythonAstCache.delete(key);
  pythonAstCache.set(key, hit);
  return hit;
}

function cacheSet(key: string, value: PythonParsedModule): void {
  if (pythonAstCache.size >= MAX_PY_AST_CACHE) {
    const oldest = pythonAstCache.keys().next().value;
    if (oldest !== undefined) pythonAstCache.delete(oldest);
  }
  pythonAstCache.set(key, value);
}

/**
 * Resolve a Python import statement strictly inside `availablePaths` (never touches disk).
 * Returns `null` for external/stdlib modules or unresolvable targets.
 */
export function resolvePythonModulePath(
  fromFile: string,
  imp: Pick<PythonImportRef, 'module' | 'level' | 'importedName'>,
  availablePaths: ReadonlySet<string>
): { resolved: string; viaInit?: boolean; submodule?: boolean } | null {
  const normFrom = fromFile.replace(/\\/g, '/');
  let base: string;
  if (imp.level > 0) {
    let dir = path.posix.dirname(normFrom);
    for (let i = 1; i < imp.level; i += 1) {
      if (dir === '.' || dir === '') return null;
      dir = path.posix.dirname(dir);
    }
    const modPath = imp.module ? imp.module.replace(/\./g, '/') : '';
    if (!modPath) base = dir === '.' ? '' : dir;
    else base = dir === '.' ? modPath : path.posix.join(dir, modPath);
  } else {
    if (!imp.module) return null;
    base = imp.module.replace(/\./g, '/');
  }

  if (base.startsWith('/') || base.split('/').includes('..')) return null;

  const candidates: Array<{ p: string; viaInit?: boolean; submodule?: boolean }> = [];
  if (base) {
    candidates.push({ p: `${base}.py` });
  }
  if (imp.importedName && imp.importedName !== '*') {
    const sub = base ? path.posix.join(base, `${imp.importedName}.py`) : `${imp.importedName}.py`;
    candidates.push({ p: sub, submodule: true });
  }
  if (base) {
    candidates.push({ p: path.posix.join(base, '__init__.py'), viaInit: true });
  }

  for (const c of candidates) {
    const norm = c.p.replace(/\\/g, '/').replace(/^\.\//, '');
    if (availablePaths.has(norm)) {
      return { resolved: norm, ...(c.viaInit ? { viaInit: true } : {}), ...(c.submodule ? { submodule: true } : {}) };
    }
  }
  return null;
}

/**
 * Parse a batch of Python source files using Python's stdlib `ast` module.
 * All cache-miss files are sent over stdin in a single isolated subprocess call.
 */
export function parsePythonModulesBatch(
  files: Array<{ path: string; content: string; sha256: string }>,
  options: { timeoutMs?: number; pythonExecutable?: string | null } = {}
): PythonBatchParseResult {
  const modules = new Map<string, PythonParsedModule>();
  if (options.pythonExecutable === null) {
    return { available: false, timedOut: false, reason: 'python-disabled', subprocessMs: 0, cacheHits: 0, parsedCount: 0, modules };
  }
  if (files.length === 0) {
    return { available: true, timedOut: false, subprocessMs: 0, cacheHits: 0, parsedCount: 0, modules };
  }

  const misses: Array<{ path: string; content: string; sha256: string }> = [];
  let cacheHits = 0;
  for (const f of [...files].sort((a, b) => a.path.localeCompare(b.path))) {
    const cached = cacheGet(`${f.path}\0${f.sha256}`);
    if (cached) {
      modules.set(f.path, cached);
      cacheHits += 1;
    } else {
      misses.push(f);
    }
  }

  if (misses.length === 0) {
    return { available: true, timedOut: false, subprocessMs: 0, cacheHits, parsedCount: 0, modules };
  }

  const candidates = options.pythonExecutable ? [options.pythonExecutable] : ['python', 'python3'];
  const timeoutMs = Math.max(50, Math.min(options.timeoutMs ?? PYTHON_SUBPROCESS_TIMEOUT_MS, 2000));
  const payload = JSON.stringify(misses.map((f) => ({ path: f.path, content: f.content })));
  const shaByPath = new Map(misses.map((f) => [f.path, f.sha256]));
  const env = buildMinimalEnv();

  const t0 = performance.now();
  let lastReason = 'python-unavailable';
  let timedOut = false;

  for (const exe of candidates) {
    const res = spawnSync(exe, ['-I', '-B', '-S', '-c', PYTHON_AST_SCRIPT], {
      cwd: os.tmpdir(),
      env,
      input: payload,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024
    });

    if (res.error) {
      const code = (res.error as NodeJS.ErrnoException).code;
      if (code === 'ETIMEDOUT') {
        timedOut = true;
        lastReason = 'python-timeout';
        break;
      }
      lastReason = `python-error:${code ?? 'unknown'}`;
      continue;
    }

    if (res.status !== 0 || !res.stdout) {
      lastReason = `python-exit:${String(res.status)}`;
      continue;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(res.stdout);
    } catch {
      lastReason = 'python-invalid-json';
      continue;
    }

    if (!Array.isArray(parsed)) {
      lastReason = 'python-invalid-output';
      continue;
    }

    const subprocessMs = Math.round((performance.now() - t0) * 100) / 100;
    let parsedCount = 0;
    for (const raw of parsed) {
      if (!raw || typeof raw !== 'object') continue;
      const item = raw as Omit<PythonParsedModule, 'sha256'>;
      const sha256 = shaByPath.get(item.path);
      if (!sha256) continue;
      const mod: PythonParsedModule = { ...item, sha256 };
      cacheSet(`${mod.path}\0${sha256}`, mod);
      modules.set(mod.path, mod);
      if (!mod.syntaxError) parsedCount += 1;
    }

    return {
      available: true,
      timedOut: false,
      executable: exe,
      subprocessMs,
      cacheHits,
      parsedCount,
      modules
    };
  }

  return {
    available: false,
    timedOut,
    reason: lastReason,
    subprocessMs: Math.round((performance.now() - t0) * 100) / 100,
    cacheHits,
    parsedCount: 0,
    modules
  };
}

export function clearPythonAstCacheForTests(): void {
  pythonAstCache.clear();
}
