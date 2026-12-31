import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatEpicView, type EpicChild, type EpicView } from '../../src/epics/epicView.ts';
import { pickEpicDecisions } from '../../src/epics/family.ts';

const child = (key: string, over: Partial<EpicChild> = {}): EpicChild => ({
  key, repos: ['api-core'], sessions: 2, lastSeenAt: '2026-01-10T12:00:00Z', prs: [], decisions: 0, folder: false, ...over,
});

const view = (children: EpicChild[], over: Partial<EpicView> = {}): EpicView => ({
  key: 'EDC-1001', title: 'Checkout V2', bucket: false, relates: [], children, sessions: 5, ownDecisions: 1, childDecisions: 7, ...over,
});

test('formatEpicView: cabeçalho soma tasks, sessões, decisões e PRs por estado', () => {
  const out = formatEpicView(
    view([
      child('EDC-1002', { prs: [{ key: 'api-core#12', state: 'MERGED', title: '[EDC-1002] - Regra de entrega no pedido' }], decisions: 4 }),
      child('EDC-1003', { repos: ['web-panel'], prs: [{ key: 'web-panel#7', state: 'OPEN', title: null }] }),
    ]),
  );
  const head = out.split('\n')[0]!;
  assert.equal(head, 'épico EDC-1001 Checkout V2: 2 tasks (2 com sessão), 5 sessões, 8 decisões, 2 PRs (1 mergeados, 1 abertos)');
  assert.match(out, /decisões: 1 no épico, 7 nas filhas \(find_decisions\(\{ taskId: 'EDC-1001' \}\) lista por task\)/);
});

test('formatEpicView: agrupa por repo, mais recente primeiro, com PR, decisões, pasta e título do PR sem as keys', () => {
  const out = formatEpicView(
    view([
      child('EDC-1002', { lastSeenAt: '2026-01-05T00:00:00Z' }),
      child('EDC-1004', {
        lastSeenAt: '2026-01-20T00:00:00Z',
        repos: ['api-core', 'web-panel'],
        prs: [
          { key: 'api-core#12', state: 'CLOSED', title: 'antigo' },
          { key: 'api-core#15', state: 'MERGED', title: '[EDC-1004][EDC-1005] - Order::canShip valida estoque' },
        ],
        decisions: 3,
        folder: true,
      }),
      child('EDC-1003', { repos: ['web-panel'] }),
    ]),
  );
  const lines = out.split('\n');
  const api = lines.indexOf('api-core (2):');
  assert.ok(api > 0);
  assert.equal(
    lines[api + 1],
    '  EDC-1004 2s 2026-01-20 | também web-panel | PR #12 fechado, #15 mergeado | 3 dec | pasta | Order::canShip valida estoque',
  );
  assert.equal(lines[api + 2], '  EDC-1002 2s 2026-01-05');
  assert.ok(lines.indexOf('web-panel (1):') > api, 'repo com mais tasks vem primeiro');
});

test('formatEpicView: filha sem sessão aparece, com PR no repo do PR e sem nada numa linha só', () => {
  const out = formatEpicView(
    view([
      child('EDC-1002'),
      child('EDC-1006', { sessions: 0, lastSeenAt: null, repos: ['web-panel'], prs: [{ key: 'web-panel#9', state: 'MERGED', title: null }] }),
      child('EDC-1007', { sessions: 0, lastSeenAt: null, repos: [] }),
      child('EDC-1008', { sessions: 0, lastSeenAt: null, repos: [] }),
    ]),
  );
  assert.match(out, /4 tasks \(1 com sessão\)/);
  assert.match(out, /web-panel \(1\):\n {2}EDC-1006 0s \| PR #9 mergeado/);
  assert.match(out, /sem sessão nem PR \(2\): EDC-1007, EDC-1008/);
});

test('formatEpicView: épico balde e relacionados', () => {
  const out = formatEpicView(view([child('EDC-1002')], { bucket: true, relates: ['EDC-2001'], title: null }));
  assert.match(out.split('\n')[0]!, /^épico EDC-1001 \[balde: filhas sem relação entre si\]: 1 tasks/);
  assert.match(out, /relacionados: EDC-2001/);
});

const dec = (via: string, day: number): { via: string; timestamp: string; id: string } => ({
  via, timestamp: new Date(Date.UTC(2026, 0, day)).toISOString(), id: `${via}-${day}`,
});

test('pickEpicDecisions: uma task com muita decisão não tira a vaga das outras', () => {
  const all = [
    ...[20, 19, 18, 17, 16, 15].map((d) => dec('EDC-1002', d)),
    dec('EDC-1003', 3),
    dec('EDC-1004', 2),
  ];
  const picked = pickEpicDecisions(all, 4);
  assert.equal(picked.length, 4);
  // cota de 1 por task garante as três; a vaga que sobra vai pra mais recente
  assert.deepEqual(picked.map((d) => d.id), ['EDC-1002-20', 'EDC-1002-19', 'EDC-1003-3', 'EDC-1004-2']);
});

test('pickEpicDecisions: cabe tudo, devolve tudo agrupado por task', () => {
  const all = [dec('EDC-1003', 3), dec('EDC-1002', 20), dec('EDC-1003', 9), dec('EDC-1002', 1)];
  assert.deepEqual(
    pickEpicDecisions(all, 40).map((d) => d.id),
    ['EDC-1002-20', 'EDC-1002-1', 'EDC-1003-9', 'EDC-1003-3'],
  );
});
