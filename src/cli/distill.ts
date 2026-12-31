import { withSession, closeDriver } from '../neo4j/driver.ts';
import {
  backfillCursors,
  buildSessionInput,
  callClaude,
  markDistilled,
  pendingSessions,
  segmentMode,
  writeDecisions,
} from '../distill/distill.ts';

/**
 * Distila sessões fechadas em nós Decision (ver src/distill/distill.ts).
 *
 *   npm run distill -- [--limit=10] [--recent-days=7] [--oldest-first] [--session=<id> [--segments=N]] [--dry-run]
 *   npm run distill -- --pending        # só conta a fila, sem chamar o modelo
 *
 * --recent-days limita a sessões com atividade nos últimos N dias: é o modo do
 * hook pro que é novo. --oldest-first anda o backlog da mais antiga pra mais
 * nova: o hook usa isso em lote pequeno, então o que é recente (e está em uso)
 * não muda enquanto o histórico velho vai sendo destilado.
 *
 * Por trecho (src/distill/segment.ts): cada sessão da fila anda UM trecho de
 * 24 mil caracteres por rodada, a partir do cursor `distilledUpTo`. Sessão
 * grande volta à fila até acabar; sessão que cresce depois de destilada ganha
 * trecho novo (MCP_TALKS_DISTILL_SEGMENTS=human|all|off, padrão human). Então
 * --limit é o teto de chamadas da rodada. --segments=N, com --session, anda
 * até N trechos daquela sessão de uma vez.
 *
 * Erro de chamada também avança o cursor (com `distillError`), senão o mesmo
 * trecho seria re-tentado em todo SessionStart pra sempre.
 */

const arg = (n: string): string | undefined =>
  process.argv.find((a) => a.startsWith(`--${n}=`))?.split('=').slice(1).join('=');
const LIMIT = Number(arg('limit') ?? 10);
const ONLY = arg('session');
const DRY = process.argv.includes('--dry-run');
const RECENT = arg('recent-days') ? Number(arg('recent-days')) : null;
const OLDEST_FIRST = process.argv.includes('--oldest-first');

if (process.env.MCP_TALKS_IN_DISTILL === '1') process.exit(0);

const SEGMENTS = Math.max(1, Number(arg('segments') ?? 1));

let total = 0;
let failed = 0;
await withSession(async (s) => {
  // sessão destilada antes de existir cursor: 1x, sem LLM
  const cursors = await backfillCursors(s);
  if (cursors > 0) console.error(`[distill] cursor gravado em ${cursors} sessões já destiladas`);
  if (process.argv.includes('--pending')) {
    const recent = await pendingSessions(s, 100_000, RECENT);
    console.log(`[distill] ${recent.length} sessões com trecho pendente (modo ${segmentMode()}${RECENT ? `, últimos ${RECENT} dias` : ''})`);
    return;
  }
  const ids = ONLY ? [ONLY] : await pendingSessions(s, LIMIT, RECENT, OLDEST_FIRST);
  console.error(`[distill] ${ids.length} sessões${DRY ? ' (dry-run)' : ''}`);
  for (const id of ids) {
    // dry-run não move o cursor: repetir o laço leria o mesmo trecho
    for (let n = 0; n < (ONLY && !DRY ? SEGMENTS : 1); n++) {
      const { input, upTo } = await buildSessionInput(s, id);
      if (!input) {
        if (!DRY) await markDistilled(s, id, 0, { upTo });
        break;
      }
      const t0 = Date.now();
      try {
        const items = await callClaude(input);
        if (DRY) {
          console.log(`\n# ${id} ${input.projectPath ?? ''} ${input.tasks.join(',')} trecho ${input.segment}${input.more ? ' (tem mais)' : ''} (${input.text.length} chars, ${Date.now() - t0}ms)`);
          for (const i of items) console.log(`- [${i.kind}/${i.scope}/${i.confidence}${i.repo ? ` -> ${i.repo}` : ''}${i.task ? ` @${i.task}` : ''}] ${i.text}${i.files.length ? ` {${i.files.join(', ')}}` : ''}`);
          break;
        }
        const added = await writeDecisions(s, input, items);
        total += added;
        console.error(`[distill] ${id.slice(0, 8)} trecho ${input.segment} +${added} (${items.length} extraídos, ${Date.now() - t0}ms)${input.more ? ', tem mais' : ''}`);
        if (!input.more) break;
      } catch (e) {
        failed++;
        const msg = e instanceof Error ? e.message : String(e);
        console.error(`[distill] ${id.slice(0, 8)} falhou: ${msg}`);
        if (!DRY) await markDistilled(s, id, 0, { error: msg.slice(0, 200), upTo: input.upTo });
        break;
      }
    }
  }
});
console.error(`[distill] done: +${total} decisions, ${failed} falhas`);
await closeDriver();
