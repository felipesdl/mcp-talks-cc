import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatPushLatency, pct, pushLatency } from '../../src/learning/pushLatency.ts';
import type { QueryLogEntry } from '../../src/learning/types.ts';

let n = 0;
function push(
  latencyMs: number,
  phases?: QueryLogEntry['phases'],
  over: Partial<QueryLogEntry> = {},
): QueryLogEntry {
  n++;
  return {
    v: 1,
    ts: new Date(Date.UTC(2026, 0, 5, 12, n)).toISOString(),
    tool: 'push',
    sessionId: 's1',
    callerProject: '/work/acme/api-core',
    query: `como o Order::canShip valida estoque ${n}`,
    k: 3,
    scope: null,
    project: null,
    projectStrict: null,
    diversity: null,
    hybridUsed: null,
    nResults: 0,
    topScore: null,
    scores: [],
    latencyMs,
    hits: [],
    ...(phases ? { phases } : {}),
    ...over,
  };
}

test('pct: percentil por posição', () => {
  assert.equal(pct([], 90), 0);
  assert.equal(pct([10, 20, 30, 40], 50), 20);
  assert.equal(pct([10, 20, 30, 40], 90), 40);
});

test('pushLatency: separa estouro por carga do modelo de estouro da busca', () => {
  const entries = [
    push(150, { load: 0, embed: 110, recall: 30, rank: 8, expand: 2 }),
    push(200, { load: 0, embed: 120, recall: 70, rank: 8, expand: 2 }),
    // frio: sem a carga caberia
    push(3100, { load: 2900, embed: 130, recall: 60, rank: 8, expand: 2 }),
    // frio e ainda assim lento
    push(4000, { load: 2900, embed: 150, recall: 940, rank: 8, expand: 2 }),
    // quente e estourou no recall
    push(1200, { load: 0, embed: 120, recall: 1060, rank: 15, expand: 5 }),
  ];
  const r = pushLatency(entries, 850);
  assert.equal(r.n, 5);
  assert.equal(r.overBudget, 3);
  assert.equal(r.withPhases, 5);
  assert.deepEqual(r.over, { n: 3, cold: 2, fitsWithoutLoad: 1, dominant: { embed: 1, recall: 2, rank: 0, expand: 0 } });
  assert.deepEqual(r.warm, { n: 3, over: 1, p50: 200, p90: 1200 });
  assert.equal(r.phases!.embed.p50, 120);
});

test('pushLatency: log antigo, sem fases, ainda dá total e baldes de intervalo', () => {
  const at = (min: number): string => new Date(Date.UTC(2026, 0, 6, 9, min)).toISOString();
  const entries = [
    push(2500, undefined, { sessionId: 'a', ts: at(0) }),
    push(300, undefined, { sessionId: 'a', ts: at(5) }),
    push(2800, undefined, { sessionId: 'a', ts: at(40) }),
    // push por arquivo não busca e não conta
    push(5, undefined, { sessionId: 'a', ts: at(41), query: null }),
    // outra tool também não
    push(9000, undefined, { sessionId: 'a', ts: at(42), tool: 'search_memory' }),
  ];
  const r = pushLatency(entries, 850, 15);
  assert.equal(r.n, 3);
  assert.equal(r.phases, null);
  assert.deepEqual(
    r.byGap.map((b) => [b.label, b.n, b.over]),
    [['1º push da sessão', 1, 1], ['1 a 15 min', 1, 0], ['parado > 15 min', 1, 1]],
  );
  assert.match(formatPushLatency(r), /nenhum com fases gravadas/);
});

test('formatPushLatency: janela vazia', () => {
  assert.match(formatPushLatency(pushLatency([], 850)), /sem push na janela/);
});
