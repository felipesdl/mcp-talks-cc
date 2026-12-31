import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildPrTaskMap, pickDecisionTask, prRefs, soleSessionTask } from '../../src/distill/taskEvidence.ts';
import { itemTasks } from '../../src/distill/distill.ts';

test('prRefs: URL do GitHub e forma curta viram repo#numero, sem repetir', () => {
  assert.deepEqual(prRefs('Review https://github.com/acme/web-panel/pull/12 (web-panel#12)'), ['web-panel#12']);
  assert.deepEqual(prRefs('ver api-core#7 e `web-panel#12`'), ['api-core#7', 'web-panel#12']);
  assert.deepEqual(prRefs('o item #3 da lista e a cor #fff'), []);
});

test('buildPrTaskMap: linha com um PR e uma key vota; PR disputado fica de fora', () => {
  const map = buildPrTaskMap([
    'Subject: Review web-panel#12\nhttps://github.com/acme/web-panel/pull/12 [EDC-1001] - Checkout V2',
    'web-panel#12 [EDC-1001] aprovado',
    'api-core#7 [EDC-1002] e api-core#8 [EDC-1003] na mesma linha não votam',
    'api-core#9 [EDC-1004] - ajuste\napi-core#9 citado junto da EDC-1005',
  ]);
  assert.equal(map.get('web-panel#12'), 'EDC-1001');
  assert.equal(map.has('api-core#7'), false);
  assert.equal(map.has('api-core#9'), false, 'metade dos votos pra cada task não decide');
});

test('soleSessionTask: só com uma task, citada em 2+ trechos, e no máximo um PR na conversa', () => {
  assert.equal(soleSessionTask([{ key: 'EDC-1001', chunks: 4 }], 1), 'EDC-1001');
  assert.equal(soleSessionTask([{ key: 'EDC-1001', chunks: 4 }], 0), 'EDC-1001');
  assert.equal(soleSessionTask([{ key: 'EDC-1001', chunks: 1 }], 1), null, 'citação solta é exemplo');
  assert.equal(soleSessionTask([{ key: 'EDC-1001', chunks: 9 }], 3), null, 'thread que revisa vários PRs');
  assert.equal(soleSessionTask([{ key: 'EDC-1001', chunks: 4 }, { key: 'EDC-1002', chunks: 2 }], 1), null);
  assert.equal(soleSessionTask([], 0), null);
});

test('pickDecisionTask: key no texto > PR no texto > task única da conversa', () => {
  const prTask = new Map([['web-panel#12', 'EDC-1001']]);
  assert.deepEqual(
    pickDecisionTask({ text: 'Order::canShip da EDC-1002 valida estoque antes do envio', prTask, sessionTask: 'EDC-1001' }),
    { key: 'EDC-1002', by: 'text' },
  );
  assert.deepEqual(
    pickDecisionTask({ text: 'No web-panel#12 o guard de rota ficou sem teste', prTask, sessionTask: null }),
    { key: 'EDC-1001', by: 'pr' },
  );
  assert.deepEqual(
    pickDecisionTask({ text: 'Guard de rota precisa de teste de integração', prTask, sessionTask: 'EDC-1001' }),
    { key: 'EDC-1001', by: 'session' },
  );
});

test('pickDecisionTask: sem evidência única não liga nada', () => {
  const prTask = new Map([['web-panel#12', 'EDC-1001']]);
  // duas keys: a decisão fala de mais de uma task
  assert.equal(pickDecisionTask({ text: 'EDC-1001 e EDC-1002 dividem o mesmo enum', prTask, sessionTask: 'EDC-1001' }), null);
  // PR que a conversa não liga a task: a task da sessão não serve
  assert.equal(pickDecisionTask({ text: 'No api-core#30 o índice ficou faltando', prTask, sessionTask: 'EDC-1001' }), null);
  assert.equal(pickDecisionTask({ text: 'web-panel#12 e api-core#30 mexem no mesmo contrato', prTask, sessionTask: null }), null);
  assert.equal(pickDecisionTask({ text: 'Guard de rota precisa de teste', prTask, sessionTask: null }), null);
});

test('itemTasks: key do item vale mesmo num trecho que cita mais de 5 tasks', () => {
  const segment = 'reviews: EDC-1001, EDC-1002, EDC-1003, EDC-1004, EDC-1005, EDC-1006 e EDC-1007';
  assert.deepEqual(itemTasks('EDC-1006', [], segment), ['EDC-1006']);
  assert.deepEqual(itemTasks('EDC-100', [], segment), [], 'prefixo de outra key não conta');
});
