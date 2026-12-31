import type { Session } from 'neo4j-driver';
import { LINK_OK } from './family.ts';

/**
 * Visão do épico inteiro: as filhas por repo, com o estado de cada uma.
 *
 * `recall_task` e `find_decisions` nasceram por task: mostram a task, o pai e
 * até 8 irmãs. Quem pega o épico inteiro tinha que chamar uma vez por filha
 * (medido: 62 keys diferentes em 82 chamadas de recall_task em cinco semanas)
 * e ainda assim não via quais filhas nunca passaram por uma sessão. Aqui a
 * key do épico devolve o mapa de uma vez, sem snippet.
 */

export interface EpicChild {
  key: string;
  /** repos em que a task teve sessão, do mais usado pro menos; sem sessão, o repo do PR */
  repos: string[];
  sessions: number;
  lastSeenAt: string | null;
  prs: Array<{ key: string; state: string; title: string | null }>;
  decisions: number;
  folder: boolean;
}

export interface EpicView {
  key: string;
  title: string | null;
  bucket: boolean;
  relates: string[];
  children: EpicChild[];
  /** sessões distintas das filhas (uma sessão em duas filhas conta uma vez) */
  sessions: number;
  /** decisões ativas ligadas direto ao épico */
  ownDecisions: number;
  /** decisões ativas das filhas, distintas (a de uma sessão em três tasks conta uma vez) */
  childDecisions: number;
}

const repoName = (path: string): string => path.split('/').filter(Boolean).pop() ?? path;

/** Null quando a key não é pai de ninguém (task comum, ou épico sem filha conhecida). */
export async function epicView(s: Session, key: string): Promise<EpicView | null> {
  const kids = await s.run(
    `MATCH (c:Task)-[r:PART_OF]->(e:Task {key: $key}) WHERE ${LINK_OK}
     OPTIONAL MATCH (c)-[ip:IN_PROJECT]->(p:Project)
     WITH e, c, ip, p ORDER BY ip.sessions DESC
     WITH e, c, [x IN collect(p.path) WHERE x IS NOT NULL] AS repos
     OPTIONAL MATCH (pr:PullRequest)-[:FOR_TASK]->(c)
     WITH e, c, repos, pr ORDER BY pr.createdAt
     WITH e, c, repos, [x IN collect({ key: pr.key, state: pr.state, title: pr.title, repo: pr.repo }) WHERE x.key IS NOT NULL] AS prs
     RETURN c.key AS key, coalesce(c.sessionCount, 0) AS sessions, c.lastSeenAt AS last, repos, prs,
            COUNT { (d:Decision {status: 'active'})-[:ON_TASK]->(c) } AS decisions,
            EXISTS { (f:TaskFolder)-[:FOR_TASK]->(c) WHERE f.present = true } AS folder`,
    { key },
  );
  if (kids.records.length === 0) return null;
  const head = await s.run(
    `MATCH (e:Task {key: $key})
     OPTIONAL MATCH (e)-[:RELATES]->(o:Task)
     WITH e, collect(DISTINCT o.key) AS relates
     OPTIONAL MATCH (c:Task)-[r:PART_OF]->(e) WHERE ${LINK_OK}
     OPTIONAL MATCH (se:Session)-[:ON_TASK]->(c)
     RETURN e.title AS title, coalesce(e.bucket, false) AS bucket, relates, count(DISTINCT se) AS sessions,
            COUNT { (d:Decision {status: 'active'})-[:ON_TASK]->(e) } AS own`,
    { key },
  );
  const h = head.records[0]!;
  const dec = await s.run(
    `MATCH (c:Task)-[r:PART_OF]->(:Task {key: $key}) WHERE ${LINK_OK}
     MATCH (d:Decision {status: 'active'})-[:ON_TASK]->(c)
     RETURN count(DISTINCT d) AS n`,
    { key },
  );
  return {
    key,
    title: (h.get('title') as string | null) ?? null,
    bucket: h.get('bucket') as boolean,
    relates: (h.get('relates') as string[]) ?? [],
    sessions: Number(h.get('sessions') ?? 0),
    ownDecisions: Number(h.get('own') ?? 0),
    childDecisions: Number(dec.records[0]?.get('n') ?? 0),
    children: kids.records.map((r) => {
      const prs = r.get('prs') as Array<{ key: string; state: string; title: string | null; repo: string | null }>;
      const repos = (r.get('repos') as string[]).map(repoName);
      const prRepos = [...new Set(prs.map((p) => p.repo).filter((x): x is string => !!x))];
      return {
        key: r.get('key') as string,
        repos: repos.length ? repos : prRepos,
        sessions: Number(r.get('sessions') ?? 0),
        lastSeenAt: (r.get('last') as string | null) ?? null,
        prs: prs.map((p) => ({ key: p.key, state: p.state, title: p.title })),
        decisions: Number(r.get('decisions') ?? 0),
        folder: r.get('folder') as boolean,
      };
    }),
  };
}

