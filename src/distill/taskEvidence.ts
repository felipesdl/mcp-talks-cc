import type { Session } from 'neo4j-driver';
import { taskKeysFromText } from '../ingest/entities.ts';

/**
 * De qual task é uma decisão cuja sessão não tem task: bot de review roda numa
 * pasta de automação, sem branch nem pasta de task, e revisa um PR atrás do
 * outro. Sem LLM, pela evidência mais forte que existir:
 *
 *   text     a decisão cita exatamente uma key
 *   pr       a decisão cita exatamente um PR, e a conversa liga esse PR a uma
 *            task (linha com um PR e uma key só, tipo o título do PR)
 *   session  a conversa inteira só fala de uma task (citada em 2+ trechos) e
 *            de no máximo um PR. Thread que revisa vários PRs e só cita a key
 *            de um deles não diz de qual é a decisão
 *
 * Sem evidência única não liga nada: vínculo errado é pior que vínculo nenhum,
 * porque find_decisions por task passaria a devolver regra de outra.
 */
export type TaskEvidence = 'text' | 'pr' | 'session';

const PR_URL = /github\.com\/[\w.-]+\/([\w.-]+)\/pull\/(\d+)/g;
const PR_SHORT = /(?:^|[\s(`"'[])([A-Za-z][\w.-]{2,40})#(\d{1,6})\b/g;

/** PRs citados, como `repo#numero` (URL do GitHub ou forma curta `repo#12`). */
export function prRefs(text: string): string[] {
  const out = new Set<string>();
  for (const re of [PR_URL, PR_SHORT]) for (const m of text.matchAll(re)) out.add(`${m[1]!.toLowerCase()}#${Number(m[2])}`);
  return [...out];
}

/**
 * PR -> task, pelas linhas que citam um PR e uma key só. Cada linha é um voto;
 * o PR só entra se uma task leva `minShare` dos votos (PR citado ao lado de
 * keys diferentes não decide nada).
 */
export function buildPrTaskMap(texts: Iterable<string>, minShare = 0.8): Map<string, string> {
  const votes = new Map<string, Map<string, number>>();
  for (const text of texts) {
    for (const line of text.split('\n')) {
      const prs = prRefs(line);
      if (prs.length !== 1) continue;
      const keys = taskKeysFromText(line);
      if (keys.length !== 1) continue;
      const v = votes.get(prs[0]!) ?? new Map<string, number>();
      v.set(keys[0]!, (v.get(keys[0]!) ?? 0) + 1);
      votes.set(prs[0]!, v);
    }
  }
  const out = new Map<string, string>();
  for (const [pr, v] of votes) {
    const sorted = [...v.entries()].sort((a, b) => b[1] - a[1]);
    const total = sorted.reduce((a, b) => a + b[1], 0);
    if (sorted[0]![1] / total >= minShare) out.set(pr, sorted[0]![0]);
  }
  return out;
}

/**
 * A task da conversa, quando só existe uma: citada em `minChunks`+ trechos (uma
 * citação solta é exemplo, não assunto) e com no máximo um PR na conversa.
 */
export function soleSessionTask(
  tasks: ReadonlyArray<{ key: string; chunks: number }>,
  prCount: number,
  minChunks = 2,
): string | null {
  if (tasks.length !== 1 || prCount > 1) return null;
  return tasks[0]!.chunks >= minChunks ? tasks[0]!.key : null;
}

export function pickDecisionTask(args: {
  text: string;
  prTask: ReadonlyMap<string, string>;
  /** ver soleSessionTask */
  sessionTask: string | null;
}): { key: string; by: TaskEvidence } | null {
  const keys = taskKeysFromText(args.text);
  if (keys.length === 1) return { key: keys[0]!, by: 'text' };
  // decisão que cita duas keys fala de mais de uma task: não chuta
  if (keys.length > 1) return null;
  const prs = prRefs(args.text);
  if (prs.length === 1) {
    const key = args.prTask.get(prs[0]!);
    if (key) return { key, by: 'pr' };
  }
  // cita PR que a conversa não liga a task nenhuma: a task da sessão não serve
  if (prs.length > 0) return null;
  return args.sessionTask ? { key: args.sessionTask, by: 'session' } : null;
}

export interface SessionTaskEvidence {
  prTask: Map<string, string>;
  sessionTask: string | null;
}

/** Evidência de uma sessão: mapa PR -> task das mensagens e a task única, se houver. */
export async function sessionTaskEvidence(s: Session, sessionId: string): Promise<SessionTaskEvidence> {
  const r = await s.run(
    `MATCH (se:Session { id: $sid })
     CALL { WITH se
       OPTIONAL MATCH (se)-[:HAS_MESSAGE]->(m:Message)
       WHERE m.text IS NOT NULL AND (m.text CONTAINS '/pull/' OR m.text CONTAINS '#')
       RETURN collect(left(m.text, 6000)) AS texts }
     CALL { WITH se
       OPTIONAL MATCH (c:Chunk { sessionId: se.id })-[:MENTIONS_TASK]->(t:Task)
       WHERE c.sourceKind <> 'decision'
       WITH t.key AS key, count(DISTINCT c) AS n WHERE key IS NOT NULL
       RETURN collect({ key: key, n: n }) AS tasks }
     RETURN texts, tasks`,
    { sid: sessionId },
  );
  const rec = r.records[0];
  const texts = (rec?.get('texts') as string[] | undefined) ?? [];
  const tasks = ((rec?.get('tasks') as Array<{ key: string; n: unknown }> | undefined) ?? []).map((t) => ({
    key: t.key,
    chunks: Number(t.n),
  }));
  const prs = new Set<string>();
  for (const t of texts) for (const p of prRefs(t)) prs.add(p);
  return { prTask: buildPrTaskMap(texts), sessionTask: soleSessionTask(tasks, prs.size) };
}
