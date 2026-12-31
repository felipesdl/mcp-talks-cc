import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSegment, type SegmentMessage } from '../../src/distill/segment.ts';
import { itemTasks } from '../../src/distill/distill.ts';

const at = (min: number): string => new Date(Date.UTC(2026, 0, 5, 10, min)).toISOString();
const msg = (min: number, role: string, text: string): SegmentMessage => ({ role, text, ts: at(min) });
const delivery = (min: number, chars = 1000): SegmentMessage => msg(min, 'assistant', `entrega ${min} `.padEnd(chars, 'x'));

test('buildSegment: conversa que cabe vira um trecho só, com o cursor no fim', () => {
  const seg = buildSegment([msg(1, 'user', 'como o Order::canShip valida estoque?'), delivery(2), delivery(3)]);
  assert.equal(seg.more, false);
  assert.equal(seg.upTo, at(3));
  assert.match(seg.text, /^## USER\ncomo o Order::canShip/);
  assert.equal(seg.text.match(/## ASSISTANT/g)?.length, 2);
});

test('buildSegment: corta no teto e o próximo trecho continua de onde parou, sem pular nem repetir', () => {
  const msgs = Array.from({ length: 10 }, (_, i) => delivery(i + 1, 1000));
  const first = buildSegment(msgs, [], (t) => t, 3500);
  assert.equal(first.more, true);
  assert.equal(first.upTo, at(3), 'a 4ª não coube e fica pro próximo');
  const rest = msgs.filter((m) => m.ts > first.upTo!);
  const second = buildSegment(rest, [], (t) => t, 3500);
  assert.match(second.text, /^## ASSISTANT\nentrega 4 /);
  // andando até o fim, cada entrega aparece exatamente uma vez
  const seen: string[] = [];
  let left = msgs;
  for (let guard = 0; left.length && guard < 20; guard++) {
    const seg = buildSegment(left, [], (t) => t, 3500);
    seen.push(...[...seg.text.matchAll(/entrega (\d+) /g)].map((m) => m[1]!));
    if (!seg.more) break;
    left = left.filter((m) => m.ts > seg.upTo!);
  }
  assert.deepEqual(seen, ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10']);
});

test('buildSegment: fala curta e pedido além do 15º não entram, mas o cursor passa por eles', () => {
  const msgs = [
    ...Array.from({ length: 17 }, (_, i) => msg(i + 1, 'user', `pedido número ${i + 1} com texto suficiente`)),
    msg(30, 'assistant', 'ok'),
  ];
  const seg = buildSegment(msgs);
  assert.equal(seg.text.match(/## USER/g)?.length, 15);
  assert.doesNotMatch(seg.text, /pedido número 16 /);
  assert.equal(seg.upTo, at(30));
  assert.equal(seg.more, false);
});

test('buildSegment: plano entra só como cabeçalho e conta no teto', () => {
  const seg = buildSegment([delivery(1, 1000), delivery(2, 1000)], ['## PLANO checkout-v2\n' + 'p'.repeat(1500)], (t) => t, 3000);
  assert.match(seg.text, /^## PLANO checkout-v2/);
  assert.equal(seg.upTo, at(1));
  assert.equal(seg.more, true);
});

test('buildSegment: mesmo com cabeçalho maior que o teto, a 1ª mensagem entra e o cursor anda', () => {
  const seg = buildSegment([delivery(1, 1000), delivery(2, 1000)], ['h'.repeat(2990)], (t) => t, 3000);
  assert.equal(seg.upTo, at(1));
  assert.equal(seg.more, true);
});

test('buildSegment: sem mensagem, cursor nulo', () => {
  assert.deepEqual(buildSegment([]), { text: '', upTo: null, more: false });
});

test('itemTasks: task do item vale se é da sessão ou aparece no trecho', () => {
  const session = ['EDC-1001', 'EDC-1002', 'EDC-1003'];
  assert.deepEqual(itemTasks('EDC-1002', session, 'qualquer texto'), ['EDC-1002']);
  // sessão de review não tem task: vale a key que aparece no trecho
  assert.deepEqual(itemTasks('EDC-1009', [], 'Review do PR web-panel#12 [EDC-1009] - Checkout V2'), ['EDC-1009']);
  // key que o modelo inventou não cria vínculo
  assert.deepEqual(itemTasks('EDC-7777', session, 'nada aqui'), session);
  assert.deepEqual(itemTasks('não sei', session, 'nada aqui'), session);
  assert.deepEqual(itemTasks(null, session, 'cita EDC-1002 no texto'), session);
  assert.deepEqual(itemTasks(undefined, [], 'sem task'), []);
});
