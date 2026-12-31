import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatDecisionHits, type DecisionHit } from '../../src/mcp/tools/findDecisions.ts';

const hit = (over: Partial<DecisionHit>): DecisionHit => ({
  id: 'abcdef0123456789', kind: 'rule', text: 'Order::canShip valida estoque antes do envio', project: '/work/acme/api-core',
  tasks: ['EDC-1002'], timestamp: '2026-01-10T12:00:00Z', confidence: null, source: 'decision', ...over,
});

test('por task: 1 linha por hit, com a task e por onde veio', () => {
  const out = formatDecisionHits([hit({ relation: 'task', via: 'EDC-1002' }), hit({ relation: 'irmã', via: 'EDC-1003', tasks: ['EDC-1003'] })]);
  const lines = out.split('\n');
  assert.equal(lines.length, 2);
  assert.match(lines[0]!, /^\[1\] conf=n\/a id=abcdef012345 rule api-core 2026-01-10 EDC-1002 \| Order::canShip/);
  assert.match(lines[1]!, / EDC-1003 via irmã EDC-1003 \| /);
});

test('por épico: agrupa por filha, key só no cabeçalho, numeração contínua', () => {
  const out = formatDecisionHits([
    hit({ relation: 'task', via: 'EDC-1001', tasks: ['EDC-1001'] }),
    hit({ relation: 'filha', via: 'EDC-1002' }),
    hit({ relation: 'filha', via: 'EDC-1002' }),
    hit({ relation: 'filha', via: 'EDC-1003', tasks: ['EDC-1003'], project: '/work/acme/web-panel' }),
  ]);
  const lines = out.split('\n');
  assert.deepEqual(lines.filter((l) => !l.startsWith(' ')), ['épico:', 'EDC-1002:', 'EDC-1003:']);
  assert.match(lines[4]!, /^ {2}\[3\] conf=n\/a id=abcdef012345 rule api-core 2026-01-10 \| Order::canShip/);
  assert.match(lines[6]!, /^ {2}\[4\] .* web-panel /);
});
