import type { Node } from '../src/types';
import type { ImportMapping, ReExport, ResolutionContext } from '../src/resolution/types';
import { clearImportResolverMemos, extractImportMappings, resolveViaImport } from '../src/resolution/import-resolver';

export const declaration = (module: string, name = 'wanted', owner = '', kind: Node['kind'] = 'function'): Node => ({
  id: `${module}:${owner}:${name}:${kind}`, name,
  qualifiedName: [module, owner, name].filter(Boolean).join('::'),
  filePath: `${module}.hs`, kind, language: 'haskell', isExported: true,
  startLine: 2, endLine: 2, startColumn: 0, endColumn: 1, updatedAt: 0,
});
export const wildcard = (source: string, extra: Partial<Extract<ReExport, { kind: 'wildcard' }>> = {}): ReExport =>
  ({ kind: 'wildcard', source, ...extra });
export const named = (source: string, exportedName = 'wanted', originalName = exportedName, parentExport?: string): ReExport =>
  ({ kind: 'named', source, exportedName, originalName, ...(parentExport ? { parentExport } : {}) });

interface FixtureOptions {
  consumerForModule?: Record<string, string>;
  nodeLookup?: 'exact' | 'missing' | 'mismatched';
}

export function createExportGraph(routes: Record<string, ReExport[]>, initial: Node[], options: FixtureOptions = {}) {
  const modules = new Set([...Object.keys(routes), ...initial.map(node => node.filePath.slice(0, -3))]);
  for (const exports of Object.values(routes)) {
    for (const route of exports) modules.add(route.source);
  }
  const sources = new Map([...modules].map(name => [`${name}.hs`, `module ${name} where`]));
  const consumers = options.consumerForModule ?? Object.fromEntries([...modules].map(name => [name, `Consumer${name}`]));
  const mappings = new Map<string, ImportMapping[]>();
  for (const [module, consumer] of Object.entries(consumers)) {
    const file = `${consumer}.hs`;
    const source = `module ${consumer} where\nimport ${module}`;
    sources.set(file, source);
    mappings.set(file, extractImportMappings(file, source, 'haskell'));
  }
  const moduleNodes = [...sources.keys()].map(file => {
    const name = file.slice(0, -3);
    return { ...declaration(name, name, '', 'namespace'), id: `${name}:module`, qualifiedName: name };
  });
  let allNodes: Node[];
  const byFile = new Map<string, Node[]>();
  const byName = new Map<string, Node[]>();
  const byId = new Map<string, Node>();
  function replaceNodes(nodes: Node[]) {
    allNodes = [...nodes, ...moduleNodes];
    byFile.clear();
    byName.clear();
    byId.clear();
    for (const node of allNodes) {
      if (!byFile.has(node.filePath)) byFile.set(node.filePath, []);
      if (!byName.has(node.name)) byName.set(node.name, []);
      byFile.get(node.filePath)!.push(node);
      byName.get(node.name)!.push(node);
      byId.set(node.id, node);
    }
  }
  replaceNodes(initial);

  const visits = new Map<string, number>();
  const nodeReads = new Map<string, number>();
  let reads = 0;
  const context: ResolutionContext = {
    getNodesInFile: file => byFile.get(file) ?? [],
    getNodesByName: name => byName.get(name) ?? [],
    getNodesByQualifiedName: name => allNodes.filter(node => node.qualifiedName === name),
    getNodesByKind: kind => allNodes.filter(node => node.kind === kind),
    getNodesByLowerName: name => allNodes.filter(node => node.name.toLowerCase() === name),
    fileExists: file => sources.has(file),
    readFile: file => sources.get(file) ?? null,
    getProjectRoot: () => '/haskell-export-fixture',
    getAllFiles: () => [...sources.keys()],
    getImportMappings: file => mappings.get(file) ?? [],
    getReExports: file => {
      if (++reads > 25_000) throw new Error('Fixture exceeded bounded resolver work');
      visits.set(file, (visits.get(file) ?? 0) + 1);
      return routes[file.slice(0, -3)] ?? [];
    },
  };
  if (options.nodeLookup) {
    context.getNodeById = id => {
      nodeReads.set(id, (nodeReads.get(id) ?? 0) + 1);
      const node = byId.get(id);
      if (!node || options.nodeLookup === 'missing') return null;
      return options.nodeLookup === 'mismatched'
        ? { ...node, id: `wrong:${id}`, qualifiedName: 'Other::A::wanted' }
        : node;
    };
  }
  return {
    resolve(module: string, name = 'wanted', namespace: 'type' | 'value' = 'value') {
      return resolveViaImport({
        fromNodeId: 'caller', referenceName: name, referenceKind: namespace === 'value' ? 'calls' : 'type_of',
        filePath: `${consumers[module]}.hs`, language: 'haskell', line: 2, column: 0,
      }, context)?.targetNodeId;
    },
    replaceNodes,
    clear: () => clearImportResolverMemos(context),
    visits: (module: string) => visits.get(`${module}.hs`) ?? 0,
    nodeReads: (id: string) => nodeReads.get(id) ?? 0,
    reads: () => reads,
  };
}
