import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { summarize, weekOf } from '../../src/learning/workflow.ts';
import type { WeekRow } from '../../src/learning/workflow.ts';

function week(w: string, over: Partial<WeekRow>): WeekRow {
  return {
    week: w,
    prompts: 0,
    corrStrong: 0,
    corrWeak: 0,
    implSessions: 0,
    taskSessions: 0,
    rejections: 0,
    errors: 0,
    toolCalls: 0,
    compactions: 0,
    mergedTasks: 0,
    sessionsOfMergedTasks: 0,
    myFlowCalls: 0,
    recallTaskCalls: 0,
    adoptionSessions: 0,
    recurrences: 0,
    ...over,
  };
}

describe('workflow summarize', () => {
  it('weekOf devolve a segunda-feira', () => {
    assert.equal(weekOf('2026-01-08'), '2026-01-05');
    assert.equal(weekOf('2026-01-05'), '2026-01-05');
  });

  it('erro por 100 chamadas não infla quando a sessão cresce', () => {
    // mesma taxa de erro (1%), sessões 4x mais longas no segundo período
    const short = [week('2026-01-05', { implSessions: 10, toolCalls: 1000, errors: 10, rejections: 5 })];
    const long = [week('2026-01-05', { implSessions: 10, toolCalls: 4000, errors: 40, rejections: 20 })];
    const now = new Date('2026-01-20T00:00:00Z');
    const a = summarize(short, now);
    const b = summarize(long, now);
    assert.equal(a.errosPorSessaoImpl, 1);
    assert.equal(b.errosPorSessaoImpl, 4);
    assert.equal(a.errosPor100ToolCalls, 1);
    assert.equal(b.errosPor100ToolCalls, 1);
    assert.equal(b.recusasPor100ToolCalls, 0.5);
  });

  it('`now` no passado recalcula o resumo daquela data (marco zero)', () => {
    const weeks = [
      week('2026-01-05', { prompts: 100, corrStrong: 4 }),
      week('2026-02-02', { prompts: 100, corrStrong: 1 }),
    ];
    assert.equal(summarize(weeks, new Date('2026-01-14T00:00:00Z')).correcoesFortesPor100Prompts, 4);
    assert.equal(summarize(weeks, new Date('2026-02-11T00:00:00Z')).correcoesFortesPor100Prompts, 2.5);
  });

  it('sem chamada de tool, taxa fica nula em vez de dividir por zero', () => {
    assert.equal(summarize([week('2026-01-05', { errors: 3 })], new Date('2026-01-20T00:00:00Z')).errosPor100ToolCalls, null);
  });
});
