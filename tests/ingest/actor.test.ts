import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { actorOf, isAutomationPath, isAutomationPrompt } from '../../src/ingest/actor.ts';

const DIRS = ['/home/dev/.orca/bots', '/home/dev/agents/cron'];
const PREFIXES = ['[Orca sent this automation run', '[scheduler]'];

describe('session actor', () => {
  it('cwd na pasta de automação ou dentro dela', () => {
    assert.equal(isAutomationPath('/home/dev/.orca/bots', DIRS), true);
    assert.equal(isAutomationPath('/home/dev/.orca/bots/review-bot', DIRS), true);
    assert.equal(isAutomationPath('/home/dev/agents/cron/nightly/run-1', DIRS), true);
  });

  it('prefixo de nome parecido não é a pasta', () => {
    assert.equal(isAutomationPath('/home/dev/.orca/bots-old/review-bot', DIRS), false);
    assert.equal(isAutomationPath('/home/dev/code/api-core', DIRS), false);
    assert.equal(isAutomationPath(null, DIRS), false);
    assert.equal(isAutomationPath('/home/dev/.orca/bots/review-bot', []), false);
  });

  it('prompt que é o disparo do agendador', () => {
    assert.equal(isAutomationPrompt('[Orca sent this automation run. No person sent a new message.]\n\nroda a checagem', PREFIXES), true);
    assert.equal(isAutomationPrompt('  \n[scheduler] job 12', PREFIXES), true);
    assert.equal(isAutomationPrompt('o [scheduler] travou de novo, pq?', PREFIXES), false);
    assert.equal(isAutomationPrompt(null, PREFIXES), false);
  });

  it('actorOf: caminho OU primeiro prompt', () => {
    assert.equal(actorOf({ projectPath: '/home/dev/.orca/bots/review-bot', firstPrompt: 'pode aprovar' }, DIRS, PREFIXES), 'automation');
    assert.equal(actorOf({ projectPath: '/home/dev/code/api-core', firstPrompt: '[scheduler] job 12' }, DIRS, PREFIXES), 'automation');
    assert.equal(actorOf({ projectPath: '/home/dev/code/api-core', firstPrompt: 'como funciona o Order::canShip?' }, DIRS, PREFIXES), 'human');
    assert.equal(actorOf({ projectPath: null, firstPrompt: null }, DIRS, PREFIXES), 'human');
  });
});
