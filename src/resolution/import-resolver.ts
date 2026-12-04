/**
 * Import Resolver
 *
 * Resolves import paths to actual files and symbols.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { parse as parseJsonc } from 'jsonc-parser';
import { Language, Node } from '../types';
import { UnresolvedRef, ResolvedRef, ResolutionContext, ImportMapping, ReExport, HaskellParentChildRestriction } from './types';
import { importsBoundTo, importsFrom, importsReadBy, pythonMemberImports } from './import-lookup';
import { applyAliases, aliasAndBaseUrlCandidates } from './path-aliases';
import { extractLocalExportAliases } from './alias-binding';
import { resolveWorkspaceImport, workspaceImportTargets, type WorkspaceImportTargets } from './workspace-packages';
import { blankStringContents, stripCommentsForRegex, templateLiteralTextAt } from './strip-comments';
import { makeLineAt } from './synth-utils';
import { dartDirectiveFile } from './dart-libraries';
import { ambientModuleDeclares, declaringFileAnswers, findAmbientModuleExport, findAmbientModuleFile, inBlock, isDeclarationFile, isInModuleBlock, namespaceBlocks, type NamespaceBlock } from './ambient-modules';
import { isTestFile } from '../search/query-utils';
import { moduleReferenceKeys, moduleTail } from '../db/reference-tail';
import { PHP_DOCUMENT_ROOT } from '../extraction/languages/php';
import { loadWebRoot } from '../project-config';
import { underWebRoot } from './php-web-root';
import {
  resolveMethodOnType,
  resolveObjectLiteralMember,
  resolveObjectLiteralBinding,
  localReceiverTypePatterns,
  normalizeInferredTypeName,
  goRefQualifier,
  inferLocalReceiverType,
  jsReceiverTypeFile,
  arrayElementType,
  tsImportedTypeFile,
  reExportSource,
  pythonFunctionModuleAlias,
  pythonReceiverBinding,
  pythonModuleImportKeys,
  pythonFunctionImportKeys,
  isPythonFromImportModule,
  isPythonNameFromOutside,
  tsGlobalScope,
  rustPathTarget,
  isRustNameFromStd,
  isKotlinExtensionInScope,
  retargetSelfOverload,
} from './name-matcher';
import { JS_ARRAY_METHODS } from './js-builtins';
import { nodesNamed } from './nodes-around';
import { LRUCache } from './lru-cache';

/**
 * Extension resolution order by language
 */
const EXTENSION_RESOLUTION: Record<string, string[]> = {
  // `/index.jsx` last, as tsc probes a directory: a route table resolves the
  // module its `lazy(() => import('views/x'))` loads as TypeScript, whatever
  // the file is written in, and admin templates keep their pages in
  // `views/x/index.jsx`.
  typescript: ['.ts', '.tsx', '.d.ts', '.js', '.jsx', '/index.ts', '/index.tsx', '/index.js', '/index.jsx'],
  // ArkTS imports both `.ets` components and plain `.ts` logic modules —
  // HarmonyOS projects are always a mix. `/Index.ets` (capital I) is ohpm's
  // module-entry convention, hit when a bare workspace import ("data") is
  // rewritten to the member's directory; lowercase variants for safety.
  arkts: ['.ets', '.ts', '.d.ts', '.js', '/Index.ets', '/index.ets', '/index.ts', '/index.js'],
  // A JavaScript file imports TypeScript modules too, as the bundler and
  // tsc's `allowJs` read it: mastodon's `modal_root.jsx` imports
  // `./audio_modal`, which is `audio_modal.tsx`. JavaScript comes first, so a
  // `helpers.ts` beside `helpers.js` doesn't take its importers. Never `.d.ts`:
  // a declaration file is not the module a JavaScript file runs.
  javascript: ['.js', '.jsx', '.mjs', '.cjs', '.xsjs', '.xsjslib', '.ts', '.tsx', '/index.js', '/index.jsx', '/index.ts', '/index.tsx'],
  tsx: ['.tsx', '.ts', '.d.ts', '.js', '.jsx', '/index.tsx', '/index.ts', '/index.js', '/index.jsx'],
  jsx: ['.jsx', '.js', '.tsx', '.ts', '/index.jsx', '/index.js', '/index.tsx', '/index.ts'],
  // SFC consumers import plain TS/JS, sibling components, and barrels
  // (`./lib` → `./lib/index.ts`). Without a list, relative imports from a
  // `.svelte`/`.vue` file resolve to nothing, so barrel callers vanish (#629).
  svelte: ['.ts', '.js', '.svelte', '.tsx', '.jsx', '/index.ts', '/index.js', '/index.svelte'],
  vue: ['.ts', '.js', '.vue', '.tsx', '.jsx', '/index.ts', '/index.js', '/index.vue'],
  astro: ['.ts', '.js', '.astro', '.tsx', '.jsx', '/index.ts', '/index.js', '/index.astro'],
  python: ['.py', '/__init__.py'],
  go: ['.go'],
  rust: ['.rs', '/mod.rs'],
  java: ['.java'],
  c: ['.h', '.c'],
  cpp: ['.h', '.hpp', '.hxx', '.cpp', '.cc', '.cxx'],
  csharp: ['.cs'],
  php: ['.php'],
  ruby: ['.rb'],
  objc: ['.h', '.m', '.mm'],
  nix: ['.nix', '/default.nix'],
  haskell: ['.hs'],
};

export function isNixPathImportRef(ref: UnresolvedRef): boolean {
  return (
    ref.language === 'nix' &&
    ref.referenceKind === 'imports' &&
    (ref.referenceName.startsWith('./') || ref.referenceName.startsWith('../')) &&
    !/[\s{}()[\];"'<>$]/.test(ref.referenceName)
  );
}

/**
 * Resolve an import path to an actual file
 */
// Per-context memos for the two hottest pure lookups on the resolution path:
// import-specifier → file resolution and exported-symbol lookup. Both are pure
// given a stable file set + node table, which is exactly the window between
// ReferenceResolver.clearCaches() calls — clearImportResolverMemos() is invoked
// there, so the staleness discipline matches the resolver's own caches.
// Keep each already-hashed specifier/file string as a structural key. Building
// one composite key per re-export hop dominated Haskell facade resolution.
const importPathMemos = new WeakMap<
  ResolutionContext,
  Map<Language, Map<string, Map<string, string | null>>>
>();
/** Internal-only result: unlike `undefined` (not found), ambiguity must survive recursion. */
const HASKELL_EXPORT_AMBIGUOUS = Symbol('haskell-export-ambiguous');
type ExportedSymbolWalkResult = Node | typeof HASKELL_EXPORT_AMBIGUOUS | undefined;
const exportedSymbolMemos = new WeakMap<
  ResolutionContext,
  Map<string, ExportedSymbolWalkResult>
>();
/** A singleton is a completed candidate upper bound, never a resolved target.
 * UNKNOWN only disables the optimization. Keep these separate from absences. */
const HASKELL_EXPORT_BOUND_UNKNOWN = Symbol('haskell-export-bound-unknown');
type HaskellExportBound = string | typeof HASKELL_EXPORT_BOUND_UNKNOWN;
/** Limit retained key lengths as well as entry count; oversized states fall
 * back to the exact walk without entering any auxiliary cache or worklist. */
const HASKELL_ABSENCE_MAX_KEY_LENGTH = 4_096;
const HASKELL_WILDCARD_TARGET_MEMO_LIMIT = 50_000;
const haskellLocalConflictMemos = new WeakMap<ResolutionContext, LRUCache<string, boolean>>();
type HaskellWildcardTargets = { targetIds: string[]; ambiguous: boolean };
const haskellWildcardTargetMemos = new WeakMap<
  ResolutionContext,
  LRUCache<string, HaskellWildcardTargets>
>();
const HASKELL_ORIGIN_MEMO_LIMIT = 50_000;
interface HaskellOriginMemo {
  results: LRUCache<string, boolean>;
  policyIds: WeakMap<object, number>;
  nextPolicyId: number;
}
const haskellOriginMemos = new WeakMap<ResolutionContext, HaskellOriginMemo>();

type NamedReExport = Extract<ReExport, { kind: 'named' }>;
type HaskellNamedRoute = { route: NamedReExport; parents?: readonly string[] };
type WildcardReExport = Extract<ReExport, { kind: 'wildcard' }>;
type HaskellVisibilityRoute = ImportMapping | WildcardReExport;
interface HaskellChildParentIndex {
  any: readonly string[];
  type: readonly string[];
  value: readonly string[];
}
interface HaskellVisibilityIndex {
  includedNames?: ReadonlySet<string>;
  excludedNames?: ReadonlySet<string>;
  typeOnlyNames?: ReadonlySet<string>;
  valueOnlyNames?: ReadonlySet<string>;
  hasAllowList: boolean;
  restrictsNode: boolean;
  includedParents: readonly string[];
  childParents: ReadonlyMap<string, HaskellChildParentIndex>;
}

/**
 * Compile immutable route metadata, never a recursive walk's answer. Weak
 * ownership follows the bounded import/re-export LRUs: replacement routes
 * after cache invalidation receive a fresh index. Parent lists retain their
 * original order, with wide parents stored once rather than copied per child.
 */
const haskellVisibilityIndexes = new WeakMap<HaskellVisibilityRoute, HaskellVisibilityIndex>();

function getHaskellVisibilityIndex(route: HaskellVisibilityRoute): HaskellVisibilityIndex {
  const cached = haskellVisibilityIndexes.get(route);
  if (cached) return cached;

  const includedParents = new Set(route.includedParentExports);
  const childParentSets = new Map<string, {
    any: Set<string>; type: Set<string>; value: Set<string>;
  }>();
  for (const child of route.includedParentChildren ?? []) {
    // The wide-parent prefix already admits this parent in every namespace.
    if (includedParents.has(child.parent)) continue;
    let parents = childParentSets.get(child.child);
    if (!parents) {
      parents = { any: new Set(), type: new Set(), value: new Set() };
      childParentSets.set(child.child, parents);
    }
    parents.any.add(child.parent);
    if (haskellChildAllowsNamespace(child, 'type')) parents.type.add(child.parent);
    if (haskellChildAllowsNamespace(child, 'value')) parents.value.add(child.parent);
  }
  const childParents = new Map<string, HaskellChildParentIndex>();
  for (const [child, parents] of childParentSets) {
    childParents.set(child, {
      any: [...parents.any], type: [...parents.type], value: [...parents.value],
    });
  }
  const nameSet = (names: string[] | undefined): ReadonlySet<string> | undefined =>
    names?.length ? new Set(names) : undefined;
  // An explicitly empty allow-list rejects every name; an absent one does not.
  const hasAllowList = route.includedNames !== undefined
    || route.includedParentExports !== undefined
    || route.includedParentChildren !== undefined;
  const index: HaskellVisibilityIndex = {
    includedNames: nameSet(route.includedNames),
    excludedNames: nameSet(route.excludedNames),
    typeOnlyNames: nameSet(route.haskellTypeOnlyNames),
    valueOnlyNames: nameSet(route.haskellValueOnlyNames),
    hasAllowList,
    restrictsNode: hasAllowList
      || (route.excludedNames?.length ?? 0) > 0
      || (route.excludedParentExports?.length ?? 0) > 0
      || (route.excludedParentChildren?.length ?? 0) > 0,
    includedParents: [...includedParents],
    childParents,
  };
  haskellVisibilityIndexes.set(route, index);
  return index;
}

function haskellRestrictedParents(
  index: HaskellVisibilityIndex,
  name: string,
  namespace: 'type' | 'value' | undefined,
): readonly string[] {
  const children = index.childParents.get(name)?.[namespace ?? 'any'];
  if (!children?.length) return index.includedParents;
  if (index.includedParents.length === 0) return children;
  return [...index.includedParents, ...children];
}

/**
 * Haskell explicit import lists can contain thousands of per-name mappings.
 * Index each cached list once so combining explicit and wildcard candidates
 * does not rescan the full list for every call site. The weak key follows the
 * resolver's bounded import-mapping LRU, just like the re-export index below.
 */
const haskellImportRouteIndexes = new WeakMap<ImportMapping[], {
  bySource: Map<string, ImportMapping[]>;
  namespacesByLocalName: Map<string, ImportMapping[]>;
  explicitByLocalName: Map<string, ImportMapping[]>;
  wildcards: ImportMapping[];
}>();

function getHaskellImportRouteIndex(imports: ImportMapping[]): {
  bySource: Map<string, ImportMapping[]>;
  namespacesByLocalName: Map<string, ImportMapping[]>;
  explicitByLocalName: Map<string, ImportMapping[]>;
  wildcards: ImportMapping[];
} {
  const cached = haskellImportRouteIndexes.get(imports);
  if (cached) return cached;
  const index = {
    bySource: new Map<string, ImportMapping[]>(),
    namespacesByLocalName: new Map<string, ImportMapping[]>(),
    explicitByLocalName: new Map<string, ImportMapping[]>(),
    wildcards: [] as ImportMapping[],
  };
  const add = (map: Map<string, ImportMapping[]>, key: string, value: ImportMapping): void => {
    const bucket = map.get(key) ?? [];
    bucket.push(value);
    map.set(key, bucket);
  };
  for (const imp of imports) {
    add(index.bySource, imp.source, imp);
    if (imp.isNamespace) {
      add(index.namespacesByLocalName, imp.localName, imp);
    } else if (imp.localName === '*') {
      index.wildcards.push(imp);
    } else {
      add(index.explicitByLocalName, imp.localName, imp);
    }
  }
  haskellImportRouteIndexes.set(imports, index);
  return index;
}

/**
 * Re-export lists can be large in Haskell compatibility facades: every name
 * in an explicit module header may conservatively have a route through every
 * unrestricted import. Index each cached list once so an exported-symbol
 * lookup visits only routes for the requested name plus true wildcards,
 * instead of rescanning tens of thousands of unrelated named routes twice.
 *
 * The array itself is the weak key. This preserves the resolver's bounded LRU
 * ownership: once a re-export list is evicted, this derived index can be
 * collected with it and cannot become stale across sync/cache invalidation.
 */
const reExportRouteIndexes = new WeakMap<ReExport[], {
  namedByExportedName: Map<string, NamedReExport[]>;
  haskellNamedByExportedName?: Map<string, HaskellNamedRoute[]>;
  wildcards: WildcardReExport[];
}>();

function getReExportRouteIndex(reExports: ReExport[]): {
  namedByExportedName: Map<string, NamedReExport[]>;
  haskellNamedByExportedName?: Map<string, HaskellNamedRoute[]>;
  wildcards: WildcardReExport[];
} {
  const cached = reExportRouteIndexes.get(reExports);
  if (cached) return cached;

  const index = {
    namedByExportedName: new Map<string, NamedReExport[]>(),
    wildcards: [] as WildcardReExport[],
  };
  for (const reExport of reExports) {
    if (reExport.kind === 'wildcard') {
      index.wildcards.push(reExport);
      continue;
    }
    if (reExport.kind !== 'named') continue;
    const named = index.namedByExportedName.get(reExport.exportedName) ?? [];
    named.push(reExport);
    index.namedByExportedName.set(reExport.exportedName, named);
  }
  reExportRouteIndexes.set(reExports, index);
  return index;
}

/**
 * Parent-qualified named routes for one imported child differ only in which
 * owner is accepted at the next hop. Share that walk using an OR of owners;
 * leave the original routes intact for canonical-origin proofs. This stores
 * route metadata only, never a recursive answer or traversal budget.
 */
function getHaskellNamedRoutes(
  index: ReturnType<typeof getReExportRouteIndex>,
  name: string,
): readonly HaskellNamedRoute[] {
  const named = index.namedByExportedName.get(name);
  if (!named?.length) return [];
  let byName = index.haskellNamedByExportedName;
  if (!byName) index.haskellNamedByExportedName = byName = new Map();
  const cached = byName.get(name);
  if (cached) return cached;
  const routes: HaskellNamedRoute[] = [];
  const groups = new Map<string, { item: { route: NamedReExport; parents: string[] }; seen: Set<string> }>();
  for (const route of named) {
    if (!route.parentExport) {
      routes.push({ route });
      continue;
    }
    const key = JSON.stringify([
      route.source, route.packageQualifier, route.exportedName, route.originalName,
      route.haskellTypeOnly === true, route.haskellValueOnly === true, route.haskellVerifyExportParent === true,
    ]);
    let group = groups.get(key);
    if (!group) {
      group = { item: { route, parents: [route.parentExport] }, seen: new Set([route.parentExport]) };
      groups.set(key, group);
      routes.push(group.item);
    } else if (!group.seen.has(route.parentExport)) {
      group.seen.add(route.parentExport);
      group.item.parents.push(route.parentExport);
    }
  }
  byName.set(name, routes);
  return routes;
}

/**
 * Per-file index of exported symbols, replacing repeated linear `.find`s over
 * `getNodesInFile` arrays (a barrel-heavy repo scans its biggest files once
 * per referencing symbol otherwise). First-wins insertion preserves exactly
 * the array-order semantics of the `.find` calls it replaces.
 *
 * Built from the file's exported rows alone: every worker of the resolver
 * pool builds its own index for each file an import reaches, and decoding
 * whole files there cost more than resolving through them. The two answers
 * that need more — what the `export default` statement exports and names a
 * local export clause introduces — read the source and name-targeted rows on
 * first use.
 */
interface FileExportIndex {
  /** Exported declarations by name. Read through {@link exportedByName}. */
  byName: Map<string, Node>;
  /**
   * All exported nodes per name (not just the first). Only the Haskell
   * ambiguity check needs this multi-candidate view, so it is built lazily
   * by exportedNodesByName instead of eagerly for every indexed file.
   */
  allByName?: Map<string, Node[]>;
  haskellWildcardLookups?: WeakMap<WildcardReExport[], HaskellWildcardLookup>;
  defaultComponent: Node | undefined;
  defaultFnClass: Node | undefined;
  /**
   * What the file's own `export default` statement exports — the precise
   * answer where `defaultComponent`/`defaultFnClass` are guesses. `undefined`
   * until first read through {@link statedDefaultExport}.
   */
  statedDefault?: StatedDefault;
  /** What `module.exports =` says, once read (see commonJsDefaultExport). */
  commonJsDefault?: { source?: string; name?: string } | null;
  /**
   * Names a local export clause (`export { impl as alias }`) binds to a
   * declaration the extractor never flagged isExported, for names not in
   * `byName`. `undefined` until first read through {@link exportedByName}.
   */
  clauseAliases?: Map<string, Node>;
  /**
   * Exported members of something else in the file (`export const d = { f()
   * {} }` → `d::f`) by name: no import's first answer, only its last, after
   * the file's own bindings, export clause and re-exports (#2945). That last
   * answer is what reaches `d.f` through `export const { f } = d`, whose
   * binding has no node of its own.
   */
  members: Map<string, Node>;
}

const DEFAULT_BINDING_KINDS = new Set<string>(['function', 'class', 'component', 'constant', 'variable']);
const DEFAULT_DECLARATION_KINDS = new Set<string>(['function', 'class', 'component']);
/** Any `export default …` statement: the module is an ES module with a default export. */
const ESM_DEFAULT_EXPORT_RE = /^[ \t]*export\s+default\b/m;
const JS_FAMILY_FILE = /\.(?:[cm]?[jt]sx?)$/;

/**
 * What a file's own `export default` statement exports: the node it declares
 * or names, `'anonymous'` for a function or class with no name (no node
 * stands for it), `'unstated'` when the file says nothing a node answers.
 */
type StatedDefault = Node | 'anonymous' | 'unstated';

const EXPORT_DEFAULT_HEAD = /^[ \t]*export\s+default\s+/gm;
/** `[async] function[*] [NAME]` / `[abstract] class [NAME]`; the name is group 1 or 2. */
const DEFAULT_DECLARATION_RE =
  /^(?:async\s+)?function\b\s*(?:\*\s*)?([A-Za-z_$][\w$]*)?|^(?:abstract\s+)?class\b(?:\s+(?!extends\b|implements\b)([A-Za-z_$][\w$]*))?/;
/** `[async] x =>`, or `[async] (` opening what may be an arrow function's parameters. */
const DEFAULT_ARROW_RE = /^(?:async\s+)?(?:[A-Za-z_$][\w$]*\s*=>|\()/;
/** `NAME` alone on its line. */
const DEFAULT_BINDING_RE = /^([A-Za-z_$][\w$]*)\s*;?[ \t]*(?:\r?\n|$)/;

/**
 * The value of the `export default` statement whose value starts at `at`, in
 * comment-stripped code: the name a declaration or a binding gives it,
 * `'anonymous'` for a function, class or arrow function without one, an
 * object literal (named `default` by its owner, #3393), or null for any other
 * expression.
 */
function readDefaultExport(
  code: string,
  at: number
): { name: string; nameAt: number; declared: boolean; object?: true } | 'anonymous' | null {
  const rest = code.slice(at, at + 2048);
  if (rest.startsWith('{')) return { name: 'default', nameAt: at, declared: true, object: true };
  const decl = DEFAULT_DECLARATION_RE.exec(rest);
  if (decl) {
    const name = decl[1] ?? decl[2];
    return name ? { name, nameAt: at + decl[0].length - name.length, declared: true } : 'anonymous';
  }
  const arrow = DEFAULT_ARROW_RE.exec(rest);
  if (arrow) {
    if (!arrow[0].endsWith('(')) return 'anonymous';
    // A parenthesized list is an arrow function's parameters when `=>` or a
    // return type (`(…): JSX.Element =>`) follows it; otherwise it is an
    // expression (`(Foo)`).
    let depth = 0;
    for (let i = arrow[0].length - 1; i < rest.length; i++) {
      if (rest[i] === '(') depth++;
      else if (rest[i] === ')' && --depth === 0) return /^\s*(?:=>|:)/.test(rest.slice(i + 1)) ? 'anonymous' : null;
    }
    return null;
  }
  const binding = DEFAULT_BINDING_RE.exec(rest);
  return binding ? { name: binding[1]!, nameAt: at, declared: false } : null;
}

/**
 * What `filePath`'s own `export default` statement exports. The statement
 * says it outright, where the export index can only guess:
 * - `export default function Vans() {…}` / `export default class Store` —
 *   the declaration the statement writes, found by position. A React Router
 *   data-router page exports its `loader` or `action` above it, and the
 *   first-exported guess bound the page's default import to the loader.
 * - `export default Home` — the binding it names, exported at its
 *   declaration or not: `const Home = () => …` and the namespace object
 *   `const UploadApi = { uploadARCapture }` have no `export_statement`
 *   ancestor, so the `isExported` index never sees them.
 * - `export default function () {…}`, `export default class {…}`, `export
 *   default () => …` — anonymous: no node is the default export, and any
 *   exported function beside it (or nested in it, which the extractor flags
 *   exported too) would be the wrong one.
 * - `export default { fetchUser() {…} }` — the object's owner, the constant
 *   `default` the extractor gives an object with function members, at the
 *   statement (#3393).
 * Anything else — an expression (`memo(Card)`, `new Service()`, an object
 * with no function member, which has no owner), a binding the file doesn't
 * declare, no statement at all, a non-JS file — is `'unstated'`. Comments are
 * stripped first. Strings are not masked: a template whose `${…}` holds
 * another template, or a regex with a backtick, sets a masker out of step,
 * and it blanked the real statement after it (outline's 2,900-line
 * styled-components `Styles.ts`). A statement must
 * name a node of the file instead, and of several statements, one that does
 * wins. A line of a template's text is no statement either, though it can
 * name one: a code generator's `export default App` names the file's own
 * `App` (#2968). So a head inside template text is skipped, when a scan that
 * follows `${…}` nesting and regex literals closes every template; one that
 * doesn't vouches for nothing, and every head counts.
 */
function statedDefaultExport(filePath: string, idx: FileExportIndex, context: ResolutionContext): StatedDefault {
  if (idx.statedDefault !== undefined) return idx.statedDefault;
  let stated: StatedDefault | undefined;
  const source = JS_FAMILY_FILE.test(filePath) ? context.readFile(filePath) : null;
  if (source && /\bexport\s+default\b/.test(source)) {
    const code = stripCommentsForRegex(source, 'typescript');
    const lineAt = makeLineAt(code, 1);
    const inTemplateText = templateLiteralTextAt(source);
    EXPORT_DEFAULT_HEAD.lastIndex = 0;
    for (let m = EXPORT_DEFAULT_HEAD.exec(code); m !== null; m = EXPORT_DEFAULT_HEAD.exec(code)) {
      if (inTemplateText?.(m.index)) continue;
      const value = readDefaultExport(code, m.index + m[0].length);
      if (value === 'anonymous') {
        stated ??= 'anonymous';
        continue;
      }
      stated ??= 'unstated';
      if (value === null) continue;
      const named = nodesInFileNamed(filePath, value.name, context);
      // A declaration starts on the statement's line, or on its name's when
      // the statement breaks before it (`export default\nfunction X`).
      const from = lineAt(m.index);
      const to = lineAt(value.nameAt);
      // An object literal's owner is the statement itself (#3393).
      const node = value.object
        ? named.find((n) => n.kind === 'constant' && n.startLine === from)
        : value.declared
        ? named.find((n) => DEFAULT_DECLARATION_KINDS.has(n.kind) && n.startLine >= from && n.startLine <= to)
        : moduleBindingsFirst(filePath, named
            .filter((n) => DEFAULT_BINDING_KINDS.has(n.kind))
            .sort((a, b) => a.startLine - b.startLine || a.startColumn - b.startColumn))[0];
      if (node) {
        stated = node;
        break;
      }
    }
  }
  idx.statedDefault = stated ?? 'unstated';
  return idx.statedDefault;
}
const fileExportIndexes = new WeakMap<ResolutionContext, Map<string, FileExportIndex>>();

/**
 * Haskell imports name modules rather than filesystem paths. Cabal can map a
 * module to any source directory, so derive the map from the namespace nodes
 * emitted for `module Foo.Bar where` headers instead of guessing `Foo/Bar.hs`.
 */
const haskellModuleIndexes = new WeakMap<ResolutionContext, Map<string, string[]>>();

/**
 * `module.exports = …` (also `exports = module.exports = …`): the name it
 * binds (`createApplication`, `function name(`, `class Name`) or the module
 * it forwards (`require('./lib/express')`), or null.
 */
const COMMONJS_DEFAULT_EXPORT =
  /^[ \t]*(?:exports\s*=\s*)?module\.exports\s*=\s*(?:exports\s*=\s*)?(?:require\(\s*['"]([^'"]+)['"]\s*\)\s*;?[ \t]*$|(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(|class\s+([A-Za-z_$][\w$]*)|([A-Za-z_$][\w$]*)\s*;?[ \t]*$)/m;

function commonJsDefaultExport(filePath: string, context: ResolutionContext): { source?: string; name?: string } | null {
  if (!JS_FAMILY_FILE.test(filePath)) return null;
  if (context.fileContains && !context.fileContains(filePath, 'module.exports')) return null;
  const idx = getFileExportIndex(filePath, context);
  if (idx.commonJsDefault !== undefined) return idx.commonJsDefault;
  const source = context.readFile(filePath);
  const m = source && source.includes('module.exports') ? COMMONJS_DEFAULT_EXPORT.exec(source) : null;
  idx.commonJsDefault = !m ? null : m[1] ? { source: m[1] } : { name: m[2] ?? m[3] ?? m[4] };
  return idx.commonJsDefault;
}

function getFileExportIndex(filePath: string, context: ResolutionContext): FileExportIndex {
  let perFile = fileExportIndexes.get(context);
  if (!perFile) {
    perFile = new Map();
    fileExportIndexes.set(context, perFile);
  }
  let idx = perFile.get(filePath);
  if (!idx) {
    idx = { byName: new Map(), defaultComponent: undefined, defaultFnClass: undefined, members: new Map() };
    // Python has no export keyword: every module-level def is importable, and
    // the extractor never flags one isExported. Without this a Python named
    // import could only ever resolve through the bare-name matcher.
    const exported = PYTHON_MODULE_FILE.test(filePath)
      ? context.getNodesInFile(filePath).filter((n) => n.isExported || isPythonModuleLevelDef(n))
      : context.getExportedNodesInFile?.(filePath) ?? context.getNodesInFile(filePath).filter((n) => n.isExported);
    const jsFamily = JS_FAMILY_FILE.test(filePath);
    for (const n of exported) {
      if (jsFamily && n.qualifiedName !== n.name) {
        if (!idx.members.has(n.name)) idx.members.set(n.name, n);
        continue;
      }
      if (!idx.byName.has(n.name)) idx.byName.set(n.name, n);
      if (idx.defaultComponent === undefined && n.kind === 'component') idx.defaultComponent = n;
      if (idx.defaultFnClass === undefined && (n.kind === 'function' || n.kind === 'class')) idx.defaultFnClass = n;
    }
    perFile.set(filePath, idx);
  }
  return idx;
}

/**
 * `nodes` with the members of something else in their JS/TS file (an
 * object's method `d::f`) moved behind the module's own bindings. Extraction
 * marks such a member exported, so it can share a name with what an import,
 * export clause or default export means (#2945); it stays the last answer
 * because `const { f } = d` gives the binding `f` no node but `d::f`.
 */
function moduleBindingsFirst(filePath: string, nodes: Node[]): Node[] {
  if (!JS_FAMILY_FILE.test(filePath)) return nodes;
  const own = nodes.filter((n) => n.qualifiedName === n.name);
  return own.length === nodes.length ? nodes : [...own, ...nodes.filter((n) => n.qualifiedName !== n.name)];
}

/**
 * The lazy multi-candidate view behind FileExportIndex.allByName: every
 * exported node per name, in the file's node order. Built at most once per
 * file per context and only when a Haskell ambiguity check asks for it.
 */
function exportedNodesByName(
  exportIndex: FileExportIndex,
  filePath: string,
  context: ResolutionContext,
): Map<string, Node[]> {
  if (!exportIndex.allByName) {
    const allByName = new Map<string, Node[]>();
    const exported = context.getExportedNodesInFile?.(filePath) ?? context.getNodesInFile(filePath).filter((n) => n.isExported);
    for (const n of exported) {
      const named = allByName.get(n.name) ?? [];
      named.push(n);
      allByName.set(n.name, named);
    }
    exportIndex.allByName = allByName;
  }
  return exportIndex.allByName;
}

/** The file's nodes named `name`, in `getNodesInFile` order. */
function nodesInFileNamed(filePath: string, name: string, context: ResolutionContext): Node[] {
  return context.getNodesInFileNamed?.(filePath, name) ?? nodesNamed(context, filePath, name).filter((n) => n.name === name);
}

/**
 * The declaration a module default-exports: what its own `export default`
 * statement declares or names (see {@link statedDefaultExport}), and nothing
 * for an anonymous default. Only a default the statement leaves unnamed
 * (`export default memo(Card)`, `new Service()`), or a module with no
 * statement, falls back: to the component a single-file component file is,
 * else to the first exported function or class.
 */
function esmDefaultExport(filePath: string, idx: FileExportIndex, context: ResolutionContext): Node | undefined {
  const stated = statedDefaultExport(filePath, idx, context);
  if (stated === 'anonymous') return undefined;
  if (stated !== 'unstated') return stated;
  return idx.defaultComponent ?? idx.defaultFnClass;
}

/**
 * Whether the module has an ESM default export at all: it is a single-file
 * component, or a JS-family file with an `export default` statement. A
 * CommonJS module has none, though its `exports.x = function` declarations are
 * exported and would feed the first-exported-function guess.
 */
function hasEsmDefaultExport(filePath: string, idx: FileExportIndex, context: ResolutionContext): boolean {
  if (idx.defaultComponent) return true;
  if (!JS_FAMILY_FILE.test(filePath)) return false;
  const source = context.readFile(filePath);
  return !!source && source.includes('default') && ESM_DEFAULT_EXPORT_RE.test(source);
}

/**
 * Whether `node` is what its own file says it default-exports: what an `export
 * default` statement declares or names, a single-file component, the name
 * `module.exports` is set to, or a declaration file's answer, which an `export
 * =` gives too. Anything else a default import lands on is the guess at the
 * module's first export ({@link esmDefaultExport}).
 */
export function isStatedDefaultExport(node: Node, context: ResolutionContext): boolean {
  if (!JS_FAMILY_FILE.test(node.filePath)) return node.kind === 'component';
  if (isDeclarationFile(node.filePath)) return true;
  const stated = statedDefaultExport(node.filePath, getFileExportIndex(node.filePath, context), context);
  return typeof stated === 'object' ? stated.id === node.id : commonJsDefaultExport(node.filePath, context)?.name === node.name;
}

/** What this file exports as `name`: an exported declaration, else a local export clause's binding. */
function exportedByName(filePath: string, idx: FileExportIndex, name: string, context: ResolutionContext): Node | undefined {
  const direct = idx.byName.get(name);
  if (direct) return direct;
  if (idx.clauseAliases === undefined) {
    // Bind names introduced by a local export clause to their declarations, so
    // an importer asking for the renamed name gets the real symbol instead of
    // falling through to the name-matcher (which cannot cross the rename).
    // The declaration is the file's first node of that name, exported or not,
    // a member of something else in it only when nothing else has the name.
    idx.clauseAliases = new Map();
    const content = context.readFile(filePath);
    if (content && content.includes('export')) {
      for (const { exportedName, localName } of extractLocalExportAliases(content)) {
        if (idx.byName.has(exportedName) || idx.clauseAliases.has(exportedName)) continue;
        const decl = moduleBindingsFirst(filePath, nodesInFileNamed(filePath, localName, context))[0];
        if (decl) idx.clauseAliases.set(exportedName, decl);
      }
    }
  }
  return idx.clauseAliases.get(name);
}

/** Per context: an include path, by language → where the project's include directories find it. */
const cppIncludeSearches = new WeakMap<ResolutionContext, Map<string, string | null>>();

/** Drop the per-context memo tables (see ReferenceResolver.clearCaches). */
export function clearImportResolverMemos(context: ResolutionContext): void {
  importPathMemos.delete(context);
  cppIncludeSearches.delete(context);
  exportedSymbolMemos.delete(context);
  haskellWildcardTargetMemos.delete(context);
  haskellLocalConflictMemos.delete(context);
  haskellOriginMemos.delete(context);
  fileExportIndexes.delete(context);
  haskellModuleIndexes.delete(context);
  luaFileBasenameIndexes.delete(context);
  cobolCopybookIndexes.delete(context);
  PROJECT_FOLDER_SUFFIXES.delete(context);
  pythonModuleIndexes.delete(context);
  pythonStarExportMemos.delete(context);
}

export function resolveImportPath(
  importPath: string,
  fromFile: string,
  language: Language,
  context: ResolutionContext
): string | null {
  let languages = importPathMemos.get(context);
  if (!languages) {
    languages = new Map();
    importPathMemos.set(context, languages);
  }
  let files = languages.get(language);
  if (!files) {
    files = new Map();
    languages.set(language, files);
  }
  let memo = files.get(fromFile);
  if (!memo) {
    memo = new Map();
    files.set(fromFile, memo);
  }
  const hit = memo.get(importPath);
  if (hit !== undefined) return hit;
  const resolved = resolveImportPathUncached(importPath, fromFile, language, context);
  memo.set(importPath, resolved);
  return resolved;
}

function resolveImportPathUncached(
  importPath: string,
  fromFile: string,
  language: Language,
  context: ResolutionContext
): string | null {
  // COBOL COPY/EXEC SQL INCLUDE names a copybook member, not a path — the
  // compiler searches a library, so we match against indexed file basenames.
  // Must run before isExternalImport: a bare member name would otherwise be
  // misclassified as an external package.
  if (language === 'cobol') {
    return resolveCobolCopybook(importPath, fromFile, context);
  }

  // Haskell's `import Foo.Bar` is a compiler module name, not an npm-style
  // bare package and not necessarily a path relative to the importing file.
  // Resolve it from indexed module headers before the external-import gate.
  if (language === 'haskell') {
    return resolveHaskellModule(importPath, fromFile, context);
  }

  // Skip external/npm packages — but pass the context so the
  // bare-specifier heuristic can consult the project's tsconfig
  // alias map first (custom prefixes like `@components/*` would
  // otherwise be misclassified as npm). What still looks like a package
  // may name a file through the importing app's own config.
  if (isExternalImport(importPath, language, context, { fromFile })) {
    return resolveFromOwnConfig(importPath, fromFile, language, context);
  }

  // Python names modules, not paths: one resolver answers relative and
  // absolute specifiers alike, so every caller gets the same answer.
  if (language === 'python') {
    return resolvePythonModule(importPath, fromFile, context);
  }

  const projectRoot = context.getProjectRoot();
  const fromDir = path.dirname(path.join(projectRoot, fromFile));

  // Handle relative imports
  if (importPath.startsWith('.')) {
    return resolveRelativeImport(importPath, fromDir, language, context);
  }

  // Handle absolute/aliased imports (like @/ or src/)
  const aliased = resolveAliasedImport(importPath, projectRoot, language, context, fromFile);
  if (aliased) return aliased;

  // C/C++ include directory search: when neither relative nor aliased
  // resolution found a match, search -I directories from
  // compile_commands.json or heuristic probing.
  if (language === 'c' || language === 'cpp') {
    return resolveCppIncludePath(importPath, language, context);
  }

  return null;
}

function resolveHaskellModule(
  moduleName: string,
  fromFile: string,
  context: ResolutionContext
): string | null {
  let index = haskellModuleIndexes.get(context);
  if (!index) {
    index = new Map();
    for (const namespace of context.getNodesByKind('namespace')) {
      if (namespace.language !== 'haskell') continue;
      const paths = index.get(namespace.name);
      if (paths) {
        if (!paths.includes(namespace.filePath)) paths.push(namespace.filePath);
      } else {
        index.set(namespace.name, [namespace.filePath]);
      }
    }
    haskellModuleIndexes.set(context, index);
  }

  const candidates = index.get(moduleName);
  if (!candidates || candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0]!;

  // A module header can be duplicated accidentally or across Cabal components.
  // Prefer the conventional exact `Foo/Bar.hs` suffix before proximity: this
  // disambiguates a real-world `CompositeAsset.hs` typo from the exposed
  // `CompositeAssets.hs` module. Never let SQLite insertion order break a tie.
  const expectedSuffix = `${moduleName.replace(/\./g, '/')}.hs`;
  const suffixMatches = candidates.filter((candidate) => {
    const normalized = candidate.replace(/\\/g, '/');
    return normalized === expectedSuffix || normalized.endsWith(`/${expectedSuffix}`);
  });
  const pool = suffixMatches.length > 0 ? suffixMatches : candidates;

  // Monorepos can contain the same module name in several Cabal components
  // (especially Main/Spec). Prefer the source tree closest to the importer.
  const fromParts = fromFile.replace(/\\/g, '/').split('/').slice(0, -1);
  const sharedPrefix = (candidate: string): number => {
    const parts = candidate.replace(/\\/g, '/').split('/').slice(0, -1);
    let shared = 0;
    while (
      shared < fromParts.length &&
      shared < parts.length &&
      fromParts[shared] === parts[shared]
    ) {
      shared++;
    }
    return shared;
  };
  let best: string | null = null;
  let bestScore = -1;
  let tied = false;
  for (const candidate of pool) {
    const score = sharedPrefix(candidate);
    if (score > bestScore) {
      best = candidate;
      bestScore = score;
      tied = false;
    } else if (score === bestScore) {
      tied = true;
    }
  }
  return tied ? null : best;
}

/**
 * COBOL copybook lookup: `COPY CVACT01Y` (or `EXEC SQL INCLUDE X`) names a
 * library member resolved by the compiler's copybook search path, so we match
 * the member against indexed file basenames, case-insensitively. `.cpy` wins
 * over a same-named program; a same-directory hit wins within a tier. The
 * stem index is built once per resolution context (a per-ref scan of every
 * file node would go quadratic on copybook-heavy repos).
 */
const cobolCopybookIndexes = new WeakMap<ResolutionContext, Map<string, string[]>>();

/**
 * Per-context basename → file-paths index for Lua/Luau require resolution
 * (cobolCopybookIndexes pattern). resolveLuaRequire previously ran
 * `getAllFiles().filter(endsWith)` FOUR times per require ref — ~7.5k string
 * suffix scans each, measured at ~0.9ms/ref (2.7s combined on kong's 3k
 * requires). Buckets preserve getAllFiles() iteration order so the per-suffix
 * candidate list filters to exactly the array the full scan produced —
 * identical matches, identical stable sort, identical winner.
 */
const luaFileBasenameIndexes = new WeakMap<ResolutionContext, Map<string, string[]>>();

function luaBasenameIndex(context: ResolutionContext): Map<string, string[]> {
  let index = luaFileBasenameIndexes.get(context);
  if (!index) {
    index = new Map();
    for (const f of context.getAllFiles()) {
      const base = f.split('/').pop() ?? '';
      const paths = index.get(base);
      if (paths) paths.push(f);
      else index.set(base, [f]);
    }
    luaFileBasenameIndexes.set(context, index);
  }
  return index;
}

function resolveCobolCopybook(
  member: string,
  fromFile: string,
  context: ResolutionContext
): string | null {
  let index = cobolCopybookIndexes.get(context);
  if (!index) {
    index = new Map();
    for (const fileNode of context.getNodesByKind('file')) {
      const normalized = fileNode.filePath.replace(/\\/g, '/');
      const base = normalized.split('/').pop() ?? '';
      const dot = base.lastIndexOf('.');
      const stem = (dot > 0 ? base.slice(0, dot) : base).toLowerCase();
      const paths = index.get(stem);
      if (paths) paths.push(fileNode.filePath);
      else index.set(stem, [fileNode.filePath]);
    }
    cobolCopybookIndexes.set(context, index);
  }

  const candidates = index.get(member.toLowerCase());
  if (!candidates || candidates.length === 0) return null;

  const fromDir = fromFile.replace(/\\/g, '/').split('/').slice(0, -1).join('/');
  let best: string | null = null;
  let bestScore = -1;
  for (const candidate of candidates) {
    const normalized = candidate.replace(/\\/g, '/');
    const ext = normalized.slice(normalized.lastIndexOf('.')).toLowerCase();
    let score = 0;
    if (ext === '.cpy') score += 4;
    else if (ext === '.cbl' || ext === '.cob' || ext === '.cobol') score += 2;
    if (normalized.split('/').slice(0, -1).join('/') === fromDir) score += 1;
    if (score > bestScore) {
      bestScore = score;
      best = candidate;
    }
  }
  return best;
}

/**
 * Python module resolution. Python imports name MODULES (`pkg.sub.mod`,
 * `..sibling`), which the interpreter finds by searching `sys.path` roots, so
 * the answer depends on where packages start — not on any file that merely
 * ends in `pkg/sub/mod.py`. The old suffix match bound `import json` to a
 * project's `app/utils/json.py` and picked an arbitrary twin when two services
 * both carry `core/models.py`.
 *
 * Two kinds of root, both derived from evidence:
 *  - PROJECT roots — what `sys.path` holds for any code in the repo: the repo
 *    root; each service root (a directory with its own `pyproject.toml`,
 *    `setup.cfg` or `setup.py`); the `src/` of any of those; the package
 *    directories their build config declares; and the import paths a config
 *    at the top of the repo declares for pytest or Pyright ({@link
 *    declaredPythonImportPaths}). These may answer an importer anywhere, but
 *    only unambiguously.
 *  - LOCAL roots — the parent of every top-level regular package, a script's
 *    own directory, a namespace package's parent seen from inside it, and an
 *    import path declared by a config below the top, or lying in a folder
 *    like `tests/` ({@link pythonImportRootAt}). These answer only importers
 *    within their REACH: a fixture's `tests/fixtures/proj/requests/` must
 *    never become the application's `requests`.
 *
 * A service root counts as a project root unless it is nested inside a
 * package (its reach is then itself) or under a directory whose NAME marks
 * code that isn't the project's API ({@link PYTHON_NON_PROJECT_DIRS} — its
 * reach is then that directory, so sibling projects under `examples/` still
 * import each other). The nearest root containing the importer wins;
 * otherwise exactly one root within reach must provide the module. Only
 * indexed files count — a module the index doesn't hold has no node to link to.
 */
interface PythonModuleIndex {
  files: Set<string>;
  /** Directories holding an `__init__.py` — regular packages. */
  packageDirs: Set<string>;
  /** Every directory that holds a `.py` file at any depth — namespace candidates. */
  dirs: Set<string>;
  projectRoots: Set<string>;
  /** Local roots, each with the directory whose importers it may answer. */
  localRoots: Map<string, string>;
  /**
   * Per top-level name, the roots (project and local) that provide it, split by kind
   * (a regular package or module shadows a namespace portion). Memoised so a
   * large monorepo pays for the scan once per name, not once per reference.
   */
  headsByName: Map<string, { concrete: string[]; namespace: string[] }>;
}

const pythonModuleIndexes = new WeakMap<ResolutionContext, PythonModuleIndex>();
const PYTHON_MODULE_FILE = /\.py$/;
const PYTHON_MODULE_LEVEL_KINDS = new Set<string>(['function', 'class', 'variable', 'constant']);
/**
 * Directory names that, by near-universal convention, hold code that is not
 * the project's importable API: test inputs, sample projects, vendored copies.
 * Used ONLY to keep a root nested under one from answering importers outside
 * that directory — never to drop an edge inside it. A name, not content: a
 * shared `conftest.py` or a `smoke_test.py` script proves a directory holds
 * tests, not that the services beneath it aren't the project.
 *
 * The trade-off: a library kept under one of these names but installed into
 * the environment (`third_party/foo` with its own `pyproject.toml`, `pip
 * install -e`'d, imported as `import foo`) is not resolved from outside that
 * directory — an editable install is invisible to a static index, and
 * treating every such tree as importable would let fixtures capture the
 * application's imports. A missed edge, never a wrong one.
 */
const PYTHON_NON_PROJECT_DIRS = new Set([
  'tests', 'test', 'testing', 'fixtures', 'testdata', 'examples', 'example', 'samples', 'vendor', 'third_party',
]);

/**
 * `sys.stdlib_module_names`, less the private `_x` modules. A folder only a
 * script has on its path never takes one of these: `from html import escape` in
 * `django/utils/text.py` is the stdlib's, though `django/utils/html.py` beside it
 * defines `escape`. CPython's own `test` package isn't one, as Python leaves it
 * out too, so `from test import TestCase` stays open to a project's runner.
 */
const PYTHON_STDLIB_MODULES = new Set([
  '__future__', 'abc', 'annotationlib', 'antigravity', 'argparse', 'array', 'ast', 'asyncio', 'atexit',
  'base64', 'bdb', 'binascii', 'bisect', 'builtins', 'bz2', 'cProfile', 'calendar', 'cmath', 'cmd', 'code',
  'codecs', 'codeop', 'collections', 'colorsys', 'compileall', 'compression', 'concurrent', 'configparser',
  'contextlib', 'contextvars', 'copy', 'copyreg', 'csv', 'ctypes', 'curses', 'dataclasses', 'datetime',
  'dbm', 'decimal', 'difflib', 'dis', 'doctest', 'email', 'encodings', 'ensurepip', 'enum', 'errno',
  'faulthandler', 'fcntl', 'filecmp', 'fileinput', 'fnmatch', 'fractions', 'ftplib', 'functools', 'gc',
  'genericpath', 'getopt', 'getpass', 'gettext', 'glob', 'graphlib', 'grp', 'gzip', 'hashlib', 'heapq',
  'hmac', 'html', 'http', 'idlelib', 'imaplib', 'importlib', 'inspect', 'io', 'ipaddress', 'itertools',
  'json', 'keyword', 'linecache', 'locale', 'logging', 'lzma', 'mailbox', 'marshal', 'math', 'mimetypes',
  'mmap', 'modulefinder', 'msvcrt', 'multiprocessing', 'netrc', 'nt', 'ntpath', 'nturl2path', 'numbers',
  'opcode', 'operator', 'optparse', 'os', 'pathlib', 'pdb', 'pickle', 'pickletools', 'pkgutil', 'platform',
  'plistlib', 'poplib', 'posix', 'posixpath', 'pprint', 'profile', 'profiling', 'pstats', 'pty', 'pwd',
  'py_compile', 'pyclbr', 'pydoc', 'pydoc_data', 'pyexpat', 'queue', 'quopri', 'random', 're', 'readline',
  'reprlib', 'resource', 'rlcompleter', 'runpy', 'sched', 'secrets', 'select', 'selectors', 'shelve',
  'shlex', 'shutil', 'signal', 'site', 'smtplib', 'socket', 'socketserver', 'sqlite3', 'ssl', 'stat',
  'statistics', 'string', 'stringprep', 'struct', 'subprocess', 'symtable', 'sys', 'sysconfig', 'syslog',
  'tabnanny', 'tarfile', 'tempfile', 'termios', 'textwrap', 'this', 'threading', 'time', 'timeit',
  'tkinter', 'token', 'tokenize', 'tomllib', 'trace', 'traceback', 'tracemalloc', 'tty', 'turtle',
  'turtledemo', 'types', 'typing', 'unicodedata', 'unittest', 'urllib', 'uuid', 'venv', 'warnings', 'wave',
  'weakref', 'webbrowser', 'winreg', 'winsound', 'wsgiref', 'xml', 'xmlrpc', 'zipapp', 'zipfile',
  'zipimport', 'zlib', 'zoneinfo',
]);

/** A def at module level — what `from mod import name` can bind. */
function isPythonModuleLevelDef(n: Node): boolean {
  return PYTHON_MODULE_LEVEL_KINDS.has(n.kind) && !n.qualifiedName.includes('::');
}

function parentDir(dir: string): string {
  const slash = dir.lastIndexOf('/');
  return slash < 0 ? '' : dir.slice(0, slash);
}

function joinRel(dir: string, rel: string): string {
  return dir ? `${dir}/${rel}` : rel;
}

/** Whether `dir` is `scope` or inside it. */
function isWithin(dir: string, scope: string): boolean {
  return scope === '' || dir === scope || dir.startsWith(`${scope}/`);
}

function pythonModuleIndex(context: ResolutionContext): PythonModuleIndex {
  let index = pythonModuleIndexes.get(context);
  if (!index) {
    index = buildPythonModuleIndex(context);
    pythonModuleIndexes.set(context, index);
  }
  return index;
}

function buildPythonModuleIndex(context: ResolutionContext): PythonModuleIndex {
  const files = new Set<string>();
  const packageDirs = new Set<string>();
  const dirs = new Set<string>(['']);
  for (const f of context.getAllFiles()) {
    const norm = f.replace(/\\/g, '/');
    if (!PYTHON_MODULE_FILE.test(norm)) continue;
    files.add(norm);
    const dir = parentDir(norm);
    if (norm === '__init__.py' || norm.endsWith('/__init__.py')) packageDirs.add(dir);
    for (let d = dir; d && !dirs.has(d); d = parentDir(d)) dirs.add(d);
  }

  // Where a service's roots may answer from: everywhere (null), only itself
  // when a package encloses it, or the nearest enclosing directory named as
  // non-project code.
  const serviceReach = (service: string): string | null => {
    if (packageDirs.has(service)) return service;
    for (let a = parentDir(service); a; a = parentDir(a)) {
      if (packageDirs.has(a)) return service;
      if (PYTHON_NON_PROJECT_DIRS.has(a.slice(a.lastIndexOf('/') + 1))) return a;
    }
    return null;
  };

  const projectRoots = new Set<string>(['']);
  const localRoots = new Map<string, string>();
  const addLocal = (root: string, reach: string): void => {
    const prior = localRoots.get(root);
    // Two claims on one root: the wider reach wins.
    if (prior === undefined || isWithin(prior, reach)) localRoots.set(root, reach);
  };
  for (const dir of packageDirs) {
    let top = dir;
    while (top && packageDirs.has(parentDir(top))) top = parentDir(top);
    if (top) addLocal(parentDir(top), parentDir(top));
  }
  // Whether `dir` is a regular package or lies inside one.
  const inPackage = (dir: string): boolean => {
    for (let d = dir; d; d = parentDir(d)) if (packageDirs.has(d)) return true;
    return false;
  };
  // The directories that hold another directory of Python.
  const withSubdirs = new Set<string>();
  for (const dir of dirs) if (dir) withSubdirs.add(parentDir(dir));
  for (const service of dirs) {
    const hasConfig =
      files.has(joinRel(service, 'setup.py')) ||
      context.fileExists(joinRel(service, 'pyproject.toml')) ||
      context.fileExists(joinRel(service, 'setup.cfg'));
    const isService = hasConfig || service === '';
    // A tool's own config file (`pytest.ini`, `pyrightconfig.json`) can sit
    // in a folder with no build config, and looking for one is six probes of
    // the disk ({@link PYTHON_TOOL_CONFIGS}). So it is looked for only where
    // it can name a folder: in one that holds another folder of Python, and
    // is no part of a package, which is not where a tool is run from. That
    // leaves out the leaves of the tree, nearly all of it, and a tree of
    // packages whole.
    if (!isService && (!withSubdirs.has(service) || inPackage(service))) continue;
    // The folder's config files, each read once. A build config is read as it
    // always was, outright, and a folder that is no service was just asked
    // for both and has neither. A tool's own file is read only if it is
    // there: a probe for a missing file is a fraction of a failed read.
    const texts = new Map<string, string | null>();
    const read = (name: string): string | null => {
      let text = texts.get(name);
      if (text === undefined) {
        const file = joinRel(service, name);
        if (name === 'pyproject.toml' || name === 'setup.cfg') text = isService ? context.readFile(file) : null;
        else text = context.fileExists(file) ? context.readFile(file) : null;
        texts.set(name, text);
      }
      return text;
    };
    if (isService) {
      const reach = service === '' ? null : serviceReach(service);
      const roots = [service];
      const src = joinRel(service, 'src');
      if (dirs.has(src) && !packageDirs.has(src)) roots.push(src);
      for (const declared of declaredPythonRoots(read, service)) {
        if (dirs.has(declared)) roots.push(declared);
      }
      for (const root of roots) {
        if (reach === null) projectRoots.add(root);
        else addLocal(root, reach);
      }
    }
    for (const written of declaredPythonImportPaths(read)) {
      const declared = pythonImportRootAt(service, written);
      if (declared === null || !dirs.has(declared.root)) continue;
      if (declared.reach === '') projectRoots.add(declared.root);
      else addLocal(declared.root, declared.reach);
    }
  }
  for (const root of projectRoots) localRoots.delete(root);
  return { files, packageDirs, dirs, projectRoots, localRoots, headsByName: new Map() };
}

/**
 * Package roots a build config declares, relative to the repo root. Only the
 * keys that mean "packages live here" are read, each in its own table:
 * setuptools `[tool.setuptools.packages.find] where` and
 * `[tool.setuptools.package-dir] "" =` (or the inline `package-dir` of
 * `[tool.setuptools]`), poetry `packages = [{ from = … }]`, hatch
 * `packages = ["src/pkg"]`, and `setup.cfg`'s `[options] package_dir` and
 * `[options.packages.find] where`. A miss only costs the namespace-package
 * case, which the `__init__.py` chain can't see either. `read` gives a file
 * of the service by name, or null.
 */
function declaredPythonRoots(read: (name: string) => string | null, service: string): string[] {
  const out: string[] = [];
  const add = (raw: string): void => {
    const dir = raw.trim().replace(/^["']|["']$/g, '').replace(/^\.(?:\/|$)/, '').replace(/\/+$/, '');
    if (!dir || dir.startsWith('..') || path.isAbsolute(dir)) return;
    out.push(joinRel(service, dir));
  };
  const toml = read('pyproject.toml');
  if (toml) {
    for (const [table, body] of iniTables(toml)) {
      if (table === 'tool.setuptools.packages.find') {
        const m = body.match(/^\s*where\s*=\s*\[([^\]]*)\]/m);
        if (m) for (const item of m[1]!.split(',')) add(item);
      } else if (table === 'tool.setuptools.package-dir') {
        const m = body.match(/^\s*["']{2}\s*=\s*["']([^"']+)["']/m);
        if (m) add(m[1]!);
      } else if (table === 'tool.setuptools') {
        const m = body.match(/package-dir\s*=\s*\{[^}]*?["']{2}\s*=\s*["']([^"']+)["']/);
        if (m) add(m[1]!);
      } else if (table === 'tool.poetry') {
        const pkgs = body.match(/^\s*packages\s*=\s*\[([\s\S]*?)\]\s*$/m);
        if (pkgs) for (const m of pkgs[1]!.matchAll(/\bfrom\s*=\s*["']([^"']+)["']/g)) add(m[1]!);
      } else if (table === 'tool.hatch.build.targets.wheel') {
        const pkgs = body.match(/^\s*packages\s*=\s*\[([^\]]*)\]/m);
        if (pkgs) {
          for (const item of pkgs[1]!.split(',')) {
            const p = item.trim().replace(/^["']|["']$/g, '');
            if (p.includes('/')) add(p.slice(0, p.lastIndexOf('/')));
          }
        }
      }
    }
  }
  const cfg = read('setup.cfg');
  if (cfg) {
    for (const [table, body] of iniTables(cfg)) {
      if (table === 'options') {
        const m = body.match(/^\s*package_dir\s*=\s*(?:\n\s+)?=\s*(\S+)\s*$/m);
        if (m) add(m[1]!);
      } else if (table === 'options.packages.find') {
        const m = body.match(/^\s*where\s*=\s*(\S+)\s*$/m);
        if (m) add(m[1]!);
      }
    }
  }
  return out;
}

/**
 * The import paths the tool configs of one folder declare, as written there:
 * pytest's `pythonpath` and Pyright's `extraPaths`, the two settings that say
 * "modules are imported from this folder" and nothing else (#3470). `import
 * helpers` in `tests/test_attr.py` is `server/helpers.py` in a project whose
 * `pyproject.toml` says `pythonpath = ["server"]`, and no `__init__.py` chain
 * or `src/` convention shows it.
 *
 * Each tool is read as it reads itself, so a setting it ignores declares
 * nothing:
 *  - pytest takes one config file, the first of `pytest.toml`, `.pytest.toml`,
 *    `pytest.ini` and `.pytest.ini` that exists, whatever it holds, then
 *    `pyproject.toml` with a `[tool.pytest]` or `[tool.pytest.ini_options]`
 *    table, `tox.ini` with `[pytest]`, `setup.cfg` with `[tool:pytest]`.
 *  - Pyright and BasedPyright take `pyrightconfig.json`, and their
 *    `pyproject.toml` tables only without one. The `extraPaths` of one
 *    execution environment are that environment's, and are not read.
 *
 * `read` gives a file of the folder by name, or null. Exported for the tests.
 */
export function declaredPythonImportPaths(read: (name: string) => string | null): string[] {
  const out: string[] = [];
  for (const written of [...pytestPythonPath(read), ...pyrightExtraPaths(read)]) {
    if (written && !out.includes(written)) out.push(written);
  }
  return out;
}

/**
 * The config files of the tools themselves, which {@link
 * declaredPythonImportPaths} reads beside the two build configs. For the top
 * of the project a sync asks the disk for these, not its memo of what exists,
 * so that one added there since the last sync is found by the next.
 */
export const PYTHON_TOOL_CONFIGS: ReadonlySet<string> = new Set([
  'pytest.toml', '.pytest.toml', 'pytest.ini', '.pytest.ini', 'tox.ini', 'pyrightconfig.json',
]);

/** The bodies of the tables of `content` named one of `names`; none for a file that is not there. */
function tableBodies(content: string | null, names: readonly string[]): string[] {
  if (!content) return [];
  return iniTables(content).filter(([name]) => names.includes(name)).map(([, body]) => body);
}

/** pytest's `pythonpath`, from the one config file pytest takes ({@link declaredPythonImportPaths}). */
function pytestPythonPath(file: (name: string) => string | null): string[] {
  const toml = (bodies: string[]): string[] => bodies.flatMap((body) => tomlPathList(body, 'pythonpath', true));
  const ini = (bodies: string[]): string[] => bodies.flatMap((body) => iniPathList(body));
  for (const name of ['pytest.toml', '.pytest.toml']) {
    const text = file(name);
    if (text !== null) return toml(tableBodies(text, ['pytest']));
  }
  for (const name of ['pytest.ini', '.pytest.ini']) {
    const text = file(name);
    if (text !== null) return ini(tableBodies(text, ['pytest']));
  }
  // The other three are pytest's only with its table in them.
  const pyproject = tableBodies(file('pyproject.toml'), ['tool.pytest', 'tool.pytest.ini_options']);
  if (pyproject.length > 0) return toml(pyproject);
  const tox = tableBodies(file('tox.ini'), ['pytest']);
  if (tox.length > 0) return ini(tox);
  return ini(tableBodies(file('setup.cfg'), ['tool:pytest']));
}

/** Pyright's and BasedPyright's project-wide `extraPaths` ({@link declaredPythonImportPaths}). */
function pyrightExtraPaths(file: (name: string) => string | null): string[] {
  const json = file('pyrightconfig.json');
  if (json !== null) {
    // Pyright reads it as JSON with comments and trailing commas.
    const config: unknown = parseJsonc(json, [], { allowTrailingComma: true });
    const extra = config && typeof config === 'object' ? (config as { extraPaths?: unknown }).extraPaths : null;
    return Array.isArray(extra) ? extra.filter((item): item is string => typeof item === 'string') : [];
  }
  return tableBodies(file('pyproject.toml'), ['tool.pyright', 'tool.basedpyright']).flatMap((body) =>
    tomlPathList(body, 'extraPaths', false)
  );
}

/** Where the value of each key {@link tomlPathList} reads starts, on a line of a table body. */
const TOML_PATH_KEYS = {
  pythonpath: /^[ \t]*["']?pythonpath["']?[ \t]*=[ \t]*/m,
  extraPaths: /^[ \t]*["']?extraPaths["']?[ \t]*=[ \t]*/m,
};

/**
 * The strings of the TOML value of `key` in a table body: the items of an
 * array, which may run over lines with comments and a trailing comma, or,
 * where `splitString` says a plain string is a space-separated list (pytest's
 * `ini_options`, kept in the form of the INI file they replace), its words.
 */
function tomlPathList(body: string, key: 'pythonpath' | 'extraPaths', splitString: boolean): string[] {
  const at = TOML_PATH_KEYS[key].exec(body);
  if (!at) return [];
  let i = at.index + at[0].length;
  /** The string that starts at `i`, leaving `i` past it; null where there is none on that line. */
  const string = (): string | null => {
    const quote = body[i];
    if ((quote !== '"' && quote !== "'") || body.startsWith(quote.repeat(3), i)) return null;
    let value = '';
    for (i++; i < body.length; i++) {
      const ch = body[i]!;
      if (ch === quote) {
        i++;
        return value;
      }
      if (ch === '\n' || ch === '\r') return null;
      // A basic string escapes a backslash or a quote; a literal one escapes nothing.
      value += ch === '\\' && quote === '"' ? body[++i] ?? '' : ch;
    }
    return null;
  };
  if (body[i] !== '[') {
    const one = splitString ? string() : null;
    return one === null ? [] : one.split(/\s+/).filter(Boolean);
  }
  const out: string[] = [];
  for (i++; i < body.length && body[i] !== ']'; ) {
    const ch = body[i]!;
    if (ch === '#') {
      while (i < body.length && body[i] !== '\n') i++;
    } else if (ch === ',' || ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i++;
    } else {
      const item = string();
      // Anything else is no path list: keep what was read.
      if (item === null) break;
      out.push(item);
    }
  }
  return out;
}

/**
 * The paths of the INI value of `pythonpath` in a section body, as pytest
 * reads a list of paths: split on spaces, over the indented lines that
 * continue the value, with quotes around a path that has a space. A comment
 * is a line of its own; what follows ` #` on a line is dropped too, which
 * costs a folder with that name and never adds one.
 */
function iniPathList(body: string): string[] {
  const value = /^pythonpath[ \t]*[=:](.*(?:\r?\n[ \t]+.*)*)/m.exec(body);
  if (!value) return [];
  const out: string[] = [];
  for (const line of value[1]!.split(/\r?\n/)) {
    const text = line.trim();
    if (text.startsWith('#') || text.startsWith(';')) continue;
    for (const word of text.replace(/\s[#;].*$/, '').matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) {
      out.push(word[1] ?? word[2] ?? word[3]!);
    }
  }
  return out;
}

/**
 * The root a declared import path names, and the folder whose code it
 * answers. `written` is relative to `service`, the folder of the config, and
 * may climb out of it (`../code` in `tests/pytest.ini`) but not out of the
 * repo; an absolute path, a home folder or a variable names nothing the index
 * holds. The config governs the code of its own folder, so that is the reach
 * (the whole project, for a config at the top), except for a path through a
 * folder named as non-project code ({@link PYTHON_NON_PROJECT_DIRS}):
 * `pythonpath = ["tests/support"]` puts the helpers of the tests on the path
 * of the tests, and must not make `tests/support/requests.py` the
 * application's `requests`. Null for a path that names no folder of the repo.
 */
function pythonImportRootAt(service: string, written: string): { root: string; reach: string } | null {
  const rel = written.trim().replace(/\\/g, '/');
  if (!rel || rel.startsWith('/') || rel.startsWith('~') || /^[A-Za-z]:/.test(rel) || rel.includes('$')) return null;
  const joined = path.posix.normalize(joinRel(service, rel)).replace(/\/+$/, '');
  if (joined === '..' || joined.startsWith('../')) return null;
  const root = joined === '.' ? '' : joined;
  let reach = service;
  if (isWithin(root, service)) {
    const below = service ? root.slice(service.length + 1) : root;
    let at = service;
    for (const segment of below.split('/')) {
      if (!segment) break;
      at = joinRel(at, segment);
      if (PYTHON_NON_PROJECT_DIRS.has(segment)) {
        reach = at;
        break;
      }
    }
  }
  return { root, reach };
}

/**
 * `[table]` sections of a TOML / INI file, with the body under each. A TOML
 * `[[array.of.tables]]` header ends the table before it and is kept under its
 * doubled brackets, so that no key of one of its entries reads as a key of
 * the table above it.
 */
function iniTables(content: string): Array<[string, string]> {
  // A service's `pyproject.toml` is asked for its tables three times in a
  // row: for package roots, for pytest and for Pyright.
  if (lastIniTables?.content === content) return lastIniTables.tables;
  const out: Array<[string, string]> = [];
  const headers = [...content.matchAll(/^[ \t]*(\[\[[^\[\]\n]+\]\]|\[[^\[\]\n]+\])[ \t]*(?:#.*)?$/gm)];
  headers.forEach((h, i) => {
    const end = i + 1 < headers.length ? headers[i + 1]!.index! : content.length;
    const header = h[1]!;
    const name = header.replace(/^\[+|\]+$/g, '').trim().replace(/["']/g, '');
    out.push([header.startsWith('[[') ? `[[${name}]]` : name, content.slice(h.index! + h[0].length, end)]);
  });
  lastIniTables = { content, tables: out };
  return out;
}

/** The last file {@link iniTables} split, and its tables. */
let lastIniTables: { content: string; tables: Array<[string, string]> } | null = null;

/**
 * The module file at `base` (dir-relative path), in Python's own order: a
 * regular package `base/__init__.py` beats a module `base.py`; a bare
 * directory (a namespace portion) has no file of its own.
 */
function pythonModuleAt(base: string, index: PythonModuleIndex): string | null {
  const init = joinRel(base, '__init__.py');
  if (index.files.has(init)) return init;
  return index.files.has(`${base}.py`) ? `${base}.py` : null;
}

/**
 * The module file for the dotted path `relPath` (slash-joined) under `root`,
 * walking it the way the import system does: every prefix must be a package
 * — regular, or a namespace directory — so a prefix that is a plain module
 * (`pkg/sub.py` with no `pkg/sub/__init__.py`) ends the walk, and
 * `pkg.sub.x` does not exist even if `pkg/sub/x.py` does.
 */
function pythonModuleUnder(root: string, relPath: string, index: PythonModuleIndex): string | null {
  const parts = relPath.split('/');
  let base = root;
  for (let i = 0; i < parts.length - 1; i++) {
    base = joinRel(base, parts[i]!);
    if (index.files.has(joinRel(base, '__init__.py'))) continue;
    if (index.files.has(`${base}.py`) || !index.dirs.has(base)) return null;
  }
  return pythonModuleAt(joinRel(root, relPath), index);
}

/** How `root` provides the top-level name `head`: concretely, as a namespace portion, or not at all. */
function pythonHeadKind(root: string, head: string, index: PythonModuleIndex): 'concrete' | 'namespace' | null {
  const base = joinRel(root, head);
  if (pythonModuleAt(base, index)) return 'concrete';
  return index.dirs.has(base) ? 'namespace' : null;
}

/** Every root (project or local) providing the top-level name `head`, by kind. */
function pythonRootHeads(head: string, index: PythonModuleIndex): { concrete: string[]; namespace: string[] } {
  let heads = index.headsByName.get(head);
  if (!heads) {
    heads = { concrete: [], namespace: [] };
    for (const root of [...index.projectRoots, ...index.localRoots.keys()]) {
      const kind = pythonHeadKind(root, head, index);
      if (kind) heads[kind].push(root);
    }
    index.headsByName.set(head, heads);
  }
  return heads;
}

/**
 * Resolve a Python import specifier to the file of the module it names —
 * `pkg.sub.mod` → `pkg/sub/mod.py`, `pkg` → `pkg/__init__.py`, `..sibling`
 * relative to `fromFile`'s package. Null when the module isn't in the index,
 * when a relative import climbs above its top-level package, or when two
 * project roots that don't contain the importer both provide it.
 */
function resolvePythonModule(
  specifier: string,
  fromFile: string,
  context: ResolutionContext
): string | null {
  if (!/^\.*[\w.]*$/.test(specifier) || specifier === '') return null;
  const index = pythonModuleIndex(context);
  const importerDir = parentDir(fromFile.replace(/\\/g, '/'));

  // Relative: leading dots are package levels (one dot = the importer's own
  // package), the rest a dotted path below it.
  const dots = specifier.length - specifier.replace(/^\.+/, '').length;
  if (dots > 0) {
    let base = importerDir;
    for (let level = 1; level < dots; level++) {
      // Python refuses to climb out of the top-level package ("attempted
      // relative import beyond top-level package"). Only a regular package
      // proves where the top is; a namespace package's boundary is unknown.
      if (index.packageDirs.has(base) && !index.packageDirs.has(parentDir(base))) return null;
      if (!base) return null;
      base = parentDir(base);
    }
    const rest = specifier.slice(dots);
    if (rest) return pythonModuleUnder(base, rest.replace(/\./g, '/'), index);
    // `from . import x` — the package itself, i.e. its `__init__.py`.
    const init = joinRel(base, '__init__.py');
    return index.files.has(init) ? init : null;
  }

  const relPath = specifier.replace(/\./g, '/');
  const head = specifier.split('.')[0]!;

  // Roots that contain the importer, nearest first — the ones Python would
  // search for this file before any other.
  const containing: string[] = [];
  for (let dir: string | null = importerDir; dir !== null; dir = dir ? parentDir(dir) : null) {
    const isRoot =
      index.projectRoots.has(dir) ||
      index.localRoots.has(dir) ||
      (!index.packageDirs.has(dir) &&
        (dir === importerDir || importerDir === joinRel(dir, head) || importerDir.startsWith(`${joinRel(dir, head)}/`)));
    if (isRoot) containing.push(dir);
  }

  // A root containing the importer is on its path: the nearest one that holds
  // the module answers. If one holds `head` itself as a regular package or
  // module but not the rest of the path, Python stops there too.
  let headIsLocal = false;
  for (const root of containing) {
    const hit = pythonModuleUnder(root, relPath, index);
    if (hit) return hit;
    if (pythonHeadKind(root, head, index) === 'concrete') headIsLocal = true;
  }
  if (headIsLocal) return null;

  // Otherwise a root elsewhere whose reach includes the importer, as
  // `sys.path` would rank them: a root holding `head` concretely shadows any
  // namespace portion, and either way the answer must be unambiguous.
  const heads = pythonRootHeads(head, index);
  const reaches = (root: string): boolean =>
    !containing.includes(root) &&
    (index.projectRoots.has(root) || isWithin(importerDir, index.localRoots.get(root)!));
  const concrete = heads.concrete.filter(reaches);
  if (concrete.length > 0) {
    return concrete.length === 1 ? pythonModuleUnder(concrete[0]!, relPath, index) : null;
  }
  let found: string | null = null;
  for (const root of heads.namespace) {
    if (!reaches(root)) continue;
    const hit = pythonModuleUnder(root, relPath, index);
    if (!hit) continue;
    if (found !== null && found !== hit) return null;
    found = hit;
  }
  return found ?? pythonModuleOfScript(specifier, relPath, fromFile, importerDir, index, context);
}

/**
 * The module only a script's own `sys.path[0]` provides, which no root does:
 * `from test import TestCase` in `modules/vs/tests/with_a.py`, with the runner
 * `modules/vs/test.py` above it, or `from pysim import HashTable` in
 * `tools/an/pysim_test.py`, beside `tools/an/pysim.py` in a folder that also
 * holds an `__init__.py`. Nothing in the tree says such a folder is on the path,
 * and a file of a real package means the top-level module instead, so the folder
 * has to earn it. A stdlib name never does. A module that imports its own name
 * wraps the real one, which that name then means, for its neighbours and for
 * itself. Otherwise what proves the module is what the importer takes from it:
 * every name must be one the file defines at module level. A plain `import
 * utils` or a star import takes no name, so it proves nothing and stays
 * unresolved. Nearest folder first, the importer's own included; a package above
 * it is no root, so it is passed over.
 */
function pythonModuleOfScript(
  specifier: string,
  relPath: string,
  fromFile: string,
  importerDir: string,
  index: PythonModuleIndex,
  context: ResolutionContext
): string | null {
  if (PYTHON_STDLIB_MODULES.has(specifier.split('.')[0]!)) return null;
  const taken = importsFrom(context.getImportMappings(fromFile, 'python'), specifier)
    .filter((imp) => !imp.isNamespace)
    .map((imp) => imp.exportedName);
  if (taken.length === 0) return null;
  for (let dir = importerDir; dir; dir = parentDir(dir)) {
    if (dir !== importerDir && index.packageDirs.has(dir)) continue;
    const file = pythonModuleUnder(dir, relPath, index);
    if (!file || importsFrom(context.getImportMappings(file, 'python'), specifier).length > 0) continue;
    const defined = new Set(context.getNodesInFile(file).filter(isPythonModuleLevelDef).map((n) => n.name));
    if (taken.every((name) => defined.has(name))) return file;
  }
  return null;
}

/**
 * A digest of the Python root set — each root with its tier and reach. A
 * change here can move the answer for any import anywhere, so sync re-opens
 * every Python resolution when it changes. Changes below the roots (a module
 * or package added or removed) only move answers for the module names they
 * touch; see {@link pythonReopenScope}. Built fresh, not from the memo.
 */
export function pythonRootFingerprint(context: ResolutionContext): string {
  const index = buildPythonModuleIndex(context);
  if (index.files.size === 0) return '';
  const hash = crypto.createHash('sha1');
  hash.update([...index.projectRoots].sort().join('\n'));
  hash.update('\0');
  hash.update([...index.localRoots].map(([root, reach]) => `${root}\t${reach}`).sort().join('\n'));
  return hash.digest('hex');
}

/**
 * What a sync must re-open when Python files were added or removed but the
 * root set held. Each file names a module under every root containing it
 * (`pkg/sub/__init__.py` is `pkg.sub`); an already-resolved edge can move only
 * if its target is that module or inside it — shadowed (`pkg/sub/` now beats
 * `pkg/sub.py`), un-shadowed, or newly ambiguous. A changed `__init__.py` also
 * moves where a package starts for code inside it (relative imports, a
 * script's own directory), so edges FROM that directory re-open too. The
 * module names' last segments pick out the parked failures that may now
 * resolve.
 */
export function pythonReopenScope(
  context: ResolutionContext,
  changedFiles: string[]
): { targetFiles: string[]; sourceDirs: string[]; moduleLeaves: string[] } {
  const index = buildPythonModuleIndex(context);
  const roots = [...index.projectRoots, ...index.localRoots.keys()];
  const moduleNames = (file: string): string[] => {
    const out: string[] = [];
    const mod = file.replace(/(?:^|\/)__init__\.py$/, '').replace(/\.py$/, '');
    for (const root of roots) {
      if (root && !mod.startsWith(`${root}/`)) continue;
      const rel = root ? mod.slice(root.length + 1) : mod;
      if (rel) out.push(rel.replace(/\//g, '.'));
    }
    return out;
  };
  const affected = new Set<string>();
  const sourceDirs = new Set<string>();
  for (const raw of changedFiles) {
    const file = raw.replace(/\\/g, '/');
    if (!PYTHON_MODULE_FILE.test(file)) continue;
    for (const m of moduleNames(file)) affected.add(m);
    if (file === '__init__.py' || file.endsWith('/__init__.py')) sourceDirs.add(parentDir(file));
  }
  const targetFiles: string[] = [];
  for (const file of index.files) {
    const hit = moduleNames(file).some((m) => {
      for (let i = m.length; i > 0; i = m.lastIndexOf('.', i - 1)) {
        if (affected.has(m.slice(0, i))) return true;
      }
      return false;
    });
    if (hit) targetFiles.push(file);
  }
  const moduleLeaves = [...new Set([...affected].map((m) => m.slice(m.lastIndexOf('.') + 1)))];
  return { targetFiles, sourceDirs: [...sourceDirs], moduleLeaves };
}

/**
 * What an edit of these Python files can move through
 * {@link pythonModuleOfScript}: such a module binds only while it defines the
 * names its importers take, so an edit links or unlinks them though no file
 * appeared or vanished. Import nodes are named by their specifier, so each folder
 * above a module asks for the spelling that reaches it from there: a file in a
 * package folder, or a file anywhere below a plain folder that isn't a root. An
 * edit nobody imports that way re-opens nothing, however many other importers
 * the module has: `from types import ModuleType` beside `mypy/types.py` never does.
 */
export function pythonScriptModuleScope(
  context: ResolutionContext,
  editedFiles: string[]
): { targetFiles: string[]; sourceDirs: string[]; moduleLeaves: string[] } {
  const index = pythonModuleIndex(context);
  const targetFiles: string[] = [];
  const moduleLeaves: string[] = [];
  for (const raw of editedFiles) {
    const file = raw.replace(/\\/g, '/');
    if (!PYTHON_MODULE_FILE.test(file)) continue;
    const mod = file.replace(/(?:^|\/)__init__\.py$/, '').replace(/\.py$/, '');
    for (let dir = parentDir(mod); dir; dir = parentDir(dir)) {
      const specifier = mod.slice(dir.length + 1).replace(/\//g, '.');
      if (PYTHON_STDLIB_MODULES.has(specifier.split('.')[0]!)) continue;
      const importers = context.getNodesByName(specifier)
        .filter((n) => n.kind === 'import' && PYTHON_MODULE_FILE.test(n.filePath))
        .map((n) => parentDir(n.filePath));
      const reached = index.packageDirs.has(dir)
        ? importers.includes(dir)
        : !index.projectRoots.has(dir) && !index.localRoots.has(dir) &&
          importers.some((d) => d.startsWith(`${dir}/`));
      if (!reached) continue;
      targetFiles.push(file);
      moduleLeaves.push(mod.slice(mod.lastIndexOf('/') + 1));
      break;
    }
  }
  return { targetFiles, sourceDirs: [], moduleLeaves };
}

/**
 * The Python files that import one of the packages whose `__init__.py` is in
 * `initFiles`, each with the local names bound from it and what each name
 * binds to NOW (`file\0name` of the definition, `file\0` for a submodule,
 * null when it can't be said — a namespace import used as `pkg.N`). A caller
 * compares that with what the importer's edge says it bound before and
 * leaves unmoved names alone. An importer that is itself a package
 * `__init__.py` passes the binding on (`from .sub import N` re-exported), so
 * its own importers are included too, to a fixed point.
 */
export function pythonPackageImporters(
  context: ResolutionContext,
  initFiles: string[]
): Map<string, Map<string, string | null>> {
  const index = pythonModuleIndex(context);
  const packages = new Set(initFiles.map((f) => f.replace(/\\/g, '/')));
  const out = new Map<string, Map<string, string | null>>();
  const bindingNow = (imp: ImportMapping, file: string): string | null => {
    if (imp.isNamespace || imp.exportedName === '*') return null;
    const packageFile = resolveImportPath(imp.source, file, 'python', context);
    if (!packageFile) return null;
    const symbol = findExportedSymbol(
      packageFile,
      { isDefault: false, isNamespace: false, exportedName: imp.exportedName, memberName: null },
      'python',
      context,
      new Set()
    );
    if (symbol) return `${symbol.filePath}\0${symbol.name}`;
    const sub = resolveImportPath(
      imp.source.endsWith('.') ? imp.source + imp.exportedName : `${imp.source}.${imp.exportedName}`,
      file,
      'python',
      context
    );
    return sub ? `${sub}\0` : '\0';
  };
  // Candidate importers from the import nodes (named by their specifier),
  // so only files that import an edited package pay for a mapping parse.
  const importNodes = context.getNodesByKind('import').filter((n) => PYTHON_MODULE_FILE.test(n.filePath));
  for (let grew = true; grew; ) {
    grew = false;
    const candidates = new Set<string>();
    for (const n of importNodes) {
      const target = resolveImportPath(n.name, n.filePath, 'python', context);
      if (target && packages.has(target) && index.files.has(n.filePath)) candidates.add(n.filePath);
    }
    for (const file of candidates) {
      for (const imp of context.getImportMappings(file, 'python')) {
        const target = resolveImportPath(imp.source, file, 'python', context);
        if (!target || !packages.has(target) || target === file) continue;
        let names = out.get(file);
        if (!names) out.set(file, (names = new Map()));
        names.set(imp.localName, bindingNow(imp, file));
        // `import pkg.sub` is used as `pkg.sub.N`.
        if (imp.isNamespace) names.set(imp.source.split('.')[0]!, null);
        if (/(?:^|\/)__init__\.py$/.test(file) && !packages.has(file)) {
          packages.add(file);
          grew = true;
        }
      }
    }
  }
  return out;
}

/** The file node of the module `specifier` names, as seen from `fromFile`. */
function pythonModuleFileNode(specifier: string, fromFile: string, context: ResolutionContext): Node | null {
  const file = resolveImportPath(specifier, fromFile, 'python', context);
  if (!file || file === fromFile) return null;
  return context.getNodesInFile(file).find((n) => n.kind === 'file') ?? null;
}

/**
 * The names `from <file> import *` binds: the string literals of the module's
 * `__all__` when it assigns one, otherwise every public (non-`_`) name.
 * Returns null for "every public name". Memoised per context.
 */
const pythonStarExportMemos = new WeakMap<ResolutionContext, Map<string, Set<string> | null>>();

function pythonStarExports(filePath: string, context: ResolutionContext): Set<string> | null {
  let memo = pythonStarExportMemos.get(context);
  if (!memo) {
    memo = new Map();
    pythonStarExportMemos.set(context, memo);
  }
  if (memo.has(filePath)) return memo.get(filePath)!;
  let names: Set<string> | null = null;
  const content = context.readFile(filePath);
  if (content && content.includes('__all__')) {
    // Locate every statement that builds `__all__` on blanked source (so a
    // docstring mention is ignored), then read the literals from the original
    // at the same offsets. Only a list written out in full is trusted: one
    // assembled from other names (`__all__ = fields_all + [...]`,
    // `__all__.extend(...)`) is unknown, and falls back to the public names.
    const code = stripCommentsForRegex(content, 'python');
    let literal = true;
    const collected = new Set<string>();
    for (const m of code.matchAll(/^[ \t]*__all__\b[ \t]*(\.|\+=|=|:[^=\n]*=)?[ \t]*(.?)/gm)) {
      const open = m.index! + m[0].length - 1;
      const bracket = m[2];
      const close = bracket === '[' ? code.indexOf(']', open) : bracket === '(' ? code.indexOf(')', open) : -1;
      const assigns = m[1] !== undefined && m[1] !== '.';
      const tail = close < 0 ? '' : code.slice(close + 1, code.indexOf('\n', close) < 0 ? undefined : code.indexOf('\n', close));
      if (!assigns || close < 0 || tail.trim() !== '') {
        literal = false;
        break;
      }
      for (const lit of content.slice(open, close).matchAll(/["']([A-Za-z_]\w*)["']/g)) collected.add(lit[1]!);
    }
    if (literal && collected.size > 0) names = collected;
  }
  memo.set(filePath, names);
  return names;
}

function pythonStarAllows(filePath: string, name: string, context: ResolutionContext): boolean {
  const names = pythonStarExports(filePath, context);
  return names ? names.has(name) : !name.startsWith('_');
}

/**
 * C and C++ standard library header names (without delimiters).
 * Used by isExternalImport to filter system includes from resolution.
 */
const C_CPP_STDLIB_HEADERS = new Set([
  // C standard library headers
  'assert.h', 'complex.h', 'ctype.h', 'errno.h', 'fenv.h', 'float.h',
  'inttypes.h', 'iso646.h', 'limits.h', 'locale.h', 'math.h', 'setjmp.h',
  'signal.h', 'stdalign.h', 'stdarg.h', 'stdatomic.h', 'stdbool.h',
  'stddef.h', 'stdint.h', 'stdio.h', 'stdlib.h', 'stdnoreturn.h',
  'string.h', 'tgmath.h', 'threads.h', 'time.h', 'uchar.h', 'wchar.h',
  'wctype.h',
  // C++ C-library wrappers (cname form)
  'cassert', 'ccomplex', 'cctype', 'cerrno', 'cfenv', 'cfloat',
  'cinttypes', 'ciso646', 'climits', 'clocale', 'cmath', 'csetjmp',
  'csignal', 'cstdalign', 'cstdarg', 'cstdbool', 'cstddef', 'cstdint',
  'cstdio', 'cstdlib', 'cstring', 'ctgmath', 'ctime', 'cuchar',
  'cwchar', 'cwctype',
  // C++ STL headers
  'algorithm', 'any', 'array', 'atomic', 'barrier', 'bit', 'bitset',
  'charconv', 'chrono', 'codecvt', 'compare', 'complex', 'concepts',
  'condition_variable', 'coroutine', 'deque', 'exception', 'execution',
  'expected', 'filesystem', 'format', 'forward_list', 'fstream',
  'functional', 'future', 'generator', 'initializer_list', 'iomanip',
  'ios', 'iosfwd', 'iostream', 'istream', 'iterator', 'latch',
  'limits', 'list', 'locale', 'map', 'mdspan', 'memory', 'memory_resource',
  'mutex', 'new', 'numbers', 'numeric', 'optional', 'ostream', 'print',
  'queue', 'random', 'ranges', 'ratio', 'regex', 'scoped_allocator',
  'semaphore', 'set', 'shared_mutex', 'source_location', 'span',
  'spanstream', 'sstream', 'stack', 'stacktrace', 'stdexcept',
  'stdfloat', 'stop_token', 'streambuf', 'string', 'string_view',
  'strstream', 'syncstream', 'system_error', 'thread', 'tuple',
  'type_traits', 'typeindex', 'typeinfo', 'unordered_map',
  'unordered_set', 'utility', 'valarray', 'variant', 'vector',
  'version',
]);

/**
 * Languages whose imports are ES-module specifiers, extracted by
 * `extractJSImports` and therefore classified by the same bare-specifier /
 * alias / workspace rules. Svelte, Vue and Astro belong here: an SFC imports
 * inside its `<script>` block (Astro: the `---` frontmatter) with exactly the
 * same syntax, and leaving them out made `isExternalImport` answer "not
 * external" for every npm specifier in an SFC.
 */
export const ESM_IMPORT_LANGUAGES: ReadonlySet<Language> = new Set<Language>([
  'typescript', 'tsx', 'javascript', 'jsx', 'arkts', 'svelte', 'vue', 'astro',
]);

/**
 * Check if an import is external (npm package, etc.)
 *
 * `context` is consulted for project-defined path aliases
 * (tsconfig/jsconfig `paths`). Without that check, custom prefixes
 * like `@components/*` would fail the bare-specifier heuristic and
 * be classified as external before alias resolution can run.
 *
 * `aliasPrefixes: false` skips that check, for a caller that has already
 * asked `resolveImportPath` whether an alias maps the specifier to a file.
 * Matching a prefix proves nothing by itself: a catch-all `"*"` pattern
 * (`"*": ["./typings/*"]`) has an empty prefix and matches every package.
 *
 * `fromFile`, the importing file, lets a package another package depends on
 * by path (`"acme-shared": "file:../common"`) count as the project's for the
 * files under the manifest that declares it (#2456).
 */
export function isExternalImport(
  importPath: string,
  language: Language,
  context?: ResolutionContext,
  options: { aliasPrefixes?: boolean; fromFile?: string } = {}
): boolean {
  // Relative imports are not external
  if (importPath.startsWith('.')) {
    return false;
  }

  // Workspace-member imports (`@scope/ui`, `@scope/ui/widgets`) are LOCAL to
  // a monorepo even though they look like bare npm specifiers. Consult the
  // workspace map first so they aren't misclassified as external (#629). The
  // map is null for single-package repos, so this is a no-op there.
  const workspaces = context?.getWorkspacePackages?.();
  if (workspaces && resolveWorkspaceImport(importPath, workspaces, options.fromFile)) {
    return false;
  }

  // Common external patterns
  if (ESM_IMPORT_LANGUAGES.has(language)) {
    // Node built-ins
    if (['fs', 'path', 'os', 'crypto', 'http', 'https', 'url', 'util', 'events', 'stream', 'child_process', 'buffer'].includes(importPath)) {
      return true;
    }
    // Project-defined alias prefix? Treat as local. A catch-all `"*"` has no
    // prefix and matches `react` too: what it names is left to
    // resolveFromOwnConfig, which keeps the app's packages out.
    const aliases = options.aliasPrefixes === false ? null : context?.getProjectAliases?.();
    if (aliases) {
      for (const pat of aliases.patterns) {
        if (pat.prefix !== '' && importPath.startsWith(pat.prefix)) return false;
      }
    }
    // Scoped packages or bare specifiers that don't start with aliases
    if (!importPath.startsWith('@/') && !importPath.startsWith('~/') && !importPath.startsWith('src/')) {
      // Likely an npm package
      return true;
    }
  }

  if (language === 'python') {
    // Standard library modules
    const stdLibs = ['os', 'sys', 'json', 're', 'math', 'datetime', 'collections', 'typing', 'pathlib', 'logging'];
    if (stdLibs.includes(importPath.split('.')[0]!)) {
      return true;
    }
  }

  if (language === 'go') {
    // Relative imports (rare in idiomatic Go but the grammar allows them).
    if (importPath.startsWith('.')) {
      return false;
    }
    // In-module imports look like `<module-path>/sub/pkg` — local to
    // this project. Without the module-path check we'd flag every
    // cross-package call in a Go monorepo as external (issue #388) — and,
    // for a module whose go.mod is below the root or beside other modules,
    // every import of it (#2322).
    if (context?.getGoPackageDir?.(importPath) != null) {
      return false;
    }
    // `internal/` packages stay local even when go.mod is missing —
    // preserves the pre-#388 escape hatch for repos without a parsed module path.
    if (importPath.includes('/internal/')) {
      return false;
    }
    // Anything else is the Go standard library or a third-party module.
    return true;
  }

  if (language === 'c' || language === 'cpp') {
    // C/C++ standard library headers — both C-style (<stdio.h>) and
    // C++-style (<cstdio>, <vector>) forms. Checked against the import
    // path (which the extractor strips of <> or "" delimiters).
    if (C_CPP_STDLIB_HEADERS.has(importPath)) return true;
    // C++ headers without .h extension (e.g. "vector", "string")
    const withoutExt = importPath.replace(/\.h$/, '');
    if (C_CPP_STDLIB_HEADERS.has(withoutExt)) return true;
  }

  return false;
}

/**
 * Resolve a relative import
 */
function resolveRelativeImport(
  importPath: string,
  fromDir: string,
  language: Language,
  context: ResolutionContext
): string | null {
  const projectRoot = context.getProjectRoot();
  const extensions = EXTENSION_RESOLUTION[language] || [];

  // Try the path as-is first
  const basePath = path.resolve(fromDir, importPath);
  const relativePath = path.relative(projectRoot, basePath).replace(/\\/g, '/');

  // Try each extension. `require('..')` up to the project root is its `index.js`.
  let mainTried = false;
  for (const ext of extensions) {
    if (relativePath === '' && !ext.startsWith('/')) continue;
    // A directory's `package.json` `main` comes before its index files, as
    // Node loads a directory (#2964).
    if (ext.startsWith('/') && !mainTried && FOLDER_MAIN_LANGUAGES.has(language)) {
      mainTried = true;
      const main = relativeDirectoryMain(relativePath, language, context);
      if (main) return main;
    }
    const candidatePath = relativePath === '' ? ext.slice(1) : relativePath + ext;
    if (context.fileExists(candidatePath)) {
      return candidatePath;
    }
  }

  // Try without extension (might already have one)
  if (context.fileExists(relativePath)) {
    return relativePath;
  }

  return findSourceForEmittedSpecifier(relativePath, language, context);
}

/**
 * The importers whose relative import of a folder reads the folder's
 * `package.json` `main`, as Node and the bundlers do. Nix (`/default.nix`),
 * Python (`/__init__.py`) and the rest load a folder their own way.
 */
const FOLDER_MAIN_LANGUAGES: ReadonlySet<Language> = new Set<Language>(['javascript', 'typescript', 'tsx', 'jsx']);

/** A `package.json`'s `main`, trimmed; null when it has none or doesn't parse. A leading byte-order mark is skipped, as Node skips it. */
export function packageJsonMain(text: string): string | null {
  let main: unknown;
  try {
    main = (JSON.parse(text.replace(/^\uFEFF/, '')) as { main?: unknown } | null)?.main;
  } catch {
    return null;
  }
  return typeof main === 'string' && main.trim() ? main.trim() : null;
}

/**
 * The indexed file a directory's `package.json` names as `main`: fastify's
 * tests `require('..')` for the root's `"main": "fastify.js"`. Null when the
 * directory has no manifest, no `main`, or one outside the project. A
 * manifest it reads joins the module-config snapshot, so a sync after an
 * edit to its `main` resolves the folder's importers again.
 */
function relativeDirectoryMain(dir: string, language: Language, context: ResolutionContext): string | null {
  const manifestPath = dir === '' ? 'package.json' : `${dir}/package.json`;
  const manifest = context.readFile(manifestPath);
  if (!manifest) return null;
  context.noteModuleConfigFile?.(manifestPath);
  const main = packageJsonMain(manifest);
  if (!main) return null;
  const entry = path.posix.normalize(path.posix.join(dir, main));
  if (entry.startsWith('..') || entry === '.') return null;
  return indexedTarget(entry, language, context);
}

/**
 * TypeScript under `moduleResolution: node16 | nodenext | bundler` writes the
 * EMITTED extension in the specifier (`import x from './util.js'` for
 * `util.ts`, `.mjs` for `.mts`, `.cjs` for `.cts`), and the source file with that
 * exact name never exists in the repo. Without this remap the import resolver
 * returned null for every such import, so each imported name fell through to
 * bare-name matching: a method wrapping the same-named helper it imports
 * (`renderDockStyles() { return renderDockStyles() }`) resolved to ITSELF, and
 * any repo-wide same-named symbol could win the cross-module edge.
 */
const EMITTED_TO_SOURCE_EXTENSIONS: ReadonlyArray<readonly [RegExp, readonly string[]]> = [
  [/\.js$/, ['.ts', '.tsx', '.d.ts']],
  [/\.jsx$/, ['.tsx']],
  [/\.mjs$/, ['.mts', '.d.mts']],
  [/\.cjs$/, ['.cts', '.d.cts']],
];

function findSourceForEmittedSpecifier(
  relativePath: string,
  language: Language,
  context: ResolutionContext,
  exists: (file: string) => boolean = (file) => context.fileExists(file)
): string | null {
  if (!EMITTED_SPECIFIER_LANGUAGES.has(language)) return null;
  for (const [emitted, sources] of EMITTED_TO_SOURCE_EXTENSIONS) {
    if (!emitted.test(relativePath)) continue;
    const stem = relativePath.replace(emitted, '');
    for (const ext of sources) {
      const candidate = stem + ext;
      if (exists(candidate)) return candidate;
    }
    return null;
  }
  return null;
}

/** Languages whose import specifiers can name the emitted `.js` of a `.ts` source. */
const EMITTED_SPECIFIER_LANGUAGES: ReadonlySet<string> = new Set([
  'typescript', 'tsx', 'javascript', 'jsx', 'vue', 'svelte', 'astro', 'arkts',
]);

/**
 * Resolve an aliased/absolute import.
 *
 * Tries, in order:
 *   1. Project-defined `compilerOptions.paths` (tsconfig/jsconfig).
 *      Each pattern can have multiple replacements; tried in tsconfig
 *      priority order with extension permutations.
 *   2. The legacy hard-coded fallback list (`@/`, `~/`, `src/`, ...)
 *      for projects that have aliases but no tsconfig paths block.
 *   3. Direct path lookup (with extensions).
 */
function resolveAliasedImport(
  importPath: string,
  projectRoot: string,
  language: Language,
  context: ResolutionContext,
  fromFile?: string
): string | null {
  const tryWithExt = (basePath: string): string | null => tryWithExtensions(basePath, language, context);

  // 1. tsconfig/jsconfig paths: the config nearest the importing file (an
  //    app of a monorepo keeps its own `@/*`), then the project root's.
  const nearest = fromFile ? context.getNearestAliases?.(fromFile) : null;
  const rootMap = context.getProjectAliases?.();
  for (const aliasMap of nearest && nearest !== rootMap ? [nearest, rootMap] : [rootMap]) {
    if (!aliasMap) continue;
    const candidates = applyAliases(importPath, aliasMap, projectRoot);
    for (const c of candidates) {
      const hit = tryWithExt(c);
      if (hit) return hit;
    }
  }

  // 1.5 Workspace packages and path dependencies: the entry the package's
  //     manifest declares for the import (#2502), else the member's
  //     directory (`@scope/ui/widgets` → `packages/ui/widgets`), where the
  //     extension/index permutations find its barrel (#629). A path into the
  //     package's build output the index lacks (`@acme/utils/lib/path`) is
  //     read as the source it is built from (`src/path.ts`), as a declared
  //     entry is, before a file only a local build left on disk.
  const workspaces = context.getWorkspacePackages?.();
  const targets = workspaces ? workspaceImportTargets(importPath, workspaces, fromFile) : null;
  if (targets) {
    const forBrowser = targets.browser.length > 0 && fromFile !== undefined && isBrowserCode(fromFile, context)
      ? declaredWorkspaceEntry({ ...targets, declared: targets.browser }, language, context)
      : null;
    if (forBrowser) return forBrowser;
    const declared = declaredWorkspaceEntry(targets, language, context);
    if (declared) return declared;
    const direct = tryWithExt(targets.directory);
    if (direct && (context.isIndexedFile?.(direct) ?? true)) return direct;
    const built = builtSourceOf(targets.directory, targets.packageDir, language, context);
    if (built) return built;
    if (direct) return direct;
  }

  // 2. Hard-coded fallback list. Kept for projects that use these
  //    conventional aliases without declaring them in tsconfig.
  const fallbackAliases: Record<string, string> = {
    '@/': 'src/',
    '~/': 'src/',
    '@src/': 'src/',
    'src/': 'src/',
    '@app/': 'app/',
    'app/': 'app/',
  };
  for (const [alias, replacement] of Object.entries(fallbackAliases)) {
    if (importPath.startsWith(alias)) {
      const hit = tryWithExt(importPath.replace(alias, replacement));
      if (hit) return hit;
    }
  }

  // 3. Direct path.
  return tryWithExt(importPath);
}

/**
 * The file `basePath` names: with the language's extensions or index files, as
 * is, or as an emitted `.js` — each spelled as the index keys it
 * (indexedSpelling).
 */
function tryWithExtensions(basePath: string, language: Language, context: ResolutionContext): string | null {
  for (const ext of EXTENSION_RESOLUTION[language] || []) {
    const candidate = indexedSpelling(basePath + ext, language);
    if (context.fileExists(candidate)) return candidate;
  }
  const asIs = indexedSpelling(basePath, language);
  if (context.fileExists(asIs)) return asIs;
  return findSourceForEmittedSpecifier(asIs, language, context);
}

/**
 * A path as the index keys its files. The alias, workspace and direct-path
 * branches join an import specifier as written, so `@/widgets/Chart/` made
 * `src/widgets/Chart//index.tsx` and `src/widgets/./Chart` made
 * `src/widgets/./Chart/index.tsx`. The disk check accepts either spelling, but
 * no file node or `files` row is keyed by it, so the import linked nothing
 * (#2577). An ES module specifier is read lexically — by Node, tsc and the
 * bundlers alike — so `.` and empty segments drop out and `..` folds, here as
 * there. A trailing slash still names a folder: `Chart/` gives
 * `Chart/index.tsx`, never `Chart.tsx`. Other languages keep the path as
 * found: a C include's `a/../b.h` follows the folder `a` on disk, symlinks
 * included.
 */
function indexedSpelling(filePath: string, language: Language): string {
  return ESM_IMPORT_LANGUAGES.has(language) && /\/\/|(?:^|\/)\.\.?(?:\/|$)/.test(filePath)
    ? path.posix.normalize(filePath)
    : filePath;
}

/**
 * The file a package's declared entry for an import lands on (#2502): the
 * first declared target, in order (`exports` by condition, then the root's
 * `main`-style fields), that the index holds, or that is build output the
 * index lacks (`dist/index.js`), read as the source it is built from
 * (`src/index.ts`). So `import`'s `./build/index.js` leads to `src/index.ts`
 * before a custom condition's `./src/browser.ts` does. Null when none holds
 * — the caller then tries the package's directory, as it did before entries
 * were read.
 */
function declaredWorkspaceEntry(targets: WorkspaceImportTargets, language: Language, context: ResolutionContext): string | null {
  for (const target of targets.declared) {
    const hit = indexedTarget(target, language, context) ?? builtSourceOf(target, targets.packageDir, language, context);
    if (hit) return hit;
  }
  return null;
}

/** A read of the page a browser gives a script: `document.title`, `window.location`. */
const BROWSER_GLOBAL_READ = /(?<![\w$.])(?:document|window)\s*[.[]/;

/**
 * Whether a file reads the browser's page, so that the `browser` condition of
 * an import is the one it runs with: react's `fixtures/flight/src/index.js`,
 * which a bundler builds for the page, takes `react-server-dom-webpack/client`
 * as `client.browser.js`, not the `node` variant a server's file gets.
 */
function isBrowserCode(file: string, context: ResolutionContext): boolean {
  const source = context.readFile(file);
  return !!source && BROWSER_GLOBAL_READ.test(blankStringContents(stripCommentsForRegex(source, 'typescript')));
}

/** `target`, build output the index lacks, as the indexed source it is built from (see builtSourcesOf); null when there is none. */
function builtSourceOf(target: string, packageDir: string, language: Language, context: ResolutionContext): string | null {
  for (const source of builtSourcesOf(target, packageDir)) {
    const hit = indexedTarget(source, language, context);
    if (hit) return hit;
  }
  return null;
}

/**
 * `target` as a file the index holds: as written, with the language's
 * extensions or index files, or as the source of an emitted `.js`. Only the
 * index counts: build output a developer has built locally is on disk, but
 * nothing links to it.
 */
function indexedTarget(target: string, language: Language, context: ResolutionContext): string | null {
  const indexed = (file: string): boolean => context.isIndexedFile?.(file) ?? context.fileExists(file);
  const asIs = indexedSpelling(target, language);
  if (indexed(asIs)) return asIs;
  for (const ext of EXTENSION_RESOLUTION[language] || []) {
    const candidate = indexedSpelling(target + ext, language);
    if (indexed(candidate)) return candidate;
  }
  return findSourceForEmittedSpecifier(asIs, language, context, indexed);
}

/** A package's build folder: `dist/`, `build/`, `lib/`, `out/`, `es/`, `esm/`, `cjs/`. */
const BUILD_ROOT = /^(?:dist|build|lib|out|output|es|esm|cjs|umd)\//;
/** The format subfolder a bundler adds below it (`dist/esm/`, `dist/types/`), or the source folder tsc mirrors (`dist/src/`). */
const BUILD_FORMAT = /^(?:esm|cjs|es|mjs|module|modules|commonjs|types|typings|umd|node|browser|src)\//;
/** An emitted file's extension, declaration files included. */
const EMITTED_EXTENSION = /(?:\.d)?\.(?:[cm]?[jt]s|[jt]sx)$/;

/**
 * The source files a package's build output may be built from,
 * extension-less, most literal first: the build folder mirrored under
 * `src/` (vite's `dist/node/index.js` → `src/node/index`), then without a
 * format subfolder (`dist/esm/index.mjs`, `dist/types/index.d.ts` →
 * `src/index`). The caller links one only if the index holds it, so a
 * mapping that is not clear links nothing. Empty for a target outside a
 * build folder.
 */
function builtSourcesOf(target: string, packageDir: string): string[] {
  const prefix = packageDir === '' ? '' : packageDir + '/';
  if (!target.startsWith(prefix)) return [];
  const inPackage = target.slice(prefix.length);
  const root = BUILD_ROOT.exec(inPackage);
  if (!root) return [];
  const mirrored = inPackage.slice(root[0].length);
  const format = BUILD_FORMAT.exec(mirrored);
  const stems = [mirrored, ...(format ? [mirrored.slice(format[0].length)] : [])]
    .map((rest) => rest.replace(EMITTED_EXTENSION, ''))
    .filter((stem) => stem !== '' && !stem.startsWith('src/'));
  return [...new Set(stems)].map((stem) => `${prefix}src/${stem}`);
}

/**
 * A bare specifier `isExternalImport` takes for a package, resolved through
 * the importing app's own tsconfig / jsconfig — the one nearest the file,
 * else the root's — as tsc and a paths-aware bundler resolve it: the most
 * specific `paths` pattern it matches (a catch-all `"*": ["./src/*"]`, an
 * alias only a nested app declares), then `baseUrl` (`"baseUrl": "src"`
 * makes `layout/MainLayout` read `src/layout/MainLayout`). CRA and Vite
 * admin templates import nearly everything this way.
 *
 * Only an indexed file binds: `fileExists` also answers for a folder and
 * for `node_modules`. A package — one the file's package.json or an
 * enclosing one declares, or a Node built-in — never binds to a project
 * module (`lodash` stays lodash even beside a `src/lodash/`), only to a
 * declaration file the project keeps for it, which is the package as tsc
 * reads it: `legacy-widgets` under `"*": ["./typings/*"]` is
 * `typings/legacy-widgets.d.ts`.
 */
function resolveFromOwnConfig(
  importPath: string,
  fromFile: string,
  language: Language,
  context: ResolutionContext
): string | null {
  const candidates = ownConfigCandidates(importPath, fromFile, language, context);
  if (!candidates) return null;
  const indexed = (file: string): boolean => context.isIndexedFile?.(file) !== false;
  if (context.isDeclaredPackage?.(importPath, fromFile) !== false) {
    if (!EXTENSION_RESOLUTION[language]?.includes('.d.ts')) return null;
    for (const candidate of candidates) {
      const declarations = `${candidate}.d.ts`;
      if (context.fileExists(declarations) && indexed(declarations)) return declarations;
    }
    return null;
  }
  for (const candidate of candidates) {
    const hit = tryWithExtensions(candidate, language, context);
    if (hit && indexed(hit)) return hit;
  }
  return null;
}

/**
 * Where the importing app's own config reads a bare specifier from (see
 * resolveFromOwnConfig), or null when it reads none. A rooted one,
 * `/imports/ui/components/icon/component`, is a path: tsc maps it through
 * `paths` (bigbluebutton's `"/*": ["*"]`, kept from its Meteor days) and
 * never reads it from `baseUrl`.
 */
function ownConfigCandidates(
  importPath: string,
  fromFile: string,
  language: Language,
  context: ResolutionContext
): string[] | null {
  if (!ESM_IMPORT_LANGUAGES.has(language) || !importPath || importPath.startsWith('//') || /^[A-Za-z][\w+.-]*:/.test(importPath)) return null;
  const config = context.getNearestAliases?.(fromFile) ?? context.getProjectAliases?.();
  if (!config) return null;
  const candidates = importPath.startsWith('/')
    ? applyAliases(importPath, config, context.getProjectRoot())
    : aliasAndBaseUrlCandidates(importPath, config, context.getProjectRoot());
  return candidates.length > 0 ? candidates : null;
}

/**
 * Whether a bare specifier names one of the project's files through the
 * importing app's own config: its `paths` or `baseUrl` map it to a file the
 * index holds, and no package the app declares goes by it
 * (`layout/MainLayout` under `"baseUrl": "src"`). Not a name that maps to
 * nothing yet: under `"baseUrl": "."` an undeclared `express` is far likelier
 * a package the manifest leaves out than a module still to come.
 */
function namesOwnConfigModule(importPath: string, fromFile: string, language: Language, context: ResolutionContext): boolean {
  return context.isDeclaredPackage?.(importPath, fromFile) === false &&
    resolveImportPath(importPath, fromFile, language, context) !== null;
}

/**
 * The Clang compilation databases a project can have, relative to its root,
 * the first one found being the one read.
 */
export const CPP_COMPILE_DB_FILES = [
  'compile_commands.json',
  'build/compile_commands.json',
  'cmake-build-debug/compile_commands.json',
  'cmake-build-release/compile_commands.json',
  'out/compile_commands.json',
] as const;

/**
 * The C/C++ include search directories a project's compile_commands.json
 * names, by its -I and -isystem flags, relative to projectRoot.
 * Returns null if no compilation database is found (so the heuristic
 * fallback can run). Returns an array (possibly empty) otherwise.
 */
export function loadCppIncludeDirsFromCompileDB(projectRoot: string): string[] | null {
  for (const file of CPP_COMPILE_DB_FILES) {
    const dbPath = path.join(projectRoot, file);
    if (fs.statSync(dbPath, { throwIfNoEntry: false })?.isFile()) return readCompileDbIncludeDirs(dbPath, projectRoot);
  }
  return null;
}

/** The include directories the compilation database at `dbPath` names; null when it can't be read. */
export function readCompileDbIncludeDirs(dbPath: string, projectRoot: string): string[] | null {
  try {
    const content = fs.readFileSync(dbPath, 'utf-8');
    const entries = JSON.parse(content) as Array<{
      directory: string;
      command?: string;
      arguments?: string[];
    }>;
    if (!Array.isArray(entries)) return null;

    const dirSet = new Set<string>();
    for (const entry of entries) {
      const dir = entry.directory || projectRoot;
      const args = entry.arguments || (entry.command ? shlexSplit(entry.command) : []);
      for (let i = 0; i < args.length; i++) {
        const arg = args[i]!;
        let includeDir: string | undefined;
        // -I<dir> (no space)
        if (arg.startsWith('-I') && arg.length > 2) {
          includeDir = arg.substring(2);
        }
        // -isystem <dir> (space-separated)
        else if ((arg === '-isystem' || arg === '-I') && i + 1 < args.length) {
          includeDir = args[i + 1];
          i++; // skip next arg
        }
        if (includeDir) {
          // Normalize: resolve relative to the compilation directory
          const absPath = path.isAbsolute(includeDir)
            ? includeDir
            : path.resolve(dir, includeDir);
          const relPath = path.relative(projectRoot, absPath).replace(/\\/g, '/');
          // Skip system directories and paths outside the project
          // (relative paths starting with .. or absolute paths like
          // /usr/include or C:\usr on Windows)
          if (!relPath.startsWith('..') && relPath.length > 0 && !path.isAbsolute(relPath)) {
            dirSet.add(relPath);
          }
        }
      }
    }
    return Array.from(dirSet);
  } catch {
    return null;
  }
}

/**
 * Minimal shlex-style split for compiler command strings.
 * Handles double-quoted and single-quoted arguments.
 */
function shlexSplit(cmd: string): string[] {
  const result: string[] = [];
  let i = 0;
  while (i < cmd.length) {
    // Skip whitespace
    while (i < cmd.length && /\s/.test(cmd[i]!)) i++;
    if (i >= cmd.length) break;
    const ch = cmd[i]!;
    if (ch === '"') {
      i++;
      let arg = '';
      while (i < cmd.length && cmd[i] !== '"') {
        if (cmd[i] === '\\' && i + 1 < cmd.length) { i++; arg += cmd[i]; }
        else { arg += cmd[i]; }
        i++;
      }
      i++; // closing quote
      result.push(arg);
    } else if (ch === "'") {
      i++;
      let arg = '';
      while (i < cmd.length && cmd[i] !== "'") { arg += cmd[i]; i++; }
      i++; // closing quote
      result.push(arg);
    } else {
      let arg = '';
      while (i < cmd.length && !/\s/.test(cmd[i]!)) { arg += cmd[i]; i++; }
      result.push(arg);
    }
  }
  return result;
}

/**
 * Heuristic include directory discovery when no compile_commands.json exists.
 * Checks common convention directories and scans top-level dirs for headers.
 */
export function loadCppIncludeDirsHeuristic(projectRoot: string): string[] {
  const dirs: string[] = [];
  const conventionDirs = ['include', 'src', 'lib', 'api', 'inc'];

  try {
    const entries = fs.readdirSync(projectRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const name = entry.name;
      // Convention directories
      if (conventionDirs.includes(name.toLowerCase())) {
        dirs.push(name);
        continue;
      }
      // Any top-level directory containing .h or .hpp files
      try {
        const subFiles = fs.readdirSync(path.join(projectRoot, name));
        if (subFiles.some(f => /\.(h|hpp|hxx|hh)$/i.test(f))) {
          dirs.push(name);
        }
      } catch {
        // ignore permission errors
      }
    }
  } catch {
    // ignore
  }

  return dirs;
}

/**
 * Resolve a C/C++ include path by searching include directories.
 * Called as a fallback after relative and aliased resolution fail.
 */
function resolveCppIncludePath(
  importPath: string,
  language: Language,
  context: ResolutionContext
): string | null {
  // (The search doesn't depend on the including file, and a project's files
  // include one header from hundreds of places.)
  let memo = cppIncludeSearches.get(context);
  if (!memo) cppIncludeSearches.set(context, (memo = new Map()));
  const key = `${language}\0${importPath}`;
  let found = memo.get(key);
  if (found === undefined) memo.set(key, (found = searchCppIncludeDirs(importPath, language, context)));
  return found;
}

function searchCppIncludeDirs(
  importPath: string,
  language: Language,
  context: ResolutionContext
): string | null {
  const includeDirs = context.getCppIncludeDirs?.() ?? [];
  const extensions = EXTENSION_RESOLUTION[language] ?? [];

  for (const dir of includeDirs) {
    const normalizedDir = dir.replace(/\\/g, '/');
    for (const ext of extensions) {
      const candidate = normalizedDir + '/' + importPath + ext;
      if (context.fileExists(candidate)) return candidate;
    }
    // Try as-is (already has extension)
    const candidate = normalizedDir + '/' + importPath;
    if (context.fileExists(candidate)) return candidate;
  }

  return null;
}

/**
 * Is this reference a PHP include/require PATH (vs a namespace `use` symbol)?
 *
 * include/require emit a file path ("lib.php", "inc/db.php", "../x.php"),
 * whereas namespace use is an FQN (App\Foo\Bar) or a bare class symbol
 * (Closure). PHP identifiers contain neither '/' nor '.', so a slash or dot
 * marks a path-shaped include. Such references resolve to files only — never
 * to a same-named symbol — so callers must not fall back to the name-matcher.
 */
export function isPhpIncludePathRef(ref: UnresolvedRef): boolean {
  return (
    ref.language === 'php' &&
    ref.referenceKind === 'imports' &&
    (ref.referenceName.includes('/') || ref.referenceName.includes('.'))
  );
}

/**
 * Is this a COBOL COPY / EXEC SQL INCLUDE copybook reference? These resolve
 * to files only (or stay unresolved for compiler-supplied members) — never
 * to a same-named symbol via the name-matcher.
 */
export function isCobolCopybookRef(ref: UnresolvedRef): boolean {
  return ref.language === 'cobol' && ref.referenceKind === 'imports';
}

/**
 * Is this a Dart `import`, `export` or `part`? Its name is the URI, which
 * names one file (see ./dart-libraries) or none — `dart:async`, a package from
 * outside the project, a generated part nobody committed — and never a
 * symbol: the name-matcher took the URI's last segment for a file name
 * (`package:flutter/foundation.dart` went to riverpod's own foundation.dart)
 * or bound it to the file's own `import` node.
 */
export function isDartImportRef(ref: UnresolvedRef): boolean {
  return ref.language === 'dart' && ref.referenceKind === 'imports';
}

/**
 * Is this a Lua / Luau `require`? It names a module file (see
 * resolveLuaRequire) or a module from outside the project, never a symbol:
 * the name-matcher bound `local lfs = require "lfs"` and `local Signal =
 * require(script.Parent.Signal)` to the local each is assigned to.
 */
export function isLuaRequireRef(ref: UnresolvedRef): boolean {
  return (ref.language === 'lua' || ref.language === 'luau') && ref.referenceKind === 'imports';
}

/**
 * Resolve a PHP include/require path to a project-relative file path.
 *
 * PHP resolves includes relative to the including file's directory (the
 * common case for procedural codebases); php.ini `include_path` is not
 * modeled. Callers pass an already-extracted static path: a literal, or one
 * appended to `__DIR__` / `dirname(__FILE__)`, which the extractor writes as
 * `./x.php` or `../x.php` relative to the including file (#3298), or one
 * appended to `$_SERVER['DOCUMENT_ROOT']`, written behind PHP_DOCUMENT_ROOT.
 */
function resolvePhpIncludePath(
  includePath: string,
  fromFile: string,
  context: ResolutionContext
): string | null {
  const projectRoot = context.getProjectRoot();
  // The web server's root is in its own configuration, not the project's
  // code (#3298): a `codegraph.json` `webRoot` names it, or the project's own
  // includes show it clearly enough (php-web-root.ts). A guess at the project
  // root would link `public/index.php`'s include of
  // `$_SERVER['DOCUMENT_ROOT'] . '/config.php'` to the root's config.php,
  // not the public/config.php PHP loads, so with neither it links nothing.
  // Loaded exactly as written, like `./x`, and never outside the project.
  if (includePath.startsWith(`${PHP_DOCUMENT_ROOT}/`)) {
    const webRoot = context.getPhpWebRoot ? context.getPhpWebRoot(fromFile) : loadWebRoot(projectRoot);
    if (webRoot === null) return null;
    const target = underWebRoot(webRoot, includePath.slice(PHP_DOCUMENT_ROOT.length + 1));
    return target !== null && context.fileExists(target) ? target : null;
  }
  const fromDir = path.dirname(path.join(projectRoot, fromFile));
  const basePath = path.resolve(fromDir, includePath);
  const relativePath = path.relative(projectRoot, basePath).replace(/\\/g, '/');
  if (context.fileExists(relativePath)) return relativePath;
  // A path anchored to the file's own directory (`./x`, `../x`, as the
  // extractor writes `__DIR__ . '/x'`) is loaded exactly as written: PHP adds
  // no extension, so `__DIR__ . '/settings.local'` is never settings.local.php.
  if (includePath.startsWith('./') || includePath.startsWith('../')) return null;
  // The literal may omit the .php extension (e.g. include "config").
  for (const ext of EXTENSION_RESOLUTION.php ?? []) {
    if (context.fileExists(relativePath + ext)) return relativePath + ext;
  }
  return null;
}

/**
 * Extract import mappings from a file
 */
export function extractImportMappings(
  _filePath: string,
  content: string,
  language: Language
): ImportMapping[] {
  // Each language's list is handed on as it is. Spread into a `push`, a
  // file of some hundred thousand imports overflowed the stack.
  if (language === 'typescript' || language === 'javascript' || language === 'tsx' || language === 'jsx' || language === 'arkts') {
    return extractJSImports(content);
  } else if (language === 'svelte' || language === 'vue' || language === 'astro') {
    // Svelte/Vue single-file components import via plain ES6 inside their
    // `<script>` block (Astro: the `---` frontmatter). Without this, a
    // `.svelte`/`.vue`/`.astro` consumer produces
    // zero import mappings, so `resolveViaImport` can't run and a barrel
    // import (`import { Foo } from './lib'`) falls back to name-matching —
    // which silently fails whenever the re-export alias differs from the
    // component's real name, yielding a false 0 callers (#629). The ES6
    // import regex only matches `import … from '…'`, so running it over the
    // whole SFC (markup + styles included) is safe.
    return extractJSImports(content);
  } else if (language === 'python') {
    return extractPythonImports(stripCommentsForRegex(content, 'python'));
  } else if (language === 'go') {
    return extractGoImports(content);
  } else if (language === 'java' || language === 'kotlin') {
    return extractJavaImports(content);
  } else if (language === 'php') {
    return extractPHPImports(content);
  } else if (language === 'c' || language === 'cpp') {
    return extractCppImports(content);
  } else if (language === 'haskell') {
    return extractHaskellImports(content);
  }

  return [];
}

/** A JavaScript identifier — `$`, `_` and Unicode letters included. Use with the `u` flag. */
const JS_IDENT = '[$_\\p{ID_Start}][$\\u200c\\u200d\\p{ID_Continue}]*';
/** A quoted string, escapes included — an ES2022 string-named specifier. */
const JS_STRING = `"(?:[^"\\\\\\n]|\\\\.)*"|'(?:[^'\\\\\\n]|\\\\.)*'`;
/** A specifier's name: an identifier, or an ES2022 string name (`"my-fn"`). */
const SPECIFIER_NAME = `(?:${JS_IDENT}|${JS_STRING})`;
/** TypeScript's `type` modifier, or Flow's `typeof`. */
const TYPE_MODIFIER = '(?:type(?:of)?\\s+)';
const SPECIFIER_ALIAS = new RegExp(`^${TYPE_MODIFIER}?(${SPECIFIER_NAME})\\s+as\\s+(${SPECIFIER_NAME})$`, 'u');
const SPECIFIER_PLAIN = new RegExp(`^${TYPE_MODIFIER}?(${SPECIFIER_NAME})$`, 'u');

/**
 * A `{ … }` specifier list: everything up to the closing `}`, with no length
 * cap, so a barrel's thousand-name list still parses. A list never holds a
 * brace, so the scan also stops at a `{`: an unclosed list ends at the next
 * statement's brace instead of rescanning to the end of the file, which keeps
 * a file of unclosed lists linear. (A brace inside a comment or string name in
 * the list ends it early, as it always has; handling that needs a real
 * scanner, not a regex.)
 */
const SPECIFIER_LIST = '[^{}]+';

/**
 * `import [type] [Default][, ]{ … }|* as ns from '…'`. Each run of whitespace
 * belongs to exactly one quantifier — adjacent optional `\\s*`s backtrack
 * polynomially on long blank runs. A modifier — TypeScript `type`, Flow
 * `typeof`, or `defer` (`import defer * as ns`) — is followed directly by
 * `{`/`*`, or by whitespace and a name that is not `from` — `import type from
 * '…'` (any spacing) is a default import NAMED `type`. A default binding is
 * never followed by `{`, so the `${` of a code generator's
 * `` `import ${name} from '${src}'` `` is no binding.
 */
const ES_IMPORT_RE = new RegExp(
  `(?<![$.\\p{ID_Continue}])import(?:\\s+|(?=[{*]))(?:(?:type(?:of)?|defer)(?:\\s*(?=[{*])|\\s+(?!from(?![$\\p{ID_Continue}]))(?=[$_\\p{ID_Start}])))?` +
    `(?:(${JS_IDENT})(?![$\\u200c\\u200d\\p{ID_Continue}{])\\s*(?:,\\s*)?)?` +
    `(?:\\{(${SPECIFIER_LIST})\\}\\s*)?` +
    `(?:(\\*)\\s*as\\s+(${JS_IDENT})\\s*)?` +
    `from\\s*['"]([^'"]+)['"]`,
  'gu'
);

/** `export [type] * [as ns] from '…'`. */
const WILDCARD_REEXPORT_RE = new RegExp(
  `(?<![$.\\p{ID_Continue}])export(?![$\\p{ID_Continue}])\\s*(?:type(?![$\\p{ID_Continue}])\\s*)?\\*(?:\\s*as(?:\\s+(${JS_IDENT})|\\s*(${JS_STRING})))?\\s*from\\s*['"]([^'"]+)['"]`,
  'gu'
);

/** `export [type] { … } from '…'`. */
const NAMED_REEXPORT_RE = new RegExp(
  `(?<![$.\\p{ID_Continue}])export(?![$\\p{ID_Continue}])\\s*(?:type(?![$\\p{ID_Continue}])\\s*)?\\{(${SPECIFIER_LIST})\\}\\s*from\\s*['"]([^'"]+)['"]`,
  'gu'
);

/**
 * Split a comment-free specifier list on the commas between specifiers — not
 * those inside a string name (`"a,b" as c`).
 */
function splitSpecifierList(list: string): string[] {
  const out: string[] = [];
  let start = 0;
  let quote: string | null = null;
  for (let i = 0; i < list.length; i++) {
    const ch = list[i]!;
    if (quote !== null) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ',') {
      out.push(list.slice(start, i));
      start = i + 1;
    }
  }
  out.push(list.slice(start));
  return out;
}

const SIMPLE_ESCAPES: Record<string, string> = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', '0': '\0' };

/** A captured `{ … }` list with its comments stripped (only when it has a `/` — most don't). */
function cleanSpecifierList(list: string): string {
  return list.includes('/') ? stripJsComments(list) : list;
}

/** A multi-line JSDoc `@import { … }` list without its ` * ` line prefixes. */
function withoutJsDocPrefixes(list: string): string {
  return list.replace(/^[ \t]*\*(?!\/)/gm, '');
}

/** A string-named specifier's name without its quotes, escapes decoded. */
function unquoteSpecifier(name: string): string {
  if (!/^["']/.test(name)) return name;
  return name.slice(1, -1).replace(
    /\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[\s\S])/g,
    (_, esc: string) => {
      if (esc[0] === 'u' || esc[0] === 'x') {
        const hex = esc[1] === '{' ? esc.slice(2, -1) : esc.slice(1);
        const code = parseInt(hex, 16);
        return code <= 0x10ffff ? String.fromCodePoint(code) : esc;
      }
      return SIMPLE_ESCAPES[esc] ?? esc;
    }
  );
}

/**
 * One `{ … }` import/export specifier — `a`, `a as b`, `"a-b" as c`, and the
 * same with TypeScript's inline `type` modifier (`type a`, `type a as b`) — as
 * the name it takes from the module and the name it binds (Flow's `typeof`
 * modifier likewise). `type` alone, or `type as t`, is a specifier NAMED
 * `type`. Null for anything else. Expects one comment-free item of a list
 * split by {@link splitSpecifierList}.
 */
function parseSpecifier(raw: string): { imported: string; local: string } | null {
  const item = raw.trim();
  const alias = SPECIFIER_ALIAS.exec(item);
  if (alias) return { imported: unquoteSpecifier(alias[1]!), local: unquoteSpecifier(alias[2]!) };
  const plain = SPECIFIER_PLAIN.exec(item);
  if (plain) {
    const name = unquoteSpecifier(plain[1]!);
    return { imported: name, local: name };
  }
  return null;
}

/**
 * Extract JS/TS import mappings
 */
function extractJSImports(content: string): ImportMapping[] {
  const mappings: ImportMapping[] = [];

  // ES6 imports (see ES_IMPORT_RE). matchAll iterates a copy, so the shared
  // regex's lastIndex never leaks between calls.
  for (const match of content.matchAll(ES_IMPORT_RE)) {
    const [, defaultImport, namedImports, star, namespaceAlias, source] = match;

    // Default import
    if (defaultImport) {
      mappings.push({
        localName: defaultImport,
        exportedName: 'default',
        source: source!,
        isDefault: true,
        isNamespace: false,
      });
    }

    // Named imports
    if (namedImports) {
      // Comments inside the list are stripped first so a `,` in one can't split
      // it. (Only the list: this regex also runs over whole SFCs, where a
      // file-wide comment scan would desync on markup like `Don't`.)
      // A JSDoc `@import` tag's list carries ` * ` line prefixes when it wraps.
      const list = content[match.index! - 1] === '@' ? withoutJsDocPrefixes(namedImports) : namedImports;
      for (const name of splitSpecifierList(cleanSpecifierList(list))) {
        const specifier = parseSpecifier(name);
        if (specifier) {
          mappings.push({
            localName: specifier.local,
            exportedName: specifier.imported,
            source: source!,
            // `{ default as X }` is the default import spelled as a named one;
            // no module declares an export named `default` to find.
            isDefault: specifier.imported === 'default',
            isNamespace: false,
          });
        }
      }
    }

    // Namespace import
    if (star && namespaceAlias) {
      mappings.push({
        localName: namespaceAlias,
        exportedName: '*',
        source: source!,
        isDefault: false,
        isNamespace: true,
      });
    }
  }

  // Require statements — each declarator of a list too (`var express = require('../'),
  // request = require('supertest')`), and a member of the module (`require('./utils').methods`).
  let match: RegExpExecArray | null;
  const requireRegex = /(?:\b(?:const|let|var)\s+|,\s*)(?:([A-Za-z_$][\w$]*)|{([^}]+)})\s*=\s*require\(\s*['"]([^'"]+)['"]\s*\)(?:\s*\.\s*([A-Za-z_$][\w$]*))?/g;
  while ((match = requireRegex.exec(content)) !== null) {
    const [, defaultName, destructured, source, member] = match;
    // `const app = require('./app')(opts)` holds what the module's export
    // returns, not the module: a member of it is no export of the module's
    // (the call's type, when known, is read where the local is declared). A
    // package's call result stays bound to the package, which keeps a name
    // match off it, as before.
    if (source!.startsWith('.') && /^\s*\(/.test(content.slice(requireRegex.lastIndex, requireRegex.lastIndex + 40))) continue;

    if (defaultName) {
      mappings.push({
        localName: defaultName,
        exportedName: member ?? 'default',
        source: source!,
        isDefault: member === undefined,
        isNamespace: false,
      });
    }

    if (destructured) {
      const names = destructured.split(',').map((s) => s.trim());
      for (const name of names) {
        const aliasMatch = name.match(/([A-Za-z_$][\w$]*)\s*:\s*([A-Za-z_$][\w$]*)/);
        if (aliasMatch) {
          mappings.push({
            localName: aliasMatch[2]!,
            exportedName: aliasMatch[1]!,
            source: source!,
            isDefault: false,
            isNamespace: false,
          });
        } else if (name) {
          mappings.push({
            localName: name,
            exportedName: name,
            source: source!,
            isDefault: false,
            isNamespace: false,
          });
        }
      }
    }
  }

  return mappings;
}

interface PythonFromImport {
  source: string;
  names: Array<{ name: string; alias: string }>;
  star: boolean;
}

/**
 * The `from X import …` statements of a Python file, read over comment- and
 * docstring-blanked source so a usage example in a docstring binds nothing.
 * Handles the parenthesised multi-line list (`from .x import (\n  a,\n  b,\n)`,
 * the usual shape of a package `__init__.py`) and backslash continuations,
 * which a single-line match silently dropped.
 */
function pythonFromImports(code: string): PythonFromImport[] {
  const out: PythonFromImport[] = [];
  const fromRe = /^[ \t]*from[ \t]+(\.*[\w.]*)[ \t]+import[ \t]*(\([^)]*\)|(?:[^\n\\;]|\\\r?\n)+)/gm;
  let m: RegExpExecArray | null;
  while ((m = fromRe.exec(code)) !== null) {
    const source = m[1]!;
    if (!source) continue;
    const list = m[2]!.replace(/^\(|\)$/g, '').replace(/\\\r?\n/g, ' ');
    const names: PythonFromImport['names'] = [];
    let star = false;
    for (const raw of list.split(',')) {
      const item = raw.trim();
      if (item === '*') {
        star = true;
        continue;
      }
      const im = item.match(/^(\w+)(?:\s+as\s+(\w+))?$/);
      if (im) names.push({ name: im[1]!, alias: im[2] ?? im[1]! });
    }
    out.push({ source, names, star });
  }
  return out;
}

/**
 * Extract Python import mappings
 */
function extractPythonImports(content: string): ImportMapping[] {
  const mappings: ImportMapping[] = [];
  const code = stripCommentsForRegex(content, 'python');

  // from X import Y [as Z], …
  for (const { source, names } of pythonFromImports(code)) {
    for (const { name, alias } of names) {
      mappings.push({
        localName: alias,
        exportedName: name,
        source,
        isDefault: false,
        isNamespace: false,
      });
    }
  }

  // import X [as Y], … at module level. The mappings are the file's, so a
  // function-local import is left to its function: `import a.b as X` there
  // binds X in that function only (pythonFunctionModuleAlias).
  const importRe = /^import[ \t]+((?:[^\n\\;]|\\\r?\n)+)/gm;
  let match: RegExpExecArray | null;
  while ((match = importRe.exec(code)) !== null) {
    for (const raw of match[1]!.replace(/\\\r?\n/g, ' ').split(',')) {
      const im = raw.trim().match(/^([\w.]+)(?:\s+as\s+(\w+))?$/);
      if (!im) continue;
      mappings.push({
        localName: im[2] || im[1]!.split('.').pop()!,
        exportedName: '*',
        source: im[1]!,
        isDefault: false,
        isNamespace: true,
      });
    }
  }

  return mappings;
}

/**
 * Extract Go import mappings. An import is bound to the name written before
 * its path, or else to the name of the package it imports — which the path
 * alone doesn't settle: `k8s.io/api/core/v1` is package `v1`, while
 * `go.yaml.in/yaml/v3` and `gopkg.in/yaml.v3` are `yaml`, and
 * `github.com/mattn/go-sqlite3` is `sqlite3`. So an unaliased import keeps its
 * last path element and also takes the name goimports assumes for the path,
 * unless another of the file's imports is bound to that name.
 */
function extractGoImports(content: string): ImportMapping[] {
  const specs: Array<{ name: string | undefined; source: string }> = [];
  // Only the imports, which Go puts before any other declaration, and without
  // their comments: a word in one is no name — `"fmt" // for printing` used to
  // name the next import `printing`. A name is on its path's own line.
  const code = stripCommentsForRegex(content.slice(0, goImportsEnd(content)), 'go');

  // import "path" or import name "path"
  const singleImportRegex = /\bimport\s+(?:([A-Za-z_]\w*)[ \t]*)?["']([^"']+)["']/g;
  let match;
  while ((match = singleImportRegex.exec(code)) !== null) {
    specs.push({ name: match[1], source: match[2]! });
  }

  // import ( ... ) block
  const blockImportRegex = /\bimport\s*\(\s*([^)]+)\s*\)/g;
  while ((match = blockImportRegex.exec(code)) !== null) {
    const lineRegex = /(?:([A-Za-z_]\w*|\.)[ \t]*)?["']([^"']+)["']/g;
    let lineMatch;
    while ((lineMatch = lineRegex.exec(match[1]!)) !== null) {
      specs.push({ name: lineMatch[1], source: lineMatch[2]! });
    }
  }

  const mapping = (localName: string, source: string): ImportMapping =>
    ({ localName, exportedName: '*', source, isDefault: false, isNamespace: true });
  // Go binds a name to one import of a file, so a name another import is
  // given explicitly is not an unaliased import's: etcd's benchmark tool has
  // `"github.com/cheggaaa/pb/v3"` (package pb) beside
  // `v3 "go.etcd.io/etcd/client/v3"`, and listed first, pb took every `v3.`.
  const explicit = new Set(specs.flatMap(({ name }) => (name !== undefined && name !== '.' && name !== '_' ? [name] : [])));
  // A dot import (`. "pkg"`) binds no name of its own; it stays listed under
  // its last path element.
  const mappings = specs
    .map(({ name, source }) => ({ explicitly: name !== undefined && name !== '.', localName: name === undefined || name === '.' ? source.split('/').pop()! : name, source }))
    .filter(({ explicitly, localName }) => explicitly || !explicit.has(localName))
    .map(({ localName, source }) => mapping(localName, source));
  const bound = new Set(mappings.map((m) => m.localName));
  const assumed = new Map<string, string[]>();
  for (const { name, source } of specs) {
    if (name !== undefined) continue;
    const assumedName = goAssumedPackageName(source);
    if (assumedName && !bound.has(assumedName)) assumed.set(assumedName, [...(assumed.get(assumedName) ?? []), source]);
  }
  // Two imports that assume one name can't both be that package.
  for (const [localName, sources] of assumed) {
    if (sources.length === 1) mappings.push(mapping(localName, sources[0]!));
  }
  return mappings;
}

/**
 * Where a Go file's imports end: at its first other top-level declaration, a
 * line opening with `func`, `type`, `var` or `const` outside a block comment.
 */
function goImportsEnd(content: string): number {
  const decl = /^(?:func|type|var|const)\b/gm;
  for (let m; (m = decl.exec(content)) !== null;) {
    if (content.lastIndexOf('/*', m.index) <= content.lastIndexOf('*/', m.index)) return m.index;
  }
  return content.length;
}

/**
 * The package name goimports assumes for an import path
 * (ImportPathToAssumedName): its last element that isn't a major version
 * (`go.yaml.in/yaml/v3` → `yaml`), without a `go-` prefix
 * (`github.com/mattn/go-sqlite3` → `sqlite3`), cut where an identifier can't
 * go on (`gopkg.in/yaml.v3` → `yaml`).
 */
function goAssumedPackageName(importPath: string): string {
  const elements = importPath.split('/');
  let base = elements[elements.length - 1]!;
  if (elements.length > 1 && /^v\d+$/.test(base)) base = elements[elements.length - 2]!;
  if (base.startsWith('go-')) base = base.slice(3);
  return /^[\p{L}\p{Nd}_]*/u.exec(base)![0];
}

/**
 * Extract Java / Kotlin import mappings.
 *
 * Java/Kotlin imports carry the full qualified name of the imported
 * symbol — `import com.example.dao.converter.FooConverter;` — which is
 * exactly the disambiguation signal we need when two packages both
 * declare a `FooConverter`. Pre-#314 the resolver had no Java branch
 * here at all, so this mapping was empty and cross-module name
 * collisions were resolved by file-path proximity (often wrongly).
 *
 * `import static com.example.Foo.bar;` is parsed as a local-name `bar`
 * pointing at FQN `com.example.Foo.bar` so static-method call sites
 * (`bar(...)`) can resolve through the same import lookup.
 */
function extractJavaImports(content: string): ImportMapping[] {
  const mappings: ImportMapping[] = [];
  // Strip line and block comments so `// import foo;` doesn't false-match.
  const stripped = content
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '');
  // `import [static] <fqn>[.*];` — and Kotlin's `import <fqn> [as Alias]`, with no `;`.
  const re = /^\s*import\s+(static\s+)?([\w.]+(?:\.\*)?)(?:\s+as\s+([\w]+))?\s*(?:;|$)/gm;
  let match: RegExpExecArray | null;
  while ((match = re.exec(stripped)) !== null) {
    const fqn = match[2]!;
    // `import com.example.*;` — wildcard. We can't materialize a single
    // local name; skip and let name-matching handle members reachable
    // through the wildcard. (Future enhancement: enumerate package files.)
    if (fqn.endsWith('.*')) continue;
    const parts = fqn.split('.');
    const localName = match[3] ?? parts[parts.length - 1];
    if (!localName) continue;
    mappings.push({
      localName,
      exportedName: parts[parts.length - 1]!,
      source: fqn,
      isDefault: false,
      isNamespace: false,
    });
  }
  return mappings;
}

/**
 * Extract PHP import mappings (use statements)
 */
function extractPHPImports(content: string): ImportMapping[] {
  const mappings: ImportMapping[] = [];

  // use Namespace\Class; or use Namespace\Class as Alias;
  const useRegex = /use\s+([\w\\]+)(?:\s+as\s+(\w+))?;/g;
  let match;

  while ((match = useRegex.exec(content)) !== null) {
    const [, fullPath, alias] = match;
    const className = fullPath!.split('\\').pop()!;
    mappings.push({
      localName: alias || className,
      exportedName: className,
      source: fullPath!,
      isDefault: false,
      isNamespace: false,
    });
  }

  return mappings;
}

/**
 * Extract C/C++ import mappings from #include directives.
 *
 * #include brings all symbols from the included header into scope
 * (namespace import), so each mapping uses isNamespace: true and
 * exportedName: '*'. The localName is set to the header's basename
 * without extension so that symbol references like `MyClass` can
 * match against any include that might provide it.
 */
function extractCppImports(content: string): ImportMapping[] {
  const mappings: ImportMapping[] = [];

  // Match both #include <...> and #include "..."
  const includeRegex = /^\s*#\s*include\s+[<"]([^>"]+)[>"]/gm;
  let match;

  while ((match = includeRegex.exec(content)) !== null) {
    const modulePath = match[1]!;
    // Basename without extension for localName matching
    const basename = modulePath.split('/').pop()!.replace(/\.(h|hpp|hxx|hh|inl|ipp|cxx|cc|cpp)$/,'');
    mappings.push({
      localName: basename || modulePath,
      exportedName: '*',
      source: modulePath,
      isDefault: false,
      isNamespace: true,
    });
  }

  return mappings;
}

/**
 * Extract Haskell module imports, including both GHC spellings of qualified
 * imports (`import qualified M as X` and `import M qualified as X`). A module
 * mapping is always emitted for qualified uses; unqualified imports also emit
 * either their explicit import-list symbols or a wildcard binding.
 */
interface HaskellImportItem {
  name: string;
  children: '*' | HaskellImportChild[] | null;
  typeOnly?: true;
  valueOnly?: true;
}

interface HaskellImportChild {
  name: string;
  typeOnly?: true;
  valueOnly?: true;
}

// Haskell identifiers are Unicode-aware: a variable/quasiquoter starts with a
// lower-case Unicode letter (or `_`), while a constructor/module segment starts
// with an upper-case or title-case letter. Keep these fragments centralized so
// import lists, module headers, qualified references, and re-exports cannot
// silently disagree on names such as `sommé` or `Éclair.Opérateurs`.
export const HASKELL_ID_CONTINUE_SOURCE = String.raw`[\p{L}\p{Mn}\p{N}_']`;
export const HASKELL_VARID_SOURCE = String.raw`(?:[\p{Ll}\p{Lo}_]${HASKELL_ID_CONTINUE_SOURCE}*#*)`;
export const HASKELL_CONID_SOURCE = String.raw`(?:[\p{Lu}\p{Lt}]${HASKELL_ID_CONTINUE_SOURCE}*)`;
const HASKELL_IDENTIFIER_SOURCE = String.raw`(?:[\p{Ll}\p{Lo}\p{Lu}\p{Lt}_]${HASKELL_ID_CONTINUE_SOURCE}*#*)`;
const HASKELL_MODULE_NAME_SOURCE = String.raw`${HASKELL_CONID_SOURCE}(?:\.${HASKELL_CONID_SOURCE})*`;
const HASKELL_IDENTIFIER_RE = new RegExp(`^${HASKELL_IDENTIFIER_SOURCE}$`, 'u');
const HASKELL_CONID_START_RE = /^[\p{Lu}\p{Lt}]/u;
const HASKELL_VARID_START_RE = /^[\p{Ll}\p{Lo}_]/u;
const HASKELL_ASCII_SYMBOL_CHAR_RE = /^[-!#$%&*+.\/<=>?@\\^|~:]$/;
const HASKELL_UNICODE_SYMBOL_OR_PUNCTUATION_RE = /^[\p{S}\p{P}]$/u;
const HASKELL_SYMBOL_FORBIDDEN = new Set(['(', ')', '[', ']', '{', '}', ',', ';', '`', '_', '"', "'"]);

function isHaskellSymbolChar(value: string): boolean {
  return HASKELL_ASCII_SYMBOL_CHAR_RE.test(value)
    || (!HASKELL_SYMBOL_FORBIDDEN.has(value)
      && HASKELL_UNICODE_SYMBOL_OR_PUNCTUATION_RE.test(value));
}

/** Mask Haskell non-code spans while preserving byte offsets and newlines. */
function stripHaskellComments(content: string): string {
  let out = '';
  let depth = 0;
  let lineComment = false;
  let inString = false;
  for (let i = 0; i < content.length; i++) {
    const ch = content[i]!;
    const next = content[i + 1];
    if (lineComment) {
      if (ch === '\n') {
        lineComment = false;
        out += '\n';
      } else {
        out += ' ';
      }
      continue;
    }
    if (depth > 0) {
      if (ch === '{' && next === '-') {
        depth++;
        out += '  ';
        i++;
      } else if (ch === '-' && next === '}') {
        depth--;
        out += '  ';
        i++;
      } else {
        out += ch === '\n' ? '\n' : ' ';
      }
      continue;
    }
    if (inString) {
      out += ch;
      if (ch === '\\' && next !== undefined) {
        out += next;
        i++;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === "'") {
      // A character literal such as `'"'` must consume its embedded quote;
      // otherwise the double quote would incorrectly leave this scanner in a
      // string until EOF and expose later comment/quasiquote bodies as code.
      // Require a same-line closing apostrophe so Template Haskell name quotes
      // (`'name`) and apostrophes in identifiers are left untouched.
      let end = -1;
      const valueStart = i + 1;
      const firstValue = content[valueStart];
      if (firstValue === '\\') {
        // Escapes can be named/numeric (`\NUL`, `\x41`, ...). The opening
        // backslash is unambiguous, so find its same-line closing quote after
        // consuming at least the escaped discriminator.
        let cursor = valueStart + 2;
        while (cursor < content.length && content[cursor] !== '\n' && content[cursor] !== '\r') {
          if (content[cursor] === "'") {
            end = cursor + 1;
            break;
          }
          cursor++;
        }
      } else if (
        firstValue !== undefined
        && firstValue !== "'"
        && firstValue !== '\n'
        && firstValue !== '\r'
        && content[i + 2] === "'"
      ) {
        // A non-escape character literal contains exactly one character.
        end = i + 3;
      }
      if (end >= 0) {
        out += ' '.repeat(end - i);
        i = end - 1;
      } else {
        out += ch;
      }
    } else if (ch === '"') {
      if (content.startsWith('"""', i)) {
        // GHC MultilineStrings may contain source-looking lines. They are one
        // literal, including after a qualified `M."""` opener, so hide the
        // whole span from the line-oriented import/header parser. A backslash
        // consumes the following character; therefore `\"""` cannot close it.
        let end = i + 3;
        while (end < content.length) {
          if (content[end] === '\\' && end + 1 < content.length) {
            end += 2;
            continue;
          }
          if (content.startsWith('"""', end)) {
            end += 3;
            break;
          }
          end++;
        }
        for (let cursor = i; cursor < end; cursor++) {
          const value = content[cursor]!;
          out += value === '\n' || value === '\r' ? value : ' ';
        }
        i = end - 1;
      } else {
        inString = true;
        out += ch;
      }
    } else if (ch === '[') {
      // A quasiquoter is a lower-case variable, optionally module-qualified.
      // Its body is arbitrary text and terminates at the first `|]` with no
      // escaping. Require that closer up front so a list-comprehension prefix
      // such as `[value|...` cannot mask the remainder of a malformed file.
      const opener = content.slice(i).match(new RegExp(
        `^\\[(?:${HASKELL_CONID_SOURCE}\\.)*${HASKELL_VARID_SOURCE}\\|`,
        'u',
      ))?.[0];
      // Template Haskell's reserved bracket forms are parsed Haskell, not raw
      // quasiquote bodies: a `|]` inside their string/comment is not the close.
      const userQuasiquote = opener && !/^\[(?:e|t|d|p)\|$/.test(opener)
        ? opener
        : undefined;
      const close = userQuasiquote
        ? content.indexOf('|]', i + userQuasiquote.length)
        : -1;
      if (userQuasiquote && close >= 0) {
        const end = close + 2;
        for (let cursor = i; cursor < end; cursor++) {
          const value = content[cursor]!;
          out += value === '\n' || value === '\r' ? value : ' ';
        }
        i = end - 1;
      } else {
        out += ch;
      }
    } else if (ch === '-' && next === '-') {
      // Inspect and consume the complete run once. Leaving an operator's
      // dashes to later iterations rescans every suffix and makes a legal
      // long `-----+` token quadratic before the bounded parser runs.
      let afterDashes = i + 2;
      while (content[afterDashes] === '-') afterDashes++;
      if (isHaskellSymbolChar(content[afterDashes] ?? '')) {
        out += content.slice(i, afterDashes);
      } else {
        // `--- Haddock` is a comment, whereas `-->` and `---+` are operators.
        lineComment = true;
        out += ' '.repeat(afterDashes - i);
      }
      i = afterDashes - 1;
    } else if (ch === '{' && next === '-') {
      depth = 1;
      out += '  ';
      i++;
    } else {
      out += ch;
    }
  }
  return out;
}

function hasWholeOuterParens(candidate: string): boolean {
  if (!candidate.startsWith('(') || !candidate.endsWith(')')) return false;
  let depth = 0;
  for (let i = 0; i < candidate.length; i++) {
    if (candidate[i] === '(') depth++;
    else if (candidate[i] === ')') depth--;
    if (depth === 0 && i < candidate.length - 1) return false;
    if (depth < 0) return false;
  }
  return depth === 0;
}

function unwrapWholeParens(value: string): string {
  const trimmed = value.trim();
  // Validate once. Removing balanced outer pairs cannot repair malformed
  // parentheses, so preserve the original trimmed spelling in that case.
  if (!hasWholeOuterParens(trimmed)) return trimmed;

  let contentStart = 0;
  let leadingDepth = 0;
  while (contentStart < trimmed.length) {
    const char = trimmed[contentStart]!;
    if (char === '(') leadingDepth++;
    else if (char.trim() !== '') break;
    contentStart++;
  }
  let contentEnd = trimmed.length;
  let trailingDepth = 0;
  while (contentEnd > contentStart) {
    const char = trimmed[contentEnd - 1]!;
    if (char === ')') trailingDepth++;
    else if (char.trim() !== '') break;
    contentEnd--;
  }

  // The shallowest point between the leading opens and trailing closes is
  // the number of wrappers common to the whole expression. For example,
  // ((foo)(bar)) has two leading opens but only one enclosing pair. This
  // scan avoids rechecking the entire remaining string for every wrapper.
  let layers = Math.min(leadingDepth, trailingDepth);
  let depth = leadingDepth;
  for (let i = contentStart; i < contentEnd; i++) {
    if (trimmed[i] === '(') depth++;
    else if (trimmed[i] === ')') depth--;
    layers = Math.min(layers, depth);
  }

  let start = 0;
  let end = trimmed.length;
  for (let layer = 0; layer < layers; layer++) {
    while (trimmed[start] !== '(') start++;
    while (trimmed[end - 1] !== ')') end--;
    start++;
    end--;
  }
  return trimmed.slice(start, end).trim();
}

function canonicalHaskellQualifiedMember(member: string): string {
  const bare = unwrapWholeParens(member);
  if (HASKELL_IDENTIFIER_RE.test(bare)) return bare;
  return [...bare].every(isHaskellSymbolChar) ? `(${bare})` : bare;
}

/**
 * Canonical spelling used by the Haskell resolver. Tree-sitter can surface a
 * prefix-qualified operator with its source parentheses (`(Ops.<+>)`), while
 * infix and ordinary qualified references use `Ops::<+>` / `Ops::map`.
 * Qualified symbolic members are encoded as `Ops::(<+>)`: the parentheses are
 * load-bearing because an operator such as `:::` may itself contain the graph's
 * `::` hierarchy delimiter.
 */
export function normalizeHaskellReferenceName(referenceName: string): string {
  const value = unwrapWholeParens(referenceName);
  // Normalize an already-canonical spelling before trying dotted source
  // syntax. A multi-segment module (`A.B::foo`) contains a dot too; taking the
  // dotted branch first would corrupt it into `A::B::foo` on the second pass.
  const canonical = value.match(new RegExp(
    `^(${HASKELL_MODULE_NAME_SOURCE})::(.+)$`,
    'u',
  ));
  if (canonical) {
    return `${canonical[1]}::${canonicalHaskellQualifiedMember(canonical[2]!)}`;
  }
  const dotted = value.match(new RegExp(
    `^(${HASKELL_MODULE_NAME_SOURCE})\\.(.+)$`,
    'u',
  ));
  if (dotted) {
    return `${dotted[1]}::${canonicalHaskellQualifiedMember(dotted[2]!)}`;
  }
  return value;
}

export interface HaskellReferenceNameParts {
  normalized: string;
  qualifier: string | null;
  /** Unparenthesized identifier/operator spelling used by import mappings. */
  member: string;
}

/** Parse the unambiguous canonical spelling without splitting operator text. */
export function parseHaskellReferenceName(referenceName: string): HaskellReferenceNameParts {
  const normalized = normalizeHaskellReferenceName(referenceName);
  const qualified = normalized.match(new RegExp(
    `^(${HASKELL_MODULE_NAME_SOURCE})::(.+)$`,
    'u',
  ));
  if (!qualified) {
    return { normalized, qualifier: null, member: unwrapWholeParens(normalized) };
  }
  return {
    normalized,
    qualifier: qualified[1]!,
    member: unwrapWholeParens(qualified[2]!),
  };
}

/** Node-name spellings used for a canonical Haskell value/operator name. */
function haskellNodeNameVariants(name: string): string[] {
  const { member } = parseHaskellReferenceName(name);
  return HASKELL_IDENTIFIER_RE.test(member)
    ? [member]
    : [member, `(${member})`];
}

function haskellNodeExportParents(node: Node): HaskellReferenceNameParts[] {
  return (node.decorators ?? [])
    .filter((decorator) => decorator.startsWith('haskell-export-parent:'))
    .map((decorator) => parseHaskellReferenceName(decorator.slice('haskell-export-parent:'.length)));
}

// Only immutable, non-global regular expressions are retained. FIFO eviction
// avoids promoting a hot pattern on every node check; graph changes need no
// invalidation because neither nodes nor match results are cached here.
const haskellOwnerPatterns = new Map<string, RegExp>();
const HASKELL_OWNER_PATTERN_LIMIT = 1_024;
const HASKELL_OWNER_PATTERN_MAX_LENGTH = 1_024;

export function haskellNodeOwnedBy(node: Node, parent: string): boolean {
  const canonical = (value: string): string => value.startsWith('(') && value.endsWith(')')
    ? value.slice(1, -1)
    : value;
  const canonicalParent = canonical(parent);
  // Strip the exact leaf spelling before examining its owner. Splitting the
  // full qualified name is incorrect for legal symbolic names containing
  // `::` (`A::T::(:::)`), where the delimiter also occurs inside node.name.
  const leafSuffix = `::${node.name}`;
  const ownerPath = node.qualifiedName.endsWith(leafSuffix)
    ? node.qualifiedName.slice(0, -leafSuffix.length)
    : '';
  let pattern = haskellOwnerPatterns.get(canonicalParent);
  if (!pattern) {
    const escapedParent = canonicalParent.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    pattern = new RegExp(`(?:^|::)(?:${escapedParent}|\\(${escapedParent}\\))(?:\\s.*)?$`, 'u');
    if (canonicalParent.length <= HASKELL_OWNER_PATTERN_MAX_LENGTH) {
      if (haskellOwnerPatterns.size >= HASKELL_OWNER_PATTERN_LIMIT) {
        haskellOwnerPatterns.delete(haskellOwnerPatterns.keys().next().value!);
      }
      haskellOwnerPatterns.set(canonicalParent, pattern);
    }
  }
  const ownerMatches = pattern.test(ownerPath);
  return ownerMatches
    // This is a candidate-name check. Keep the qualifier on the node so the
    // identity proof can follow O.T rather than assume any same-named T owns it.
    || haskellNodeExportParents(node).some((owner) => owner.member === canonicalParent);
}

const HASKELL_VALUE_KINDS = new Set<Node['kind']>([
  'function', 'method', 'constant', 'variable', 'field', 'property', 'enum_member',
]);

const HASKELL_TYPE_KINDS = new Set<Node['kind']>([
  'class', 'struct', 'interface', 'trait', 'protocol', 'enum', 'type_alias',
]);

function haskellValueNode(node: Node): boolean {
  return HASKELL_VALUE_KINDS.has(node.kind);
}

function haskellTypeNode(node: Node): boolean {
  return HASKELL_TYPE_KINDS.has(node.kind);
}

function haskellChildAllowsNamespace(
  child: HaskellParentChildRestriction,
  namespace: 'type' | 'value' | undefined,
): boolean {
  if (namespace === 'value' && child.haskellTypeOnly === true) return false;
  if (namespace === 'type' && child.haskellValueOnly === true) return false;
  return true;
}

function haskellChildMatchesNode(
  child: HaskellParentChildRestriction,
  node: Node,
): boolean {
  if (child.haskellTypeOnly === true && !haskellTypeNode(node)) return false;
  if (child.haskellValueOnly === true && !haskellValueNode(node)) return false;
  return true;
}

function splitHaskellList(value: string): string[] {
  const items: string[] = [];
  let item = '';
  let depth = 0;
  for (const char of value) {
    if (char === '(') depth++;
    else if (char === ')') depth--;
    if (char === ',' && depth === 0) {
      if (item.trim()) items.push(item.trim());
      item = '';
    } else {
      item += char;
    }
  }
  if (item.trim()) items.push(item.trim());
  return items;
}

function parseHaskellImportChild(value: string): HaskellImportChild | null {
  const trimmed = value.trim();
  const explicitType = /^type\s+/.test(trimmed);
  const explicitPattern = /^pattern\s+/.test(trimmed);
  const cleaned = trimmed.replace(/^(?:type|pattern)\s+/, '');
  const operator = cleaned.match(/^\(([^()]+)\)$/)?.[1]?.trim();
  const name = operator
    ?? cleaned.match(new RegExp(`^(${HASKELL_IDENTIFIER_SOURCE})`, 'u'))?.[1]
    ?? '';
  if (!name) return null;
  // A subordinate uppercase name / constructor operator is resolved relative
  // to its parent and may be either a constructor/pattern or an associated
  // type. Lowercase names and ordinary operators are necessarily values.
  const valueOnly = explicitPattern
    || (!explicitType && (HASKELL_VARID_START_RE.test(name)
      || (!name.startsWith(':') && operator !== undefined)));
  return {
    name,
    ...(explicitType ? { typeOnly: true } : {}),
    ...(valueOnly ? { valueOnly: true } : {}),
  };
}

function parseHaskellImportItem(rawItem: string): HaskellImportItem | null {
  const trimmed = rawItem.trim();
  const explicitType = /^type\s+/.test(trimmed);
  const explicitPattern = /^pattern\s+/.test(trimmed);
  const cleaned = trimmed.replace(/^(?:type|pattern)\s+/, '');
  if (!cleaned) return null;
  const operatorHead = cleaned.match(/^\(([^()]+)\)([\s\S]*)$/);
  const name = operatorHead?.[1]?.trim()
    ?? cleaned.match(new RegExp(`^(${HASKELL_IDENTIFIER_SOURCE})`, 'u'))?.[1]
    ?? '';
  let childList: string | null = null;
  if (operatorHead) {
    const suffix = operatorHead[2]!.trim();
    if (suffix) {
      if (!suffix.startsWith('(') || !suffix.endsWith(')')) return null;
      childList = suffix.slice(1, -1).trim();
    }
  } else {
    if (!name) return null;
    const open = cleaned.indexOf('(', name.length);
    const close = cleaned.lastIndexOf(')');
    if (open >= 0 && close > open) childList = cleaned.slice(open + 1, close).trim();
  }
  // A positive import/export item's uppercase head names a type or class,
  // including when it has children (`T(T)` imports the constructor through
  // the child, not the head). `pattern T` explicitly selects a value. Hiding
  // lists deliberately discard this type-only restriction below: `hiding (T)`
  // hides both the type and a same-named constructor (Haskell2010 §5.3.1).
  const typeOnly = explicitType || (!explicitPattern && HASKELL_CONID_START_RE.test(name));
  const valueOnly = explicitPattern || (!explicitType && !HASKELL_CONID_START_RE.test(name));
  return {
    name,
    children: childList === null ? null : childList === '..' ? '*'
      : splitHaskellList(childList).map(parseHaskellImportChild)
          .filter((child): child is HaskellImportChild => child !== null),
    ...(typeOnly ? { typeOnly: true } : {}),
    ...(valueOnly ? { valueOnly: true } : {}),
  };
}

/** Parse a qualified Haskell export item (`Origin.foo`, `O.T`, `(O.<+>)`). */
function parseHaskellQualifiedExportItem(
  rawItem: string,
): { qualifier: string; item: HaskellImportItem } | null {
  const trimmed = rawItem.trim();
  const namespace = trimmed.match(/^(type|pattern)\s+/)?.[1];
  let value = trimmed.replace(/^(?:type|pattern)\s+/, '');
  if (value.startsWith('(') && value.endsWith(')')) {
    value = value.slice(1, -1).trim();
  }
  const qualified = value.match(new RegExp(
    `^((?:${HASKELL_CONID_SOURCE}\\.)+)([\\s\\S]+)$`,
    'u',
  ));
  if (!qualified) return null;
  const qualifier = qualified[1]!.slice(0, -1);
  let localItem = qualified[2]!.trim();
  if (!localItem) return null;
  if (!new RegExp(`^${HASKELL_IDENTIFIER_SOURCE}`, 'u').test(localItem)
    && !localItem.startsWith('(')) {
    localItem = `(${localItem})`;
  }
  const item = parseHaskellImportItem(`${namespace ? `${namespace} ` : ''}${localItem}`);
  return item ? { qualifier, item } : null;
}

const HASKELL_IMPORT_DECLARATION_RE = new RegExp(
  `^(?:(safe)\\s+)?(?:(qualified)\\s+)?(?:"([^"]+)"\\s+)?(${HASKELL_MODULE_NAME_SOURCE})([\\s\\S]*)$`,
  'u',
);

function haskellImportDeclarationHasModule(declaration: string): boolean {
  const body = declaration.replace(/^import\s+/, '');
  return HASKELL_IMPORT_DECLARATION_RE.test(body);
}

/** Strip Haskell comments once, then derive both import surfaces from the
 *  shared text. The generic dispatchers below each strip independently, so a
 *  caller that needs both (the topology hash) re-parsed the same file three
 *  times. Both consumers take already-stripped text as their input contract,
 *  so the shared result is byte-identical to what the old one-strip-each
 *  path produced. */
export function extractHaskellImportSurface(content: string): {
  imports: ImportMapping[];
  reExports: ReExport[];
} {
  const stripped = stripHaskellComments(content);
  const imports = extractHaskellImportsFromStripped(stripped);
  return {
    imports,
    reExports: extractHaskellReExportsFromStripped(stripped, imports),
  };
}

function extractHaskellImports(content: string): ImportMapping[] {
  return extractHaskellImportsFromStripped(stripHaskellComments(content));
}

/** Explicit layout separates the module's initial imports with semicolons,
 * not newlines. Anchor at the module header and stop at the first declaration
 * so source-looking strings or nested blocks can never introduce imports. */
function explicitHaskellImportDeclarations(stripped: string): string[] | null {
  const header = stripped.match(new RegExp(`^\\s*module\\s+${HASKELL_MODULE_NAME_SOURCE}\\s*`, 'u'));
  let cursor = header?.[0].length ?? stripped.match(/^\s*/)![0].length;
  if (header) {
    if (stripped[cursor] === '(') {
      let depth = 0;
      do {
        if (stripped[cursor] === '(') depth++;
        else if (stripped[cursor] === ')') depth--;
        cursor++;
      } while (cursor < stripped.length && depth > 0);
      if (depth !== 0) return null;
    }
    const where = stripped.slice(cursor).match(/^\s*where\b\s*/);
    if (!where) return null;
    cursor += where[0].length;
  }
  // Without a header, an opening brace starts the implicit Main module.
  if (stripped[cursor] !== '{') return null;
  cursor++;
  const declarations: string[] = [];
  while (cursor < stripped.length) {
    while (cursor < stripped.length && /[\s;]/.test(stripped[cursor]!)) cursor++;
    if (!/^import\s/.test(stripped.slice(cursor, cursor + 7))) break;
    const start = cursor;
    let depth = 0;
    let inString = false;
    for (; cursor < stripped.length; cursor++) {
      const char = stripped[cursor]!;
      if (inString) {
        if (char === '\\') cursor++;
        else if (char === '"') inString = false;
      } else if (char === '"') inString = true;
      else if (char === '(') depth++;
      else if (char === ')') depth--;
      else if (depth === 0 && (char === ';' || char === '}')) break;
    }
    declarations.push(stripped.slice(start, cursor).replace(/\s+/g, ' ').trim());
    if (stripped[cursor] !== ';') break;
    cursor++;
  }
  return declarations;
}

function haskellImportDeclarations(stripped: string): string[] {
  const explicit = explicitHaskellImportDeclarations(stripped);
  if (explicit !== null) return explicit;
  const lines = stripped.split(/\r?\n/);

  const declarations: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const first = lines[i]!;
    if (!/^\s*import\b/.test(first)) continue;
    let declaration = first.trim();
    let depth = (declaration.match(/\(/g) ?? []).length - (declaration.match(/\)/g) ?? []).length;
    const baseIndent = first.match(/^[ \t]*/)?.[0].length ?? 0;
    while (i + 1 < lines.length) {
      // Newlines (and comments, which the comment stripper preserves as
      // whitespace) are ordinary lexical space inside an import declaration.
      // Look through blank lines before deciding whether the next token is a
      // continuation, but leave them for the outer scanner when it is not.
      let nextIndex = i + 1;
      while (nextIndex < lines.length && lines[nextIndex]!.trim() === '') nextIndex++;
      if (nextIndex >= lines.length) break;
      const next = lines[nextIndex]!;
      const trimmedNext = next.trim();
      const nextIndent = next.match(/^[ \t]*/)?.[0].length ?? 0;
      const hasModule = haskellImportDeclarationHasModule(declaration);
      const needsToken = !hasModule || /\b(?:as|hiding|safe)\s*$/.test(declaration);
      const startsContinuation = /^(?:qualified\b|as\b|hiding\b|\()/.test(trimmedNext);
      const continues = depth > 0
        || (nextIndent > baseIndent && (needsToken || startsContinuation));
      if (!continues || /^import\b/.test(trimmedNext)) break;
      i = nextIndex;
      declaration += ` ${next.trim()}`;
      depth += (next.match(/\(/g) ?? []).length - (next.match(/\)/g) ?? []).length;
    }
    declarations.push(declaration.replace(/\s+/g, ' ').trim());
  }
  return declarations;
}

function extractHaskellImportsFromStripped(stripped: string): ImportMapping[] {
  const mappings: ImportMapping[] = [];
  for (const declaration of haskellImportDeclarations(stripped)) {
    const body = declaration.replace(/^import\s+/, '');
    const match = body.match(HASKELL_IMPORT_DECLARATION_RE);
    if (!match) continue;
    const packageQualifier = match[3];
    const moduleName = match[4]!;
    const tail = match[5] ?? '';
    const listStart = tail.indexOf('(');
    const modifiers = listStart >= 0 ? tail.slice(0, listStart) : tail;
    const isQualified = !!match[2] || /\bqualified\b/.test(modifiers);
    const isHiding = /\bhiding\b/.test(modifiers);
    const alias = modifiers.match(new RegExp(
      `\\bas\\s+(${HASKELL_MODULE_NAME_SOURCE})(?=\\s|$)`,
      'u',
    ))?.[1];
    const listEnd = listStart >= 0 ? tail.lastIndexOf(')') : -1;
    const items = listStart >= 0 && listEnd > listStart
      ? splitHaskellList(tail.slice(listStart + 1, listEnd))
          .map(parseHaskellImportItem)
          .filter((item): item is HaskellImportItem => item !== null)
      : [];

    const directNames = items.map((item) => item.name);
    const hasValueItem = new Set(items.filter((item) => !item.typeOnly).map((item) => item.name));
    const hasTypeItem = new Set(items.filter((item) => !item.valueOnly).map((item) => item.name));
    const typeOnlyNames = [...new Set(items
      .filter((item) => item.typeOnly && !hasValueItem.has(item.name))
      .map((item) => item.name))];
    const valueOnlyNames = [...new Set(items
      .filter((item) => item.valueOnly && !hasTypeItem.has(item.name))
      .map((item) => item.name))];
    const parentExports = items.filter((item) => item.children === '*').map((item) => item.name);
    const parentChildren = items.flatMap((item) => Array.isArray(item.children)
      ? item.children.map((child) => ({
          parent: item.name,
          child: child.name,
          ...(child.typeOnly ? { haskellTypeOnly: true as const } : {}),
          ...(child.valueOnly ? { haskellValueOnly: true as const } : {}),
        }))
      : []);
    const restrictions = listStart < 0 ? {} : isHiding ? {
      excludedNames: directNames,
      excludedParentExports: parentExports,
      excludedParentChildren: parentChildren,
    } : {
      includedNames: directNames,
      includedParentExports: parentExports,
      includedParentChildren: parentChildren,
    };
    // GHC's `hiding (type T)` still hides a same-spelled data constructor T;
    // the namespace qualifier narrows positive import lists, not this deny-list
    // case. Preserve the ordinary hiding semantics here.
    const namespaceRestrictions = {
      ...(!isHiding && typeOnlyNames.length > 0
        ? { haskellTypeOnlyNames: typeOnlyNames }
        : {}),
      // Unlike `hiding (type T)`, which GHC defines to hide both same-spelled
      // namespaces, `hiding (pattern P)` leaves a same-spelled type visible.
      ...(valueOnlyNames.length > 0
        ? { haskellValueOnlyNames: valueOnlyNames }
        : {}),
    };

    // Even an unqualified Haskell import permits references through the full
    // module name; a qualified import exposes only this namespace mapping.
    mappings.push({
      localName: alias ?? moduleName,
      exportedName: '*',
      source: moduleName,
      ...(packageQualifier ? { packageQualifier } : {}),
      isDefault: false,
      isNamespace: true,
      isQualifiedOnly: isQualified,
      ...restrictions,
      ...namespaceRestrictions,
    });

    if (isQualified) continue;
    if (listStart < 0 || isHiding) {
      mappings.push({
        localName: '*',
        exportedName: '*',
        source: moduleName,
        ...(packageQualifier ? { packageQualifier } : {}),
        isDefault: false,
        isNamespace: false,
        ...restrictions,
        ...namespaceRestrictions,
      });
      continue;
    }

    for (const item of items) {
      mappings.push({
        localName: item.name,
        exportedName: item.name,
        source: moduleName,
        ...(packageQualifier ? { packageQualifier } : {}),
        isDefault: false,
        isNamespace: false,
        ...(item.typeOnly ? { haskellTypeOnly: true } : {}),
        ...(item.valueOnly ? { haskellValueOnly: true } : {}),
      });
      if (item.children === '*') {
        mappings.push({
          localName: '*',
          exportedName: '*',
          source: moduleName,
          ...(packageQualifier ? { packageQualifier } : {}),
          isDefault: false,
          isNamespace: false,
          parentExport: item.name,
        });
      } else if (item.children) {
        for (const child of item.children) {
          mappings.push({
            localName: child.name,
            exportedName: child.name,
            source: moduleName,
            ...(packageQualifier ? { packageQualifier } : {}),
            isDefault: false,
            isNamespace: false,
            parentExport: item.name,
            ...(child.typeOnly ? { haskellTypeOnly: true } : {}),
            ...(child.valueOnly ? { haskellValueOnly: true } : {}),
          });
        }
      }
    }
  }

  return mappings;
}

/**
 * Strip JS line + block comments from `content` while preserving
 * string literals (so `"//"` inside a string stays intact). A block
 * comment becomes one space, so the tokens either side stay apart. Used by
 * {@link extractReExports} over a whole file, so commented-out export-from
 * statements don't generate phantom re-export edges, and by
 * {@link extractJSImports} over just an import's `{ … }` list (which can come
 * from an SFC — never run it over SFC markup: `Don't` would open a string).
 *
 * Scanner is deliberately small: it only tracks the three contexts
 * relevant for JS/TS — single-quote string, double-quote string, and
 * template literal. Comment recognition is the JS spec subset, no
 * regex-literal awareness (which is fine for our use case: we don't
 * apply this to function bodies, only to top-level files and import lists).
 */
function stripJsComments(content: string): string {
  let out = '';
  let i = 0;
  let str: '"' | "'" | '`' | null = null;
  while (i < content.length) {
    const ch = content[i]!;
    if (str !== null) {
      out += ch;
      if (ch === '\\' && i + 1 < content.length) {
        out += content[i + 1]!;
        i += 2;
        continue;
      }
      if (ch === str) str = null;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      str = ch;
      out += ch;
      i++;
      continue;
    }
    if (ch === '/' && content[i + 1] === '/') {
      while (i < content.length && content[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && content[i + 1] === '*') {
      i += 2;
      while (i < content.length && !(content[i] === '*' && content[i + 1] === '/')) i++;
      i += 2;
      // A space, not nothing: `A/**/as B` must stay two words.
      out += ' ';
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * Extract JS/TS re-export declarations from `content`.
 *
 * Recognised forms:
 *   export { foo } from './a';
 *   export { foo as bar } from './a';
 *   export * from './a';
 *   export * as ns from './a';   (treated as wildcard for chasing)
 *   export { default as Foo } from './a';
 *   and TypeScript's `type` forms of each: `export type { foo } from`,
 *   `export { type foo } from`, `export type * from`.
 *
 * The walker intentionally stays regex-based — the import-resolver
 * elsewhere in this file already chooses regex over a fresh
 * tree-sitter pass, and this function shares that trade-off. Errors
 * fall through silently; resolution simply skips the broken file.
 */
export function extractReExports(content: string, language: Language): ReExport[] {
  if (language === 'haskell') return extractHaskellReExports(content);
  if (language === 'python') return extractPythonReExports(content);
  if (
    language !== 'typescript' &&
    language !== 'javascript' &&
    language !== 'tsx' &&
    language !== 'jsx' &&
    language !== 'arkts'
  ) {
    return [];
  }
  const out: ReExport[] = [];

  // Pre-strip block comments + line comments so a commented-out
  // `// export { x } from '...'` doesn't produce a phantom edge.
  // (Template literals are still a possible source of false positives;
  // a project that builds export statements as runtime strings is
  // out of scope.)
  const cleaned = stripJsComments(content);

  // Wildcard: `export * from '...'`, optionally `export type *`; `export * as ns
  // from '...'` exports `ns` alone.
  for (const m of cleaned.matchAll(WILDCARD_REEXPORT_RE)) {
    // `export * as ns` / `export * as "my ns"` (ES2022) exports the namespace alone.
    const ns = m[1] ?? (m[2] ? m[2].slice(1, -1) : undefined);
    out.push(ns ? { kind: 'namespace', exportedName: ns, source: m[3]! } : { kind: 'wildcard', source: m[3]! });
  }

  // Named: `export { a, b as c } from '...'`, with TypeScript's `type`
  // modifier on the list (`export type { … } from`) or an item (`{ type a }`).
  // `[^{}]`, not `[^}]`: a specifier list never holds a brace, so an unclosed
  // `{` stops at the next one instead of rescanning to the end of the file.
  for (const m of cleaned.matchAll(NAMED_REEXPORT_RE)) {
    const inner = m[1]!;
    const source = m[2]!;
    // Stripped again here: the file-wide pass above can lose its place (a JSX
    // `Don't`, a regex literal holding a quote) and leave a comment in the list.
    for (const raw of splitSpecifierList(cleanSpecifierList(inner))) {
      const specifier = parseSpecifier(raw);
      if (!specifier) continue;
      out.push({
        kind: 'named',
        exportedName: specifier.local,
        originalName: specifier.imported,
        source,
      });
    }
  }

  return out;
}

/**
 * Extract Haskell module re-exports from a module header:
 *
 *   module Facade (module Lib.Api, helper) where
 *
 * `module Lib.Api` is an explicit wildcard re-export. A named header item can
 * also forward a symbol that was explicitly imported into the facade.
 */
function extractHaskellReExports(content: string): ReExport[] {
  const stripped = stripHaskellComments(content);
  return extractHaskellReExportsFromStripped(stripped, extractHaskellImportsFromStripped(stripped));
}

function extractHaskellReExportsFromStripped(cleaned: string, imports: ImportMapping[]): ReExport[] {
  const header = cleaned.match(new RegExp(
    `\\bmodule\\s+(${HASKELL_MODULE_NAME_SOURCE})\\s*`,
    'u',
  ));
  if (!header) return [];
  const open = header.index! + header[0].length;
  if (cleaned[open] !== '(') return [];

  let depth = 0;
  let close = -1;
  for (let i = open; i < cleaned.length; i++) {
    if (cleaned[i] === '(') depth++;
    else if (cleaned[i] === ')') {
      depth--;
      if (depth === 0) {
        close = i;
        break;
      }
    }
  }
  if (close < 0 || !/^\s*where\b/.test(cleaned.slice(close + 1))) return [];

  const items = splitHaskellList(cleaned.slice(open + 1, close));

  const out: ReExport[] = [];
  const reExportKeys = new Set<string>();
  const pushUnique = (reExport: ReExport): void => {
    const key = JSON.stringify(reExport);
    if (reExportKeys.has(key)) return;
    reExportKeys.add(key);
    out.push(reExport);
  };
  const restrictionsFrom = (imp: ImportMapping) => ({
    ...(imp.haskellTypeOnlyNames ? { haskellTypeOnlyNames: imp.haskellTypeOnlyNames } : {}),
    ...(imp.haskellValueOnlyNames ? { haskellValueOnlyNames: imp.haskellValueOnlyNames } : {}),
    ...(imp.includedNames ? { includedNames: imp.includedNames } : {}),
    ...(imp.includedParentExports ? { includedParentExports: imp.includedParentExports } : {}),
    ...(imp.includedParentChildren ? { includedParentChildren: imp.includedParentChildren } : {}),
    ...(imp.excludedNames ? { excludedNames: imp.excludedNames } : {}),
    ...(imp.excludedParentExports ? { excludedParentExports: imp.excludedParentExports } : {}),
    ...(imp.excludedParentChildren ? { excludedParentChildren: imp.excludedParentChildren } : {}),
  });
  const routes = getHaskellImportRouteIndex(imports);
  // A wildcard and an explicit binding can both contribute. Keep their source
  // order, since it is part of the persisted import-surface fingerprint.
  let importOrder: Map<ImportMapping, number> | undefined;
  const routesFor = (name: string, qualifier?: string): ImportMapping[] => {
    if (qualifier !== undefined) return routes.namespacesByLocalName.get(qualifier) ?? [];
    const named = routes.explicitByLocalName.get(name);
    if (!named) return routes.wildcards;
    if (!routes.wildcards.length) return named;
    importOrder ??= new Map(imports.map((imp, index) => [imp, index]));
    return [...named, ...routes.wildcards].sort((a, b) => importOrder!.get(a)! - importOrder!.get(b)!);
  };
  const mappingExposes = (
    imp: ImportMapping,
    name: string,
    parent?: string,
    namespace?: 'type' | 'value',
    qualifier?: string,
  ): boolean => {
    if (qualifier !== undefined) {
      if (!imp.isNamespace || imp.localName !== qualifier) return false;
    } else if (imp.isNamespace) return false;
    if (qualifier === undefined && imp.localName !== '*' && imp.localName !== name) return false;
    if (qualifier !== undefined && imp.exportedName !== '*') return false;
    if (imp.parentExport && imp.parentExport !== parent) return false;
    if (namespace === 'value' && imp.haskellTypeOnly === true) return false;
    if (namespace === 'type' && imp.haskellValueOnly === true) return false;
    const namespaceMismatch = namespace === 'value'
      ? imp.haskellTypeOnlyNames?.includes(name) === true
      : namespace === 'type'
        ? imp.haskellValueOnlyNames?.includes(name) === true
        : false;
    if (imp.excludedNames?.includes(name) && !namespaceMismatch) return false;
    if (parent && imp.excludedParentExports?.includes(parent)) return false;
    if (parent && imp.excludedParentChildren?.some((item) =>
      item.parent === parent
      && item.child === name
      && haskellChildAllowsNamespace(item, namespace)
    )) return false;
    const hasAllowList = imp.includedNames !== undefined
      || imp.includedParentExports !== undefined
      || imp.includedParentChildren !== undefined;
    if (!hasAllowList) return true;
    return (imp.includedNames?.includes(name) === true && !namespaceMismatch)
      || (!!parent && imp.includedParentExports?.includes(parent) === true)
      || (!!parent && imp.includedParentChildren?.some((item) =>
        item.parent === parent
        && item.child === name
        && haskellChildAllowsNamespace(item, namespace)
      ) === true);
  };
  const sourcesFor = (
    name: string,
    parent?: string,
    namespace?: 'type' | 'value',
    qualifier?: string,
  ): ImportMapping[] => {
    const seen = new Set<string>();
    return routesFor(name, qualifier).flatMap((imp): ImportMapping[] => {
      // A leaf export may have entered scope as a grouped child. Retain each
      // possible imported owner instead of requiring the export list to use
      // the same grouping syntax as the import list.
      const parents = parent !== undefined ? [parent]
        : imp.parentExport ? [imp.parentExport]
        : [undefined, ...imp.includedParentExports ?? [],
            ...(imp.includedParentChildren ?? [])
              .filter((child) => child.child === name && haskellChildAllowsNamespace(child, namespace))
              .map((child) => child.parent)];
      return [...new Set(parents)].flatMap((routeParent): ImportMapping[] => {
        if (!mappingExposes(imp, name, routeParent, namespace, qualifier)) return [];
        const typeOnly = !mappingExposes(imp, name, routeParent, 'value', qualifier);
        const valueOnly = !mappingExposes(imp, name, routeParent, 'type', qualifier);
        const key = `${imp.source}\0${imp.packageQualifier ?? ''}\0${routeParent ?? ''}\0${imp.localName}\0${typeOnly ? 1 : 0}\0${valueOnly ? 1 : 0}\0${JSON.stringify([imp.excludedParentExports, imp.excludedParentChildren])}`;
        if (seen.has(key)) return [];
        seen.add(key);
        return [routeParent === imp.parentExport && typeOnly === !!imp.haskellTypeOnly && valueOnly === !!imp.haskellValueOnly
          ? imp : { ...imp, parentExport: routeParent, haskellTypeOnly: typeOnly || undefined, haskellValueOnly: valueOnly || undefined }];
      });
    });
  };

  for (const rawItem of items) {
    const moduleMatch = rawItem.match(new RegExp(
      `^module\\s+(${HASKELL_MODULE_NAME_SOURCE})$`,
      'u',
    ));
    if (moduleMatch) {
      // `module X` exports entities in scope both as X.name and as name.
      // An unqualified import supplies both itself; a qualified-only route
      // needs an identity intersection with the other unqualified imports.
      for (const imp of routes.namespacesByLocalName.get(moduleMatch[1]!) ?? []) {
        pushUnique({
          kind: 'wildcard',
          source: imp.source,
          ...(imp.packageQualifier ? { packageQualifier: imp.packageQualifier } : {}),
          ...(imp.isQualifiedOnly ? { haskellRequireUnqualified: true } : {}),
          ...restrictionsFrom(imp),
        });
      }
      continue;
    }

    const qualifiedItem = parseHaskellQualifiedExportItem(rawItem);
    const item = qualifiedItem?.item ?? parseHaskellImportItem(rawItem);
    if (!item) continue;
    const qualifier = qualifiedItem?.qualifier;
    const namespace = item.typeOnly ? 'type' : item.valueOnly ? 'value' : undefined;
    for (const imp of sourcesFor(item.name, undefined, namespace, qualifier)) {
      if ((imp.excludedParentExports?.length ?? 0) > 0
        || (imp.excludedParentChildren?.length ?? 0) > 0) {
        // The leaf's owner is not always known until the upstream declaration
        // is visited. Keep grouped hiding as a predicate on that declaration.
        const typeOnly = item.typeOnly || imp.haskellTypeOnly;
        const valueOnly = item.valueOnly || imp.haskellValueOnly;
        pushUnique({
          kind: 'wildcard',
          source: imp.source,
          ...(imp.packageQualifier ? { packageQualifier: imp.packageQualifier } : {}),
          ...(imp.parentExport ? {
            includedParentChildren: [{
              parent: imp.parentExport,
              child: item.name,
              ...(typeOnly ? { haskellTypeOnly: true as const } : {}),
              ...(valueOnly ? { haskellValueOnly: true as const } : {}),
            }],
          } : {
            includedNames: [item.name],
            ...(typeOnly ? { haskellTypeOnlyNames: [item.name] } : {}),
            ...(valueOnly ? { haskellValueOnlyNames: [item.name] } : {}),
            haskellClearParent: true,
          }),
          ...(imp.excludedParentExports ? { excludedParentExports: imp.excludedParentExports } : {}),
          ...(imp.excludedParentChildren ? { excludedParentChildren: imp.excludedParentChildren } : {}),
        });
        continue;
      }
      pushUnique({
        kind: 'named',
        exportedName: item.name,
        originalName: item.name,
        source: imp.source,
        ...(imp.parentExport ? { parentExport: imp.parentExport } : {}),
        ...(imp.packageQualifier ? { packageQualifier: imp.packageQualifier } : {}),
        ...((item.typeOnly || imp.haskellTypeOnly) ? { haskellTypeOnly: true } : {}),
        ...((item.valueOnly || imp.haskellValueOnly) ? { haskellValueOnly: true } : {}),
      });
    }

    if (Array.isArray(item.children)) {
      for (const child of item.children) {
        const childNamespace = child.typeOnly ? 'type' : child.valueOnly ? 'value' : undefined;
        for (const imp of sourcesFor(child.name, item.name, childNamespace, qualifier)) {
          pushUnique({
            kind: 'named',
            exportedName: child.name,
            originalName: child.name,
            source: imp.source,
            ...(imp.packageQualifier ? { packageQualifier: imp.packageQualifier } : {}),
            parentExport: item.name,
            haskellVerifyExportParent: true,
            ...((child.typeOnly || imp.haskellTypeOnly) ? { haskellTypeOnly: true } : {}),
            ...((child.valueOnly || imp.haskellValueOnly) ? { haskellValueOnly: true } : {}),
          });
        }
      }
    } else if (item.children === '*') {
      // Preserve the intersection between `T(..)` in the facade header and
      // the constructors/methods that its own imports actually brought into
      // scope. Explicit `T(A)` imports become named A re-exports; unrestricted
      // or `T(..)` imports retain a parent-scoped wildcard.
      for (const imp of imports) {
        if (qualifier !== undefined) {
          if (!imp.isNamespace || imp.localName !== qualifier) continue;
        } else if (imp.isNamespace) continue;
        if (!imp.isNamespace && imp.localName !== '*'
          && (!imp.parentExport || imp.parentExport === item.name)) {
          pushUnique({
            kind: 'named',
            exportedName: imp.localName,
            originalName: imp.exportedName,
            source: imp.source,
            parentExport: item.name,
            haskellVerifyExportParent: true,
            ...(imp.packageQualifier ? { packageQualifier: imp.packageQualifier } : {}),
            ...(imp.haskellTypeOnly ? { haskellTypeOnly: true } : {}),
            ...(imp.haskellValueOnly ? { haskellValueOnly: true } : {}),
          });
          continue;
        }
        // A separately imported selector/constructor can be regrouped under
        // its type too. Ownership is checked against the upstream node.
        for (const name of imp.includedNames ?? []) {
          pushUnique({
            kind: 'named',
            exportedName: name,
            originalName: name,
            source: imp.source,
            parentExport: item.name,
            haskellVerifyExportParent: true,
            ...(imp.packageQualifier ? { packageQualifier: imp.packageQualifier } : {}),
            ...(imp.haskellTypeOnlyNames?.includes(name) ? { haskellTypeOnly: true } : {}),
            ...(imp.haskellValueOnlyNames?.includes(name) ? { haskellValueOnly: true } : {}),
          });
        }
        // Qualified imports store selected children on their namespace
        // mapping rather than as separate named bindings. `O.T(..)` exports
        // precisely those visible children, with their original ownership.
        for (const child of imp.includedParentChildren ?? []) {
          if (child.parent !== item.name) continue;
          pushUnique({
            kind: 'named',
            exportedName: child.child,
            originalName: child.child,
            source: imp.source,
            parentExport: child.parent,
            haskellVerifyExportParent: true,
            ...(imp.packageQualifier ? { packageQualifier: imp.packageQualifier } : {}),
            ...(child.haskellTypeOnly ? { haskellTypeOnly: true } : {}),
            ...(child.haskellValueOnly ? { haskellValueOnly: true } : {}),
          });
        }
        const unrestrictedWildcard = !imp.parentExport
          && !imp.includedNames
          && !imp.includedParentExports
          && !imp.includedParentChildren;
        const parentWildcard = (qualifier !== undefined || imp.localName === '*')
          && (imp.parentExport === item.name
            || imp.includedParentExports?.includes(item.name)
            || unrestrictedWildcard);
        if (!parentWildcard || imp.excludedParentExports?.includes(item.name)) continue;
        pushUnique({
          kind: 'wildcard',
          source: imp.source,
          ...(imp.packageQualifier ? { packageQualifier: imp.packageQualifier } : {}),
          includedParentExports: [item.name],
          haskellVerifyExportParent: true,
          ...(imp.excludedNames ? { excludedNames: imp.excludedNames } : {}),
          ...(imp.excludedParentExports ? { excludedParentExports: imp.excludedParentExports } : {}),
          ...(imp.excludedParentChildren ? { excludedParentChildren: imp.excludedParentChildren } : {}),
        });
      }
    }
  }
  return compactHaskellReExports(out);
}

/**
 * Haskell permits a facade to list a name while importing many modules
 * without explicit import lists. Without compiler scope information every
 * such module is a conservative possible origin. Materializing that as one
 * named route per (name x module) is exact but pathological on GHC
 * compatibility facades, where it creates tens of thousands of objects and a
 * similarly wide recursive walk.
 *
 * Group identity named routes by source into an allow-listed wildcard, and
 * group parent-scoped wildcards with otherwise identical restrictions by
 * unioning their parent allow-lists. Both transformations preserve the union
 * of routes accepted by haskellReExportAllows. Renames and parent-qualified
 * named routes remain separate because they carry additional semantics.
 */
function compactHaskellReExports(reExports: ReExport[]): ReExport[] {
  const passthrough: ReExport[] = [];
  const identityGroups = new Map<string, {
    source: string;
    packageQualifier?: string;
    names: Set<string>;
    typeNames: Set<string>;
    valueNames: Set<string>;
  }>();
  const parentGroups = new Map<string, {
    base: Omit<WildcardReExport, 'includedParentExports'>;
    parents: Set<string>;
  }>();

  for (const reExport of reExports) {
    if (reExport.kind === 'named'
      && reExport.exportedName === reExport.originalName
      && reExport.parentExport === undefined) {
      const namespace = reExport.haskellTypeOnly
        ? 'type' as const
        : reExport.haskellValueOnly
          ? 'value' as const
          : undefined;
      const key = `${reExport.source}\0${reExport.packageQualifier ?? ''}`;
      let group = identityGroups.get(key);
      if (!group) {
        group = {
          source: reExport.source,
          ...(reExport.packageQualifier
            ? { packageQualifier: reExport.packageQualifier }
            : {}),
          names: new Set(),
          typeNames: new Set(),
          valueNames: new Set(),
        };
        identityGroups.set(key, group);
      }
      group.names.add(reExport.exportedName);
      if (namespace !== 'value') group.typeNames.add(reExport.exportedName);
      if (namespace !== 'type') group.valueNames.add(reExport.exportedName);
      continue;
    }

    if (reExport.kind === 'wildcard'
      && reExport.includedParentExports !== undefined
      && reExport.includedParentExports.length > 0
      && reExport.includedNames === undefined
      && reExport.includedParentChildren === undefined) {
      const { includedParentExports, ...base } = reExport;
      const key = JSON.stringify(base);
      let group = parentGroups.get(key);
      if (!group) {
        group = { base, parents: new Set() };
        parentGroups.set(key, group);
      }
      for (const parent of includedParentExports) {
        group.parents.add(parent);
      }
      continue;
    }

    passthrough.push(reExport);
  }

  for (const group of identityGroups.values()) {
    const names = [...group.names];
    const typeOnlyNames = names.filter((name) =>
      group.typeNames.has(name) && !group.valueNames.has(name)
    );
    const valueOnlyNames = names.filter((name) =>
      group.valueNames.has(name) && !group.typeNames.has(name)
    );
    passthrough.push({
      kind: 'wildcard',
      source: group.source,
      ...(group.packageQualifier ? { packageQualifier: group.packageQualifier } : {}),
      includedNames: names,
      ...(typeOnlyNames.length > 0 ? { haskellTypeOnlyNames: typeOnlyNames } : {}),
      ...(valueOnlyNames.length > 0 ? { haskellValueOnlyNames: valueOnlyNames } : {}),
      haskellClearParent: true,
    });
  }
  for (const group of parentGroups.values()) {
    passthrough.push({
      ...group.base,
      includedParentExports: [...group.parents],
      haskellCollapsedParents: true,
    });
  }

  return passthrough;
}

/**
 * A Python module's imports ARE its re-exports: `from .impl import foo` makes
 * `foo` an attribute of the module, which is exactly how a package
 * `__init__.py` publishes its API. Chased only after a direct lookup misses,
 * with the shared cycle guard and depth cap.
 */
function extractPythonReExports(content: string): ReExport[] {
  const out: ReExport[] = [];
  for (const { source, names, star } of pythonFromImports(stripCommentsForRegex(content, 'python'))) {
    if (star) out.push({ kind: 'wildcard', source });
    for (const { name, alias } of names) {
      out.push({ kind: 'named', exportedName: alias, originalName: name, source });
    }
  }
  return out;
}

/**
 * Resolve a reference using import mappings
 */
/**
 * JVM (Java / Kotlin) imports use fully-qualified names (`import
 * com.example.foo.Bar`) decoupled from filenames, so the JS/Python
 * style filesystem path lookup misses them whenever the file isn't
 * named after its primary symbol (Kotlin `Utils.kt` exporting `Bar`,
 * top-level fns, extension fns). Resolve them through the
 * `qualifiedName` index instead — populated by the package_header /
 * package_declaration namespace wrappers in the extractor.
 */
export function resolveJvmImport(
  ref: UnresolvedRef,
  context: ResolutionContext
): ResolvedRef | null {
  if (ref.referenceKind !== 'imports') return null;
  if (ref.language !== 'java' && ref.language !== 'kotlin') return null;

  const fqn = ref.referenceName;
  const lastDot = fqn.lastIndexOf('.');
  if (lastDot <= 0) return null;
  const pkg = fqn.substring(0, lastDot);
  const sym = fqn.substring(lastDot + 1);
  // Wildcard imports (`com.example.*`) deliberately punt to name-matcher.
  if (sym === '*') return null;

  const candidates = context.getNodesByQualifiedName(`${pkg}::${sym}`);
  if (candidates.length === 0) {
    // `import p.UtilsKt;` in Java names the class Kotlin compiles `p/Utils.kt`'s
    // top-level functions into: that file, in that package.
    if (ref.language !== 'java' || !/^\w+Kt$/.test(sym)) return null;
    const file = context
      .getNodesByName(`${sym.slice(0, -2)}.kt`)
      .find((n) => n.kind === 'file' && context.getNodesInFile(n.filePath).some((d) => d.kind === 'namespace' && d.qualifiedName === pkg));
    return file ? { original: ref, targetNodeId: file.id, confidence: 0.9, resolvedBy: 'import' } : null;
  }

  // Kotlin Multiplatform: an `expect` declaration and its `actual`s share one
  // FQN across source sets (commonMain / androidMain / appleMain). Taking the
  // first candidate let a single platform `actual` absorb every common-side
  // import, so the `expect` (the canonical API a commonMain file imports)
  // looked unused. A commonMain import resolves to the commonMain declaration,
  // a platform's to its `actual` (pickJvmDeclaration).
  const best = candidates.length === 1 ? candidates[0]! : pickJvmDeclaration(candidates, ref);
  return {
    original: ref,
    targetNodeId: best.id,
    confidence: 0.95,
    resolvedBy: 'import',
  };
}

/** `Alias` / `Alias.member` through a renaming Kotlin import, by the imported FQN. */
function resolveJvmAlias(ref: UnresolvedRef, imports: ImportMapping[], context: ResolutionContext): ResolvedRef | null {
  const dot = ref.referenceName.indexOf('.');
  const root = dot < 0 ? ref.referenceName : ref.referenceName.slice(0, dot);
  const imp = imports.find((m) => m.localName === root && m.localName !== m.exportedName);
  if (!imp) return null;
  const parts = imp.source.split('.');
  // The package is some prefix of the FQN; the rest is the type path (`Outer::Inner`).
  for (let i = parts.length - 1; i > 0; i--) {
    const target = context.getNodesByQualifiedName(`${parts.slice(0, i).join('.')}::${parts.slice(i).join('::')}`)[0];
    if (!target) continue;
    const member = dot < 0 ? null : ref.referenceName.slice(dot + 1);
    if (member === null) return { original: ref, targetNodeId: target.id, confidence: 0.9, resolvedBy: 'import' };
    if (member.includes('.')) return null;
    const found = context.getNodesByQualifiedName(`${target.qualifiedName}::${member}`)[0];
    return found ? { original: ref, targetNodeId: found.id, confidence: 0.9, resolvedBy: 'import' } : null;
  }
  return null;
}

/**
 * Pick the same-FQN candidate closest to `fromPath` by shared directory
 * prefix, preferring an `expect` declaration on a tie. Used to keep a Kotlin
 * Multiplatform `expect`/`actual` import resolving within the importer's own
 * source set instead of an arbitrary platform `actual`.
 */
function pickClosestJvmCandidate(candidates: Node[], fromPath: string): Node {
  const fromDirs = fromPath.split('/').slice(0, -1);
  const sharedPrefix = (p: string): number => {
    const d = p.split('/').slice(0, -1);
    let shared = 0;
    for (let i = 0; i < Math.min(fromDirs.length, d.length); i++) {
      if (fromDirs[i] === d[i]) shared++;
      else break;
    }
    return shared;
  };
  const isExpect = (n: Node): boolean => Array.isArray(n.decorators) && n.decorators.includes('expect');
  let best = candidates[0]!;
  let bestProx = sharedPrefix(best.filePath);
  for (let i = 1; i < candidates.length; i++) {
    const c = candidates[i]!;
    const prox = sharedPrefix(c.filePath);
    if (prox > bestProx || (prox === bestProx && isExpect(c) && !isExpect(best))) {
      best = c;
      bestProx = prox;
    }
  }
  return best;
}

/** The source set a file is in: `androidMain` of `lib/src/androidMain/kotlin/a/Util.kt`; null outside any `src/<set>/`. */
function kmpSourceSet(filePath: string): string | null {
  return /(?:^|\/)src\/([^/]+)\//.exec(filePath)?.[1] ?? null;
}

/** What a source set builds for: `android` of `androidMain` and `androidUnitTest`, `common` of `commonTest`. */
function kmpBuildTarget(set: string): string {
  return set.replace(/(?:Main|(?:Unit|Instrumented|Device|Host)?Test)$/, '');
}

/** Kotlin Multiplatform targets that build for the JVM. */
const KMP_JVM_TARGET = /^(?:android|jvm|desktop)/;

/**
 * Which of a declaration's same-named Kotlin Multiplatform declarations a JVM
 * reference reaches. A file compiled for common code sees the `expect`, so
 * commonMain and commonTest keep the nearest declaration, the `expect` on a
 * tie. Anything built for a platform sees the `actual`: Kotlin of that target's
 * source sets its own (an androidUnitTest the androidMain one) or that of a
 * target it builds on (`iosArm64Main` from `iosMain`), and with neither the
 * `expect`, as an intermediate source set does. Java, and a Kotlin module with
 * no source sets of its own, run against JVM bytecode, where no `expect` exists:
 * timber's Java sample calling `Timber.plant(…)` is the `androidMain` `actual`,
 * never an `iosMain` one. Of the JVM's targets the one its path names, else not
 * Android's: okhttp's samples are `jvmMain`'s, its `android-test` `androidMain`'s.
 */
function pickJvmDeclaration(declarations: Node[], ref: UnresolvedRef): Node {
  const actuals = declarations.filter((n) => n.decorators?.includes('actual'));
  if (actuals.length === 0 || actuals.length === declarations.length) return pickClosestJvmCandidate(declarations, ref.filePath);
  const set = kmpSourceSet(ref.filePath);
  const target = set === null ? null : kmpBuildTarget(set);
  const targetOf = (n: Node): string => kmpBuildTarget(kmpSourceSet(n.filePath) ?? '');
  if (target?.startsWith('common') || (target === null && ref.language !== 'java')) return pickClosestJvmCandidate(declarations, ref.filePath);
  const own = actuals.filter((n) => targetOf(n) === target);
  if (own.length > 0) return pickClosestJvmCandidate(own, ref.filePath);
  if (ref.language === 'java' || target === 'main' || target === 'test') {
    const jvm = actuals.filter((n) => KMP_JVM_TARGET.test(targetOf(n)));
    const android = /android/i.test(ref.filePath);
    const named = jvm.filter((n) => targetOf(n).startsWith('android') === android);
    return pickClosestJvmCandidate(named.length > 0 ? named : jvm.length > 0 ? jvm : actuals, ref.filePath);
  }
  const above = actuals.filter((n) => targetOf(n) !== '' && target!.startsWith(targetOf(n)));
  return pickClosestJvmCandidate(above.length > 0 ? above : declarations, ref.filePath);
}

/**
 * PHP scoped calls are encoded as "Alias.method" by both extractors. A use
 * mapping names a namespace, not a filesystem path, so resolve the receiver
 * through its localName and look up the method on that exact imported type.
 * undefined means this is not an imported static call; null means the import
 * owns the call but its method is unavailable, so name fallbacks must not guess.
 */
export function resolvePhpImportedStaticCall(
  ref: UnresolvedRef,
  context: ResolutionContext,
): ResolvedRef | null | undefined {
  if (ref.language !== 'php' || ref.referenceKind !== 'calls') return undefined;
  const call = /^(\w+)\.(\w+)$/.exec(ref.referenceName);
  if (!call) return undefined;
  const [, receiver, member] = call;
  const imp = context.getImportMappings(ref.filePath, ref.language)
    .find((i) => i.localName === receiver);
  if (!imp) return undefined;

  // PHP variables occupy a different namespace from class imports. Extraction
  // strips the leading "$" from "$Alias->method()" too; leave that receiver to
  // local type inference even when a class import has the same local name.
  const lines = context.getFileLines?.(ref.filePath) ?? context.readFile(ref.filePath)?.split('\n');
  const line = lines?.[ref.line - 1];
  if (line?.slice(ref.column).startsWith('$')) return undefined;

  const fqn = imp.source.replace(/^\\/, '');
  const separator = fqn.lastIndexOf('\\');
  const typeName = separator < 0
    ? fqn
    : `${fqn.slice(0, separator)}::${fqn.slice(separator + 1)}`;
  const owners = context.getNodesByQualifiedName(typeName)
    .filter((n) => n.language === 'php' && STATIC_MEMBER_CONTAINERS.has(n.kind));
  if (owners.length !== 1) return null;
  const owner = owners[0]!;
  const methods = phpOwnMethods(owner, member!, context);
  if (methods.length !== 1) return null;
  return { original: ref, targetNodeId: methods[0]!.id, confidence: 0.95, resolvedBy: 'import' };
}

/**
 * The methods a PHP class declares as `member`: spelled exactly so, else in
 * any letter case, since PHP reads method names without regard to it (#3297).
 */
function phpOwnMethods(owner: Node, member: string, context: ResolutionContext): Node[] {
  const exact = context.getNodesByQualifiedName(`${owner.qualifiedName}::${member}`)
    .filter((n) => n.language === 'php' && n.kind === 'method' && n.filePath === owner.filePath);
  if (exact.length > 0) return exact;
  const want = `${owner.qualifiedName}::${member}`.toLowerCase();
  return context.getNodesInFile(owner.filePath)
    .filter((n) => n.language === 'php' && n.kind === 'method' && n.qualifiedName.toLowerCase() === want);
}

/**
 * A module specifier written as a path — relative (`./x`, `../x`), rooted, or
 * an alias with a folder in it (`@/lib/x`, `~/x`, `$lib/x`) — or a scoped
 * package (`@excalidraw/common`), which no binding can be named and which a
 * `tsconfig` path or a workspace member can map to a project file; rather
 * than an imported binding's name or a bare package (`react`, `lodash`).
 */
function isJsPathSpecifier(name: string): boolean {
  return name.startsWith('./') || name.startsWith('../') || name === '.' || name === '..' ||
    (name.includes('/') && !/\s/.test(name));
}

/**
 * A JS/TS `imports` reference that names a module by path — from a script, or
 * from a Vue, Svelte or Astro component's. It names a FILE, not a symbol, so
 * it skips the resolver's name-exists pre-filter — a CommonJS `require('./x')`
 * has no import node of that name to pass it.
 */
export function isJsPathImportRef(ref: UnresolvedRef): boolean {
  return ref.referenceKind === 'imports' && ESM_IMPORT_LANGUAGES.has(ref.language) && isJsPathSpecifier(ref.referenceName);
}

/**
 * A JS/TS `imports` reference to the module of an import named by one bare
 * segment — `'config'` in `import { DEFAULT_THEME_MODE } from 'config'` under
 * `"baseUrl": "src"`. Shaped like a package, it names a file only when
 * resolveImportPath finds one (the app's `baseUrl` or catch-all `paths`, a
 * workspace member); a real package stays unresolved. A name some import
 * binds locally is that binding, not the module, and resolves as one.
 */
function isJsBareModuleRef(ref: UnresolvedRef, context: ResolutionContext): boolean {
  if (ref.referenceKind !== 'imports' || !ESM_IMPORT_LANGUAGES.has(ref.language) || isJsPathSpecifier(ref.referenceName)) return false;
  const imports = context.getImportMappings(ref.filePath, ref.language);
  return importsFrom(imports, ref.referenceName).length > 0 && importsBoundTo(imports, ref.referenceName).length === 0;
}

/**
 * The file a JS/TS module reference names, the way resolveViaImport reads it:
 * a path (`../lib/a`, `@/lib/x`), a scoped package a `tsconfig` path or a
 * workspace member maps to the project, or a bare module under a `baseUrl`.
 * Null for any other reference, and for one that names no file of the project
 * but its own.
 */
export function jsModuleFile(ref: UnresolvedRef, context: ResolutionContext): string | null {
  if (!isJsPathImportRef(ref) && !isJsBareModuleRef(ref, context)) return null;
  const declaring = declaredModuleFile(ref.referenceName, ref, context);
  if (declaring) return declaring.filePath;
  const file = resolveImportPath(ref.referenceName, ref.filePath, ref.language, context);
  return file && file !== ref.filePath ? file : null;
}

/** PHP reference kinds whose name is a class name, written as in the source. */
const PHP_CLASS_NAME_REFS: ReadonlySet<string> = new Set(['instantiates', 'extends', 'implements', 'references']);

/**
 * A PHP class name written with a namespace in it (#2256). `use App\Fields as
 * Field;` aliases a namespace, so `new Field\FirstName()`, `extends Field\Base`
 * and `Field\FirstName::make()` all name `App\Fields\FirstName`. PHP reads a
 * qualified name one way: a leading `\` makes it absolute; otherwise a first
 * segment a `use` imports is replaced by what it imports, and any other name is
 * relative to the current namespace. Both extractors emit the written name
 * verbatim, and with no `.` or `::` in it the pre-filter would drop it.
 * undefined means the ref is not a qualified class name (or names a method the
 * class inherits); null means it is but no single project class has that name
 * — it lives outside the project — so name fallbacks must not guess.
 */
export function resolvePhpQualifiedClassRef(
  ref: UnresolvedRef,
  context: ResolutionContext,
): ResolvedRef | null | undefined {
  if (ref.language !== 'php') return undefined;
  let name = ref.referenceName;
  let member: string | null = null;
  if (ref.referenceKind === 'calls') {
    // `(new Ns\Foo())->bar()` calls the object built, which the name matcher
    // reads (matchPhpNewReceiverCall), not a static method of a class.
    if (/^\(\s*new\s/i.test(name)) return undefined;
    // A static call on the class: `Field\FirstName::make()` is written `Field\FirstName.make`.
    const call = /^(.*\\[^\\.:]+)(?:\.|::)(\w+)$/.exec(name);
    if (!call) return undefined;
    name = call[1]!;
    member = call[2]!;
  } else if (!PHP_CLASS_NAME_REFS.has(ref.referenceKind)) {
    return undefined;
  }
  const separator = name.indexOf('\\');
  if (separator < 0) return undefined;

  let fqn: string;
  if (separator === 0) {
    fqn = name.slice(1);
  } else {
    // PHP matches a namespace alias without regard to case.
    const head = name.slice(0, separator).toLowerCase();
    const imp = context.getImportMappings(ref.filePath, ref.language).find((i) => i.localName.toLowerCase() === head);
    if (imp) {
      fqn = imp.source.replace(/^\\/, '') + name.slice(separator);
    } else {
      // `namespace App;` applies until the next namespace statement.
      const namespace = context.getNodesInFile(ref.filePath)
        .filter((n) => n.kind === 'namespace' && n.startLine <= ref.line)
        .sort((a, b) => b.startLine - a.startLine)[0];
      fqn = namespace ? `${namespace.qualifiedName}\\${name}` : name;
    }
  }

  const cut = fqn.lastIndexOf('\\');
  const qualifiedName = cut < 0 ? fqn : `${fqn.slice(0, cut)}::${fqn.slice(cut + 1)}`;
  const classes = context.getNodesByQualifiedName(qualifiedName)
    .filter((n) => n.language === 'php' && STATIC_MEMBER_CONTAINERS.has(n.kind));
  // A type mention can name something other than a class (a namespaced
  // constant or function), so it keeps the ordinary strategies.
  if (classes.length !== 1) return ref.referenceKind === 'references' ? undefined : null;
  const owner = classes[0]!;
  if (!member) return { original: ref, targetNodeId: owner.id, confidence: 0.95, resolvedBy: 'import' };
  const methods = phpOwnMethods(owner, member, context);
  // A method the class inherits is left to the strategies that walk supertypes.
  if (methods.length !== 1) return undefined;
  return { original: ref, targetNodeId: methods[0]!.id, confidence: 0.95, resolvedBy: 'import' };
}

/** TypeScript and JavaScript files: where the extractors record type names. */
const TS_JS_FILE = /\.[cm]?[jt]sx?$/i;

/**
 * The last name of a TypeScript type written qualified — `React.ReactNode`,
 * `TChat.ChatMessage`, `EQueryType.CLICKHOUSE` — which both extractors record
 * alone. TypeScript reads it as a member of what its qualifier names: the
 * module an import names (`import * as T`, or a package the repository
 * declares itself, `vscode.TextDocument`), a namespace, enum or class an
 * import names or the file declares, or a namespace the project declares
 * global (`Express.User`). Matched by the last name alone, outline's
 * `React.ReactNode` reached its own editor `class ReactNode`, excalidraw's
 * `TChat.ChatMessage` a `ChatMessage` component, signoz's
 * `EQueryType.CLICKHOUSE` another enum's member, and outline's
 * `UnfurlResourceType.Group` the `Group` model the file imports. undefined
 * when the name was not written after a qualifier this reads
 * (`import('./x').T`, a line break), names an `import X = ns.Y` alias, or
 * names a module whose member it cannot follow; null when the qualifier is a
 * package's or a global the project doesn't declare, or has no such member —
 * so name fallbacks must not guess.
 */
export function resolveTsQualifiedTypeRef(ref: UnresolvedRef, context: ResolutionContext): ResolvedRef | null | undefined {
  if (ref.referenceKind !== 'references' || !ESM_IMPORT_LANGUAGES.has(ref.language) || !TS_JS_FILE.test(ref.filePath)) return undefined;
  const qualifier = typeQualifier(ref, context);
  if (!qualifier) return undefined;
  const head = qualifier[0]!;
  const path = [...qualifier.slice(1), ref.referenceName];
  const imp = context.getImportMappings(ref.filePath, ref.language).find((m) => m.localName === head);
  let target: Node | null | undefined;
  if (imp) {
    target = importedTypeMember(imp, path, ref, context);
  } else {
    if (tsGlobalScope(ref.filePath, context)?.importAliases.has(head)) return undefined;
    target = ownTypeMember(head, path, ref, context);
    if (target === undefined) target = globalTypeMember(qualifier.join('.'), ref, context) ?? null;
  }
  if (target === undefined) return undefined;
  return target ? { original: ref, targetNodeId: target.id, confidence: 0.9, resolvedBy: imp ? 'import' : 'qualified-name' } : null;
}

/**
 * The names a type's last name was written after, first to last: `['React']`
 * for `React.ReactNode`, `['a', 'b']` for `a.b.C`. Null for a name written
 * alone, after an expression (`import('./x').T`), or not where the reference
 * puts it.
 */
function typeQualifier(ref: UnresolvedRef, context: ResolutionContext): string[] | null {
  const line = context.getFileLines?.(ref.filePath)?.[ref.line - 1] ?? context.readFile(ref.filePath)?.split(/\r?\n/)[ref.line - 1];
  if (!line?.startsWith(ref.referenceName, ref.column)) return null;
  const names: string[] = [];
  let i = ref.column - 1;
  for (;;) {
    while (i >= 0 && (line[i] === ' ' || line[i] === '\t')) i--;
    if (line[i] !== '.') break;
    i--;
    while (i >= 0 && (line[i] === ' ' || line[i] === '\t')) i--;
    const end = i + 1;
    while (i >= 0 && /[\w$]/.test(line[i]!)) i--;
    const name = line.slice(i + 1, end);
    if (!/^[A-Za-z_$][\w$]*$/.test(name)) return null;
    names.unshift(name);
  }
  return names.length > 0 ? names : null;
}

/**
 * A type path through an import of the file's: the module's export the path
 * starts with (`T.X`, through barrels and the repository's `declare module`
 * blocks), or the member of the enum, class or namespace the import names.
 * null for a package the repository doesn't declare, or a container without
 * the member; undefined when the module's export can't be followed.
 */
function importedTypeMember(imp: ImportMapping, path: string[], ref: UnresolvedRef, context: ResolutionContext): Node | null | undefined {
  const file = resolveImportPath(imp.source, ref.filePath, ref.language, context);
  let found: Node | undefined;
  let rest: string[];
  if (imp.isNamespace) {
    const want = { isDefault: false, isNamespace: true, exportedName: path[0]!, memberName: path[0]! };
    found = findImportedExport(imp.source, file, want, ref, context);
    if (found && path.length === 1) return found;
    rest = path.slice(1);
  } else {
    const want = { isDefault: imp.isDefault, isNamespace: false, exportedName: imp.isDefault ? 'default' : imp.exportedName, memberName: null };
    found = findImportedExport(imp.source, file, want, ref, context);
    rest = path;
  }
  if (found) {
    const member = STATIC_MEMBER_CONTAINERS.has(found.kind) ? containerMember(found, rest, context) : undefined;
    return member ?? typeMemberIn(found.filePath, [], [found.name, ...rest], context) ?? null;
  }
  // A namespace the module declares, for which the index holds no node.
  const namespace = imp.isNamespace ? path[0]! : imp.isDefault ? null : imp.exportedName;
  const declaring = file && namespace ? namespaceDeclaringFile(file, namespace, ref.language, context) : undefined;
  if (declaring) return typeMemberIn(declaring.file, [], [declaring.name, ...rest], context) ?? null;
  // A package from outside the repository, which it doesn't declare itself:
  // its type is no project node. An import this resolver can't follow but no
  // manifest declares, like zod's own tests' `import * as z from "zod/v3"`
  // through the package's `exports`, keeps the ordinary strategies.
  const outside = !file && !findAmbientModuleFile(imp.source, ref.filePath, context) &&
    context.isOutOfRepoImport?.(imp.source, ref.filePath, ref.language) === true;
  return outside ? null : undefined;
}

/**
 * A type path through what the file declares itself as `head`: in the
 * innermost namespace around the reference that declares it, else at the
 * file's top level. null when the file declares `head` but nothing at the
 * path; undefined when it declares no `head`.
 */
function ownTypeMember(head: string, path: string[], ref: UnresolvedRef, context: ResolutionContext): Node | null | undefined {
  const at = { startLine: ref.line, startColumn: ref.column };
  const scopes = namespaceBlocks(ref.filePath, context)
    .filter((b) => inBlock(at, b))
    .map((b) => b.path.split('.'))
    .sort((a, b) => b.length - a.length);
  for (const scope of [...scopes, []]) {
    if (!hasNamespace(ref.filePath, [...scope, head].join('.'), context) && declarationsIn(ref.filePath, scope, head, context).length === 0) continue;
    return typeMemberIn(ref.filePath, scope, [head, ...path], context) ?? null;
  }
  return undefined;
}

/**
 * The member of a namespace the project declares global (`Express.User`, an
 * interface in `declare global { namespace Express { … } }`): a declaration of
 * the reference's name directly in such a block. A test's or a fixture's
 * globals reach its tests only.
 */
function globalTypeMember(namespace: string, ref: UnresolvedRef, context: ResolutionContext): Node | undefined {
  const fromTest = isTestFile(ref.filePath);
  return context.getNodesByName(ref.referenceName)
    .filter((n) => {
      if (!TS_JS_FILE.test(n.filePath) || n.qualifiedName !== n.name || !MEMBER_DECLARATION_KINDS.has(n.kind)) return false;
      if (!fromTest && isTestFile(n.filePath)) return false;
      const block = innermostBlock(n, namespaceBlocks(n.filePath, context));
      return block?.global === true && block.path === namespace;
    })
    .sort(typesFirst)[0];
}

/**
 * What `path` names in `file`, from the namespace `scope` (the file's top
 * level when empty): a namespace takes the next name as a member of its own,
 * and an enum, a class or an interface takes the rest as its `::` members.
 */
function typeMemberIn(file: string, scope: string[], path: string[], context: ResolutionContext): Node | undefined {
  const [name, ...rest] = path;
  if (name === undefined) return undefined;
  if (rest.length > 0 && hasNamespace(file, [...scope, name].join('.'), context)) {
    return typeMemberIn(file, [...scope, name], rest, context);
  }
  const declared = declarationsIn(file, scope, name, context);
  if (rest.length === 0) return declared[0];
  const container = declared.find((n) => STATIC_MEMBER_CONTAINERS.has(n.kind));
  return container ? containerMember(container, rest, context) : undefined;
}

/** An enum's, a class's or an interface's member at `path` (`Kind::Line`), in the container's own file. */
function containerMember(container: Node, path: string[], context: ResolutionContext): Node | undefined {
  if (path.length === 0) return undefined;
  return context.getNodesByQualifiedName(`${container.qualifiedName}::${path.join('::')}`)
    .filter((n) => n.filePath === container.filePath)
    .sort(typesFirst)[0];
}

/** Kinds a declaration at a file's or a namespace's own level has; a class's member is `Class::member`. */
const MEMBER_DECLARATION_KINDS: ReadonlySet<Node['kind']> = new Set<Node['kind']>([
  'class', 'interface', 'type_alias', 'enum', 'struct', 'function', 'component', 'constant', 'variable',
]);

/** Kinds a type position names. */
const TYPE_DECLARATION_KINDS: ReadonlySet<Node['kind']> = new Set<Node['kind']>([
  'class', 'interface', 'type_alias', 'enum', 'enum_member', 'struct',
]);

/** Types before values: an interface before the constant merged with it. */
function typesFirst(a: Node, b: Node): number {
  return Number(!TYPE_DECLARATION_KINDS.has(a.kind)) - Number(!TYPE_DECLARATION_KINDS.has(b.kind));
}

/** The declarations named `name` directly in the namespace `scope` of `file` (its top level when empty), types first. */
function declarationsIn(file: string, scope: string[], name: string, context: ResolutionContext): Node[] {
  const blocks = namespaceBlocks(file, context);
  const want = scope.join('.');
  return (context.getNodesInFileNamed?.(file, name) ?? nodesNamed(context, file, name).filter((n) => n.name === name))
    .filter((n) => n.qualifiedName === name && MEMBER_DECLARATION_KINDS.has(n.kind) && (innermostBlock(n, blocks)?.path ?? '') === want)
    .sort(typesFirst);
}

/** Whether `file` declares the namespace `path`, itself or as the prefix of a longer one (`namespace A.B` declares `A`). */
function hasNamespace(file: string, path: string, context: ResolutionContext): boolean {
  return namespaceBlocks(file, context).some((b) => b.path === path || b.path.startsWith(`${path}.`));
}

/** The innermost namespace block a node starts in. */
function innermostBlock(node: Pick<Node, 'startLine' | 'startColumn'>, blocks: readonly NamespaceBlock[]): NamespaceBlock | undefined {
  let inner: NamespaceBlock | undefined;
  for (const block of blocks) {
    if (!inBlock(node, block)) continue;
    if (!inner || block.startLine > inner.startLine || (block.startLine === inner.startLine && block.startColumn > inner.startColumn)) inner = block;
  }
  return inner;
}

/** The file that declares the namespace a module exports as `name`, through its re-exports, and the name it declares it under. */
function namespaceDeclaringFile(
  file: string,
  name: string,
  language: Language,
  context: ResolutionContext,
  depth = 0,
): { file: string; name: string } | undefined {
  if (depth > REEXPORT_MAX_DEPTH) return undefined;
  if (namespaceBlocks(file, context).some((b) => b.path === name || b.path.startsWith(`${name}.`))) return { file, name };
  for (const rex of context.getReExports?.(file, language) ?? []) {
    if (rex.kind !== 'wildcard' && !(rex.kind === 'named' && rex.exportedName === name)) continue;
    const next = resolveImportPath(rex.source, file, language, context);
    const found = next ? namespaceDeclaringFile(next, rex.kind === 'named' ? rex.originalName : name, language, context, depth + 1) : undefined;
    if (found) return found;
  }
  return undefined;
}

/**
 * The module whose namespace object `file` exports as `name`, when that
 * export is one (#2951): `export * as name from './m'`, or a namespace import
 * the file exports by clause, zod's `import * as z from './external.js';
 * export { z }` — through named re-exports and `export *` lines, as the
 * barrels that pass the name on write them. Null when the file declares the
 * name itself, or exports no namespace by it.
 */
function namespaceExportModule(
  file: string,
  name: string,
  language: Language,
  context: ResolutionContext,
  depth = 0,
  seen = new Set<string>(),
): string | null {
  if (depth > REEXPORT_MAX_DEPTH || seen.has(file)) return null;
  seen.add(file);
  if (exportedByName(file, getFileExportIndex(file, context), name, context)) return null;
  const reExports = context.getReExports?.(file, language) ?? [];
  const namespaced = reExports.find((rex) => rex.kind === 'namespace' && rex.exportedName === name);
  if (namespaced) return resolveImportPath(namespaced.source, file, language, context);
  const source = context.readFile(file);
  if (source?.includes('export')) {
    for (const { exportedName, localName } of extractLocalExportAliases(source)) {
      if (exportedName !== name) continue;
      const imported = context.getImportMappings(file, language).find((m) => m.isNamespace && m.localName === localName);
      if (imported) return resolveImportPath(imported.source, file, language, context);
    }
  }
  for (const rex of reExports) {
    if (rex.kind !== 'wildcard' && !(rex.kind === 'named' && rex.exportedName === name)) continue;
    const next = resolveImportPath(rex.source, file, language, context);
    const found = next ? namespaceExportModule(next, rex.kind === 'named' ? rex.originalName : name, language, context, depth + 1, seen) : null;
    if (found) return found;
  }
  return null;
}

export function resolveViaImport(
  ref: UnresolvedRef,
  context: ResolutionContext
): ResolvedRef | null {
  // A JS/TS module specifier — `import './polyfills'`, the module of `import x
  // from '../lib/a'`, a CommonJS `require('./application')` — names a FILE,
  // found the way the runtime finds it: extensions, `index` files, path
  // aliases. Matching the basename instead missed every extensionless one
  // (the common spelling) and could land on a same-named file elsewhere.
  const moduleFile = jsModuleFile(ref, context);
  if (moduleFile) {
    const fileNode = context.getNodesInFile(moduleFile).find((n) => n.kind === 'file');
    if (fileNode) return { original: ref, targetNodeId: fileNode.id, confidence: 0.9, resolvedBy: 'import' };
  }
  // A Dart `import` / `export` URI names a library file, and a `part` URI one
  // of the library's own files: `package:app/x.dart` is app's lib/x.dart, any
  // other path is from the file the directive is in.
  if (isDartImportRef(ref)) {
    const file = dartDirectiveFile(ref.filePath, ref.referenceName, context);
    const fileNode = file && file !== ref.filePath ? context.getNodesInFile(file).find((n) => n.kind === 'file') : undefined;
    return fileNode ? { original: ref, targetNodeId: fileNode.id, confidence: 0.9, resolvedBy: 'import' } : null;
  }
  // C/C++ #include references — resolve directly to the included file
  // (file→file edge), bypassing symbol lookup. The extractor emits these
  // with `referenceKind: 'imports'` and `referenceName: <include path>`
  // (e.g. "uint256.h" or "common/args.h"). Without this branch the
  // include-dir scan path inside resolveImportPath never produces an
  // edge — resolveViaImport's symbol lookup below would search the
  // resolved file for a symbol named like the file extension and fail.
  if ((ref.language === 'c' || ref.language === 'cpp') && ref.referenceKind === 'imports') {
    // C/C++ quoted includes (`#include "X.h"`) resolve relative to the
    // INCLUDING file's own directory first (the C standard's quoted-include
    // search order). Prefer a same-directory header over an -I directory or a
    // same-named header on another platform (windows/code/RNCAsyncStorage.h vs
    // apple/.../RNCAsyncStorage.h) — the include-dir heuristic below would
    // otherwise pick an arbitrary same-named header, leaving the real local one
    // with no dependents.
    const slash = ref.filePath.lastIndexOf('/');
    const fromDir = slash >= 0 ? ref.filePath.slice(0, slash) : '';
    const siblingPath = path.posix.normalize(fromDir ? `${fromDir}/${ref.referenceName}` : ref.referenceName);
    const siblingBase = siblingPath.split('/').pop()!;
    const sibling = context
      .getNodesByName(siblingBase)
      .find((n) => n.kind === 'file' && n.filePath === siblingPath);
    if (sibling) {
      return { original: ref, targetNodeId: sibling.id, confidence: 0.92, resolvedBy: 'import' };
    }
    const resolvedPath = resolveImportPath(ref.referenceName, ref.filePath, ref.language, context);
    if (!resolvedPath) return null;
    const basename = resolvedPath.split('/').pop()!;
    const fileNodes = context.getNodesByName(basename).filter((n) => n.kind === 'file');
    const fileNode = fileNodes.find((n) => n.filePath === resolvedPath);
    if (fileNode) {
      return {
        original: ref,
        targetNodeId: fileNode.id,
        confidence: 0.9,
        resolvedBy: 'import',
      };
    }
    return null;
  }

  // COBOL COPY / EXEC SQL INCLUDE — resolve the copybook member to a
  // file→file edge, mirroring the C/C++ include branch above. A member that
  // matches no indexed file (compiler-supplied copybooks like SQLCA/DFHAID)
  // stays unresolved — callers must not fall back to the symbol name-matcher,
  // which would connect it to a same-named import symbol elsewhere.
  if (isCobolCopybookRef(ref)) {
    const resolvedPath = resolveImportPath(ref.referenceName, ref.filePath, ref.language!, context);
    if (!resolvedPath) return null;
    const basename = resolvedPath.split('/').pop()!;
    const fileNode = context
      .getNodesByName(basename)
      .find((n) => n.kind === 'file' && n.filePath === resolvedPath);
    if (fileNode) {
      return {
        original: ref,
        targetNodeId: fileNode.id,
        confidence: 0.9,
        resolvedBy: 'import',
      };
    }
    return null;
  }

  // PHP include/require — resolve the static string path to a file→file
  // edge, mirroring the C/C++ branch above. Distinguish include PATHS from
  // namespace `use` symbols by shape: an include path contains a slash or a
  // file extension ("lib.php", "inc/db.php", "../x.php"), whereas a namespace
  // use is an FQN (App\Foo\Bar) or a bare class symbol (Closure) — PHP
  // identifiers contain neither '/' nor '.'. Only path-shaped references are
  // includes; symbol references fall through to the namespace resolution.
  if (isPhpIncludePathRef(ref)) {
    const resolvedPath = resolvePhpIncludePath(ref.referenceName, ref.filePath, context);
    if (resolvedPath) {
      const basename = resolvedPath.split('/').pop()!;
      const fileNode = context
        .getNodesByName(basename)
        .find((n) => n.kind === 'file' && n.filePath === resolvedPath);
      if (fileNode) {
        return {
          original: ref,
          targetNodeId: fileNode.id,
          confidence: 0.9,
          resolvedBy: 'import',
        };
      }
    }
    // A path-shaped include that doesn't resolve to a known project file is a
    // dead end. Return unresolved rather than falling through to the symbol
    // name-matcher, which would mis-connect e.g. "inc/db.php" to an unrelated
    // db.php elsewhere in the tree — a wrong edge is worse than a missing one.
    return null;
  }

  // Nix static project-path imports (`import ./x.nix`, `builtins.import ./dir`,
  // `import ./x.nix {}`) resolve to file nodes only. Do not resolve
  // angle-bracket channels, attribute expressions, variables, or other dynamic
  // expressions as project files.
  if (isNixPathImportRef(ref)) {
    const resolvedPath = resolveImportPath(ref.referenceName, ref.filePath, ref.language, context);
    if (!resolvedPath) return null;

    const basename = resolvedPath.split('/').pop()!;
    const fileNode = context
      .getNodesByName(basename)
      .find((n) => n.kind === 'file' && n.filePath === resolvedPath);

    if (fileNode) {
      return {
        original: ref,
        targetNodeId: fileNode.id,
        confidence: 0.9,
        resolvedBy: 'import',
      };
    }
    return null;
  }

  // Use cached import mappings (avoids re-reading and re-parsing per ref)
  let imports = context.getImportMappings(ref.filePath, ref.language);
  if (imports.length === 0 && !context.readFile(ref.filePath)) {
    return null;
  }

  if (ref.language === 'haskell') {
    // Haskell's import/export and type/value namespace rules are not compatible
    // with the JS-style mapping fallback below. A miss here is intentional.
    return resolveHaskellImportedReference(ref, imports, context);
  }

  // Go cross-package calls: `pkga.FuncX(...)` extracts to referenceName
  // `pkga.FuncX` and the import `github.com/example/myproject/pkga`
  // maps to a *package directory* containing one or more .go files.
  // The generic file-based lookup below can't follow that — issue #388.
  if (ref.language === 'go') {
    const goResult = resolveGoCrossPackageReference(ref, imports, context);
    if (goResult) return goResult;
  }

  // Java / Kotlin: imports are FQNs (`import com.example.Foo;`) — no
  // resolvable file path the JS/TS-style chain below could follow. Look
  // up the symbol by name and filter to the candidate whose file path
  // matches the imported FQN. This is the disambiguation signal that
  // breaks the same-name class collision the path-proximity matcher
  // can't resolve (issue #314).
  if (ref.language === 'java' || ref.language === 'kotlin') {
    const javaResult = resolveJavaImportedReference(ref, imports, context);
    if (javaResult) return javaResult;
  }

  // Python qualified access through an imported MODULE: `certs.where()` after
  // `from . import certs`, `mod.func()` after `import mod`. The receiver names a
  // submodule (a file), not a symbol, so the generic symbol lookup below would
  // search the *package* for `certs` instead of looking inside the module.
  if (ref.language === 'python') {
    // Only the imports the receiver means where it is read: none of the file's
    // when the function binds the name itself (see pythonImportsInScope).
    imports = pythonImportsInScope(ref, imports, context);
    const pyResult = resolvePythonModuleMember(ref, imports, context);
    if (pyResult) return pyResult;
    // Absolute dotted module import: `import conduit.apps.articles.signals`
    // (the standard Django AppConfig.ready() signal-registration pattern, and
    // any side-effect `import pkg.mod`). Map the dotted path to its file.
    const pyModResult = resolvePythonAbsoluteModule(ref, context);
    if (pyModResult) return pyModResult;
  }

  // Rust qualified path: resolve the module prefix of `crate::m::Item` /
  // `self::sub::Item` / `super::m::func` to a file, then find the leaf symbol in
  // it. Disambiguates common-name `pub use self::read::read` re-exports that
  // name-matching would land on the wrong same-named symbol.
  if (ref.language === 'rust' && ref.referenceName.includes('::')) {
    const rustResult = resolveRustPathReference(ref, context);
    if (rustResult) return rustResult;
  }

  // Lua / Luau `require(...)`: a dotted module path (`a.b.c` from
  // `require("a.b.c")`) or an instance-path leaf (`Signal` from
  // `require(script.Parent.Signal)`) — map it to a module file. There's no static
  // import statement, so the generic path-matcher can't bridge the dot↔slash /
  // leaf↔basename gap; resolve it explicitly to the module file.
  if ((ref.language === 'lua' || ref.language === 'luau') && ref.referenceKind === 'imports') {
    const luaResult = resolveLuaRequire(ref, context);
    if (luaResult) return luaResult;
  }

  // Whole-module / namespace imports → link the importing file to the module
  // file. Python `from . import certs` / `import mod`, and TS/JS `import * as ns
  // from './x'` (so a namespace touched only via a value-member read still
  // records the dependency). A named TS/JS import returns null here and falls
  // through to symbol resolution below.
  if (
    ref.language === 'python' ||
    ref.language === 'typescript' ||
    ref.language === 'tsx' ||
    ref.language === 'javascript' ||
    ref.language === 'jsx' ||
    ref.language === 'arkts'
  ) {
    const moduleFile = resolveModuleImportToFile(ref, imports, context);
    if (moduleFile) return moduleFile;
  }

  // Kotlin's `import app.model.Outer.Inner as Made`: `Made.create()` is the
  // aliased class's member, found by its FQN — nothing else binds the alias.
  if (ref.language === 'kotlin' && ref.referenceKind !== 'imports') {
    const aliased = resolveJvmAlias(ref, imports, context);
    if (aliased) return aliased;
  }

  // Check if the reference name matches any import
  for (const imp of importsReadBy(imports, ref.referenceName)) {
    if (imp.localName === ref.referenceName || ref.referenceName.startsWith(imp.localName + '.')) {
      // Resolve the import path
      // Python absolute and relative specifiers alike resolve here, from the
      // project's package roots — including aliases used as receiver types (#1820).
      const resolvedPath = resolveImportPath(
        imp.source,
        ref.filePath,
        ref.language,
        context
      );

      // A package the repository declares itself may resolve to no file at all.
      if (resolvedPath || isBareModuleSpecifier(imp.source, ref.language)) {
        const exportedName = imp.isDefault ? 'default' : imp.exportedName;
        const memberName = imp.isNamespace
          ? ref.referenceName.replace(imp.localName + '.', '')
          : null;
        const want = { isDefault: imp.isDefault, isNamespace: imp.isNamespace, exportedName, memberName };

        const targetNode = findImportedExport(imp.source, resolvedPath, want, ref, context);
        const memberRead = !imp.isNamespace && ref.referenceName.startsWith(imp.localName + '.');

        // A name the module exports as a module namespace — `export * as ns
        // from './m'`, or zod's `import * as z from './external.js'; export
        // { z }` — is that module, as `import * as` of it is (#2951): `z.ipv4()`
        // is what the module exports as `ipv4` and nothing else, and the import
        // itself links the module's file.
        const namespace = !targetNode && !imp.isNamespace && !imp.isDefault && resolvedPath && ESM_IMPORT_LANGUAGES.has(ref.language)
          ? namespaceExportModule(resolvedPath, exportedName, ref.language, context) : null;
        if (namespace) {
          if (memberRead) {
            const member = ref.referenceName.slice(imp.localName.length + 1);
            const found = findExportedSymbol(namespace, { isDefault: false, isNamespace: true, exportedName: member.split('.')[0]!, memberName: member }, ref.language, context, new Set());
            if (found) return { original: ref, targetNodeId: found.id, confidence: 0.9, resolvedBy: 'import' };
          } else if (ref.referenceKind === 'imports') {
            const fileNode = context.getNodesInFile(namespace).find((n) => n.kind === 'file');
            if (fileNode) return { original: ref, targetNodeId: fileNode.id, confidence: 0.9, resolvedBy: 'import' };
          }
          continue;
        }

        // `named.second()` through a default binding: what the module exports
        // as `second`. `require('./m')` is the whole module, and so is a
        // default import of a CommonJS one. Where the module states no default
        // the name it exports comes first, since all that was found is the
        // guess at its first export, and nothing else can be the answer.
        const throughDefault = memberRead && imp.isDefault && ESM_IMPORT_LANGUAGES.has(ref.language);
        const exported = throughDefault
          ? findImportedExport(imp.source, resolvedPath, { ...want, isDefault: false, isNamespace: true, memberName: ref.referenceName.slice(imp.localName.length + 1) }, ref, context)
          : undefined;
        const guessed = throughDefault && !(targetNode && isStatedDefaultExport(targetNode, context));
        if (guessed && exported) return { original: ref, targetNodeId: exported.id, confidence: 0.9, resolvedBy: 'import' };

        if (targetNode) {
          // `Foo.bar()` / `Foo.CONST` — a NAMED (non-namespace) class import
          // accessed through a member. `findExportedSymbol` resolved `Foo` to
          // the class itself; descend into it so the reference links to the
          // member `bar`, not the class. Without this the edge points at the
          // class and `createEdges` then mis-promotes the call to an
          // `instantiates` edge, so the static method shows zero callers and a
          // hollow impact radius. (#825)
          if (memberRead) {
            const memberNode = resolveStaticMember(targetNode, ref, imp.localName, context);
            if (memberNode) {
              return {
                original: ref,
                targetNodeId: memberNode.id,
                confidence: 0.9,
                resolvedBy: 'import',
              };
            }
            // An imported object literal used as a namespace (#1573):
            // `api.call()` after `import { api } from './api'` where `api` is
            // `export const api = { call() {…} }`. Its members have bare
            // qualified names inside the constant's extent, so the
            // `Container::member` lookup above can't see them and the edge
            // landed on the constant — every cross-file caller of the method
            // went missing. Resolve the member by containment instead.
            if (targetNode.kind === 'constant' || targetNode.kind === 'variable') {
              const member = ref.referenceName.slice(imp.localName.length + 1).split('.')[0];
              if (member) {
                const literalMember = resolveObjectLiteralMember(targetNode, member, ref, context, 0.9, 'import');
                if (literalMember) return literalMember;
                const aliasMember = resolveObjectLiteralAlias(targetNode, member, ref, context);
                if (aliasMember) return aliasMember;
              }
            }
            // An imported VALUE (singleton constant / shared instance) called
            // through a member: `reproStore.notifyJoinGuildStatus()` after
            // `import { reproStore } from './store'`. findExportedSymbol
            // resolved the CONSTANT itself; linking the CALL there hides the
            // real callee — callers of the method miss every cross-file use
            // and the method can look unused (#1292). Infer the value's type
            // from its own declaration in the exporting file and resolve the
            // member on that type. resolveMethodOnType VALIDATES the type
            // declares the method, so a mis-inference falls through to the
            // constant edge below rather than fabricating a wrong one.
            const instanceMember = resolveImportedInstanceMember(targetNode, ref, imp.localName, context);
            if (instanceMember) return instanceMember;

            // `module.exports = main; module.exports.extra = …`, then `m.extra()`.
            if (exported) return { original: ref, targetNodeId: exported.id, confidence: 0.9, resolvedBy: 'import' };

            // Finding a named Python import proves the receiver exists, not
            // its requested attribute. In particular, task.delay() enqueues
            // work; it does not call the imported task function directly.
            // Keep unknown members unresolved (including callback values)
            // instead of falling back to the receiver as their target.
            if (ref.language === 'python') return null;

            // A member of the guess at a module's first export is no member of
            // the module: the receiver isn't known, so there is nothing to name.
            if (guessed) continue;

            // Nor is a member of a FUNCTION imported by name a call of the
            // function: `stream.onAbort()` after `import { stream } from
            // './streaming'` reads a property of the function object (#2953),
            // which a namespace merged with the function may declare (vscode's
            // `observableFromEvent.batchEventsGlobally()`). `fn.call(…)` and
            // `fn.apply(…)` run it, and `fn.bind(…)` hands it on.
            const member = ref.referenceName.slice(imp.localName.length + 1);
            if (targetNode.kind === 'function' && !imp.isDefault && ESM_IMPORT_LANGUAGES.has(ref.language) && !/^(?:call|apply|bind)$/.test(member)) {
              const merged = hasNamespace(targetNode.filePath, targetNode.name, context)
                ? typeMemberIn(targetNode.filePath, [targetNode.name], member.split('.'), context) : undefined;
              if (merged) return { original: ref, targetNodeId: merged.id, confidence: 0.9, resolvedBy: 'import' };
              continue;
            }
          }

          return {
            original: ref,
            targetNodeId: targetNode.id,
            confidence: 0.9,
            resolvedBy: 'import',
          };
        }
      }
    }
  }

  // A barrel's own `export { A, B as C } from './x'` names `A` and `B` the way
  // the module calls them, and binds neither, so no import above holds them.
  // Each resolves through the module the statement names, as an import does:
  // looked up by its name alone, it reached a namesake elsewhere in the
  // project (luci-go milo's commit table barrel, a build table's context).
  if (ref.referenceKind === 'imports' && ESM_IMPORT_LANGUAGES.has(ref.language)) {
    const source = reExportSource(ref.referenceName, ref, context);
    const resolvedPath = source === undefined ? null : resolveImportPath(source, ref.filePath, ref.language, context);
    const targetNode = resolvedPath === null ? undefined : findExportedSymbol(
      resolvedPath,
      { isDefault: false, isNamespace: false, exportedName: ref.referenceName, memberName: null },
      ref.language,
      context,
      new Set()
    );
    if (targetNode) return { original: ref, targetNodeId: targetNode.id, confidence: 0.9, resolvedBy: 'import' };
  }

  return null;
}

/** Check import visibility after a record constructor has identified one exact field. */
export function haskellRecordFieldIsVisible(
  ref: UnresolvedRef,
  field: Node,
  context: ResolutionContext,
): boolean {
  const parsed = parseHaskellReferenceName(ref.referenceName);
  if (field.filePath === ref.filePath) {
    return parsed.qualifier === null || context.getNodesInFile(ref.filePath).some((node) =>
      node.language === 'haskell' && node.kind === 'namespace' && node.name === parsed.qualifier
    );
  }
  // DisambiguateRecordFields permits an unqualified label even when its field
  // is in scope only under a module alias. Every import has a namespace route;
  // traverse those routes with an exact-entity predicate, preserving export
  // lists, hiding, parent selections, and package qualification.
  const imports = context.getImportMappings(ref.filePath, 'haskell');
  for (const imp of imports) {
    if (!imp.isNamespace || imp.packageQualifier !== undefined) continue;
    if (parsed.qualifier !== null && parsed.qualifier !== imp.localName) continue;
    if (!haskellReExportCouldExposeName(imp, parsed.member, 'value')) continue;
    const modulePath = resolveImportPath(imp.source, ref.filePath, 'haskell', context);
    if (!modulePath) continue;
    const target = findExportedSymbolResult(modulePath, {
      isDefault: false,
      isNamespace: false,
      exportedName: parsed.member,
      memberName: null,
      haskellNamespace: 'value',
      haskellAllows: (node) => node.id === field.id && haskellReExportAllows(imp, parsed.member, node),
    }, 'haskell', context, new Set());
    if (target && target !== HASKELL_EXPORT_AMBIGUOUS) return true;
  }
  return false;
}

/** Module-level declarations share the import namespace; only nested locals shadow it. */
export function haskellImportConflictsWithLocal(
  ref: UnresolvedRef,
  localTarget: Node,
  context: ResolutionContext,
): boolean {
  let memo = haskellLocalConflictMemos.get(context);
  if (!memo) {
    memo = new LRUCache(HASKELL_WILDCARD_TARGET_MEMO_LIMIT);
    haskellLocalConflictMemos.set(context, memo);
  }
  // Only the namespace, import scope, spelling, and candidate affect this
  // check; caller identity and source position were handled by lexical scope.
  const valueContext = ref.referenceKind === 'calls' || ref.referenceKind === 'references'
    || ref.referenceKind === 'function_ref' || ref.referenceKind === 'haskell_effect_alias';
  const key = `${ref.filePath}\0${ref.referenceName}\0${valueContext ? 'v' : 't'}\0${localTarget.id}`;
  const cached = memo.get(key);
  if (cached !== undefined) return cached;
  const result = resolveHaskellImportedReference(
    ref,
    context.getImportMappings(ref.filePath, 'haskell'),
    context,
    localTarget,
  );
  const conflicts = result?.targetNodeId !== localTarget.id;
  memo.set(key, conflicts);
  return conflicts;
}

/**
 * Resolve Haskell references through the importing module's import table.
 * Bare names search unqualified imports only; `Alias::member` searches the
 * corresponding qualified module. Ambiguous matches are deliberately dropped.
 */
function resolveHaskellImportedReference(
  ref: UnresolvedRef,
  imports: ImportMapping[],
  context: ResolutionContext,
  localTarget?: Node,
): ResolvedRef | null {
  const parsedReference = parseHaskellReferenceName(ref.referenceName);
  const referenceName = parsedReference.normalized;
  const importIndex = getHaskellImportRouteIndex(imports);
  const moduleFileNode = (moduleName: string): Node | undefined => {
    const resolvedPath = resolveImportPath(moduleName, ref.filePath, 'haskell', context);
    if (!resolvedPath) return undefined;
    return context.getNodesInFile(resolvedPath).find((node) => node.kind === 'file');
  };

  if (ref.referenceKind === 'imports') {
    // PackageImports selects a module from the named installed package, not a
    // same-named home module. The extraction layer intentionally deduplicates
    // module references, so retain a local import edge only when at least one
    // ordinary import of that module is also present in this file.
    const matchingMappings = importIndex.bySource.get(ref.referenceName) ?? [];
    if (matchingMappings.length > 0
      && matchingMappings.every((mapping) => mapping.packageQualifier !== undefined)) {
      return null;
    }
    const fileNode = moduleFileNode(ref.referenceName);
    return fileNode
      ? { original: ref, targetNodeId: fileNode.id, confidence: 0.95, resolvedBy: 'import' }
      : null;
  }

  const valueContext = ref.referenceKind === 'calls'
    || ref.referenceKind === 'references'
    || ref.referenceKind === 'function_ref'
    || ref.referenceKind === 'haskell_effect_alias';
  const haskellNamespace = valueContext ? 'value' as const : 'type' as const;

  const wildcardTargets = (): HaskellWildcardTargets => {
    let memo = haskellWildcardTargetMemos.get(context);
    if (!memo) {
      memo = new LRUCache(HASKELL_WILDCARD_TARGET_MEMO_LIMIT);
      haskellWildcardTargetMemos.set(context, memo);
    }
    const key = `${ref.filePath}\0${haskellNamespace}\0${referenceName}`;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;

    const targetIds: string[] = [];
    const seen = new Set<string>();
    let ambiguous = false;
    for (const imp of importIndex.wildcards) {
      if (!haskellReExportCouldExposeName(imp, referenceName, haskellNamespace)) continue;
      // Package-qualified and otherwise unindexed unrestricted imports do not
      // prove that this particular name is in scope. Exact named imports are
      // handled separately and do fail closed.
      if (imp.packageQualifier !== undefined) continue;
      if (resolveImportPath(imp.source, ref.filePath, 'haskell', context) === null) continue;
      const target = findInModuleResult(imp.source, referenceName, imp);
      if (target === HASKELL_EXPORT_AMBIGUOUS) {
        ambiguous = true;
        break;
      }
      if (!target || seen.has(target.id)) continue;
      seen.add(target.id);
      targetIds.push(target.id);
      if (targetIds.length > 1) {
        // Both consumers reject an ambiguous wildcard scope. Later imports
        // cannot remove either visible target, so their facade walks add no
        // information. Count distinct entities, not routes to the same one.
        ambiguous = true;
        break;
      }
    }
    const result = { targetIds, ambiguous };
    memo.set(key, result);
    return result;
  };

  const findInModuleResult = (
    moduleName: string,
    exportedName: string,
    mapping?: ImportMapping,
  ): ExportedSymbolWalkResult => {
    // A package-qualified module cannot denote a project-local (home-package)
    // file. Cabal component/package ownership is not modeled yet, so resolving
    // it locally would be confidently wrong; leave the external dependency
    // unresolved instead.
    if (mapping?.packageQualifier !== undefined) return undefined;
    if (valueContext && mapping?.haskellTypeOnly === true) return undefined;
    if (!valueContext && mapping?.haskellValueOnly === true) return undefined;
    const resolvedPath = resolveImportPath(moduleName, ref.filePath, 'haskell', context);
    if (!resolvedPath) return undefined;
    const mappingNeedsPredicate = !!mapping && (
      mapping.includedNames !== undefined
      || mapping.includedParentExports !== undefined
      || mapping.includedParentChildren !== undefined
      || mapping.excludedNames !== undefined
      || mapping.excludedParentExports !== undefined
      || mapping.excludedParentChildren !== undefined
      || mapping.haskellTypeOnlyNames !== undefined
      || mapping.haskellValueOnlyNames !== undefined
    );
    // Direct declarations and re-exports form one Haskell export namespace.
    // Apply this import's restrictions during (not after) that global
    // ambiguity check so `B(field)` can select B, while bare `field` cannot
    // silently prefer a facade-local field over a re-exported one.
    return findExportedSymbolResult(
      resolvedPath,
      {
        isDefault: false,
        isNamespace: false,
        exportedName,
        memberName: null,
        ...(mapping?.parentExport ? { haskellParent: mapping.parentExport } : {}),
        haskellNamespace,
        ...(mappingNeedsPredicate ? {
          haskellAllows: (node: Node) => haskellReExportAllows(mapping, exportedName, node),
        } : {}),
      },
      'haskell',
      context,
      new Set()
    );
  };
  const findInModule = (
    moduleName: string,
    exportedName: string,
    mapping?: ImportMapping,
  ): Node | undefined => {
    const result = findInModuleResult(moduleName, exportedName, mapping);
    return result === HASKELL_EXPORT_AMBIGUOUS ? undefined : result;
  };

  const uniqueResult = (nodes: Node[]): ResolvedRef | null => {
    const unique = [...new Map(nodes.map((node) => [node.id, node])).values()];
    if (unique.length !== 1) return null;
    return {
      original: ref,
      targetNodeId: unique[0]!.id,
      confidence: 0.95,
      resolvedBy: 'import',
    };
  };

  if (parsedReference.qualifier !== null) {
    const receiver = parsedReference.qualifier;
    const member = parsedReference.member;
    if (!member) return null;
    const targets: Node[] = localTarget ? [localTarget] : [];
    let hasUnindexedCompetitor = false;
    for (const imp of importIndex.namespacesByLocalName.get(receiver) ?? []) {
      if (!haskellReExportCouldExposeName(imp, member, haskellNamespace)) continue;
      const target = findInModuleResult(imp.source, member, imp);
      // A qualified alias can be shared by several imports. Ambiguity inside
      // any one local module still participates in that combined scope; do
      // not discard it and accidentally select a unique target from a later
      // import using the same alias.
      if (target === HASKELL_EXPORT_AMBIGUOUS) return null;
      if (target) targets.push(target);
      else if (imp.packageQualifier !== undefined
        || resolveImportPath(imp.source, ref.filePath, 'haskell', context) === null) {
        // Several qualified imports may deliberately share one alias. An
        // unindexed route that could expose this member is an unresolved
        // competitor, not permission to select the one indexed module.
        hasUnindexedCompetitor = true;
      }
    }
    return hasUnindexedCompetitor ? null : uniqueResult(targets);
  }

  // Every unqualified import contributes to the same scope. An explicit
  // import list does not outrank an unrestricted import: `import A (foo)` plus
  // `import B` is ambiguous when A.foo and B.foo are distinct, but remains
  // valid when both routes denote the same original entity.
  const explicitTargets: Node[] = localTarget ? [localTarget] : [];
  let hasExplicitImport = localTarget !== undefined;
  let hasUnresolvedExplicitImport = false;
  for (const imp of importIndex.explicitByLocalName.get(referenceName) ?? []) {
    if (valueContext && imp.haskellTypeOnly === true) continue;
    if (!valueContext && imp.haskellValueOnly === true) continue;
    hasExplicitImport = true;
    const target = findInModule(imp.source, imp.exportedName, imp);
    if (target) explicitTargets.push(target);
    else hasUnresolvedExplicitImport = true;
  }
  // T(..) also imports a same-spelled value constructor T, when one exists.
  // Its parent entry is type-only, so obtain an authorized child witness from
  // the parent-wide route before considering unrelated wildcard facades. This
  // lets it use the same global uniqueness check as other explicit imports.
  // An absent/ambiguous child is not evidence that T denotes a constructor;
  // leave the ordinary wildcard ambiguity check in charge in that case.
  if (valueContext && !hasExplicitImport) {
    for (const imp of importIndex.wildcards) {
      if (imp.parentExport !== referenceName) continue;
      const target = findInModule(imp.source, referenceName, imp);
      if (!target) continue;
      explicitTargets.push(target);
      hasExplicitImport = true;
      break;
    }
  }
  // An explicit route that points outside the index is still authoritative.
  // Falling back merely because it produced no local target can attach the
  // reference to an unrelated same-named symbol from a wildcard import, and
  // on deep facades it also fans one miss through the entire re-export graph.
  if (hasExplicitImport) {
    // A locally resolved explicit route plus an external/unindexed one is not
    // uniquely local: valid Haskell would see both bindings and reject the
    // use as ambiguous. Do not let index visibility choose the local side.
    if (hasUnresolvedExplicitImport) return null;
    const explicit = uniqueResult(explicitTargets);
    if (!explicit) return null;

    // A wildcard route can only resolve to an exported Haskell node with this
    // name. When the explicit entity is the sole such node in the entire
    // index, no local wildcard import can possibly introduce a distinct
    // competitor, so avoid touching the facade graph at all. This is the
    // common case and keeps the correctness check cheap on large projects.
    const hasDistinctIndexedCandidate = haskellNodeNameVariants(referenceName).some((variant) =>
      context.getNodesByName(variant).some((node) =>
        node.language === 'haskell'
        && node.isExported === true
        && (valueContext ? haskellValueNode(node) : haskellTypeNode(node))
        && node.id !== explicit.targetNodeId
      )
    );
    if (!hasDistinctIndexedCandidate) return explicit;

    // Only locally indexed wildcard modules can prove a competing binding.
    // External unrestricted imports are not evidence that they export this
    // particular name; treating every such dependency as a competitor would
    // make ordinary Prelude/package imports erase nearly all local edges.
    // Stop on the first distinct local entity, and rely on the exported-symbol
    // memo for repeated (module, name) probes across call sites.
    const wildcard = wildcardTargets();
    if (wildcard.ambiguous
      || wildcard.targetIds.some((targetId) => targetId !== explicit.targetNodeId)) return null;
    return explicit;
  }

  const wildcard = wildcardTargets();
  if (wildcard.ambiguous || wildcard.targetIds.length !== 1) return null;
  return {
    original: ref,
    targetNodeId: wildcard.targetIds[0]!,
    confidence: 0.95,
    resolvedBy: 'import',
  };
}

/**
 * Canonical modules that define the nominal computation heads accepted by the
 * Haskell point-free alias extractor. A name match alone is deliberately not
 * evidence: projects routinely define their own `ExceptT`, `ST`, etc.
 */
const CANONICAL_HASKELL_EFFECT_MODULES = new Map<string, ReadonlySet<string>>([
  ['IO', new Set(['Prelude'])],
  ['ExceptT', new Set(['Control.Monad.Except', 'Control.Monad.Trans.Except'])],
  ['ReaderT', new Set(['Control.Monad.Reader', 'Control.Monad.Trans.Reader'])],
  ['StateT', new Set([
    'Control.Monad.State', 'Control.Monad.State.Strict', 'Control.Monad.State.Lazy',
    'Control.Monad.Trans.State', 'Control.Monad.Trans.State.Strict',
    'Control.Monad.Trans.State.Lazy',
  ])],
  ['WriterT', new Set([
    'Control.Monad.Writer', 'Control.Monad.Writer.Strict', 'Control.Monad.Writer.Lazy',
    'Control.Monad.Trans.Writer', 'Control.Monad.Trans.Writer.Strict',
    'Control.Monad.Trans.Writer.Lazy',
  ])],
  ['RWST', new Set([
    'Control.Monad.RWS', 'Control.Monad.RWS.Strict', 'Control.Monad.RWS.Lazy',
    'Control.Monad.Trans.RWS', 'Control.Monad.Trans.RWS.Strict',
    'Control.Monad.Trans.RWS.Lazy',
  ])],
  ['ST', new Set(['Control.Monad.ST'])],
  ['STM', new Set(['Control.Concurrent.STM'])],
]);

/** Packages that own the allow-listed module spellings under PackageImports. */
const CANONICAL_HASKELL_EFFECT_PACKAGES = new Map<string, ReadonlySet<string>>([
  ['Prelude', new Set(['base'])],
  ['Control.Monad.ST', new Set(['base'])],
  ['Control.Concurrent.STM', new Set(['stm'])],
  ['Control.Monad.Except', new Set(['mtl'])],
  ['Control.Monad.Reader', new Set(['mtl'])],
  ['Control.Monad.State', new Set(['mtl'])],
  ['Control.Monad.State.Strict', new Set(['mtl'])],
  ['Control.Monad.State.Lazy', new Set(['mtl'])],
  ['Control.Monad.Writer', new Set(['mtl'])],
  ['Control.Monad.Writer.Strict', new Set(['mtl'])],
  ['Control.Monad.Writer.Lazy', new Set(['mtl'])],
  ['Control.Monad.RWS', new Set(['mtl'])],
  ['Control.Monad.RWS.Strict', new Set(['mtl'])],
  ['Control.Monad.RWS.Lazy', new Set(['mtl'])],
  ['Control.Monad.Trans.Except', new Set(['transformers'])],
  ['Control.Monad.Trans.Reader', new Set(['transformers'])],
  ['Control.Monad.Trans.State', new Set(['transformers'])],
  ['Control.Monad.Trans.State.Strict', new Set(['transformers'])],
  ['Control.Monad.Trans.State.Lazy', new Set(['transformers'])],
  ['Control.Monad.Trans.Writer', new Set(['transformers'])],
  ['Control.Monad.Trans.Writer.Strict', new Set(['transformers'])],
  ['Control.Monad.Trans.Writer.Lazy', new Set(['transformers'])],
  ['Control.Monad.Trans.RWS', new Set(['transformers'])],
  ['Control.Monad.Trans.RWS.Strict', new Set(['transformers'])],
  ['Control.Monad.Trans.RWS.Lazy', new Set(['transformers'])],
]);

const HASKELL_TYPE_DECLARATION_KINDS = new Set<Node['kind']>([
  'class', 'struct', 'interface', 'trait', 'enum', 'type_alias',
]);


/**
 * Prove that a Haskell type head visible at `filePath` originates from one of
 * its canonical defining modules. Local facades are followed only through
 * explicit module-header re-exports; an unresolved non-canonical module, a
 * local declaration, an ambiguous route, or a cycle is a conservative miss.
 *
 * This is intentionally separate from value resolution. The RHS target being
 * a function says nothing about whether a same-named result type is an effect.
 */
export function haskellEffectHeadHasCanonicalOrigin(
  filePath: string,
  rawHead: string,
  context: ResolutionContext,
): boolean {
  const { member } = parseHaskellReferenceName(rawHead);
  const canonicalModules = CANONICAL_HASKELL_EFFECT_MODULES.get(member);
  return canonicalModules !== undefined && haskellNameHasCanonicalOrigin(filePath, rawHead, context, {
    canonicalModules,
    canonicalPackages: CANONICAL_HASKELL_EFFECT_PACKAGES,
    namespace: 'type',
    implicitPrelude: member === 'IO',
  });
}

interface HaskellCanonicalOriginOptions {
  canonicalModules: ReadonlySet<string>;
  canonicalPackages: ReadonlyMap<string, ReadonlySet<string>>;
  namespace: 'type' | 'value';
  implicitPrelude: boolean;
  /** Class owning this member in each canonical module; absent for free values/types. */
  canonicalParents?: ReadonlyMap<string, string>;
}

export function haskellNameHasCanonicalOrigin(
  filePath: string,
  rawHead: string,
  context: ResolutionContext,
  options: HaskellCanonicalOriginOptions,
): boolean {
  let memo = haskellOriginMemos.get(context);
  if (!memo) {
    memo = { results: new LRUCache(HASKELL_ORIGIN_MEMO_LIMIT), policyIds: new WeakMap(), nextPolicyId: 0 };
    haskellOriginMemos.set(context, memo);
  }
  // The callers' allow-lists are immutable for a cache generation, but each
  // call constructs a fresh options object. Identify every policy collection,
  // not that wrapper object or only the spelling of the queried member.
  const policyId = (policy: object): number => {
    let id = memo.policyIds.get(policy);
    if (id === undefined) { id = memo.nextPolicyId++; memo.policyIds.set(policy, id); }
    return id;
  };
  const key = `${policyId(options.canonicalModules)}\0${policyId(options.canonicalPackages)}\0${options.canonicalParents ? policyId(options.canonicalParents) : ''}\0${options.namespace}\0${options.implicitPrelude ? 1 : 0}\0${filePath}\0${normalizeHaskellReferenceName(rawHead)}`;
  const cached = memo.results.get(key);
  if (cached !== undefined) return cached;
  // Only a whole proof may be reused. Recursive results depend on ancestry,
  // depth, and the remaining shared budget, so they are never memoized here.
  const result = haskellNameHasCanonicalOriginUncached(filePath, rawHead, context, options);
  memo.results.set(key, result);
  return result;
}

function haskellNameHasCanonicalOriginUncached(
  filePath: string,
  rawHead: string,
  context: ResolutionContext,
  options: HaskellCanonicalOriginOptions,
): boolean {
  const parsedHead = parseHaskellReferenceName(rawHead);
  const qualifier = parsedHead.qualifier;
  const leaf = parsedHead.member;
  const { canonicalModules, canonicalPackages, namespace } = options;

  const mappings = context.getImportMappings(filePath, 'haskell');
  const mappingIndex = getHaskellImportRouteIndex(mappings);
  type OriginRestriction = ImportMapping | NamedReExport | WildcardReExport;
  type ModuleRoute = Pick<ImportMapping, 'source' | 'packageQualifier'> & {
    /** Alternative import/export selections leading to the same module. */
    restrictions: OriginRestriction[];
  };
  const mergeRoutes = (routes: ModuleRoute[]): ModuleRoute[] => {
    const bySource = new Map<string, ModuleRoute>();
    for (const route of routes) {
      const key = `${route.source}\0${route.packageQualifier ?? ''}`;
      const existing = bySource.get(key);
      if (!existing) bySource.set(key, route);
      else if (route.restrictions.length === 0) existing.restrictions = [];
      else if (existing.restrictions.length > 0) existing.restrictions.push(...route.restrictions);
    }
    return [...bySource.values()];
  };
  const relevantMappings = qualifier === null
    ? [...(mappingIndex.explicitByLocalName.get(leaf) ?? []), ...mappingIndex.wildcards]
    : mappingIndex.namespacesByLocalName.get(qualifier) ?? [];
  const sourceRoutes: ModuleRoute[] = relevantMappings
    .filter((mapping) => {
      if (namespace === 'value' ? mapping.haskellTypeOnly : mapping.haskellValueOnly) return false;
      if (qualifier !== null) {
        return mapping.isNamespace
          && mapping.localName === qualifier
          && haskellReExportCouldExposeName(mapping, leaf, namespace);
      }
      if (mapping.isNamespace || mapping.isQualifiedOnly) return false;
      if (mapping.localName !== '*' && mapping.localName !== leaf) return false;
      return haskellReExportCouldExposeName(mapping, leaf, namespace);
    })
    .map((mapping) => ({
      source: mapping.source,
      restrictions: [mapping],
      ...(mapping.packageQualifier ? { packageQualifier: mapping.packageQualifier } : {}),
    }));
  if (options.implicitPrelude && qualifier === null) {
    const source = context.readFile(filePath) ?? '';
    const explicitPrelude = mappingIndex.bySource.has('Prelude');
    const noImplicitPrelude = /\{\-#\s*LANGUAGE\b[^#]*\bNoImplicitPrelude\b[^#]*#-\}/s.test(source)
      || /^\s*{-#\s*OPTIONS_GHC\b[^#]*-XNoImplicitPrelude\b[^#]*#-}/m.test(source);
    if (!explicitPrelude && !noImplicitPrelude) sourceRoutes.push({ source: 'Prelude', restrictions: [] });
  }
  // Two imports of one module can expose disjoint parent/namespace selections.
  // Merge their union without dropping restrictions or repeating the walk.
  const uniqueRoutes = mergeRoutes(sourceRoutes);
  if (uniqueRoutes.length === 0) return false;

  // Share one budget across the entire proof, not one budget per branch.
  // An exhausted branch invalidates the proof even if another route succeeded.
  let remainingRoutes = 10_000;
  let exhausted = false;
  type Origin = 'canonical' | 'noncanonical' | 'absent';
  const routeOrigin = (
    route: ModuleRoute,
    fromFile: string,
    visited: ReadonlySet<string>,
    inheritedRestrictions: OriginRestriction[][] = [],
  ): Origin => {
    if (--remainingRoutes < 0 || visited.size >= 64) {
      exhausted = true;
      return 'noncanonical';
    }
    const { source: moduleName, packageQualifier } = route;
    const restrictions = route.restrictions.length === 0
      ? inheritedRestrictions
      : [...inheritedRestrictions, route.restrictions];
    const allows = (node: Node): boolean => restrictions.every((alternatives) =>
      alternatives.some((restriction) => {
        if ('kind' in restriction && restriction.kind === 'named') {
          return !restriction.parentExport || haskellNodeOwnedBy(node, restriction.parentExport);
        }
        return haskellReExportAllows(restriction, leaf, node);
      })
    );
    const canonicalVisible = (): boolean => {
      const parent = options.canonicalParents?.get(moduleName);
      // The policy's member/owner pair is the evidence needed to evaluate
      // parent-scoped lists even when the canonical package is not indexed.
      const canonicalNode: Node = {
        id: '', name: leaf, qualifiedName: `${moduleName}::${parent ? `${parent}::` : ''}${leaf}`,
        kind: namespace === 'type' ? 'type_alias' : parent ? 'method' : 'function',
        language: 'haskell', filePath: '', isExported: true,
        startLine: 0, endLine: 0, startColumn: 0, endColumn: 0, updatedAt: 0,
      };
      return allows(canonicalNode);
    };
    if (packageQualifier) {
      if (!canonicalModules.has(moduleName)) return 'noncanonical';
      return canonicalPackages.get(moduleName)?.has(packageQualifier) === true
        ? canonicalVisible() ? 'canonical' : 'absent'
        : 'noncanonical';
    }
    const localPath = resolveImportPath(moduleName, fromFile, 'haskell', context);
    if (canonicalModules.has(moduleName)) {
      // An indexed project-local module can shadow a package's canonical name;
      // the module spelling alone is then not proof of package provenance.
      const localModules = context.getNodesByName(moduleName).filter((node) =>
        node.language === 'haskell' && node.kind === 'namespace'
      );
      return localPath === null
        && localModules.length === 0
        ? canonicalVisible() ? 'canonical' : 'absent'
        : 'noncanonical';
    }
    // An unindexed custom/external module might export the same name. Without
    // source to disprove that route it is a conservative competitor.
    if (!localPath) return 'noncanonical';
    const visitKey = `${localPath}\0${leaf}`;
    if (visited.has(visitKey)) return 'noncanonical';
    const nextVisited = new Set(visited);
    nextVisited.add(visitKey);

    if (context.getNodesInFile(localPath).some((node) =>
      node.language === 'haskell'
      && parseHaskellReferenceName(node.name).member === leaf
      && node.isExported === true
      && allows(node)
      && (namespace === 'type'
        ? HASKELL_TYPE_DECLARATION_KINDS.has(node.kind)
        : haskellValueNode(node))
    )) return 'noncanonical';

    const reExportIndex = getReExportRouteIndex(context.getReExports?.(localPath, 'haskell') ?? []);
    const routes = [
      ...(reExportIndex.namedByExportedName.get(leaf) ?? []),
      ...reExportIndex.wildcards,
    ]
      .flatMap((reExport): ModuleRoute[] => {
        // External canonical modules have no indexed declaration IDs with
        // which to prove a qualified/unqualified entity intersection. The
        // nominal-origin walker must not bypass the graph walk's proof.
        if (reExport.kind === 'wildcard' && reExport.haskellRequireUnqualified) return [];
        if (reExport.kind === 'named') {
          if (namespace === 'value' ? reExport.haskellTypeOnly : reExport.haskellValueOnly) return [];
          return reExport.exportedName === leaf && reExport.originalName === leaf
            ? [{
                source: reExport.source,
                restrictions: [reExport],
                ...(reExport.packageQualifier
                  ? { packageQualifier: reExport.packageQualifier }
                  : {}),
              }]
            : [];
        }
        return haskellReExportCouldExposeName(reExport, leaf, namespace)
          ? [{
              source: reExport.source,
              restrictions: [reExport],
              ...(reExport.packageQualifier
                ? { packageQualifier: reExport.packageQualifier }
                : {}),
            }]
          : [];
      });
    const unique = mergeRoutes(routes);
    if (unique.length === 0) return 'absent';
    let foundCanonical = false;
    for (const nextRoute of unique) {
      const origin = routeOrigin(nextRoute, localPath, nextVisited, restrictions);
      // A competing origin already disproves the claim; traversing its
      // siblings cannot restore it, even when they contain canonical names.
      if (origin === 'noncanonical') return 'noncanonical';
      if (origin === 'canonical') foundCanonical = true;
    }
    return foundCanonical ? 'canonical' : 'absent';
  };

  // Multiple imports exposing the same head are safe only when every route
  // reaches the same canonical family. A custom competitor therefore demotes
  // the alias rather than exploiting resolver ordering.
  let foundCanonical = false;
  for (const route of uniqueRoutes) {
    const origin = routeOrigin(route, filePath, new Set());
    if (origin === 'noncanonical') return false;
    if (origin === 'canonical') foundCanonical = true;
  }
  return !exhausted && foundCanonical;
}

/** Whether `source`, imported in a file of `language`, is an ES module specifier written as a name, not a path. */
function isBareModuleSpecifier(source: string, language: Language): boolean {
  return ESM_IMPORT_LANGUAGES.has(language) && !source.startsWith('.') && !source.startsWith('/');
}

/**
 * Whether `specifier`, resolving to `file` from `ref`'s file, names a module of
 * a package this repository holds: a workspace member or a path dependency.
 * That module is implemented here, and a `declare module` of its name only
 * describes it to the type checker: react's ESLint plugin stubs
 * `shared/ReactFeatureFlags` because tsc can't read that Flow file, and what
 * runs is the file. A file a `paths` alias names is another matter: the checker
 * takes the declared module first and never reads it, as copilot's shim of
 * `vscode` for its test runner.
 */
function isRepositoryModule(specifier: string, file: string | null, ref: UnresolvedRef, context: ResolutionContext): boolean {
  if (file === null || isDeclarationFile(file)) return false;
  const workspaces = context.getWorkspacePackages?.();
  return !!workspaces && workspaceImportTargets(specifier, workspaces, ref.filePath) !== null;
}

/**
 * What an import of `want` from `source` names, `file` being where `source`
 * resolves to, if anywhere: the export of a module of the repository's own
 * packages, then the repository's own `declare module` of the package, as
 * cord-field's `typings/mammoth/index.d.ts` declares `mammoth`, then the export
 * of any other file, which TypeScript takes the declaration before (see
 * ./ambient-modules).
 */
function findImportedExport(
  source: string,
  file: string | null,
  want: { isDefault: boolean; isNamespace: boolean; exportedName: string; memberName: string | null },
  ref: UnresolvedRef,
  context: ResolutionContext
): Node | undefined {
  const inFile = (): Node | undefined => (file ? findExportedSymbol(file, want, ref.language, context, new Set()) : undefined);
  const declared = isBareModuleSpecifier(source, ref.language) ? findAmbientModuleExport(source, want, ref, context) : undefined;
  if (!declared) return inFile();
  return (isRepositoryModule(source, file, ref, context) ? inFile() : undefined) ?? declared;
}

/**
 * The file that declares `specifier` as a module, for `ref`'s file (see
 * ./ambient-modules): the module, whatever file the specifier resolves to,
 * short of a module of the repository's own packages.
 */
function declaredModuleFile(specifier: string, ref: UnresolvedRef, context: ResolutionContext): Node | undefined {
  if (!isBareModuleSpecifier(specifier, ref.language)) return undefined;
  const declaring = findAmbientModuleFile(specifier, ref.filePath, context);
  if (!declaring) return undefined;
  return isRepositoryModule(specifier, resolveImportPath(specifier, ref.filePath, ref.language, context), ref, context) ? undefined : declaring;
}

/**
 * Reference kinds the extractor records by a qualified name's last part: a
 * type position (`doc: vscode.TextDocument`) and a construction (`new
 * vscode.EventEmitter<T>()`). A call keeps what it is called through.
 */
const LAST_NAME_KINDS: ReadonlySet<string> = new Set(['references', 'extends', 'implements', 'type_of', 'returns', 'instantiates']);

/**
 * Whether `ref`, in another file than the declaration, may name by its bare
 * name a declaration of the repository's own `declare module '<specifier>'`
 * in `declaringFile` (see ambientModuleDeclarations), the import resolver
 * having bound nothing:
 * - written inside a block declaring the same module, whose declarations
 *   merge (vscode's proposed API files add to `vscode.d.ts`);
 * - the last name of a qualified one, the file importing the module or the
 *   declaring file: `vscode.TextDocument` under `import * as vscode from
 *   'vscode'`, typescript-language-features' `Proto.Response` under `import
 *   type * as Proto from './protocol/protocol'`, whose `export =` hands out the
 *   namespace the file's block augments;
 * - a name the file imports from the module, from the declaring file, or from
 *   a project file that imports the module and re-exports it (copilot's
 *   `vscodeTypes.ts`: `export import X = vscode.X`).
 * A name bound to another package (an LSP `TextDocument`), to Node's own
 * modules (`fs`), or to a project file that doesn't import the module, or a
 * bare name a file reaching no such module writes, is not one of the module's.
 * Neither is one the module's name alone leads to, in a block that doesn't
 * count for the file (see declaringFileAnswers).
 */
export function reachesAmbientModule(ref: UnresolvedRef, specifier: string, declaringFile: string, context: ResolutionContext): boolean {
  const answers = declaringFileAnswers(declaringFile, ref.filePath, context);
  if (answers && isInModuleBlock(ref.filePath, ref.line, ref.column ?? 0, specifier, context)) return true;
  const mappings = context.getImportMappings(ref.filePath, ref.language);
  const relative = (source: string): boolean => source.startsWith('.') || source.startsWith('/');
  const leadsTo = (source: string, through: (file: string) => boolean): boolean => {
    if (source === specifier) return answers;
    if (!relative(source)) return false;
    const file = resolveImportPath(source, ref.filePath, ref.language, context);
    return file !== null && (file === declaringFile || through(file));
  };
  const head = ref.referenceName.split('.')[0]!;
  const binding = mappings.find((m) => m.localName === head);
  if (binding) {
    return leadsTo(binding.source, (file) => context.getImportMappings(file, ref.language).some((m) => m.source === specifier));
  }
  return LAST_NAME_KINDS.has(ref.referenceKind) && mappings.some((m) => leadsTo(m.source, () => false));
}

/**
 * The file's import mappings as a Python dotted reference reads them. Its
 * receiver is the module the file imports under that name only where nothing
 * nearer binds the name: a parameter, a local, a `with … as` / `except … as` /
 * loop target, a `case` capture, or a lambda or comprehension variable around
 * the reference is that value instead, and none of the receiver's mappings
 * applies there (`def by_param(other): other.update(…)` linked to the module
 * imported as `other`). A function-local import of the name leaves only the
 * mappings binding it the same way: the file's mappings read from-imports at
 * any depth, so a local `from x import y as name` is listed beside the
 * module-level import, and a local `import pkg.sub` binds the `pkg` that a
 * module-level `import pkg` does. Other references and receivers keep every
 * mapping.
 */
export function pythonImportsInScope(ref: UnresolvedRef, imports: ImportMapping[], context: ResolutionContext): ImportMapping[] {
  if (ref.language !== 'python' || ref.referenceKind === 'imports') return imports;
  const dot = ref.referenceName.indexOf('.');
  if (dot < 0 && /^[A-Za-z_]\w*$/.test(ref.referenceName)) return pythonBareImportsInScope(ref, imports, context);
  if (dot <= 0) return imports;
  const receiver = ref.referenceName.slice(0, dot);
  // `import pkg.mod` binds `pkg`, under a mapping named after `mod`.
  const binds = (m: ImportMapping): boolean => m.localName === receiver ||
    (m.isNamespace && m.source.split('.')[0] === receiver && m.localName === m.source.split('.').pop());
  if (!imports.some(binds)) return imports;
  const binding = pythonReceiverBinding(receiver, ref, context);
  if (binding === 'module') {
    // Where nothing nearer binds the name, the module's own import of it
    // does — not a from-import written inside some other function, which the
    // mappings list too (first, ahead of the module's `import pkg.other as
    // other`). Asked only when the receiver's mappings disagree; with no
    // module-level one found, every mapping stays as it was.
    const keyOf = (m: ImportMapping): string => (m.isNamespace ? `${m.source}:*` : `${m.source}:${m.exportedName}`);
    if (new Set(imports.filter(binds).map(keyOf)).size < 2) return imports;
    const moduleLevel = pythonModuleImportKeys(receiver, ref.filePath, context);
    const kept = imports.filter((m) => !binds(m) || m.isNamespace || moduleLevel.has(keyOf(m)));
    return kept.some(binds) ? kept : imports;
  }
  return imports.filter((m) => {
    if (!binds(m)) return true;
    if (binding === 'local') return false;
    // The module a namespace mapping binds the receiver to: `import x as
    // receiver` / `import receiver` bind its source, `import receiver.sub`
    // the top-level `receiver`.
    if ('module' in binding) return m.isNamespace && (m.localName === receiver ? m.source : receiver) === binding.module;
    return !m.isNamespace && m.source === binding.source && m.exportedName === binding.exportedName;
  });
}

/**
 * The file's import mappings as a bare Python name reads them (#3229). The
 * mappings read from-imports at any depth, so `from pkg.core import reverts`
 * written inside one function was the whole file's, and every other call of
 * `reverts` linked the import, though the file's own `def reverts` is what
 * those calls run. Such an import binds the name in its function only: a
 * reference that no function around it binds the name for (nor a function
 * declaring it `global`) drops the mappings only function-local imports
 * make; one inside the importing function keeps that import's mapping. A
 * binding other than an import, and the module's own imports, change nothing.
 */
function pythonBareImportsInScope(ref: UnresolvedRef, imports: ImportMapping[], context: ResolutionContext): ImportMapping[] {
  const name = ref.referenceName;
  const binds = (m: ImportMapping): boolean => m.localName === name;
  if (!imports.some(binds)) return imports;
  const local = pythonFunctionImportKeys(name, ref.filePath, context);
  if (local.size === 0) return imports;
  const keyOf = (m: ImportMapping): string => (m.isNamespace ? `${m.source}:*` : `${m.source}:${m.exportedName}`);
  const binding = pythonReceiverBinding(name, ref, context);
  if (binding === 'module') {
    const moduleLevel = pythonModuleImportKeys(name, ref.filePath, context);
    return imports.filter((m) => !binds(m) || moduleLevel.has(keyOf(m)) || !local.has(keyOf(m)));
  }
  if (binding === 'local' || 'module' in binding) return imports;
  return imports.filter((m) => !binds(m) || (!m.isNamespace && m.source === binding.source && m.exportedName === binding.exportedName));
}

/**
 * Resolve a Python qualified reference whose receiver is an imported MODULE:
 * `certs.where()` after `from . import certs`, `mod.func()` after `import mod`
 * or `from pkg import mod`. The receiver names a submodule (a file), not a
 * symbol, so the generic symbol lookup in `resolveViaImport` can't follow it —
 * it would search the *package* for `certs`/`mod` instead of looking inside the
 * module. This is the Python half of the cross-package qualified-call problem
 * (cf. `resolveGoCrossPackageReference` for Go's `pkg.Func`, issue #388).
 *
 * Builds the module's dotted import path from the binding — `from . import
 * certs` → `.certs`; `from pkg import mod` → `pkg.mod`; `import mod` → `mod` —
 * resolves it to the module file, and finds the member defined there. Returns
 * null when no module file exists at that path, so attribute access on an
 * imported *value* (`helper.attr` where `helper` is a function) falls through
 * to the other strategies untouched.
 */
function resolvePythonModuleMember(
  ref: UnresolvedRef,
  imports: ImportMapping[],
  context: ResolutionContext
): ResolvedRef | null {
  const dotIdx = ref.referenceName.indexOf('.');
  if (dotIdx <= 0) return null;
  const receiver = ref.referenceName.substring(0, dotIdx);
  // The immediate member of the module (first segment after the receiver).
  const member = ref.referenceName.substring(dotIdx + 1).split('.')[0];
  if (!member) return null;

  // `import a.b as X` inside the calling function binds X there, ahead of any
  // module-level binding of X, and the file's mappings don't hold it (#2600).
  const local = pythonFunctionModuleAlias(receiver, ref, context);
  if (local) {
    // The module from the package roots, and its member as the module binds it,
    // the same lookup as for a module-level binding below.
    const localPath = resolveImportPath(local, ref.filePath, ref.language, context);
    const target = localPath && localPath !== ref.filePath
      ? findExportedSymbol(localPath, { isDefault: false, isNamespace: false, exportedName: member, memberName: null }, 'python', context, new Set())
      : null;
    return target ? { original: ref, targetNodeId: target.id, confidence: 0.85, resolvedBy: 'import' } : null;
  }

  for (const imp of pythonMemberImports(imports, receiver, ref.referenceName)) {
    // `import pkg.mod` binds `pkg`, so a call spells the whole path out —
    // `pkg.mod.func()`. The mapping names the module by its last segment, which
    // never matches that receiver; match the full dotted source instead.
    const spelledOut = imp.isNamespace && imp.localName === imp.source.split('.').pop()
      && imp.source.includes('.') && ref.referenceName.startsWith(`${imp.source}.`);
    if (imp.localName !== receiver && !spelledOut) continue;

    // `import mod` / `import numpy as np` bind the module at `source` itself;
    // `from . import certs` / `from pkg import mod` bind a SUBMODULE whose
    // dotted path is the source joined with the imported name.
    //
    // Join with the EXPORTED name, not the local one: under
    // `from pkg import mod as alias` the receiver is `alias` but the module on
    // disk is `pkg.mod`, and building `pkg.alias` looked for a file that does
    // not exist — so the aliased form dropped its `calls` edge while the plain
    // form (where the two names coincide) worked (#1626). For an unaliased
    // import the two are identical, so this changes nothing there.
    const moduleName = imp.exportedName === '*' ? imp.localName : imp.exportedName;
    let modulePath = imp.isNamespace
      ? imp.source
      : imp.source.endsWith('.')
        ? imp.source + moduleName
        : imp.source + '.' + moduleName;
    const rest = ref.referenceName
      .substring(spelledOut ? imp.source.length + 1 : dotIdx + 1)
      .split('.');

    if (!imp.isNamespace && pythonPackageBinds(imp, ref.filePath, context)) continue;
    let resolvedPath = resolveImportPath(modulePath, ref.filePath, ref.language, context);
    if (!resolvedPath || resolvedPath === ref.filePath) continue;

    // The symbol `name` as the module at `filePath` binds it: a module-level
    // def (never a method — `mod.foo` must not land on a same-named class
    // method, and never a nested def), or a name the module re-exports from
    // elsewhere (`pkg/__init__.py` doing `from .impl import foo`).
    const bound = (filePath: string, name: string): Node | undefined => findExportedSymbol(
      filePath,
      { isDefault: false, isNamespace: false, exportedName: name, memberName: null },
      'python',
      context,
      new Set()
    );

    // A CALL through a longer path — `utils.helpers.do_x()`, `mod.Klass.run()`
    // — names submodules and then one symbol. Descend while the next segment
    // is a module file; what is left must be a top-level callable, or a class
    // and one of its methods. Anything else is not something this path can
    // prove, so it is no edge — never the first segment's symbol, which for
    // `mod.Klass.run()` would record a call to the class. Other reference
    // kinds keep the single-member lookup below.
    if (ref.referenceKind === 'calls' && rest.length > 1) {
      while (rest.length > 1) {
        // `modulePath` is spelled from the importer (`.utils.helpers`), so it
        // resolves from there, not from the module file just reached.
        const sub = resolveImportPath(`${modulePath}.${rest[0]}`, ref.filePath, ref.language, context);
        if (!sub) break;
        modulePath = `${modulePath}.${rest.shift()}`;
        resolvedPath = sub;
      }
      const head = bound(resolvedPath, rest[0]!);
      let target: Node | undefined;
      if (rest.length === 1) {
        target = head && (head.kind === 'function' || head.kind === 'class') ? head : undefined;
      } else if (rest.length === 2 && head?.kind === 'class') {
        target = context.getNodesInFile(head.filePath).find((n) =>
          n.kind === 'method' && n.name === rest[1] && n.qualifiedName === `${head.qualifiedName}::${rest[1]}`);
      }
      if (target) {
        return { original: ref, targetNodeId: target.id, confidence: 0.85, resolvedBy: 'import' };
      }
      continue;
    }

    const target = bound(resolvedPath, rest[0]!);
    if (target) {
      return { original: ref, targetNodeId: target.id, confidence: 0.85, resolvedBy: 'import' };
    }
  }
  return null;
}

/**
 * Whether `from P import N` binds something `P/__init__.py` defines or
 * re-exports, rather than the submodule `P.N`. CPython's `_handle_fromlist`
 * looks `N` up as an attribute of the package first and imports the
 * submodule only when the package has no such attribute — so a def, a
 * constant or a re-export of `N` in `__init__.py` wins over a `P/N.py` or
 * `P/N/` beside it. A package that doesn't bind `N` leaves the submodule to
 * answer, as before.
 */
function pythonPackageBinds(imp: ImportMapping, fromFile: string, context: ResolutionContext): boolean {
  if (imp.isNamespace || imp.exportedName === '*') return false;
  const packageFile = resolveImportPath(imp.source, fromFile, 'python', context);
  if (!packageFile || !/(?:^|\/)__init__\.py$/.test(packageFile)) return false;
  return (
    findExportedSymbol(
      packageFile,
      { isDefault: false, isNamespace: false, exportedName: imp.exportedName, memberName: null },
      'python',
      context,
      new Set()
    ) !== undefined
  );
}

/**
 * Resolve a whole-MODULE import to that module's file (a file→file dependency).
 * The imported name is a module, not a symbol, so there's nothing to resolve to
 * — but importing a module IS a dependency on it. Covers:
 *   - Python submodule imports — `from . import certs`, `from pkg import sub`;
 *   - namespace imports — Python `import mod` / `import numpy as np`, and
 *     TS/JS `import * as ns from './x'`.
 *
 * It is also the robust backstop for {@link resolvePythonModuleMember} and for
 * TS namespace usage: it records the dependency even when the used member is
 * re-exported elsewhere (requests' `certs.where`, re-exported from `certifi`),
 * the usage is module-level code that isn't extracted as a call, or a TS
 * namespace is touched only via a value-member read (`ns.SOME_CONST`).
 *
 * Only fires for dot-free `imports`-kind refs whose module path resolves to a
 * real file. A NAMED TS/JS import (`import { widget }`) is not a module, so it
 * returns null and normal symbol resolution handles it.
 */
/**
 * Resolve a Lua/Luau `require(...)` to its module file. The reference name is
 * either a dotted module path (`telescope.config` → `telescope/config.lua`) or a
 * Roblox instance-path leaf (`Signal` from `require(script.Parent.Signal)` →
 * `Signal.luau`). We try `<path>.lua|.luau` and `<path>/init.lua|.luau`, matched
 * by path suffix (the module root — `lua/`, `src/`, … — is project-specific).
 * Among suffix matches, the one sharing the longest directory prefix with the
 * requiring file wins (instance-path requires resolve within the same package).
 */
function resolveLuaRequire(ref: UnresolvedRef, context: ResolutionContext): ResolvedRef | null {
  const name = ref.referenceName;
  if (!name) return null;
  const base = name.includes('.') ? name.replace(/\./g, '/') : name;
  const suffixes = [`${base}.lua`, `${base}.luau`, `${base}/init.lua`, `${base}/init.luau`];
  const byBasename = luaBasenameIndex(context);
  const shared = (a: string, b: string): number => {
    let i = 0;
    while (i < a.length && i < b.length && a[i] === b[i]) i++;
    return i;
  };
  for (const suffix of suffixes) {
    // Only files sharing the suffix's basename can match — the bucket is in
    // getAllFiles() order, so this filter yields exactly what the full-list
    // scan did.
    const candidates = byBasename.get(suffix.split('/').pop() ?? '') ?? [];
    const matches = candidates.filter((f) => f === suffix || f.endsWith('/' + suffix));
    if (matches.length === 0) continue;
    matches.sort((x, y) => shared(y, ref.filePath) - shared(x, ref.filePath));
    const best = matches[0]!;
    if (best === ref.filePath) continue;
    const fileNode = context.getNodesInFile(best).find((n) => n.kind === 'file');
    if (fileNode) {
      // Confidence ≥ 0.9 so this deterministic path/suffix match wins over
      // name-matching, which otherwise resolves the require to the import node
      // itself (a same-name self-match).
      return { original: ref, targetNodeId: fileNode.id, confidence: 0.9, resolvedBy: 'import' };
    }
  }
  return null;
}

/**
 * `UploadApi.uploadARCapture()` where `UploadApi` is a NAMESPACE OBJECT — the
 * default-export façade most React Native API layers are written as:
 *
 *   import { uploadARCapture } from './frames'
 *   const UploadApi = { uploadARCapture, createFolder }
 *   export default UploadApi
 *
 * The member is a shorthand (or `key: ident`) property whose value is a
 * binding of the object's file, not a function defined inside the literal,
 * so containment (`resolveObjectLiteralMember`) finds nothing and the call
 * landed on the constant — every cross-file caller of the API function went
 * missing. Read the literal's source, take the binding the member names, and
 * resolve it where the object's file would: a symbol declared there, else
 * through its own imports. Calls accept callable targets only.
 */
function resolveObjectLiteralAlias(
  container: Node,
  member: string,
  ref: UnresolvedRef,
  context: ResolutionContext
): ResolvedRef | null {
  if (container.kind !== 'constant' && container.kind !== 'variable') return null;
  if (!JS_FAMILY_FILE.test(container.filePath)) return null;
  const resolved = resolveObjectLiteralBinding(container, member, ref, context);
  return resolved ? { ...resolved, confidence: 0.9, resolvedBy: 'import' } : null;
}

function resolveModuleImportToFile(
  ref: UnresolvedRef,
  imports: ImportMapping[],
  context: ResolutionContext
): ResolvedRef | null {
  if (ref.referenceKind !== 'imports') return null;
  if (ref.referenceName.includes('.')) return null;

  for (const imp of importsBoundTo(imports, ref.referenceName)) {

    let modulePath: string;
    if (imp.isNamespace || imp.isDefault) {
      // `import * as ns from './x'` (namespace) or `import x from './x'`
      // (default) — the dependency is on the MODULE FILE. A default import binds
      // a (possibly renamed) local to whatever the module's default export is
      // (`import articlesController from './article.controller'` ← `export
      // default router`), so the binding name can't be found as a symbol — link
      // the file the import resolves to instead. External modules don't resolve
      // (no file), so `import React from 'react'` creates no edge.
      modulePath = imp.source;
    } else if (ref.language === 'python') {
      // `from . import certs` — the imported NAME is a submodule of the source,
      // unless the package itself binds that name (see pythonPackageBinds).
      // As in resolvePythonModuleMember, use the exported name so an alias
      // still links to the real module file (#1626).
      if (pythonPackageBinds(imp, ref.filePath, context)) continue;
      const moduleName = imp.exportedName === '*' ? imp.localName : imp.exportedName;
      modulePath = imp.source.endsWith('.')
        ? imp.source + moduleName
        : imp.source + '.' + moduleName;
    } else {
      // A named TS/JS import binds a symbol, not a module — leave it alone.
      continue;
    }

    const declaring = declaredModuleFile(modulePath, ref, context);
    if (declaring) return { original: ref, targetNodeId: declaring.id, confidence: 0.9, resolvedBy: 'import' };

    const resolvedPath = resolveImportPath(modulePath, ref.filePath, ref.language, context);
    if (resolvedPath && resolvedPath !== ref.filePath) {
      const fileNode = context.getNodesInFile(resolvedPath).find((n) => n.kind === 'file');
      if (fileNode) {
        return { original: ref, targetNodeId: fileNode.id, confidence: 0.9, resolvedBy: 'import' };
      }
    }
  }
  return null;
}

/**
 * Resolve a Python dotted module import (`import a.b.c`, `from .a.b import x`) to its file —
 * the Django `AppConfig.ready(): import myapp.signals` pattern and any
 * side-effect module import.
 */
function resolvePythonAbsoluteModule(
  ref: UnresolvedRef,
  context: ResolutionContext
): ResolvedRef | null {
  if (ref.referenceKind !== 'imports') return null;
  // Only a DOTTED `import a.b.c` ref carries its full module path, and so does
  // the module a from-import names, dotted or not: `from loader import X` is
  // the top-level `loader`, found from the package roots as `import loader`
  // finds it. A bare leaf it imports (`from app.api.routes import
  // authentication`) is ambiguous on its own — three `authentication.py` files
  // may exist — so leave it to resolveModuleImportToFile, which uses the
  // import's source (`app.api.routes`) to build the full path.
  if (!ref.referenceName.includes('.') && !isPythonFromImportModule(ref, context)) return null;
  const hit = pythonModuleFileNode(ref.referenceName, ref.filePath, context);
  return hit ? { original: ref, targetNodeId: hit.id, confidence: 0.9, resolvedBy: 'import' } : null;
}

/**
 * Resolve a Rust qualified reference `A::B::C` to the item module `A::B`
 * holds by the name `C` (rustPathTarget walks the modules as Rust does). This
 * is the Rust analog of {@link resolvePythonModuleMember} /
 * {@link resolveGoCrossPackageReference} and the precise answer to common-name
 * re-exports (`pub use self::read::read`) that name-matching can't
 * disambiguate. Returns null when the prefix isn't a module path the project
 * holds (e.g. `Widget::new` — `Widget` is a struct, not a module), so
 * associated-function calls and enum-variant paths fall through untouched.
 */
function resolveRustPathReference(
  ref: UnresolvedRef,
  context: ResolutionContext
): ResolvedRef | null {
  const target = rustPathTarget(ref, context);
  return target ? { original: ref, targetNodeId: target.id, confidence: 0.9, resolvedBy: 'import' } : null;
}

/** The languages a Java or Kotlin import can name a declaration in: either of them. */
const JVM_IMPORT_LANGUAGES: ReadonlySet<string> = new Set(['java', 'kotlin']);
/** Declarations a JVM import's path can step into: `p.Outer.Inner`. */
const JVM_IMPORT_TYPE_KINDS: ReadonlySet<string> = new Set(['class', 'interface', 'enum', 'struct', 'trait', 'type_alias']);

/**
 * The project declarations a Java or Kotlin import names, in either language:
 * `import p.Outer.Inner` is `p::Outer::Inner`, the package being some prefix
 * of the name. Several when Kotlin Multiplatform's `expect` and `actual`s
 * share it; empty when no project declaration has the name.
 */
function jvmImportedDeclarations(fqn: string, context: ResolutionContext): Node[] {
  const parts = fqn.split('.');
  for (let i = parts.length - 1; i > 0; i--) {
    const found = context
      .getNodesByQualifiedName(`${parts.slice(0, i).join('.')}::${parts.slice(i).join('::')}`)
      .filter((n) => JVM_IMPORT_LANGUAGES.has(n.language));
    if (found.length > 0) return found;
  }
  return [];
}

/**
 * A Kotlin file's top-level functions and properties, as Java sees them: the
 * members of a class named for the file, `p.UtilsKt` for `p/Utils.kt`. The
 * declarations of that name in the file's package, in a file of that name.
 */
function kotlinFileFacadeMembers(fqn: string, member: string, context: ResolutionContext): Node[] {
  const dot = fqn.lastIndexOf('.');
  const facade = fqn.slice(dot + 1);
  if (dot <= 0 || !/^\w+Kt$/.test(facade)) return [];
  const fileName = `${facade.slice(0, -2)}.kt`;
  return context
    .getNodesByQualifiedName(`${fqn.slice(0, dot)}::${member}`)
    .filter((n) => n.language === 'kotlin' && (n.kind === 'function' || n.kind === 'variable' || n.kind === 'constant') &&
      path.posix.basename(n.filePath.replace(/\\/g, '/')) === fileName);
}

/**
 * The member a JVM reference names through an imported declaration:
 * `make` in `JUtil.make()`, `Nested.deep` in `JUtil.Nested.deep()`. Each step
 * but the last is a nested type in the same file; a Kotlin object's
 * `INSTANCE` and a class's `Companion`, as Java writes them, are the
 * declaration itself, whose companion members the index keeps on the class.
 * A call to a nested class builds it: Kotlin's `Outer.Inner()`. From Kotlin,
 * an extension declared beside the type (`fun Foo.bar()` in Foo's file)
 * counts when the calling file can see it: its own package, or an import of
 * it or of its package. Undefined when a step names nothing the declaration
 * has, like an inherited member or an extension declared elsewhere, which the
 * name strategies look up.
 */
function jvmImportedMember(owner: Node, steps: string[], ref: UnresolvedRef, context: ResolutionContext): Node | undefined {
  // A Kotlin call that builds a type — `Outer.Inner()`, or `Foo()` on an
  // imported Java class — runs the constructor the type declares (Java's,
  // a Kotlin secondary one), or else instantiates the type itself. Java
  // builds with `new`; a Java "call" of a type's name is a record pattern
  // (`case Result.Error(String m)`) or a static-import's method, kept on the type.
  const built = (type: Node): Node =>
    (ref.language === 'kotlin'
      ? context.getNodesByQualifiedName(`${type.qualifiedName}::${type.name}`)
        .find((n) => n.kind === 'method' && n.filePath === type.filePath)
      : undefined) ?? type;
  let current = owner;
  for (let i = 0; i < steps.length; i++) {
    const segment = steps[i]!;
    const last = i === steps.length - 1;
    if (!last && (segment === 'INSTANCE' || segment === 'Companion') && current.language === 'kotlin' &&
        JVM_IMPORT_TYPE_KINDS.has(current.kind)) continue;
    const members = context
      .getNodesByQualifiedName(`${current.qualifiedName}::${segment}`)
      .filter((n) => n.filePath === current.filePath);
    if (!last) {
      const nested = members.find((n) => JVM_IMPORT_TYPE_KINDS.has(n.kind));
      if (!nested) return undefined;
      current = nested;
      continue;
    }
    if (ref.referenceKind !== 'calls') return members[0];
    const method = members.find((n) => n.kind === 'method' || n.kind === 'function');
    if (method) return method;
    const type = members.find((n) => JVM_IMPORT_TYPE_KINDS.has(n.kind));
    if (type) return built(type);
    const holder = current;
    const extension = ref.language === 'kotlin' && holder.language === 'kotlin'
      ? context
        .getNodesByQualifiedName(`${holder.name}::${segment}`)
        .find((n) => n.kind === 'method' && n.language === 'kotlin' && n.filePath === holder.filePath &&
          isKotlinExtensionInScope(n, ref, context))
      : undefined;
    // A value called like a function (`MangaCover.Book(…)`, an enum entry's
    // `invoke`) is the value.
    return extension ?? members[0];
  }
  return ref.referenceKind === 'calls' && JVM_IMPORT_TYPE_KINDS.has(current.kind) ? built(current) : current;
}

/**
 * Resolve a Java/Kotlin reference through an import of a project declaration:
 * `Foo.bar(...)` after `import com.example.Foo`, the class itself (`new Foo()`
 * emits `Foo` as a `references`/`instantiates` ref), and the member an
 * `import static com.example.Foo.bar` names. The import is read by qualified
 * name, so it binds the right one of several same-named classes, in Java or
 * Kotlin whichever language the importing file is written in: a Kotlin file
 * calling a Java class, a Java file a Kotlin object through `INSTANCE`, or a
 * Kotlin file's top-level function through its `FileKt` class. A declaration
 * found only by its file path (`com/example/Foo.java` or `.kt`) still counts.
 */
function resolveJavaImportedReference(
  ref: UnresolvedRef,
  imports: ImportMapping[],
  context: ResolutionContext
): ResolvedRef | null {
  if (imports.length === 0) return null;

  for (const imp of importsReadBy(imports, ref.referenceName)) {
    const matchesBare = imp.localName === ref.referenceName;
    const matchesQualified = ref.referenceName.startsWith(imp.localName + '.');
    if (!matchesBare && !matchesQualified) continue;
    const memberPath = matchesBare ? [] : ref.referenceName.substring(imp.localName.length + 1).split('.');

    // An imported type, and what its name reaches: its members and nested
    // types. An imported function or property (`import p.helper`, an
    // extension among them) is left to the name strategies, which know a
    // Kotlin call's receiver: an untyped chain's last call is no call of it.
    const named = jvmImportedDeclarations(imp.source, context);
    const declarations = named.filter((n) => JVM_IMPORT_TYPE_KINDS.has(n.kind));
    // A Kotlin name can be a function and a type at once (Compose's
    // `fun AppBar(…)` beside `sealed interface AppBar`): a call of the name
    // alone is the function's, which the file's own path still finds.
    const callOfFunction = matchesBare && ref.referenceKind === 'calls' &&
      named.some((n) => n.kind === 'function' || n.kind === 'method');
    if (declarations.length > 0 && !callOfFunction) {
      const owner = declarations.length === 1 ? declarations[0]! : pickJvmDeclaration(declarations, ref);
      const target = jvmImportedMember(owner, memberPath, ref, context);
      // Of a member's overloads, the one the call's argument count fits:
      // `ItemStack.Hash.of(stack, registries)`, not `of(stack)`.
      if (target) return retargetSelfOverload({ original: ref, targetNodeId: target.id, confidence: 0.9, resolvedBy: 'import' }, ref, context);
      continue;
    }

    // `UtilsKt.helper()` from Java: a top-level Kotlin function.
    if (ref.language === 'java' && memberPath.length === 1) {
      const facadeMembers = kotlinFileFacadeMembers(imp.source, memberPath[0]!, context);
      if (facadeMembers.length > 0) {
        const target = facadeMembers.length === 1 ? facadeMembers[0]! : pickClosestJvmCandidate(facadeMembers, ref.filePath);
        return retargetSelfOverload({ original: ref, targetNodeId: target.id, confidence: 0.9, resolvedBy: 'import' }, ref, context);
      }
    }

    // A declaration the index holds under another name: found by the
    // import's path (`com/example/Foo.java` or `.kt`, whichever the
    // declaring file is), under any source root. Its member, by name.
    const memberName = matchesBare ? imp.localName : memberPath.join('.');
    const fqnPath = imp.source.replace(/\./g, '/');
    const ownerPath = imp.source.includes('.') ? imp.source.substring(0, imp.source.lastIndexOf('.')).replace(/\./g, '/') : '';
    const inFile = (node: Node, file: string): boolean => {
      const fp = node.filePath.replace(/\\/g, '/');
      return ['.java', '.kt'].some((ext) => fp.endsWith(file + ext) && (fp.length === file.length + ext.length || fp[fp.length - file.length - ext.length - 1] === '/'));
    };
    const candidates = context.getNodesByName(memberName).filter((n) => JVM_IMPORT_LANGUAGES.has(n.language));
    const byPath = candidates.find((n) => inFile(n, fqnPath)) ??
      // `import static com.example.Foo.bar;`: the member's owner names the file.
      (matchesBare && ownerPath ? candidates.find((n) => inFile(n, ownerPath)) : undefined);
    if (byPath) return retargetSelfOverload({ original: ref, targetNodeId: byPath.id, confidence: 0.9, resolvedBy: 'import' }, ref, context);
  }
  return null;
}

/**
 * Resolve a Go cross-package qualified reference (`pkga.FuncX`) by matching
 * the package alias against an in-project import, mapping the import to the
 * package's project directory, and locating the exported symbol in a `.go`
 * file directly in that directory. Returns `null` for stdlib / third-party
 * imports (no project module declares them) so the rest of
 * `resolveViaImport` can still try the file-based path.
 */
function resolveGoCrossPackageReference(
  ref: UnresolvedRef,
  imports: ImportMapping[],
  context: ResolutionContext
): ResolvedRef | null {
  // Qualified call: receiver before `.`, member after. A bare reference
  // (no dot) is a same-package name — unless the source spells a package in
  // front of it: `store.Manager` in a field or a signature, which the index
  // keeps as `Manager` (#2322).
  const dotIdx = ref.referenceName.indexOf('.');
  if (dotIdx <= 0) {
    const imp = goRefQualifier(ref, context);
    return imp ? findGoPackageMember(ref.referenceName, imp, ref, context) : null;
  }
  const receiver = ref.referenceName.substring(0, dotIdx);
  const memberName = ref.referenceName.substring(dotIdx + 1);
  if (!memberName) return null;
  // A parameter or local named like the import holds the call there:
  // `store := newStore()`, then `store.Get(k)` is no call into package store.
  if (!goRefQualifier(ref, context)) return null;

  for (const imp of imports) {
    if (imp.localName !== receiver) continue;
    const found = findGoPackageMember(memberName, imp, ref, context);
    if (found) return found;
  }
  return null;
}

/**
 * The exported `memberName` of the project package `imp` names, looked up in
 * the package's directory: its module's directory followed by the rest of
 * the import path (#2322). Matched on the immediate directory so `pkga.FuncX`
 * never lands on a `FuncX` declared in `pkga/subpkg/`. Null when the import
 * is no project package.
 */
function findGoPackageMember(
  memberName: string,
  imp: ImportMapping,
  ref: UnresolvedRef,
  context: ResolutionContext
): ResolvedRef | null {
  const pkgDir = context.getGoPackageDir?.(imp.source, ref.filePath);
  if (pkgDir == null) return null;
  for (const node of context.getNodesByName(memberName)) {
    if (node.language !== 'go') continue;
    // A method is no member of its package: `pkg.Infof` is the package's
    // function, never a method `(*Logger).Infof` declared beside it.
    if (!node.isExported || node.kind === 'method') continue;
    if (path.posix.dirname(node.filePath.replace(/\\/g, '/')) === pkgDir) {
      return {
        original: ref,
        targetNodeId: node.id,
        confidence: 0.9,
        resolvedBy: 'import',
      };
    }
  }
  return null;
}

/** Preserve the existing barrel limit outside Haskell. Haskell facades can
 *  legitimately form longer chains and need path-local visibility checks. */
export const REEXPORT_MAX_DEPTH = 8;
const HASKELL_REEXPORT_MAX_DEPTH = 64;
/** Bound total work, not just depth: a small diamond graph can have billions
 *  of paths. Exhaustion is an incomplete search, never proof of uniqueness. */
const REEXPORT_MAX_VISITS = 10_000;
/** One lookup may spend this many auxiliary state/route checks proving
 * absence. Keep it separate from the exact walk's unchanged budget: a failed
 * optimization must never make a previously complete search run out early. */
// Measured GHC facade closures exceed 8192 state/route checks. Allow those
// lookup-local proofs to complete without changing the exact 10000-visit or
// depth-64 limits; an incomplete auxiliary proof still yields no bound.
const HASKELL_ABSENCE_PROOF_MAX_VISITS = 16_384;
interface ReExportTraversal {
  remaining: number;
  exhausted: boolean;
  /** Reuse composite keys on converging paths. File/name strings are already
   * hashed by the runtime; repeatedly concatenating long paths dominates
   * cached-negative hits. Bounded by this lookup's exact/auxiliary budgets. */
  haskellKeys?: (Map<string, Map<string, string>> | undefined)[];
  /** Optional NodeId reads for path-local singleton rejection. Never retain
   * nodes globally or repeat a SQL lookup on each converging path. */
  haskellBoundNodes?: Map<string, Node | null>;
  /** Proof evidence belongs to this lookup only. Reusing it across lookups
   * would let earlier references change which paths fit the fixed budgets. */
  haskellAbsence?: {
    seen: Set<string>;
    attempted: Set<string>;
    absent: Set<string>;
    nonempty: Map<string, HaskellExportBound>;
    remaining: number;
  };
  haskellProofs?: Map<string, ExportedSymbolWalkResult>;
  haskellActiveProofs?: Set<string>;
  haskellProofCycles?: number;
}

/** Identity proofs share the caller's work budget. Never memoize a proof that
 * encountered an active ancestor: its answer may depend on that ancestry. */
function haskellIdentityProof(
  key: string,
  traversal: ReExportTraversal,
  prove: () => ExportedSymbolWalkResult,
): ExportedSymbolWalkResult {
  if (traversal.exhausted) return undefined;
  const memo = traversal.haskellProofs ??= new Map();
  if (memo.has(key)) return memo.get(key);
  const active = traversal.haskellActiveProofs ??= new Set();
  if (active.has(key)) {
    traversal.haskellProofCycles = (traversal.haskellProofCycles ?? 0) + 1;
    return undefined;
  }
  const cyclesBefore = traversal.haskellProofCycles ?? 0;
  active.add(key);
  try {
    const result = prove();
    if (!traversal.exhausted && cyclesBefore === (traversal.haskellProofCycles ?? 0)) {
      memo.set(key, result);
    }
    return result;
  } finally {
    active.delete(key);
  }
}

/** Test membership of one declaration, not uniqueness of its spelling. A
 * module export intersects entities even when another imported entity has
 * the same name (notably DuplicateRecordFields selectors). */
function haskellScopedEntity(
  filePath: string,
  node: Node,
  context: ResolutionContext,
  depth: number,
  traversal: ReExportTraversal,
  qualifier: string | null = null,
): ExportedSymbolWalkResult {
  return haskellIdentityProof(`scope\0${filePath}\0${qualifier ?? ''}\0${node.id}`, traversal, () => {
    if (qualifier === null && node.filePath === filePath) return node;
    const name = parseHaskellReferenceName(node.name).member;
    const namespace = haskellTypeNode(node) ? 'type' : 'value';
    const imports = getHaskellImportRouteIndex(context.getImportMappings(filePath, 'haskell'));
    const routes = qualifier === null
      ? [...imports.explicitByLocalName.get(name) ?? [], ...imports.wildcards]
      : imports.namespacesByLocalName.get(qualifier) ?? [];
    for (const imp of routes) {
      if (imp.packageQualifier !== undefined
        || (namespace === 'value' ? imp.haskellTypeOnly : imp.haskellValueOnly)
        || !haskellReExportCouldExposeName(imp, name, namespace)) continue;
      const upstream = resolveImportPath(imp.source, filePath, 'haskell', context);
      if (!upstream) continue;
      const candidate = findExportedSymbolWalk(upstream, {
        isDefault: false,
        isNamespace: false,
        exportedName: imp.exportedName === '*' ? name : imp.exportedName,
        memberName: null,
        haskellNamespace: namespace,
        ...(imp.parentExport ? { haskellParent: imp.parentExport } : {}),
        haskellAllows: (target) => target.id === node.id && haskellReExportAllows(imp, name, target),
      }, 'haskell', context, new Set(), depth + 1, traversal);
      if (traversal.exhausted) return undefined;
      if (candidate && candidate !== HASKELL_EXPORT_AMBIGUOUS) return candidate;
    }
    return undefined;
  });
}

function haskellExportParentMatches(
  filePath: string,
  parentName: string,
  node: Node,
  context: ResolutionContext,
  depth: number,
  traversal: ReExportTraversal,
): boolean {
  if (!haskellNodeOwnedBy(node, parentName)) return false;
  const parent = haskellIdentityProof(`parent\0${filePath}\0${parentName}`, traversal, () =>
    findExportedSymbolWalk(filePath, {
      isDefault: false,
      isNamespace: false,
      exportedName: parentName,
      memberName: null,
      haskellNamespace: 'type',
    }, 'haskell', context, new Set(), depth + 1, traversal)
  );
  if (!parent || parent === HASKELL_EXPORT_AMBIGUOUS) return false;
  const statedOwners = haskellNodeExportParents(node)
    .filter((owner) => owner.member === parseHaskellReferenceName(parentName).member);
  for (const owner of statedOwners) {
    if (owner.qualifier === null) continue;
    const imported = haskellScopedEntity(node.filePath, parent, context, depth, traversal, owner.qualifier);
    if (imported && imported !== HASKELL_EXPORT_AMBIGUOUS && imported.id === parent.id) return true;
  }
  // Explicit qualification takes precedence over an unrelated local T (or a
  // different unqualified import). A failed O.T proof cannot fall back to T.
  if (statedOwners.length > 0 && statedOwners.every((owner) => owner.qualifier !== null)) return false;
  // File identity distinguishes A.T from B.T even when both own `value`.
  if (node.filePath === parent.filePath) return true;
  const localParents = haskellNodeNameVariants(parentName).flatMap((name) =>
    nodesInFileNamed(node.filePath, name, context)
      .filter((candidate) => candidate.language === 'haskell' && haskellTypeNode(candidate))
  );
  if (localParents.length > 0) return localParents.some((candidate) => candidate.id === parent.id);
  // Bundled patterns and data-family instances can belong to a type imported
  // by their defining module. Prove that imported declaration's identity too.
  const imported = haskellScopedEntity(node.filePath, parent, context, depth, traversal);
  return !!imported && imported !== HASKELL_EXPORT_AMBIGUOUS && imported.id === parent.id;
}

function haskellReExportIdentityAllows(
  filePath: string,
  reExport: NamedReExport | WildcardReExport,
  node: Node,
  context: ResolutionContext,
  depth: number,
  traversal: ReExportTraversal,
): boolean {
  if (reExport.haskellVerifyExportParent) {
    const parents = reExport.kind === 'named'
      ? reExport.parentExport ? [reExport.parentExport] : []
      : [...reExport.includedParentExports ?? [],
          ...(reExport.includedParentChildren ?? [])
            .filter((child) => child.child === parseHaskellReferenceName(node.name).member
              && haskellChildMatchesNode(child, node))
            .map((child) => child.parent)];
    if (!parents.some((parent) =>
      haskellExportParentMatches(filePath, parent, node, context, depth, traversal)
    )) return false;
  }
  if (reExport.kind === 'wildcard' && reExport.haskellRequireUnqualified) {
    const imported = haskellScopedEntity(filePath, node, context, depth, traversal);
    if (!imported || imported === HASKELL_EXPORT_AMBIGUOUS || imported.id !== node.id) return false;
  }
  return true;
}

/**
 * Find an exported symbol in `filePath`, following `export { x } from
 * './other'` and `export * from './other'` chains until the original
 * declaration is reached. Cycle-safe via the `visited` set.
 *
 * Without this, every barrel-style import (`import { Foo } from
 * './index'` where `index.ts` only re-exports) used to resolve to
 * nothing — the existing code only looked for declarations IN the
 * resolved file, not declarations the file forwarded.
 */
type ExportedSymbolWant = {
  isDefault: boolean;
  isNamespace: boolean;
  exportedName: string;
  memberName: string | null;
  haskellParent?: string;
  /** OR of equivalent named-route owners; a later named hop replaces it. */
  haskellParentAlternatives?: readonly string[];
  /** Haskell names inhabit disjoint type and value namespaces. */
  haskellNamespace?: 'type' | 'value';
  /** Path-local Haskell export-list restrictions accumulated by wildcard re-exports. */
  haskellAllows?: (node: Node) => boolean;
  /** Pure spelling variants shared by wildcard hops; named renames start fresh. */
  haskellNameVariants?: string[];
};

// Converging facades examine the same wildcard routes for the same spelling
// many times. Keep the last spelling for the file's current list and fill only
// the positions a walk examines. The weak key lets the re-export cache evict
// its list. Each visit still spends its own budget and checks its own parents
// and visibility predicates.
interface HaskellWildcardLookup {
  routes: WildcardReExport[];
  name: string;
  namespace: ExportedSymbolWant['haskellNamespace'];
  hops: ({ next: string; visibility: HaskellVisibilityIndex } | null)[];
}

function haskellWildcardLookup(
  file: FileExportIndex, routes: WildcardReExport[], name: string, namespace: ExportedSymbolWant['haskellNamespace'],
): HaskellWildcardLookup {
  const byRoutes = file.haskellWildcardLookups ??= new WeakMap();
  const cached = byRoutes.get(routes);
  if (cached && cached.name === name && cached.namespace === namespace) return cached;
  const lookup = { routes, name, namespace, hops: [] };
  byRoutes.set(routes, lookup);
  return lookup;
}

function haskellWildcardHop(lookup: HaskellWildcardLookup, at: number, filePath: string, context: ResolutionContext) {
  const cached = lookup.hops[at];
  if (cached !== undefined) return cached;
  const route = lookup.routes[at]!;
  if (route.packageQualifier !== undefined) return lookup.hops[at] = null;
  const visibility = getHaskellVisibilityIndex(route);
  const next = haskellReExportCouldExposeName(route, lookup.name, lookup.namespace, visibility)
    && resolveImportPath(route.source, filePath, 'haskell', context);
  return lookup.hops[at] = next ? { next, visibility } : null;
}

function haskellAbsenceKey(filePath: string, name: string, namespace: ExportedSymbolWant['haskellNamespace'], traversal: ReExportTraversal): string | undefined {
  if (filePath.length + name.length + (namespace?.length ?? 0) + 2 > HASKELL_ABSENCE_MAX_KEY_LENGTH) return undefined;
  const byNamespace = traversal.haskellKeys ??= [];
  const byFile = byNamespace[namespace === 'type' ? 1 : namespace === 'value' ? 2 : 0] ??= new Map();
  let byName = byFile.get(filePath);
  if (!byName) {
    byName = new Map();
    byFile.set(filePath, byName);
  }
  let key = byName.get(name);
  if (key === undefined) {
    key = `${filePath}\0${name}\0${namespace ?? ''}`;
    byName.set(name, key);
  }
  return key;
}

/** Prove absence in a SUPERSET of the path-local export graph. Ignore owners,
 * inherited predicates and ancestor exclusions, but retain named renames and
 * namespace checks. A completely drained worklist can prove either absence
 * or an upper bound of one candidate ID. The exact walk must still find an
 * authorized candidate before using that bound to exclude competitors.
 * Seeing a cycle is not itself a completed proof for that state.
 *
 * Run at a converging state, where repeated negative walks are expensive.
 * Completed evidence stays inside this lookup: cross-lookup reuse could
 * make bounded recall depend on reference order or worker assignment.
 * Worklists and proof work have one auxiliary budget for the whole lookup
 * (not one per hop), independent of earlier lookups' proof history.
 * Two possible IDs disable this optimization; partial proofs never establish
 * absence or uniqueness. Unsuccessful proofs leave the exact budget intact. */
function proveHaskellExportAbsent(
  filePath: string,
  want: ExportedSymbolWant,
  context: ResolutionContext,
  depth: number,
  traversal: ReExportTraversal,
): boolean {
  if (want.isDefault || want.isNamespace || want.memberName) return false;
  const key = haskellAbsenceKey(filePath, want.exportedName, want.haskellNamespace, traversal);
  if (key === undefined) return false;
  const state = traversal.haskellAbsence ??= {
    seen: new Set(), attempted: new Set(), absent: new Set(), nonempty: new Map(), remaining: HASKELL_ABSENCE_PROOF_MAX_VISITS,
  };
  if (state.absent.has(key)) return true;
  if (state.nonempty.has(key)) return false;
  if (!state.seen.has(key)) {
    state.seen.add(key);
    return false;
  }
  if (state.remaining <= 0 || state.attempted.has(key)) return false;
  state.attempted.add(key);
  const pending: { file: string; name: string; depth: number }[] = [];
  const discovered = new Set<string>();
  const candidates = new Set<string>();
  const unknown = (): false => {
    // This is only a decision not to optimize, never an export result.
    state.nonempty.set(key, HASKELL_EXPORT_BOUND_UNKNOWN);
    return false;
  };
  const includeCandidate = (id: string): boolean => {
    candidates.add(id);
    return candidates.size <= 1 || unknown();
  };
  const spend = (): boolean => {
    if (state.remaining <= 0) return false;
    state.remaining--;
    return true;
  };
  const enqueue = (file: string, name: string, atDepth: number): boolean => {
    const nextKey = haskellAbsenceKey(file, name, want.haskellNamespace, traversal);
    if (nextKey === undefined) return false;
    if (state.absent.has(nextKey) || discovered.has(nextKey)) return true;
    const bound = state.nonempty.get(nextKey);
    if (bound !== undefined) {
      // Skipping a known singleton without contributing its ID would hide
      // a competitor and could incorrectly publish an absence.
      return bound === HASKELL_EXPORT_BOUND_UNKNOWN ? unknown() : includeCandidate(bound);
    }
    if (atDepth > HASKELL_REEXPORT_MAX_DEPTH || !spend()) return false;
    // Charge on discovery, before allocating a queue entry, so a broad facade
    // cannot allocate an unbounded worklist before the next budget check.
    discovered.add(nextKey);
    pending.push({ file, name, depth: atDepth });
    return true;
  };
  if (!enqueue(filePath, want.exportedName, depth)) return false;
  for (let cursor = 0; cursor < pending.length; cursor++) {
    const current = pending[cursor]!;
    const index = getFileExportIndex(current.file, context);
    const nodes = exportedNodesByName(index, current.file, context);
    for (const name of haskellNodeNameVariants(current.name)) {
      for (const node of nodes.get(name) ?? []) {
        if (want.haskellNamespace === 'value' ? !haskellValueNode(node)
          : want.haskellNamespace === 'type' ? !haskellTypeNode(node) : false) continue;
        if (!includeCandidate(node.id)) return false;
      }
    }
    const routes = getReExportRouteIndex(context.getReExports?.(current.file, 'haskell') ?? []);
    for (const entry of getHaskellNamedRoutes(routes, current.name)) {
      if (!spend()) return false;
      const rex = entry.route;
      if (rex.packageQualifier !== undefined
        || (want.haskellNamespace === 'value' && rex.haskellTypeOnly === true)
        || (want.haskellNamespace === 'type' && rex.haskellValueOnly === true)) continue;
      const next = resolveImportPath(rex.source, current.file, 'haskell', context);
      if (!next) continue;
      // The ordinary walker gives this spelling default-export semantics.
      // Those semantics are deliberately outside the negative oracle.
      if (rex.originalName === 'default' || !enqueue(next, rex.originalName, current.depth + 1)) return false;
    }
    const wildcards = haskellWildcardLookup(index, routes.wildcards, current.name, want.haskellNamespace);
    for (let at = 0; at < routes.wildcards.length; at++) {
      if (!spend()) return false;
      const hop = haskellWildcardHop(wildcards, at, current.file, context);
      if (hop && !enqueue(hop.next, current.name, current.depth + 1)) return false;
    }
  }
  // Every discovered state and every cycle exit has now been examined.
  if (candidates.size === 1) {
    const only = candidates.values().next().value!;
    state.nonempty.set(key, only);
    // Publish only the root's singleton. Giving this loose bound to actually
    // empty descendants would prevent their useful absence proofs later.
    return false;
  }
  // Absence in the superset holds under ANY path-local restriction.
  for (const absentKey of discovered) state.absent.add(absentKey);
  return true;
}

function findExportedSymbol(
  filePath: string,
  want: ExportedSymbolWant,
  language: Language,
  context: ResolutionContext,
  visited: Set<string>,
  depth = 0,
  members: MemberAnswers = 'after'
): Node | undefined {
  const result = findExportedSymbolResult(filePath, want, language, context, visited, depth, members);
  return result === HASKELL_EXPORT_AMBIGUOUS ? undefined : result;
}

function findExportedSymbolResult(
  filePath: string,
  want: ExportedSymbolWant,
  language: Language,
  context: ResolutionContext,
  visited: Set<string>,
  depth = 0,
  members: MemberAnswers = 'after'
): ExportedSymbolWalkResult {
  const walk = (): ExportedSymbolWalkResult => {
    const traversal: ReExportTraversal = { remaining: REEXPORT_MAX_VISITS, exhausted: false };
    const result = findExportedSymbolWalk(filePath, want, language, context, visited, depth, traversal, members);
    // Reuse the conservative ambiguity result so an incomplete route cannot
    // disappear when combined with a successful sibling import or facade.
    return traversal.exhausted ? HASKELL_EXPORT_AMBIGUOUS : result;
  };
  // Memoize fresh (top-level) lookups only: recursive re-export steps carry a
  // populated `visited` set, whose contents change the reachable answer.
  // Every ref to the same imported symbol repeats this exact walk, so the
  // top-level memo removes the re-export chase + per-file linear scans from
  // all but the first occurrence.
  if (depth === 0 && visited.size === 0 && members === 'after' && !want.haskellAllows && !want.haskellParentAlternatives) {
    let memo = exportedSymbolMemos.get(context);
    if (!memo) {
      memo = new Map();
      exportedSymbolMemos.set(context, memo);
    }
    const key = `${filePath}\0${want.isDefault ? 1 : 0}${want.isNamespace ? 1 : 0}\0${want.exportedName}\0${want.memberName ?? ''}\0${want.haskellParent ?? ''}\0${want.haskellNamespace ?? ''}\0${language}`;
    if (memo.has(key)) return memo.get(key);
    const walked = walk();
    memo.set(key, walked);
    return walked;
  }
  return walk();
}

/**
 * When a member of something else in a file (exportedMember, the walk's last
 * answer) may answer: `'yes'` where the walk finds one, `'no'` never, and
 * `'after'` only once no module an `export *` reaches exports the name itself
 * (#3233) — a walk with no members, then one with them.
 */
type MemberAnswers = 'after' | 'no' | 'yes';

function findExportedSymbolWalk(
  filePath: string,
  want: ExportedSymbolWant,
  language: Language,
  context: ResolutionContext,
  visited: Set<string>,
  depth: number,
  traversal: ReExportTraversal,
  members: MemberAnswers = 'after',
): ExportedSymbolWalkResult {
  if (traversal.exhausted) return undefined;
  if (traversal.remaining-- <= 0) {
    traversal.exhausted = true;
    return undefined;
  }
  if (visited.has(filePath)) return undefined;
  const haskellMode = language === 'haskell';
  if (depth > (haskellMode ? HASKELL_REEXPORT_MAX_DEPTH : REEXPORT_MAX_DEPTH)) {
    // A hidden competitor beyond the limit makes a Haskell export's apparent
    // uniqueness unproven. Keep the historical non-Haskell depth behavior.
    if (haskellMode) traversal.exhausted = true;
    return undefined;
  }
  if (haskellMode && proveHaskellExportAbsent(filePath, want, context, depth, traversal)) return undefined;
  const haskellKey = haskellMode && !want.isDefault && !want.isNamespace && !want.memberName
    && traversal.haskellAbsence
    ? haskellAbsenceKey(filePath, want.exportedName, want.haskellNamespace, traversal) : undefined;
  const bound = haskellKey === undefined ? undefined : traversal.haskellAbsence?.nonempty.get(haskellKey);
  const haskellSingleton = typeof bound === 'string' ? bound : undefined;
  if (haskellSingleton !== undefined && want.haskellAllows && context.getNodeById) {
    const nodes = traversal.haskellBoundNodes ??= new Map();
    if (!nodes.has(haskellSingleton)) nodes.set(haskellSingleton, context.getNodeById(haskellSingleton));
    const candidate = nodes.get(haskellSingleton);
    // Every named hop retains this predicate and wildcards only strengthen it.
    // If it rejects the sole possible ID, this path is empty. Owner constraints
    // do NOT have this property (named hops can reset them). Never publish this
    // path-specific rejection as a global ABSENT proof or return a cached node.
    if (candidate?.id === haskellSingleton && !want.haskellAllows(candidate)) return undefined;
  }
  visited.add(filePath);
  try {
    // Haskell uses this set as a synchronous recursion stack; finally restores
    // it before another route runs. Other languages retain their shared
    // visited set to visit converging barrels once per lookup.
    const exportIndex = getFileExportIndex(filePath, context);
    const exportedNames = language === 'haskell'
      ? want.haskellNameVariants ?? haskellNodeNameVariants(want.exportedName)
      : [want.exportedName];
    // Haskell can expose the same value name from a local declaration and one
    // or more `module X` re-exports. All authorized candidates participate in
    // the ambiguity check; a direct declaration must not win merely because it
    // is visited first.
    let haskellCandidate: Node | undefined;
    let haskellAmbiguous = false;
    const addHaskellCandidate = (node: Node): void => {
      if (haskellCandidate && haskellCandidate.id !== node.id) haskellAmbiguous = true;
      else haskellCandidate = node;
    };
    const uniqueHaskellCandidate = (): ExportedSymbolWalkResult => {
      return haskellAmbiguous ? HASKELL_EXPORT_AMBIGUOUS : haskellCandidate;
    };

    // 1. Direct hit: the symbol is declared in this file.
    if (want.isDefault) {
      // What the file's own `export default` statement exports beats any
      // guess; an anonymous default is no node at all, and no neighbour is it.
      const stated = statedDefaultExport(filePath, exportIndex, context);
      if (stated === 'anonymous') return undefined;
      // CommonJS: `module.exports = createApplication`, or `= require('./lib/express')`.
      // Said outright, so it beats the guess below at a neighbour assigned to
      // `exports.x = function …`, which is flagged exported.
      const commonJs = typeof stated === 'object' ? null : commonJsDefaultExport(filePath, context);
      if (commonJs?.source) {
        const next = resolveImportPath(commonJs.source, filePath, language, context);
        const forwarded = next ? findExportedSymbolWalk(next, want, language, context, visited, depth + 1, traversal, members) : undefined;
        if (forwarded) return forwarded;
      } else if (commonJs?.name) {
        const bound = moduleBindingsFirst(filePath, nodesInFileNamed(filePath, commonJs.name, context)
          .filter((n) => DEFAULT_BINDING_KINDS.has(n.kind))
          .sort((a, b) => a.startLine - b.startLine || a.startColumn - b.startColumn))[0];
        if (bound) return bound;
      }
      // Svelte/Vue single-file components ARE the module's default export,
      // but are extracted as kind 'component' (not function/class), so the
      // fallback prefers the component node. Without it, an `export { default
      // as X } from './X.svelte'` barrel never resolves and the component shows
      // a false 0 callers (#629).
      const direct = esmDefaultExport(filePath, exportIndex, context);
      if (direct) return direct;
    } else if (want.isNamespace && want.memberName) {
      const direct = exportedByName(filePath, exportIndex, want.memberName, context);
      if (direct) return direct;
      // `module.exports = require('./lib/m')` forwards the whole module.
      const source = commonJsDefaultExport(filePath, context)?.source;
      const next = source ? resolveImportPath(source, filePath, language, context) : null;
      const forwarded = next ? findExportedSymbolWalk(next, want, language, context, visited, depth + 1, traversal, members) : undefined;
      if (forwarded) return forwarded;
    } else {
      for (const name of exportedNames) {
        if (language === 'haskell') {
          const candidates = (exportedNodesByName(exportIndex, filePath, context).get(name) ?? [])
            .filter((node) => {
              const parents = want.haskellParentAlternatives ?? (want.haskellParent ? [want.haskellParent] : []);
              return !parents.length || parents.some((parent) => haskellNodeOwnedBy(node, parent)
                && (!haskellNodeExportParents(node).some((owner) => owner.qualifier !== null)
                  || haskellExportParentMatches(filePath, parent, node, context, depth, traversal)));
            })
            .filter((node) => want.haskellNamespace === 'value'
              ? haskellValueNode(node)
              : want.haskellNamespace === 'type'
                ? haskellTypeNode(node)
                : true)
            .filter((node) => !want.haskellAllows || want.haskellAllows(node));
          for (const candidate of candidates) addHaskellCandidate(candidate);
          if (haskellAmbiguous) return HASKELL_EXPORT_AMBIGUOUS;
          if (haskellCandidate && haskellCandidate.id === haskellSingleton) return haskellCandidate;
        } else {
          const direct = exportedByName(filePath, exportIndex, name, context);
          if (direct) return direct;
        }
      }
      // `require('./x').default` and `const { default: X } = require('./x')` read
      // the `default` property of module.exports. A CommonJS module sets it by
      // name (`exports.default = fn`, the dual `module.exports.default = X`),
      // found just above. A module written as an ES module sets it to its
      // default export, `export default class Foo`, which is no named export —
      // the answer when the module has no such property. Only in the module
      // asked for: `export * from` never forwards a default.
      if (
        depth === 0 &&
        want.exportedName === 'default' &&
        ESM_IMPORT_LANGUAGES.has(language) &&
        hasEsmDefaultExport(filePath, exportIndex, context)
      ) {
        const esmDefault = esmDefaultExport(filePath, exportIndex, context);
        if (esmDefault) return esmDefault;
      }
    }

    // 2. Re-export hit: the file forwards the symbol to another module.
    const reExports = context.getReExports?.(filePath, language) ?? [];
    if (reExports.length === 0) {
      return language === 'haskell' ? uniqueHaskellCandidate() : members === 'no' ? undefined : exportedMember(exportIndex, want);
    }
    const reExportIndex = getReExportRouteIndex(reExports);

    // Look for explicit `export { want } from './other'` (with optional rename).
    const targetName = want.isDefault ? 'default' : want.isNamespace && want.memberName ? want.memberName : want.exportedName;
    const namedRoutes = language === 'haskell'
      ? getHaskellNamedRoutes(reExportIndex, targetName)
      : reExportIndex.namedByExportedName.get(targetName) ?? [];
    for (const entry of namedRoutes) {
      const rex = 'route' in entry ? entry.route : entry;
      const parentAlternatives = 'route' in entry ? entry.parents : undefined;
      // Haskell PackageImports cannot forward into a same-named home module.
      // External package contents are not indexed, so fail closed here.
      if (language === 'haskell' && rex.packageQualifier !== undefined) continue;
      if (language === 'haskell'
        && want.haskellNamespace === 'value'
        && rex.haskellTypeOnly === true) continue;
      if (language === 'haskell'
        && want.haskellNamespace === 'type'
        && rex.haskellValueOnly === true) continue;
      const next = resolveImportPath(rex.source, filePath, language, context);
      if (!next) continue;
      // After rename: `export { foo as bar } from './x'` — to chase
      // `bar`, we look for `foo` in `./x`.
      const haskellAllows = rex.haskellVerifyExportParent
        ? (node: Node) => (!want.haskellAllows || want.haskellAllows(node))
          && (parentAlternatives ?? [rex.parentExport!]).some((parent) =>
            haskellExportParentMatches(filePath, parent, node, context, depth, traversal))
        : want.haskellAllows;
      const chained = findExportedSymbolWalk(
        next,
        {
          isDefault: rex.originalName === 'default',
          isNamespace: false,
          exportedName: rex.originalName,
          memberName: null,
          ...(parentAlternatives && parentAlternatives.length > 1
            ? { haskellParentAlternatives: parentAlternatives }
            : rex.parentExport ? { haskellParent: rex.parentExport } : {}),
          ...(want.haskellNamespace ? { haskellNamespace: want.haskellNamespace } : {}),
          ...(haskellAllows ? { haskellAllows } : {}),
        },
        language,
        context,
        visited,
        depth + 1,
        traversal,
        members,
      );
      if (traversal.exhausted) return undefined;
      if (chained === HASKELL_EXPORT_AMBIGUOUS) {
        return HASKELL_EXPORT_AMBIGUOUS;
      } else if (chained) {
        if (language === 'haskell') {
          addHaskellCandidate(chained);
          if (haskellAmbiguous) return HASKELL_EXPORT_AMBIGUOUS;
          if (chained.id === haskellSingleton) return chained;
        }
        else return chained;
      }
    }

    // `z.core.util.fn` through `export * as core from './core'`: the member continues in that module.
    if (want.isNamespace && want.memberName) {
      const dot = want.memberName.indexOf('.');
      const head = dot < 0 ? want.memberName : want.memberName.slice(0, dot);
      const rex = dot < 0 ? undefined : reExports.find((r) => r.kind === 'namespace' && r.exportedName === head);
      if (rex) {
        const next = resolveImportPath(rex.source, filePath, language, context);
        const rest = want.memberName.slice(dot + 1);
        return next
          ? findExportedSymbolWalk(next, { ...want, exportedName: rest.split('.')[0]!, memberName: rest }, language, context, visited, depth + 1, traversal, members)
          : undefined;
      }
    }

    if (haskellMode) {
      const wildcards = haskellWildcardLookup(exportIndex, reExportIndex.wildcards, want.exportedName, want.haskellNamespace);
      for (let at = 0; at < reExportIndex.wildcards.length; at++) {
        const hop = haskellWildcardHop(wildcards, at, filePath, context);
        if (!hop) continue;
        const rex = reExportIndex.wildcards[at]!;
        const { next, visibility } = hop;
        const restrictedParents = haskellRestrictedParents(visibility, want.exportedName, want.haskellNamespace);
        const clearsParent = rex.haskellClearParent === true
          && visibility.includedNames?.has(want.exportedName) === true;
        const parentAlternativeSet = want.haskellParentAlternatives && restrictedParents.length > 0
          ? new Set(want.haskellParentAlternatives)
          : undefined;
        let parentVariants = clearsParent
          ? [undefined, ...restrictedParents]
          : rex.haskellCollapsedParents
            ? [want.haskellParent]
          : restrictedParents.length > 0
            ? restrictedParents.filter((parent) => parentAlternativeSet
              ? parentAlternativeSet.has(parent)
              : !want.haskellParent || parent === want.haskellParent)
            : [want.haskellParent];
        // Unrestricted and collapsed wildcards retain the same owner OR. Explicit
        // selections intersect it above; a compact named route clears it exactly
        // as an ordinary named hop does. Scalar-only paths keep their old behavior.
        let inheritedParentAlternatives = !clearsParent
          && (rex.haskellCollapsedParents || restrictedParents.length === 0)
          ? want.haskellParentAlternatives
          : undefined;
        if (want.haskellParentAlternatives && !clearsParent && !rex.haskellCollapsedParents
          && restrictedParents.length > 0 && parentVariants.length > 1) {
          inheritedParentAlternatives = parentVariants as string[];
          parentVariants = [undefined];
        }
        const restrictsHaskellNode = visibility.restrictsNode === true || rex.haskellVerifyExportParent || rex.haskellRequireUnqualified;
        // An unrestricted wildcard is the identity predicate. Retain the inherited
        // restrictions without growing a closure chain at every facade hop.
        const haskellAllows = restrictsHaskellNode
          ? (node: Node): boolean => (
              (!want.haskellAllows || want.haskellAllows(node))
              && haskellReExportAllows(rex, want.exportedName, node)
              && haskellReExportIdentityAllows(filePath, rex, node, context, depth, traversal)
            )
          : want.haskellAllows;
        for (const parent of parentVariants) {
          const chained = findExportedSymbolWalk(
            next,
            {
              isDefault: want.isDefault,
              isNamespace: want.isNamespace,
              exportedName: want.exportedName,
              memberName: want.memberName,
              haskellParent: parent || (clearsParent || rex.haskellCollapsedParents ? undefined : want.haskellParent),
              ...(inheritedParentAlternatives ? { haskellParentAlternatives: inheritedParentAlternatives } : {}),
              haskellNamespace: want.haskellNamespace,
              haskellAllows,
              haskellNameVariants: exportedNames,
            },
            language,
            context,
            visited,
            depth + 1,
            traversal,
          );
          if (traversal.exhausted) return undefined;
          if (chained === HASKELL_EXPORT_AMBIGUOUS) {
            return HASKELL_EXPORT_AMBIGUOUS;
          }
          if (chained && (!restrictsHaskellNode || haskellReExportAllows(rex, want.exportedName, chained))) {
            addHaskellCandidate(chained);
            // Every candidate has passed the complete path predicate and parent
            // namespace checks; later routes cannot make two targets unique.
            if (haskellAmbiguous) return HASKELL_EXPORT_AMBIGUOUS;
            if (chained.id === haskellSingleton) return chained;
          }
        }
      }

      return uniqueHaskellCandidate();
    }
    // A wildcard source's own export precedes any source's object member,
    // regardless of import order (#3233). Only the second pass accepts members.
    const wildcards = reExportIndex.wildcards;
    const passes: MemberAnswers[] = members === 'after' && wildcards.length > 0 ? ['no', 'yes'] : [members];
    const before = passes.length > 1 ? new Set(visited) : visited;
    for (const [i, pass] of passes.entries()) {
      const seen = i > 0 ? new Set(before) : visited;
      for (const rex of wildcards) {
        const next = resolveImportPath(rex.source, filePath, language, context);
        if (!next) continue;
        // Python's `from m import *` binds only `m.__all__`, else m's public names.
        if (PYTHON_MODULE_FILE.test(next) && !want.isDefault && !pythonStarAllows(next, want.exportedName, context)) continue;
        const chained = findExportedSymbolWalk(next, want, language, context, seen, depth + 1, traversal, pass);
        if (chained) return chained;
      }
    }

    return members === 'no' ? undefined : exportedMember(exportIndex, want);
  } finally {
    if (haskellMode) visited.delete(filePath);
  }
}

/**
 * The last answer for a named import: a member of something in the file, as
 * `export const { f } = d` exports `d::f`, once nothing the file declares or
 * forwards is the name (#2945).
 */
function exportedMember(idx: FileExportIndex, want: { isDefault: boolean; isNamespace: boolean; exportedName: string; memberName: string | null }): Node | undefined {
  const name = want.isDefault ? null : want.isNamespace ? want.memberName : want.exportedName;
  return name ? idx.members.get(name) : undefined;
}

/** Cheap name-only rejection before a recursive Haskell wildcard walk. */
function haskellReExportCouldExposeName(
  reExport: HaskellVisibilityRoute,
  name: string,
  namespace: 'type' | 'value' | undefined,
  visibility = getHaskellVisibilityIndex(reExport),
): boolean {
  const namespaceMismatch = namespace === 'value'
    ? visibility.typeOnlyNames?.has(name) === true
    : namespace === 'type'
      ? visibility.valueOnlyNames?.has(name) === true
      : false;
  if (visibility.excludedNames?.has(name) && !namespaceMismatch) return false;
  if (!visibility.hasAllowList) return true;
  return (visibility.includedNames?.has(name) === true && !namespaceMismatch)
    // Parent-wide entries need the upstream node before they can be rejected.
    || visibility.includedParents.length > 0
    || (visibility.childParents.get(name)?.[namespace ?? 'any'].length ?? 0) > 0;
}

function haskellReExportAllows(
  reExport: ImportMapping | WildcardReExport,
  name: string,
  node: Node,
): boolean {
  const ownedBy = (parent: string): boolean => haskellNodeOwnedBy(node, parent);
  const typeOnlyValue = haskellValueNode(node)
    && reExport.haskellTypeOnlyNames?.includes(name) === true;
  const valueOnlyType = haskellTypeNode(node)
    && reExport.haskellValueOnlyNames?.includes(name) === true;
  if ('parentExport' in reExport
    && reExport.parentExport
    && !ownedBy(reExport.parentExport)) return false;
  if (reExport.excludedNames?.includes(name) && !typeOnlyValue && !valueOnlyType) return false;
  if (reExport.excludedParentExports?.some(ownedBy)) return false;
  if (reExport.excludedParentChildren?.some((item) =>
    item.child === name
    && ownedBy(item.parent)
    && haskellChildMatchesNode(item, node)
  )) return false;
  const hasAllowList = reExport.includedNames !== undefined
    || reExport.includedParentExports !== undefined
    || reExport.includedParentChildren !== undefined;
  if (!hasAllowList) return true;
  return (reExport.includedNames?.includes(name) === true && !typeOnlyValue && !valueOnlyType)
    || reExport.includedParentExports?.some(ownedBy) === true
    || reExport.includedParentChildren?.some((item) =>
      item.child === name
      && ownedBy(item.parent)
      && haskellChildMatchesNode(item, node)
    ) === true;
}

/** Node kinds that own static members reachable as `Container.member`. */
const STATIC_MEMBER_CONTAINERS = new Set<Node['kind']>([
  'class', 'struct', 'union', 'interface', 'enum', 'trait', 'protocol',
]);

/**
 * Resolve `Container.member` — a static method/property access on a NAMED class
 * import (`import { Foo } …; Foo.bar()`) — to the member node, given the
 * already-resolved container class.
 *
 * Members carry a `Container::member` qualifiedName, so we look up
 * `${container.qualifiedName}::${member}` within the container's own file (the
 * file filter disambiguates same-named classes in other modules). Returns
 * undefined when the container isn't a member-owning kind or the member isn't
 * found, so the caller falls back to the container itself (prior behavior) —
 * languages whose members aren't `::`-qualified, and genuine class references,
 * are unaffected. See #825.
 */
/**
 * Resolve a CALL through an imported value to the method on the value's own
 * type: `reproStore.notifyJoinGuildStatus()` where `reproStore` is
 * `export const reproStore = new ReproStore()` in the imported file (#1292).
 * The same-file form of this call already resolves via local-variable
 * receiver inference (#1108); this is the cross-file/import half. The type is
 * recovered from the VALUE'S OWN declaration lines in the exporting file
 * (initializer `= new T(...)` or a type annotation, per the shared #1108
 * pattern table), then the member is resolved AND VALIDATED on that type by
 * resolveMethodOnType — a failed inference or validation returns null so the
 * caller keeps its existing constant-edge behavior.
 */
function resolveImportedInstanceMember(
  value: Node,
  ref: UnresolvedRef,
  localName: string,
  context: ResolutionContext
): ResolvedRef | null {
  if (ref.referenceKind !== 'calls') return null;
  if (value.kind !== 'constant' && value.kind !== 'variable') return null;
  // The method called on the value itself: `app.jinja_env.filters.keys()`
  // calls `keys`, no method of the app's type — never `jinja_env`.
  const member = ref.referenceName.slice(localName.length + 1);
  if (!member || member.includes('.')) return null;

  const source = context.readFile(value.filePath);
  if (!source) return null;
  // Only the value's own declaration lines — never the whole file, so a
  // same-named identifier elsewhere can't donate a type.
  const lines = source.split('\n');
  const declSlice = lines.slice(Math.max(0, value.startLine - 1), value.endLine).join('\n');

  const receiver = value.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const pattern of localReceiverTypePatterns(value.language as Language, receiver)) {
    const m = declSlice.match(pattern);
    if (!m || !m[1]) continue;
    const typeName = normalizeInferredTypeName(m[1]);
    if (!typeName) continue;
    // Several classes may share the name. The value's file says which one:
    // the class it imports under that name, or else the one it declares.
    const declaring = ESM_IMPORT_LANGUAGES.has(value.language)
      ? tsImportedTypeFile(m[1], { ...ref, filePath: value.filePath, language: value.language }, context) ?? value.filePath
      : undefined;
    const resolved = resolveMethodOnType(typeName, member, ref, context, 0.85, 'instance-method', declaring);
    if (resolved) return resolved;
  }
  return null;
}

function resolveStaticMember(
  container: Node,
  ref: UnresolvedRef,
  localName: string,
  context: ResolutionContext
): Node | undefined {
  // A JS constructor function's static methods (`Model.insertMany = function
  // () {…}`, #2966) are reached the same way; what it nests is not.
  const constructorFn = container.kind === 'function' && JS_FAMILY_FILE.test(container.filePath);
  if (!STATIC_MEMBER_CONTAINERS.has(container.kind) && !constructorFn) return undefined;
  // First segment after the receiver: `Foo.bar.baz` → `bar`.
  const [member, ...rest] = ref.referenceName.slice(localName.length + 1).split('.');
  if (!member) return undefined;

  const candidates = context
    .getNodesByQualifiedName(`${container.qualifiedName}::${member}`)
    .filter((n) => n.filePath === container.filePath && (!constructorFn || (n.kind === 'method' && n.isStatic === true)));
  if (candidates.length === 0) return undefined;

  // A Python reference keeps its whole chain, and it reads the chain's last
  // link: `Foo.bar.fset()` is no call of `bar`, nor `Foo.Inner.objects.create()`
  // a new `Inner`, but `Foo.Inner.run()` is `Inner`'s `run`.
  if (ref.language === 'python' && rest.length > 0) {
    const next = candidates.find((n) => STATIC_MEMBER_CONTAINERS.has(n.kind));
    return next && resolveStaticMember(next, { ...ref, referenceName: `${member}.${rest.join('.')}` }, member, context);
  }

  // When the reference is a call, prefer a callable member if several nodes
  // share the qualifiedName (e.g. a static property and a method).
  if (ref.referenceKind === 'calls') {
    const callable = candidates.find((n) => n.kind === 'method' || n.kind === 'function');
    if (callable) return callable;
  }
  return candidates[0];
}

/**
 * Is `name`, as used in `ref`'s file, bound by an import whose module lives
 * OUTSIDE the repository?
 *
 * When it is, no in-repo node can be the referent: the symbol is defined in a
 * third-party crate/package, and any same-named local symbol the name-matcher
 * finds is a coincidence. Rust `use std::error::Error;` + `impl Error for
 * MapperError {}` bound to a local `MapperError::Error` variant, and once
 * non-type kinds were filtered out it simply moved to an unrelated local
 * `type Error` alias — restricting kinds alone RELOCATES the false edge
 * instead of removing it, so locality has to be checked too.
 *
 * Answers only when it can be CERTAIN, because a false "yes" deletes a real
 * edge. Three languages qualify, each with an oracle of its own:
 *
 *  - **Rust** — the `use` path is rooted at a standard-library crate
 *    (`std`/`core`/`alloc`/`proc_macro`), which by definition ships outside
 *    any repository. Deliberately NOT generalized to "the module path doesn't
 *    resolve to a file": a crate can re-export another workspace crate's
 *    modules (`pub use pupil_core::{ports, domain};`), so `crate::ports::X`
 *    has no `src/ports/` directory to walk yet is entirely in-repo — that
 *    generalization measured 13 real trait implementations deleted.
 *  - **ES modules** — `isExternalImport`, which already accounts for tsconfig
 *    path aliases and monorepo workspace packages, unless the specifier still
 *    names a project file through the importing app's `baseUrl` or catch-all
 *    `paths` (`import Base from 'components/Base'`).
 *  - **Python** — `resolveImportPath`, which searches for a module the way
 *    Python does (see {@link isPythonNameFromOutside}).
 *
 * Everything else returns false and resolves exactly as before. JVM imports
 * notably do NOT go through `resolveImportPath` (they have dedicated FQN
 * matchers), so there is no trustworthy oracle to consult here.
 *
 * `target` is what a strategy found, when the caller has it.
 */
export function isBoundToOutOfRepoImport(
  ref: UnresolvedRef,
  context: ResolutionContext,
  target?: Node | null
): boolean {
  const name = ref.referenceName;
  if (name.includes('::') || name.includes('.')) return false; // qualified refs resolve by path

  // (A 2015-edition crate-relative path can shadow a stdlib root with a local
  // module of the same name: a `use core::…` with a `mod core;` is the crate's.)
  if (ref.language === 'rust') return isRustNameFromStd(ref, context);
  if (ref.language === 'python') return isPythonNameFromOutside(name, ref.filePath, target, context);

  if (!ESM_IMPORT_LANGUAGES.has(ref.language)) return false;
  for (const imp of context.getImportMappings(ref.filePath, ref.language)) {
    if (imp.localName !== name) continue;
    // A package the repository declares itself (`declare module 'x'`) has
    // its declarations in the repository.
    return isExternalImport(imp.source, ref.language, context, { fromFile: ref.filePath }) &&
      resolveImportPath(imp.source, ref.filePath, ref.language, context) === null &&
      !ambientModuleDeclares(imp.source, imp.exportedName, imp.isDefault, ref, context);
  }
  return false;
}

/**
 * The tail a reference that failed to resolve is parked under when it goes
 * through an import binding the module's key finds and its own tail does not:
 *  - the binding's whole name — the import itself, a call, `new`, a JSX tag, a
 *    value. A default import (`import tagsController from
 *    './tag/tag.controller'`, a CommonJS `require`), a namespace import, or an
 *    aliased one (`import { Component as Wrapper }`, `{ default as X }`) names
 *    what the module declares under another name, so its own name, the
 *    default tail, is one the module never declares. A sync still looks it up
 *    by that name as well: a binding its module never resolves is linked by
 *    the name alone.
 *    A plain named import (`import { useInvocation } from './context'`) names
 *    what its module declares or passes on by that name. A file that declares
 *    it is found by the name, and the importers of a module that appears are
 *    re-opened through it (see module-importers), but an edit that makes a
 *    barrel pass the name on (`context/index.ts` gaining `export {
 *    useInvocation } from './context'`) declares nothing. So it waits under
 *    the key only when its module is a project file that has the key, the
 *    file whose edit that is, and gives no such name yet: not while the module
 *    is missing, nor for a workspace package's own name (`@vben/icons`), whose
 *    key is the package's folder, which its entry file (`src/index.ts`) never
 *    has, nor when the module already gives the name and the reference failed
 *    for another reason (a constant passed where a function is expected),
 *    which no edit of its exports changes.
 *  - a direct member of any binding, a named import's included
 *    (`NODE_PATH_EXCLUDELIST.includes(p)`, `store.get(k)`, `NS.make()`). It
 *    reaches the binding's declaration, or a member of it, through the module,
 *    and its default tail is the member's name (`includes`, `get`), which the
 *    module seldom declares and which too many other failed refs share for the
 *    retry to look it up. A sync still looks it up by that member's name, which
 *    is the member a namespace import's barrel forwards or the method a guess
 *    by name links, and by its receiver's, which a barrel's source declares.
 *    A chain (`URI.file(p).toString()`) or a longer path
 *    (`vscode.window.showErrorMessage`) keeps its member's name: what its last
 *    member hangs off is what another member returns or holds, seldom a type
 *    the module declares. Parked under the module as well, they tripled the
 *    refs an edit of a hot module retries on vscode, and none of them resolved.
 *  - a direct member call on a local the file declares with a type it
 *    imports (`const cache = new LRUCache(10)`, `cache: LRUCache<K, V>`, a
 *    typed parameter, then `cache.get(k)`), but not an array of it:
 *    resolution reads that declaration and calls the member of the class,
 *    which the type's binding imports, so the call waits for that module as a
 *    member of the binding itself does.
 * Resolution reaches each through the module, so a sync's retry has to find
 * it by the module: under the module's {@link moduleTail} ('module:tag'), the
 * key a sync looks up for every file it adds or changes, so the file that
 * appears or gains the export finds it.
 *
 * Only for a module of the project: a package's binding keeps its tail. A
 * bare specifier is the project's when the importing app's own config
 * (`baseUrl`, a catch-all `"*"`) maps it to a file the index holds and no
 * package the app declares goes by it. Undefined for every other reference.
 * A Python reference is {@link pythonImportBindingTail}'s, by its whole name
 * only. `readContext` is the one the attempt to resolve `ref` read it in.
 */
export function importBindingTail(ref: UnresolvedRef, context: ResolutionContext, readContext: ResolutionContext = context): string | undefined {
  if (ref.language === 'python') return pythonImportBindingTail(ref, context);
  if (!ESM_IMPORT_LANGUAGES.has(ref.language)) return undefined;
  // An import's dotted name is a path, not a member.
  const receiver = ref.referenceKind === 'imports' ? undefined : MEMBER_RECEIVER.exec(ref.referenceName)?.[1];
  const name = receiver ?? ref.referenceName;
  if (!receiver && !IDENTIFIER.test(name)) return undefined;
  const mappings = context.getImportMappings(ref.filePath, ref.language);
  let binding = importsBoundTo(mappings, name)[0];
  if (!binding && receiver && ref.referenceKind === 'calls') {
    // A receiver typed through another file's signature — a callback's
    // parameter, a call's result — waits for that file, whose edit may
    // give it a project type (jsReceiverTypeFile), read as the attempt read it.
    const typeFile = jsReceiverTypeFile(receiver, ref, readContext);
    if (typeFile) return moduleTail(typeFile) || undefined;
    binding = localTypeBinding(receiver, ref, context, mappings);
  }
  if (!binding) return undefined;
  if (isExternalImport(binding.source, ref.language, context, { fromFile: ref.filePath }) &&
      // A monorepo app's own tsconfig alias (`#/views/…`): isExternalImport reads the root's only.
      !context.getNearestAliases?.(ref.filePath)?.patterns.some((p) => p.prefix !== '' && binding.source.startsWith(p.prefix)) &&
      // A module the app's `baseUrl` or catch-all `paths` reads (`layout/MainLayout`).
      !namesOwnConfigModule(binding.source, ref.filePath, ref.language, context)) {
    return undefined;
  }
  // `..` names a folder through the importing file's own location.
  const modulePath = binding.source.startsWith('.')
    ? path.posix.join(path.posix.dirname(ref.filePath), binding.source)
    : binding.source;
  const tail = moduleTail(modulePath);
  if (!tail) return undefined;
  if (!receiver && !binding.isDefault && !binding.isNamespace && binding.exportedName === binding.localName) {
    const moduleFile = resolveImportPath(binding.source, ref.filePath, ref.language, context);
    if (!moduleFile || !(context.isIndexedFile?.(moduleFile) ?? true) || !moduleReferenceKeys(moduleFile).includes(tail)) return undefined;
    const want = { isDefault: false, isNamespace: false, exportedName: binding.exportedName, memberName: null };
    if (findExportedSymbol(moduleFile, want, ref.language, context, new Set())) return undefined;
  }
  return tail;
}

/**
 * {@link importBindingTail} for Python: `from .models import User as
 * UserModel` and `from . import helpers as h` bind a name their module has as
 * `User` and `helpers`, `import app.tools as tl` one it has as `tools`. The
 * module is the one the import names by its dotted path, counted from the
 * importing file's own package when it starts with dots (`.` is that package,
 * each further dot the one above): `.models` in `app/main.py` is `app/models`,
 * parked as 'module:models', and `.` is `app`, 'module:app'. The name may
 * import a submodule of it (`helpers` is `app/helpers.py`), whose keys hold
 * the package's name too (moduleReferenceKeys).
 *
 * An installed package's alias can't be told from a module the project doesn't
 * have yet (`from settings import Config as Cfg`), so it waits for its module
 * too, and a sync still finds it by its own name. An import of the standard
 * library keeps its tail.
 *
 * So does an unaliased `import x`, and an unaliased `from fastapi import
 * FastAPI` unless its module is in one of the project's own folders
 * ({@link isProjectPythonModule}). The name is the one the module has, but a
 * package often re-exports it from the module that declares it
 * (`fastapi/__init__.py`: `from .applications import FastAPI as FastAPI`), and
 * a package `__init__.py` that appears or gains the re-export declares no node
 * of that name. An outside package's names stay off the module keys: every
 * `from django.db.models import Q` would crowd 'module:models' past the retry
 * ceiling, and the project's own modules with it.
 */
function pythonImportBindingTail(ref: UnresolvedRef, context: ResolutionContext): string | undefined {
  if (!IDENTIFIER.test(ref.referenceName)) return undefined;
  const binding = importsBoundTo(context.getImportMappings(ref.filePath, 'python'), ref.referenceName)[0];
  if (!binding || isExternalImport(binding.source, 'python', context)) return undefined;
  const declared = binding.isNamespace ? binding.source.slice(binding.source.lastIndexOf('.') + 1) : binding.exportedName;
  if (declared === binding.localName && (binding.isNamespace || !isProjectPythonModule(binding.source, context))) return undefined;
  const modulePath = pythonModulePath(binding.source, ref.filePath);
  return modulePath ? moduleTail(modulePath) || undefined : undefined;
}

/**
 * Whether a Python import's module is in one of the project's own folders: a
 * relative one is, and an absolute one when a folder of the project ends in its
 * dotted path (`app/api` for `app.api`, the package) or in the package holding
 * it (`app` for `app.api`, a module file), at any depth, as `src/` layouts put
 * it. A folder, not a module: `fastapi/__init__.py` is what goes missing, while
 * `fastapi/` keeps its other files.
 */
function isProjectPythonModule(source: string, context: ResolutionContext): boolean {
  if (source.startsWith('.')) return true;
  const folders = projectFolderSuffixes(context);
  const modulePath = source.replace(/\./g, '/');
  const slash = modulePath.lastIndexOf('/');
  return folders.has(modulePath) || (slash > 0 && folders.has(modulePath.slice(0, slash)));
}

/**
 * Per-context memo: every trailing run of folder names the project's files sit
 * in (`a/b/c.py` gives 'a/b', 'b' and 'a'). The file set is that of the
 * resolution pass; dropped by clearImportResolverMemos.
 */
const PROJECT_FOLDER_SUFFIXES = new WeakMap<ResolutionContext, Set<string>>();

function projectFolderSuffixes(context: ResolutionContext): Set<string> {
  let suffixes = PROJECT_FOLDER_SUFFIXES.get(context);
  if (suffixes) return suffixes;
  const folders = new Set<string>();
  for (const file of context.getAllFiles()) {
    for (let i = file.lastIndexOf('/'); i > 0; i = file.lastIndexOf('/', i - 1)) {
      const folder = file.slice(0, i);
      if (folders.has(folder)) break;
      folders.add(folder);
    }
  }
  suffixes = new Set<string>();
  for (const folder of folders) {
    for (let i = -1; ; i = folder.indexOf('/', i + 1)) {
      suffixes.add(folder.slice(i + 1));
      if (folder.indexOf('/', i + 1) === -1) break;
    }
  }
  PROJECT_FOLDER_SUFFIXES.set(context, suffixes);
  return suffixes;
}

/**
 * A Python import's module as a project path: `app.models` → 'app/models';
 * from `app/sub/views.py`, `.models` → 'app/sub/models', `..` → 'app' and
 * `..forms` → 'app/forms'. Null when its dots climb above the project.
 */
export function pythonModulePath(source: string, fromFile: string): string | null {
  const name = source.replace(/^\.+/, '');
  const dots = source.length - name.length;
  if (dots === 0) return name.replace(/\./g, '/');
  const modulePath = path.posix.join(path.posix.dirname(fromFile), '../'.repeat(dots - 1), name.replace(/\./g, '/'));
  return modulePath === '..' || modulePath.startsWith('../') ? null : modulePath;
}

/**
 * The import binding of the type a call's receiver is declared with, read the
 * way resolution reads it for the call (inferLocalReceiverType, memoized per
 * file, scope and receiver, so a call the matcher just tried costs a lookup):
 * the binding the type is written through, `LRUCache` of `new LRUCache<K,
 * V>(…)` or `lib` of `new lib.LRUCache()`, of the element type of an array
 * (`results: URI[]`), or of the type whose property it is (`Emitter<E>['event']`).
 * Undefined for a type the file doesn't import, in a file that imports
 * nothing, and for a method arrays have called on an array (`results.push(…)`):
 * resolution links that to no project class, so no edit of the type's module
 * does. Such calls were most of what this parked on vscode, and retrying them
 * nearly doubled what an edit of `uri.ts` retried.
 */
function localTypeBinding(receiver: string, ref: UnresolvedRef, context: ResolutionContext, mappings: ImportMapping[]): ImportMapping | undefined {
  if (mappings.length === 0) return undefined;
  const decl: { raw?: string } = {};
  const type = inferLocalReceiverType(receiver, ref, context, decl);
  if (!type || !decl.raw) return undefined;
  if (arrayElementType(type) !== undefined && JS_ARRAY_METHODS.has(ref.referenceName.slice(receiver.length + 1))) return undefined;
  const head = decl.raw.split(/[.<[\s]/)[0];
  return mappings.find((m) => m.localName === head);
}

/**
 * The declaration a default import of `filePath` written in `language` binds
 * — `X` in `import X from './x'` or `{ default as X }` — followed through the
 * modules the file forwards its default from, or undefined when it has none.
 * The lookup resolveViaImport makes for that binding, memoized with it.
 */
export function moduleDefaultExport(filePath: string, language: Language, context: ResolutionContext): Node | undefined {
  return findExportedSymbol(filePath, { isDefault: true, isNamespace: false, exportedName: 'default', memberName: null }, language, context, new Set());
}

/** A `.js`/`.ts`-family file, the modules whose default an `export default` statement or the first exported declaration names. */
export function isJsFamilyFile(filePath: string): boolean {
  return JS_FAMILY_FILE.test(filePath);
}

/**
 * Whether the name of an `imports` reference into a module's own file node is
 * a binding the importing file holds on the module — `Y` of `import Y from
 * './x'`, `{ default as Y }` or `import * as Y` — rather than the path it
 * imports the module by.
 */
export function isModuleBindingName(name: string): boolean {
  return IDENTIFIER.test(name);
}

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
/** The receiver of a direct member reference: `store` of `store.get`, none of `store.get().then` or `a.b.c`. */
const MEMBER_RECEIVER = /^([A-Za-z_$][\w$]*)\.[A-Za-z_$][\w$]*$/;
