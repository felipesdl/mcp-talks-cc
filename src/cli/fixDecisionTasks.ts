import { withSession, closeDriver } from '../neo4j/driver.ts';
import { pickDecisionTask, sessionTaskEvidence, type SessionTaskEvidence, type TaskEvidence } from '../distill/taskEvidence.ts';

/**
 * Liga à task as decisões destiladas que ficaram sem nenhuma: as de sessão sem
 * branch nem pasta de task (bot de review, conversa na raiz do workspace).
 * Mesma regra do distill pra item novo (src/distill/taskEvidence.ts), sem
 * chamar LLM: key no texto, PR no texto, conversa de uma task e um PR só.
 *
 *   npm run fix:decision-tasks            # dry-run: conta por regra
 *   npm run fix:decision-tasks -- --apply
 *   npm run fix:decision-tasks -- --revert --apply   # tira o que este comando ligou
 *
 * Só toca decisão sem vínculo e só liga a task que já existe no grafo.
 * Idempotente; `Decision.taskBy` guarda a regra que valeu, então dá pra desfazer.
 * A sessão não ganha vínculo com a task: quem trabalhou nela continua sendo só
 * quem trabalhou.
 */

const APPLY = process.argv.includes('--apply');
const REVERT = process.argv.includes('--revert');
const VERBOSE = process.argv.includes('--verbose');

await withSession(async (s) => {
  if (REVERT) {
    const n = await s.run(`MATCH (d:Decision) WHERE d.taskBy IS NOT NULL RETURN count(d) AS n`);
    console.log(`[fix:decision-tasks] ${n.records[0]!.get('n')} decisões ligadas por este comando${APPLY ? ', desfazendo' : ' (dry-run)'}`);
    if (!APPLY) return;
    await s.run(
      `MATCH (d:Decision) WHERE d.taskBy IS NOT NULL
       OPTIONAL MATCH (d)-[r:ON_TASK]->(:Task)
       DELETE r
       SET d.taskKeys = [], d.taskBy = null`,
    );
    return;
  }

  const r = await s.run(
    `MATCH (d:Decision { status: 'active' })
     WHERE d.sessionId IS NOT NULL AND coalesce(d.source, 'session') <> 'correction'
       AND NOT (d)-[:ON_TASK]->(:Task)
     OPTIONAL MATCH (se:Session { id: d.sessionId })
     RETURN d.id AS id, d.text AS text, d.sessionId AS sid, coalesce(se.actor, 'human') AS actor`,
  );
  const rows = r.records.map((rec) => ({
    id: rec.get('id') as string,
    text: rec.get('text') as string,
    sid: rec.get('sid') as string,
    actor: rec.get('actor') as string,
  }));

  const evidence = new Map<string, SessionTaskEvidence>();
  const links: Array<{ id: string; key: string; by: TaskEvidence; actor: string; text: string }> = [];
  for (const d of rows) {
    let ev = evidence.get(d.sid);
    if (!ev) {
      ev = await sessionTaskEvidence(s, d.sid);
      evidence.set(d.sid, ev);
    }
    const pick = pickDecisionTask({ text: d.text, prTask: ev.prTask, sessionTask: ev.sessionTask });
    if (pick) links.push({ id: d.id, key: pick.key, by: pick.by, actor: d.actor, text: d.text });
  }
  // só task que existe: key citada que nunca virou nó fica de fora
  const known = await s.run(`UNWIND $keys AS k MATCH (t:Task { key: k }) RETURN collect(t.key) AS keys`, {
    keys: [...new Set(links.map((l) => l.key))],
  });
  const exists = new Set(known.records[0]?.get('keys') as string[]);
  const ok = links.filter((l) => exists.has(l.key));

  const count = (f: (l: (typeof ok)[number]) => string): string => {
    const m = new Map<string, number>();
    for (const l of ok) m.set(f(l), (m.get(f(l)) ?? 0) + 1);
    return [...m.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}=${v}`).join(', ') || '-';
  };
  const actors = new Map<string, number>();
  for (const d of rows) actors.set(d.actor, (actors.get(d.actor) ?? 0) + 1);
  console.log(
    `[fix:decision-tasks] ${rows.length} decisões sem task (${[...actors.entries()].map(([k, v]) => `${k}=${v}`).join(', ') || '-'}), ` +
      `${ok.length} com task identificada em ${new Set(ok.map((l) => l.key)).size} tasks (${rows.length - ok.length} ficam como estão)`,
  );
  console.log(`  por regra: ${count((l) => l.by)}`);
  console.log(`  por autor: ${count((l) => l.actor)}`);
  if (VERBOSE) for (const l of ok.slice(0, 40)) console.log(`  [${l.by}] ${l.key}: ${l.text.slice(0, 110)}`);
  if (!APPLY) {
    console.log('  dry-run (use --apply; --verbose mostra amostra)');
    return;
  }
  for (let i = 0; i < ok.length; i += 200) {
    await s.run(
      `UNWIND $rows AS r
       MATCH (d:Decision { id: r.id })
       MATCH (t:Task { key: r.key })
       MERGE (d)-[:ON_TASK]->(t)
       SET d.taskKeys = [r.key], d.taskBy = r.by`,
      { rows: ok.slice(i, i + 200).map(({ id, key, by }) => ({ id, key, by })) },
    );
  }
  console.log(`  aplicado: ${ok.length} decisões ligadas à task`);
});
await closeDriver();
