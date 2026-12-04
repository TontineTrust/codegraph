import { describe, expect, it } from 'vitest';
import type { Node } from '../src/types';
import type { ReExport } from '../src/resolution/types';
import { declaration as exportNode, createExportGraph as fixture, named, wildcard } from './haskell-export-fixture';

const declaration = (module: string, name = 'wanted', owner = 'B', kind: Node['kind'] = 'field') =>
  exportNode(module, name, owner, kind);
const hidden = (source: string): ReExport => wildcard(source, { excludedParentExports: ['B'] });
const selected = (source: string, parent = 'B'): ReExport => wildcard(source, { includedParentExports: [parent] });

describe('Haskell singleton export upper bounds', () => {
  it('requires an authorized exact witness at convergence and on later independent lookups', () => {
    const target = declaration('Origin');
    const graph = fixture({
      Warm: [hidden('Shared'), hidden('Shared')],
      Probe: [hidden('Shared'), selected('Shared')], HiddenAgain: [hidden('Shared')],
      Shared: [wildcard('Origin')], Origin: [],
    }, [target]);
    // Warming converges but both exact paths reject B. A complete superset
    // may contain only target; that alone must never supply an exact result.
    expect(graph.resolve('Warm')).toBeUndefined();
    expect(graph.resolve('Probe')).toBe(target.id);
    expect(graph.resolve('HiddenAgain')).toBeUndefined();
  });

  it('includes a lookup-local singleton child ID before skipping it in a parent proof', () => {
    const child = declaration('Origin'), first = declaration('Rival');
    const graph = fixture({
      Probe: [hidden('Child'), hidden('Child'), hidden('Parent'), hidden('Parent'), wildcard('Parent')],
      Parent: [wildcard('Rival'), wildcard('Child')], Child: [wildcard('Origin')],
      Origin: [], Rival: [],
    }, [child, first]);
    // First converge on Child, then Parent, within the SAME lookup. Their
    // exact paths reject B, but Child's local upper bound contributes its ID
    // to Parent's later proof; there is no cross-lookup proof cache.
    // Ignoring Child's cached ID would incorrectly certify Parent as {first}.
    // Its first exact hop accepts first, so premature singleton return would
    // then conceal the later, distinct child candidate.
    expect(graph.resolve('Probe')).toBeUndefined();
  });

  it('retains a late second candidate instead of publishing the first observed ID', () => {
    const first = declaration('Origin'), late = declaration('Rival');
    const empty = Array.from({ length: 192 }, (_, i) => `Empty${i}`);
    const routes: Record<string, ReExport[]> = {
      Warm: [hidden('Shared'), hidden('Shared')], Probe: [wildcard('Shared')],
      Shared: [wildcard('Origin'), ...empty.map(name => wildcard(name)), wildcard('Rival')], Origin: [], Rival: [],
    };
    for (const name of empty) routes[name] = [];
    const graph = fixture(routes, [first, late]);
    expect(graph.resolve('Warm')).toBeUndefined();
    expect(graph.resolve('Probe')).toBeUndefined();
  });

  it.each([false, true])('examines every cycle exit before caching a bound (competitor=%s)', competitor => {
    const target = declaration('Origin'), rival = declaration('Rival');
    const graph = fixture({
      Warm: [hidden('Shared'), hidden('Shared')], Probe: [wildcard('Cycle')],
      Shared: [wildcard('Cycle'), wildcard('Origin')],
      Cycle: [wildcard('Shared'), wildcard('Rival')], Origin: [], Rival: [],
    }, competitor ? [target, rival] : [target]);
    expect(graph.resolve('Warm')).toBeUndefined();
    expect(graph.resolve('Probe')).toBe(competitor ? undefined : target.id);
  });

  it.each([
    { label: 'named reset', bridge: named('Origin'), denies: false },
    { label: 'named reset with inherited hiding', bridge: named('Origin'), denies: true },
    { label: 'compact reset', bridge: wildcard('Origin', { includedNames: ['wanted'], haskellClearParent: true }), denies: false },
    { label: 'compact reset with inherited hiding', bridge: wildcard('Origin', { includedNames: ['wanted'], haskellClearParent: true }), denies: true },
  ])('reapplies exact constraints through a warmed $label', ({ bridge, denies }) => {
    const target = declaration('Origin');
    const graph = fixture({
      Warm: [hidden('Shared'), hidden('Shared')],
      Probe: [denies ? hidden('Reset') : wildcard('Reset')],
      Reset: [named('Shared', 'wanted', 'wanted', 'A')], Shared: [bridge], Origin: [],
    }, [target]);
    expect(graph.resolve('Warm')).toBeUndefined();
    // The bridge resets the scalar A owner, but never an inherited denial.
    expect(graph.resolve('Probe')).toBe(denies ? undefined : target.id);
  });

  it.each([
    { warmNamespace: 'value', otherNamespace: 'type', warmKind: 'enum_member', otherKind: 'type_alias' },
    { warmNamespace: 'type', otherNamespace: 'value', warmKind: 'type_alias', otherKind: 'enum_member' },
  ] as const)('preserves rename and $otherNamespace ambiguity after a $warmNamespace singleton', ({ warmNamespace, otherNamespace, warmKind, otherKind }) => {
    const unique = declaration('Origin', 'Actual', 'B', warmKind);
    const first = declaration('Origin', 'Actual', 'B', otherKind);
    const second = declaration('Rival', 'Different', 'B', otherKind);
    const graph = fixture({
      Warm: [hidden('Shared'), hidden('Shared')], Probe: [wildcard('Shared')],
      Shared: [named('Origin', 'T', 'Actual'), named('Rival', 'T', 'Different')], Origin: [], Rival: [],
    }, [unique, first, second]);
    expect(graph.resolve('Warm', 'T', warmNamespace)).toBeUndefined();
    expect(graph.resolve('Probe', 'T', warmNamespace)).toBe(unique.id);
    expect(graph.resolve('Probe', 'T', otherNamespace)).toBeUndefined();
    expect(graph.resolve('Probe', 'Actual', warmNamespace)).toBeUndefined();
  });

  it.each(['declaration', 'route'])('invalidates an exact result after only a descendant %s changes', change => {
    const original = declaration('Origin'), added = declaration(change === 'route' ? 'NewOrigin' : 'Rival');
    const routes: Record<string, ReExport[]> = {
      Warm: [hidden('Shared'), hidden('Shared')], Probe: [wildcard('Shared')],
      Shared: [wildcard('Origin'), wildcard('Rival')], Origin: [], Rival: [], NewOrigin: [],
    };
    const graph = fixture(routes, change === 'route' ? [original, added] : [original]);
    expect(graph.resolve('Warm')).toBeUndefined();
    expect(graph.resolve('Probe')).toBe(original.id);
    if (change === 'route') routes.Rival = [wildcard('NewOrigin')];
    else graph.replaceNodes([original, added]);
    graph.clear();
    // Every ancestor route array is unchanged. A stale exact result or file
    // index would conceal the new competitor in this independent lookup.
    expect(graph.resolve('Probe')).toBeUndefined();
  });

  it('does not publish a singleton when closure crosses the depth-64 boundary', () => {
    const first = declaration('Origin'), late = declaration('M64');
    const routes: Record<string, ReExport[]> = {
      Probe: [selected('Shared', 'A'), selected('Shared')],
      Shared: [selected('Origin'), selected('M1')], Origin: [],
    };
    for (let depth = 1; depth <= 64; depth++) routes[`M${depth}`] = depth === 64 ? [] : [wildcard(`M${depth + 1}`)];
    const graph = fixture(routes, [first, late]);
    // First Shared:A has no recursive parent intersection. Shared:B then
    // converges: it can see Origin, but M64 requires exact depth 65. An
    // incomplete upper-bound proof cannot authorize an early Origin return.
    expect(graph.resolve('Probe')).toBeUndefined();
  });

  it('does not publish a singleton after seeing one ID and exhausting auxiliary work', () => {
    const first = declaration('Origin'), late = declaration('Rival');
    const graph = fixture({
      Probe: [selected('Shared', 'A'), selected('Shared')],
      Shared: [selected('Origin'), selected('Wide')],
      Wide: [
        ...Array.from({ length: 8_192 }, () => wildcard('Filtered', {
          includedNames: ['wanted'], haskellTypeOnlyNames: ['wanted'],
        })),
        ...Array.from({ length: 8_193 }, () => wildcard('Empty')), wildcard('Rival'),
      ],
      Origin: [], Rival: [], Empty: [], Filtered: [],
    }, [first, late]);
    // BFS sees Origin before Wide. All type-only routes cost auxiliary work
    // before filtering, so its 16384 allowance expires before closure. Those
    // routes add no exact visits: the independent walk still reaches Rival
    // after 8193 Empty visits and discovers a real competing candidate.
    expect(graph.resolve('Probe')).toBeUndefined();
    expect(graph.visits('Filtered')).toBe(0);
    expect(graph.visits('Rival')).toBe(1);
  });

  describe('path-local rejection of a complete singleton', () => {
    it('refuses a complete bound across a named default transition', () => {
      const ordinary = declaration('Shared');
      const defaultTarget = declaration('DefaultOrigin', 'implementation', 'B', 'function');
      const graph = fixture({
        Warm: [hidden('Shared'), hidden('Shared')], Probe: [wildcard('Shared')],
        Shared: [named('DefaultOrigin', 'wanted', 'default')], DefaultOrigin: [],
      }, [ordinary, defaultTarget], { nodeLookup: 'exact' });
      // The generic default branch does not apply the ordinary inherited
      // callback. The proof must refuse that transition, even after seeing
      // Shared's direct candidate. Otherwise a cached {ordinary} could both
      // prune hidden paths and conceal the later default-export competitor.
      expect(graph.resolve('Warm')).toBeUndefined();
      expect(graph.resolve('Probe')).toBeUndefined();
    });

    it('reuses path-local rejection within a lookup without contaminating a later allowed root', () => {
      const target = declaration('Origin');
      const graph = fixture({
        Warm: [hidden('Shared'), hidden('Shared')], Blocked: [hidden('Shared'), hidden('Shared'), hidden('Shared')],
        Allowed: [selected('Shared')], Shared: [wildcard('Origin')], Origin: [],
      }, [target], { nodeLookup: 'exact' });
      expect(graph.resolve('Warm')).toBeUndefined();
      const before = graph.visits('Shared');
      expect(graph.resolve('Blocked')).toBeUndefined();
      // A new lookup performs one exact visit plus its own complete proof.
      // Its second and third hidden paths share the local rejection bound.
      expect(graph.visits('Shared') - before).toBe(2);
      // Rejecting those paths must not publish an absence to later roots.
      expect(graph.resolve('Allowed')).toBe(target.id);
    });

    it('preserves an authorized local sibling when the only imported candidate is hidden', () => {
      const hiddenTarget = declaration('Origin'), local = declaration('Probe', 'wanted', 'A');
      const graph = fixture({
        Warm: [hidden('Shared'), hidden('Shared')], Probe: [hidden('Shared'), hidden('Shared'), hidden('Shared')],
        Allowed: [wildcard('Shared')], Shared: [wildcard('Origin')], Origin: [],
      }, [hiddenTarget, local], { nodeLookup: 'exact' });
      expect(graph.resolve('Warm')).toBeUndefined();
      const before = graph.visits('Shared');
      expect(graph.resolve('Probe')).toBe(local.id);
      expect(graph.visits('Shared') - before).toBe(2);
      expect(graph.resolve('Allowed')).toBe(hiddenTarget.id);
    });

    it.each([
      { label: 'named', bridge: named('Origin') },
      { label: 'compact', bridge: wildcard('Origin', { includedNames: ['wanted'], haskellClearParent: true }) },
    ])('preserves inherited hiding and permits alternative-owner resets through $label hops', ({ bridge }) => {
      const target = declaration('Origin');
      const graph = fixture({
        Warm: [hidden('Shared'), hidden('Shared')],
        Blocked: [hidden('Shared'), hidden('Shared'), hidden('Reset')], Allowed: [wildcard('Reset')],
        // Equivalent named routes produce the owner OR {A,C}. It excludes
        // B here, but Shared's next hop resets it and permits the B member.
        Reset: [named('Shared', 'wanted', 'wanted', 'A'), named('Shared', 'wanted', 'wanted', 'C')],
        Shared: [bridge], Origin: [],
      }, [target], { nodeLookup: 'exact' });
      expect(graph.resolve('Warm')).toBeUndefined();
      const before = graph.visits('Shared');
      expect(graph.resolve('Blocked')).toBeUndefined();
      // The first two paths establish a local bound for Shared. The Reset
      // path must retain inherited hiding when it reuses that same bound.
      expect(graph.visits('Shared') - before).toBe(2);
      // Parent alternatives cannot be used by the rejection shortcut:
      // unlike the inherited callback, a named/compact hop can clear them.
      expect(graph.resolve('Allowed')).toBe(target.id);
    });

    it.each(['absent', 'missing', 'mismatched'] as const)('falls back to the exact walk when the ID getter is %s', mode => {
      const target = declaration('Origin');
      const graph = fixture({
        Warm: [hidden('Shared'), hidden('Shared')], Allowed: [hidden('Shared'), hidden('Shared'), selected('Shared')],
        Shared: [wildcard('Origin')], Origin: [],
      }, [target], mode === 'absent' ? {} : { nodeLookup: mode });
      expect(graph.resolve('Warm')).toBeUndefined();
      const before = graph.visits('Shared');
      const idReadsBefore = graph.nodeReads(target.id);
      // The mismatched getter supplies an A-owned node with the wrong ID.
      // Testing the B-only callback on it would wrongly reject the real B.
      expect(graph.resolve('Allowed')).toBe(target.id);
      expect(graph.visits('Shared') - before).toBeGreaterThanOrEqual(3);
      expect(graph.nodeReads(target.id) - idReadsBefore).toBe(mode === 'absent' ? 0 : 1);
    });

    it('reuses an ID lookup within one traversal and releases it before the next lookup', () => {
      const target = declaration('Origin');
      const graph = fixture({
        Warm: [hidden('Shared'), hidden('Shared')],
        Probe: [hidden('Shared'), hidden('Shared'), hidden('Shared')],
        Later: [hidden('Shared'), hidden('Shared'), hidden('Shared')],
        Shared: [wildcard('Origin')], Origin: [],
      }, [target], { nodeLookup: 'exact' });
      expect(graph.resolve('Warm')).toBeUndefined();
      const before = graph.nodeReads(target.id);
      expect(graph.resolve('Probe')).toBeUndefined();
      expect(graph.nodeReads(target.id) - before).toBe(1);
      expect(graph.resolve('Later')).toBeUndefined();
      expect(graph.nodeReads(target.id) - before).toBe(2);
    });
  });
});
