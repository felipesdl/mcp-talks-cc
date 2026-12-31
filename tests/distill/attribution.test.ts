import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickDecisionRepo, reposLinked, reposMentioned, type KnownRepo } from '../../src/distill/attribution.ts';

const REPOS: KnownRepo[] = [
  { name: 'api-core', path: '/work/acme/api-core' },
  { name: 'web-panel', path: '/work/acme/web-panel' },
  { name: 'app', path: '/work/acme/app' },
];

test('reposMentioned: só token inteiro', () => {
  assert.deepEqual(reposMentioned('Padrão em api-core: timeout de 3s', REPOS).map((r) => r.name), ['api-core']);
  // "app" dentro de outra palavra ou de um nome composto não conta
  assert.deepEqual(reposMentioned('o wrapper do mobile-app usa approach diferente', REPOS), []);
  assert.deepEqual(reposMentioned('api-core-legacy foi arquivado', REPOS), []);
});

test('reposLinked: URL de PR e referência curta', () => {
  const text = 'Revisado https://github.com/acme/web-panel/pull/42 e também (api-core#7).';
  assert.deepEqual(reposLinked(text, REPOS).map((r) => r.name).sort(), ['api-core', 'web-panel']);
  assert.deepEqual(reposLinked('issue outro-repo#3 e #12 solto', REPOS), []);
  // chamada repetida não depende de estado do regex global
  assert.equal(reposLinked(text, REPOS).length, 2);
});

test('pickDecisionRepo: modelo > arquivos > texto', () => {
  const base = { fileRepos: ['web-panel'], text: 'Regra vale no api-core', repos: REPOS };
  assert.deepEqual(pickDecisionRepo({ ...base, itemRepo: 'app' }), { repo: REPOS[2], by: 'model' });
  assert.deepEqual(pickDecisionRepo(base), { repo: REPOS[1], by: 'files' });
  assert.deepEqual(pickDecisionRepo({ ...base, fileRepos: [] }), { repo: REPOS[0], by: 'text' });
});

test('pickDecisionRepo: repo que o modelo inventou não vale', () => {
  const r = pickDecisionRepo({ itemRepo: 'repo-que-nao-existe', fileRepos: [], text: 'Order::canShip valida estoque', repos: REPOS });
  assert.equal(r, null);
});

test('pickDecisionRepo: evidência ambígua não decide', () => {
  // arquivos em dois repos e texto citando dois: fica o da sessão
  const r = pickDecisionRepo({
    fileRepos: ['api-core', 'web-panel'],
    text: 'Contrato entre api-core e web-panel mudou',
    repos: REPOS,
  });
  assert.equal(r, null);
  // arquivos ambíguos, texto com um só: o texto decide
  const t = pickDecisionRepo({ fileRepos: ['api-core', 'web-panel'], text: 'No web-panel o campo é opcional', repos: REPOS });
  assert.deepEqual(t, { repo: REPOS[1], by: 'text' });
});
