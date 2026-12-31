import { test } from 'node:test';
import assert from 'node:assert/strict';
import { selectGradable } from '../../src/learning/grading/select.ts';
import type { Grade, QueryLogEntry } from '../../src/learning/types.ts';

const at = (day: number): string => new Date(Date.UTC(2026, 0, day, 12)).toISOString();

function entry(day: number, tool: QueryLogEntry['tool'] = 'search_memory'): QueryLogEntry {
  return {
    v: 1, ts: at(day), tool, sessionId: 's1', query: 'como o Order::canShip valida estoque', k: 8,
    scope: null, project: null, projectStrict: null, diversity: null, hybridUsed: null,
    nResults: 0, topScore: null, scores: [], latencyMs: 100, hits: [],
  };
}

/** Só o que o seletor lê: queryTs e se a grade tem echo calibrado. */
const grade = (day: number, echo: number | null): Grade =>
  ({ queryTs: at(day), signals: { echoCalibrated: echo } }) as unknown as Grade;

const entries = [entry(1), entry(5), entry(10), entry(15), entry(20), entry(12, 'push'), entry(28)];
// checkpoint no dia 15; a do dia 10 ficou sem echo, a do dia 5 nem grade tem
const priorGrades = [grade(1, null), grade(10, null), grade(15, 0.7)];
const base = { entries, priorGrades, storedTs: at(15), settledTs: at(25), max: 200 };
const days = (xs: QueryLogEntry[]): number[] => xs.map((e) => new Date(e.ts).getUTCDate());

test('new: só depois do checkpoint, fora da janela de espera', () => {
  // dia 28 ainda não assentou; push não é gradado
  assert.deepEqual(days(selectGradable({ ...base, mode: { kind: 'new' } })), [20]);
});

test('from: tudo depois do instante, gradado ou não', () => {
  assert.deepEqual(days(selectGradable({ ...base, mode: { kind: 'from', ts: '' } })), [1, 5, 10, 15, 20]);
  assert.deepEqual(days(selectGradable({ ...base, mode: { kind: 'from', ts: at(10) } })), [15, 20]);
});

test('stale: o novo mais o que está na janela sem echo', () => {
  // dia 1 está sem echo mas fora da janela; dia 15 já tem echo e não é refeito
  assert.deepEqual(days(selectGradable({ ...base, mode: { kind: 'stale', sinceTs: at(3) } })), [5, 10, 20]);
});

test('stale com tudo calibrado é igual a new', () => {
  const ok = [grade(1, 0.2), grade(5, 0.4), grade(10, 0.5), grade(15, 0.7)];
  assert.deepEqual(days(selectGradable({ ...base, priorGrades: ok, mode: { kind: 'stale', sinceTs: at(1) } })), [20]);
});

test('respeita o teto por rodada, do mais antigo pro mais novo', () => {
  assert.deepEqual(days(selectGradable({ ...base, max: 2, mode: { kind: 'from', ts: '' } })), [1, 5]);
});