const PR_STATE: Record<string, string> = { OPEN: 'aberto', MERGED: 'mergeado', CLOSED: 'fechado' };
const MAX_CHILDREN = 40;

/** Título do PR sem o prefixo da key: é o que diz do que a task trata (Task não guarda título). */
function prLabel(title: string | null): string {
  if (!title) return '';
  // "[EDC-1001][EDC-1002] - Título" -> "Título": PR de várias tasks abre com todas as keys
  const t = title
    .replace(/^(?:\W*[A-Za-z]{2,6}-\d{1,6}\W*)+/, '')
    .replace(/\s+/g, ' ')
    .trim();
  return t.length > 60 ? `${t.slice(0, 59)}…` : t;
}

function childLine(c: EpicChild): string {
  const parts = [`${c.key} ${c.sessions}s${c.lastSeenAt ? ` ${c.lastSeenAt.slice(0, 10)}` : ''}`];
  if (c.repos.length > 1) parts.push(`também ${c.repos.slice(1).join(', ')}`);
  if (c.prs.length) parts.push(`PR ${c.prs.map((p) => `#${p.key.split('#').pop()} ${PR_STATE[p.state] ?? p.state}`).join(', ')}`);
  if (c.decisions) parts.push(`${c.decisions} dec`);
  if (c.folder) parts.push('pasta');
  const label = prLabel(c.prs[c.prs.length - 1]?.title ?? null);
  if (label) parts.push(label);
  return `  ${parts.join(' | ')}`;
}

/** Mapa do épico em texto: 1 linha por filha, agrupado por repo, sem snippet. */
export function formatEpicView(v: EpicView): string {
  const worked = v.children.filter((c) => c.sessions > 0);
  const idle = v.children.filter((c) => c.sessions === 0);
  const prs = v.children.flatMap((c) => c.prs);
  const byState = (st: string): number => prs.filter((p) => p.state === st).length;
  const decisions = v.childDecisions;
  const lines: string[] = [];
  lines.push(
    `épico ${v.key}${v.title ? ` ${v.title}` : ''}${v.bucket ? ' [balde: filhas sem relação entre si]' : ''}: ` +
      `${v.children.length} tasks (${worked.length} com sessão), ${v.sessions} sessões, ${decisions + v.ownDecisions} decisões` +
      (prs.length
        ? `, ${prs.length} PRs (${[
            [byState('MERGED'), 'mergeados'],
            [byState('OPEN'), 'abertos'],
            [byState('CLOSED'), 'fechados'],
          ]
            .filter(([n]) => (n as number) > 0)
            .map(([n, l]) => `${n} ${l}`)
            .join(', ')})`
        : ''),
  );
  if (v.relates.length) lines.push(`relacionados: ${v.relates.join(', ')}`);

  // agrupa pelo repo principal; dentro, a mais recente primeiro
  const groups = new Map<string, EpicChild[]>();
  for (const c of [...worked, ...idle.filter((c) => c.prs.length > 0)]) {
    const repo = c.repos[0] ?? 'sem repo';
    groups.set(repo, [...(groups.get(repo) ?? []), c]);
  }
  let shown = 0;
  for (const [repo, list] of [...groups.entries()].sort((a, b) => b[1].length - a[1].length)) {
    lines.push(`${repo} (${list.length}):`);
    for (const c of list.sort((a, b) => (b.lastSeenAt ?? '').localeCompare(a.lastSeenAt ?? ''))) {
      if (shown++ >= MAX_CHILDREN) continue;
      lines.push(childLine(c));
    }
  }
  if (shown > MAX_CHILDREN) lines.push(`  … +${shown - MAX_CHILDREN} tasks`);
  const untouched = idle.filter((c) => c.prs.length === 0);
  if (untouched.length) lines.push(`sem sessão nem PR (${untouched.length}): ${untouched.map((c) => c.key).join(', ')}`);
  lines.push(
    `decisões: ${v.ownDecisions} no épico, ${decisions} nas filhas (find_decisions({ taskId: '${v.key}' }) lista por task)`,
  );
  return lines.join('\n');
}
