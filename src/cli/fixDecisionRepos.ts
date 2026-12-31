import { withSession, closeDriver } from '../neo4j/driver.ts';
import {
  isHubProject,
  knownRepos,
  pickDecisionRepo,
  reposLinked,
  reposOfFiles,
  type AttributionSource,
  type KnownRepo,
} from '../distill/attribution.ts';

/**
 * Reatribui decisões destiladas de sessão "hub" (pasta de automação ou raiz do
 * workspace) ao repo a que se aplicam. Mesma regra do distill pra item novo
 * (src/distill/attribution.ts), sem chamar LLM: arquivos citados, nome do repo
 * no texto e, por último, sessão que só cita PR de um repo.
 *
 *   npm run fix:decision-repos            # dry-run: conta por regra e mostra amostra
 *   npm run fix:decision-repos -- --apply
 *   npm run fix:decision-repos -- --revert --apply   # volta pro projeto de origem
 *
 * Idempotente: decisão já movida (originProject preenchido) não é tocada de
 * novo. Guarda a origem em `originProject`, então dá pra desfazer.
 */

const APPLY = process.argv.includes('--apply');
const REVERT = process.argv.includes('--revert');

interface Row {
  id: string;
  text: string;
  files: string[];
  project: string;
  sessionId: string | null;
}

async function sessionLinkRepo(
  s: Parameters<Parameters<typeof withSession>[0]>[0],
  sessionId: string,
  repos: KnownRepo[],
  cache: Map<string, KnownRepo | null>,
): Promise<KnownRepo | null> {
  if (cache.has(sessionId)) return cache.get(sessionId)!;
  const r = await s.run(
    `MATCH (:Session { id: $sid })-[:HAS_MESSAGE]->(m:Message)
     WHERE m.text IS NOT NULL AND (m.text CONTAINS 'github.com/' OR m.text CONTAINS '#')
     RETURN collect(m.text) AS texts`,
    { sid: sessionId },
  );
  const found = new Set<KnownRepo>();
  for (const t of (r.records[0]?.get('texts') as string[]) ?? []) for (const repo of reposLinked(t, repos)) found.add(repo);
  // só quando a sessão inteira fala de PR de UM repo; mista não decide nada
  const one = found.size === 1 ? [...found][0]! : null;
  cache.set(sessionId, one);
  return one;
}

await withSession(async (s) => {
  if (REVERT) {
    const n = await s.run(`MATCH (d:Decision) WHERE d.originProject IS NOT NULL RETURN count(d) AS n`);
    console.log(`[fix:decision-repos] ${n.records[0]!.get('n')} decisões com origem guardada${APPLY ? ', revertendo' : ' (dry-run)'}`);
    if (!APPLY) return;
    await s.run(
      `MATCH (d:Decision) WHERE d.originProject IS NOT NULL
       OPTIONAL MATCH (d)-[:HAS_CHUNK]->(c:Chunk)
       SET d.projectPath = d.originProject, d.repo = last(split(d.originProject, '/')),
           c.projectPath = d.originProject, d.originProject = null, d.repoBy = null`,
    );
    return;
  }

  const repos = await knownRepos(s);
  const r = await s.run(
    `MATCH (d:Decision { status: 'active' })
     WHERE d.projectPath IS NOT NULL AND d.originProject IS NULL AND coalesce(d.source, 'session') <> 'correction'
     RETURN d.id AS id, d.text AS text, coalesce(d.files, []) AS files, d.projectPath AS project, d.sessionId AS sessionId`,
  );
  const rows: Row[] = r.records
    .map((rec) => ({
      id: rec.get('id') as string,
      text: rec.get('text') as string,
      files: rec.get('files') as string[],
      project: rec.get('project') as string,
      sessionId: rec.get('sessionId') as string | null,
    }))
    .filter((d) => isHubProject(d.project));

  const linkCache = new Map<string, KnownRepo | null>();
  const moves: Array<{ id: string; repo: string; project: string; origin: string; by: AttributionSource; text: string }> = [];
  for (const d of rows) {
    let pick = pickDecisionRepo({ fileRepos: await reposOfFiles(s, d.files), text: d.text, repos });
    if (!pick && d.sessionId) {
      const repo = await sessionLinkRepo(s, d.sessionId, repos, linkCache);
      if (repo) pick = { repo, by: 'session-links' };
    }
    if (pick) moves.push({ id: d.id, repo: pick.repo.name, project: pick.repo.path, origin: d.project, by: pick.by, text: d.text });
  }

  const by = new Map<string, number>();
  const to = new Map<string, number>();
  for (const m of moves) {
    by.set(m.by, (by.get(m.by) ?? 0) + 1);
    to.set(m.repo, (to.get(m.repo) ?? 0) + 1);
  }
  const fmt = (m: Map<string, number>): string => [...m.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}=${v}`).join(', ');
  console.log(`[fix:decision-repos] ${rows.length} decisões de sessão hub, ${moves.length} com repo identificado (${rows.length - moves.length} ficam como estão)`);
  console.log(`  por regra: ${fmt(by) || '-'}`);
  console.log(`  destino:   ${fmt(to) || '-'}`);
  if (process.argv.includes('--verbose')) {
    for (const m of moves.slice(0, 40)) console.log(`  [${m.by}] -> ${m.repo}: ${m.text.slice(0, 110)}`);
  }
  if (!APPLY) {
    console.log('  dry-run (use --apply; --verbose mostra amostra)');
    return;
  }
  for (let i = 0; i < moves.length; i += 200) {
    await s.run(
      `UNWIND $rows AS r
       MATCH (d:Decision { id: r.id })
       SET d.repo = r.repo, d.projectPath = r.project, d.originProject = r.origin, d.repoBy = r.by
       WITH d, r
       OPTIONAL MATCH (d)-[:HAS_CHUNK]->(c:Chunk)
       SET c.projectPath = r.project
       WITH d, r
       UNWIND (CASE WHEN size(coalesce(d.files, [])) = 0 THEN [null] ELSE d.files END) AS fp
       OPTIONAL MATCH (f:File { repo: r.repo }) WHERE fp IS NOT NULL AND (f.path = fp OR f.path ENDS WITH ('/' + fp))
       FOREACH (_ IN CASE WHEN f IS NULL THEN [] ELSE [1] END | MERGE (d)-[:ABOUT]->(f))`,
      { rows: moves.slice(i, i + 200).map(({ text: _text, ...m }) => m) },
    );
  }
  console.log(`  aplicado: ${moves.length} decisões reatribuídas`);
});
await closeDriver();
