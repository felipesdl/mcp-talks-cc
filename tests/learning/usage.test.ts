import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { usageSection, usageStats } from '../../src/learning/usage.ts';
import type { QueryLogEntry } from '../../src/learning/types.ts';

const WINDOW = '2026-01-01T00:00:00.000Z';
const BOT_DIR = '/home/dev/.orca/bots/review-bot';

function entry(over: Partial<QueryLogEntry>): QueryLogEntry {
  return {
    v: 1,
    ts: '2026-01-10T12:00:00.000Z',
    tool: 'search_memory',
    sessionId: 's1',
    callerProject: '/home/dev/code/api-core',
    query: 'timeout do webhook de pagamento',
    k: 8,
    scope: null,
    project: null,
    projectStrict: null,
    diversity: null,
    hybridUsed: true,
    nResults: 1,
    topScore: 0.9,
    scores: [0.9],
    latencyMs: 100,
    hits: [],
    ...over,
  };
}

const hit = { id: 'c1', sessionId: 'old', source: 'conversation', project: null, vecScore: 0.92, bm25Score: null };

describe('usageStats', () => {
  const entries: QueryLogEntry[] = [
    entry({ sessionId: 's1' }),
    entry({ sessionId: 's2' }),
    entry({ sessionId: 's2', ts: '2026-01-10T12:05:00.000Z' }),
    // push entregue e expandido na sessão s3 (conta como sessão ativa)
    entry({ tool: 'push', sessionId: 's3', hits: [hit], delivered: true, ts: '2026-01-11T10:00:00.000Z' }),
    entry({ tool: 'expand_hits', sessionId: 's3', refChunkIds: ['c1'], ts: '2026-01-11T10:01:00.000Z' }),
    entry({ tool: 'push', sessionId: 's4', hits: [], delivered: false }),
    // automação: 2 buscas e 3 prompts avaliados, 2 com ponteiro
    entry({ sessionId: 'b1', callerProject: BOT_DIR }),
    entry({ sessionId: 'b2', callerProject: BOT_DIR }),
    entry({ tool: 'push', sessionId: 'b1', callerProject: BOT_DIR, hits: [hit], delivered: true }),
    entry({ tool: 'push', sessionId: 'b2', callerProject: BOT_DIR, hits: [hit], delivered: true }),
    entry({ tool: 'push', sessionId: 'b3', callerProject: BOT_DIR, hits: [] }),
    // fora da janela
    entry({ sessionId: 'old', ts: '2025-12-01T00:00:00.000Z' }),
  ];
  const isAutomation = (e: QueryLogEntry): boolean => (e.callerProject ?? '').startsWith('/home/dev/.orca/bots/');

  it('sem filtro, automação entra na conta (comportamento antigo)', () => {
    const u = usageStats(entries, WINDOW, 30, 10);
    assert.equal(u.searches, 5);
    assert.equal(u.pushes.evaluated, 5);
    assert.equal(u.automation, undefined);
  });

  it('com filtro, adoção e push medem só a pessoa', () => {
    const u = usageStats(entries, WINDOW, 30, 4, { isAutomation, automationSessions: 40 });
    assert.equal(u.searches, 3);
    assert.equal(u.sessionsWithSearch, 2);
    // s1, s2 (busca) + s3 (ponteiro expandido) de 4 sessões de pessoa
    assert.equal(u.adoption, 0.75);
    assert.deepEqual(u.pushes, { evaluated: 2, fired: 1, undelivered: 1, expanded: 1, expandRate: 1 });
    assert.deepEqual(u.automation, { sessions: 40, searches: 2, pushesEvaluated: 3, pushesFired: 2 });
  });

  it('relatório separa a linha de automação', () => {
    const text = usageSection(usageStats(entries, WINDOW, 30, 4, { isAutomation, automationSessions: 40 }));
    assert.match(text, /adoção: 75% das 4 sessões de pessoa em 30d/);
    assert.match(text, /automação, fora da conta: 40 sessões, 2 buscas, 2 ponteiros de 3 prompts/);
  });
});
