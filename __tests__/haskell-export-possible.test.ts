import { describe, expect, it } from 'vitest';
import type { ReExport } from '../src/resolution/types';
import { declaration, createExportGraph as fixture, named, wildcard } from './haskell-export-fixture';

describe('Haskell export proof isolation', () => {
  it('rechecks owners and ambiguity after queries for different owners', () => {
    const a = declaration('Shared', 'wanted', 'A', 'field');
    const b = declaration('Shared', 'wanted', 'B', 'field');
    const graph = fixture({
      WarmA: [named('Shared', 'wanted', 'wanted', 'A')],
      WarmB: [named('Shared', 'wanted', 'wanted', 'B')],
      Probe: [wildcard('Shared')], Shared: [],
    }, [a, b]);
    expect(graph.resolve('WarmA')).toBe(a.id);
    expect(graph.resolve('WarmB')).toBe(b.id);
    expect(graph.resolve('Probe')).toBeUndefined();
  });

  it('reproves a possible witness within each lookup while preserving path predicates', () => {
    const target = declaration('Origin', 'wanted', 'B', 'field');
    const local = declaration('Ambiguous');
    const hidden = () => wildcard('Shared', { excludedParentExports: ['B'] });
    const graph = fixture({
      Warm: [hidden(), hidden()], Probe: [hidden(), wildcard('Shared')],
      Ambiguous: [wildcard('Shared')], Shared: [wildcard('Origin')], Origin: [],
    }, [target, local]);
    // Both exact warming paths reject B. Only the unconstrained proof at
    // their convergence observes the possible witness in Origin.
    expect(graph.resolve('Warm')).toBeUndefined();
    expect(graph.visits('Shared')).toBe(3);
    const before = graph.visits('Shared');
    expect(graph.resolve('Probe')).toBe(target.id);
    // The prior lookup's proof is gone: Probe performs its own convergence
    // proof plus both exact paths. Reusing a rejected path would lose target;
    // reusing a global witness would suppress the fresh third metadata read.
    expect(graph.visits('Shared') - before).toBe(3);
    expect(graph.resolve('Ambiguous')).toBeUndefined();
  });

  it('keeps renamed witnesses separate from other exported names and targets', () => {
    const actual = declaration('Origin', 'actual');
    const other = declaration('Probe', 'other');
    const competingAlias = declaration('Ambiguous', 'alias');
    const graph = fixture({
      Warm: [wildcard('Shared')], Probe: [wildcard('Shared'), wildcard('Shared'), wildcard('Shared')],
      Ambiguous: [wildcard('Shared')], Shared: [named('Origin', 'alias', 'actual')], Origin: [],
    }, [actual, other, competingAlias]);
    expect(graph.resolve('Warm', 'alias')).toBe(actual.id);
    const before = graph.visits('Shared');
    expect(graph.resolve('Probe', 'other')).toBe(other.id);
    // First exact visit plus second-visit absence proof; the third route
    // must be pruned. A possible alias incorrectly reused for another name
    // would suppress that proof and require three exact Shared reads.
    expect(graph.visits('Shared') - before).toBe(2);
    expect(graph.resolve('Ambiguous', 'alias')).toBeUndefined();
  });

  it.each([
    { warmNamespace: 'value', probeNamespace: 'type', warmKind: 'enum_member', probeKind: 'type_alias' },
    { warmNamespace: 'type', probeNamespace: 'value', warmKind: 'type_alias', probeKind: 'enum_member' },
  ] as const)('does not let a $warmNamespace witness suppress $probeNamespace absence', ({ warmNamespace, probeNamespace, warmKind, probeKind }) => {
    const warm = declaration('Origin', 'T', '', warmKind);
    const local = declaration('Probe', 'T', '', probeKind);
    const graph = fixture({
      Warm: [wildcard('Shared')], Probe: [wildcard('Shared'), wildcard('Shared'), wildcard('Shared')],
      Shared: [wildcard('Origin')], Origin: [],
    }, [warm, local]);
    expect(graph.resolve('Warm', 'T', warmNamespace)).toBe(warm.id);
    const before = graph.visits('Shared');
    expect(graph.resolve('Probe', 'T', probeNamespace)).toBe(local.id);
    expect(graph.visits('Shared') - before).toBe(2);
  });

  it('isolates warmed witnesses between contexts with identical paths and route objects', () => {
    const routes = {
      Warm: [wildcard('Shared')], Probe: [wildcard('Shared'), wildcard('Shared'), wildcard('Shared')],
      Shared: [wildcard('Origin')], Origin: [],
    };
    const origin = declaration('Origin');
    const local = declaration('Probe');
    const present = fixture(routes, [origin]);
    const absent = fixture(routes, [local]);
    expect(present.resolve('Warm')).toBe(origin.id);
    expect(absent.resolve('Probe')).toBe(local.id);
    expect(absent.visits('Shared')).toBe(2);
  });

  it('clears stale file and exact-result indexes after a descendant declaration is removed', () => {
    const origin = declaration('Origin');
    const local = declaration('Probe');
    const routes: Record<string, ReExport[]> = {
      Warm: [wildcard('A0')], Probe: [wildcard('A0'), wildcard('A0')], Origin: [],
    };
    for (let level = 0; level < 12; level++) for (const side of ['A', 'B']) {
      routes[`${side}${level}`] = level === 11
        ? [wildcard('Origin')]
        : [wildcard(`A${level + 1}`), wildcard(`B${level + 1}`)];
    }
    const graph = fixture(routes, [origin, local]);
    expect(graph.resolve('Warm')).toBe(origin.id);
    graph.replaceNodes([local]);
    graph.clear();
    const before = graph.reads();
    // The earlier lookup found an authorized export. Clearing the ordinary
    // node/result indexes must let this lookup prove absence locally in the
    // diamond and retain its valid sibling within the exact visit cap.
    expect(graph.resolve('Probe')).toBe(local.id);
    expect(graph.reads() - before).toBeLessThan(1_000);
  });
});
