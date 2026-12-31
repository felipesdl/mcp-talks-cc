import { withSession, closeDriver } from '../neo4j/driver.ts';

/**
 * Tira do grafo o que deixou de ter uso. Uma vez por máquina (o upgrade roda).
 *
 *   npm run cleanup:graph            # dry-run: só conta
 *   npm run cleanup:graph -- --apply
 *
 * - Arestas SIMILAR_TO: só serviam à tool find_similar_chunks, aposentada na
 *   0.6.0 (zero chamada em três meses de log). Eram a maior parte das arestas
 *   do grafo e custavam um rebuild por dia no hook.
 * - Nós Todo sem aresta nenhuma: fósseis de sessões que não existem mais.
 * - Project sem aresta nenhuma: diretório que nunca teve sessão nem doc.
 *
 * Nada aqui é lido pela busca. Idempotente.
 */

const APPLY = process.argv.includes('--apply');
const n = (v: unknown): number => Number(v ?? 0);

await withSession(async (s) => {
  const count = async (q: string): Promise<number> => n((await s.run(q)).records[0]?.get('n'));
  const similar = await count(`MATCH ()-[r:SIMILAR_TO]->() RETURN count(r) AS n`);
  const todos = await count(`MATCH (t:Todo) WHERE NOT (t)--() RETURN count(t) AS n`);
  const projects = await count(`MATCH (p:Project) WHERE NOT (p)--() RETURN count(p) AS n`);
  console.log(`[cleanup:graph] SIMILAR_TO: ${similar} arestas | Todo órfão: ${todos} | Project vazio: ${projects}${APPLY ? '' : ' (dry-run, use --apply)'}`);
  if (!APPLY) return;

  // em lotes: é mais de um milhão de arestas, uma transação só estoura a memória
  if (similar > 0) {
    await s.run(
      `MATCH ()-[r:SIMILAR_TO]->()
       CALL { WITH r DELETE r } IN TRANSACTIONS OF 20000 ROWS`,
    );
  }
  if (todos > 0) await s.run(`MATCH (t:Todo) WHERE NOT (t)--() DELETE t`);
  if (projects > 0) await s.run(`MATCH (p:Project) WHERE NOT (p)--() DELETE p`);
  console.log('[cleanup:graph] aplicado.');
});
await closeDriver();
