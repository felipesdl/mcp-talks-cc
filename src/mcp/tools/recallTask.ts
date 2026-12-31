import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { withSession } from '../../neo4j/driver.ts';
import { logToolUse } from '../../learning/queryLog.ts';
import { resolveCallerSession } from '../callerSession.ts';
import { toToolError } from '../../domain/errors.ts';
import { taskKeyFromSlug } from '../../ingest/entities.ts';
import { familyOf } from '../../epics/family.ts';
import { epicView, formatEpicView, type EpicView } from '../../epics/epicView.ts';
import { day, projectName, withStructured } from '../output.ts';

/**
 * Índice estrutural de uma task: epic, irmãs por repo, decisões, planos e
 * arquivos. Sem snippet nenhum, de propósito: custa ~300 tokens contra os
 * milhares de um search_memory, e o drill-in vem depois, dirigido
 * (find_decisions, get_session_transcript, search_memory com a key).
 */

const inputSchema = {
  taskKey: z.string().min(3).describe('Jira key of a task or of an epic, e.g. EDC-1234.'),
};

interface TaskRecall {
  task: string;
  repos: Array<{ repo: string; sessions: number }>;
  lastSeenAt: string | null;
  epic: { key: string; title: string | null; bucket: boolean; childRepos: string[]; relates: string[] } | null;
  siblings: Array<{ key: string; repos: string[]; sessions: number }>;
  decisions: { own: number; family: number };
  plans: string[];
  files: Array<{ key: string; writes: number }>;
  prs: Array<{ key: string; state: string; replaces: string[] }>;
  folder: string | null;
  aliases: string[];
  /** Só quando a key é um épico com filhas: o mapa inteiro (ver epicView.ts). */
  epicView?: EpicView;
}

export async function recallTask(raw: string): Promise<TaskRecall | null> {
  const key = taskKeyFromSlug(raw) ?? raw;
  return withSession(async (s) => {
    const t = await s.run(
      `MATCH (t:Task {key: $key})
       OPTIONAL MATCH (t)-[ip:IN_PROJECT]->(p:Project)
       WITH t, collect({repo: p.path, sessions: ip.sessions}) AS repos
       RETURN t.lastSeenAt AS last, repos`,
      { key },
    );
    if (!t.records[0]) return null;
    const fam = await familyOf(s, key);

    let epic: TaskRecall['epic'] = null;
    let siblings: TaskRecall['siblings'] = [];
    if (fam.epic) {
      const e = await s.run(
        `MATCH (p:Task {key: $ek}) OPTIONAL MATCH (p)-[:RELATES]->(o:Task)
         RETURN p.childRepos AS repos, collect(o.key) AS rel`,
        { ek: fam.epic.key },
      );
      epic = {
        ...fam.epic,
        childRepos: ((e.records[0]?.get('repos') as string[]) ?? []).map((r) => projectName(r)),
        relates: (e.records[0]?.get('rel') as string[]) ?? [],
      };
      const sib = await s.run(
        `UNWIND $keys AS k MATCH (x:Task {key: k})
         OPTIONAL MATCH (x)-[ip:IN_PROJECT]->(p:Project)
         RETURN k AS key, collect(p.path) AS repos, coalesce(x.sessionCount, 0) AS n`,
        { keys: fam.siblings },
      );
      siblings = sib.records
        .map((r) => ({ key: r.get('key') as string, repos: (r.get('repos') as string[]).map((x) => projectName(x)), sessions: Number(r.get('n')) }))
        .sort((a, b) => b.sessions - a.sessions);
    }

    const famKeys = [...fam.siblings, ...(fam.epic ? [fam.epic.key] : [])];
    const d = await s.run(
      `OPTIONAL MATCH (d1:Decision {status: 'active'})-[:ON_TASK]->(:Task {key: $key})
       WITH count(DISTINCT d1) AS own
       OPTIONAL MATCH (d2:Decision {status: 'active'})-[:ON_TASK]->(f:Task) WHERE f.key IN $fam
       RETURN own, count(DISTINCT d2) AS family`,
      { key, fam: famKeys },
    );
    const pl = await s.run(
      `MATCH (pl:Plan) WHERE (pl)-[:ABOUT_TASK]->(:Task {key: $key})
         OR (pl)-[:PLANNED_IN]->(:Session)-[:ON_TASK]->(:Task {key: $key})
       RETURN DISTINCT pl.slug AS slug LIMIT 5`,
      { key },
    );
    const fl = await s.run(
      `MATCH (:Task {key: $key})-[r:TOUCHES]->(f:File)
       RETURN f.key AS key, r.writes AS writes ORDER BY r.writes DESC LIMIT 6`,
      { key },
    );
    const prq = await s.run(
      `MATCH (pr:PullRequest)-[:FOR_TASK]->(:Task {key: $key})
       OPTIONAL MATCH (pr)-[:REPLACES]->(old:PullRequest)
       WITH pr, collect(old.number) AS replaces
       RETURN pr.key AS key, pr.state AS state, replaces
       ORDER BY pr.createdAt`,
      { key },
    );
    const fq = await s.run(
      `MATCH (f:TaskFolder)-[:FOR_TASK]->(:Task {key: $key})
       RETURN f.path AS path, f.present AS present, f.aliases AS aliases
       ORDER BY coalesce(f.present, false) DESC LIMIT 1`,
      { key },
    );
    const fr = fq.records[0];
    const view = await epicView(s, key);
    return {
      ...(view ? { epicView: view } : {}),
      prs: prq.records.map((r) => ({
        key: r.get('key') as string,
        state: r.get('state') as string,
        replaces: ((r.get('replaces') as unknown[]) ?? []).map((n) => `#${String(n)}`),
      })),
      folder: fr && fr.get('present') ? (fr.get('path') as string) : null,
      aliases: fr ? ((fr.get('aliases') as string[] | null) ?? []) : [],
      task: key,
      repos: (t.records[0].get('repos') as Array<{ repo: string | null; sessions: unknown }>)
        .filter((r) => r.repo)
        .map((r) => ({ repo: projectName(r.repo), sessions: Number(r.sessions ?? 0) })),
      lastSeenAt: t.records[0].get('last') as string | null,
      epic,
      siblings,
      decisions: { own: Number(d.records[0]?.get('own') ?? 0), family: Number(d.records[0]?.get('family') ?? 0) },
      plans: pl.records.map((r) => r.get('slug') as string).filter(Boolean),
      files: fl.records.map((r) => ({ key: r.get('key') as string, writes: Number(r.get('writes') ?? 0) })),
    };
  });
}

export function formatTaskRecall(r: TaskRecall): string {
  // key de épico: o mapa das filhas, e embaixo o que está pendurado no próprio épico
  if (r.epicView) {
    const lines = [formatEpicView(r.epicView)];
    if (r.repos.length) lines.push(`sessões no próprio épico: ${r.repos.map((x) => `${x.repo} ${x.sessions}s`).join(', ')}`);
    if (r.folder) lines.push(`pasta: ${r.folder}${r.aliases.length ? ` (antes: ${r.aliases.join(', ')})` : ''}`);
    if (r.plans.length) lines.push(`planos: ${r.plans.join(', ')}`);
    return lines.join('\n');
  }
  const lines: string[] = [];
  const repos = r.repos.map((x) => `${x.repo} ${x.sessions}s`).join(', ') || 'sem sessão';
  lines.push(`${r.task}: ${repos}, última ${day(r.lastSeenAt)}`);
  if (r.epic) {
    lines.push(
      `epic ${r.epic.key}${r.epic.title ? ` ${r.epic.title}` : ''}${r.epic.bucket ? ' [balde: irmãs sem relação]' : ''}` +
        `${r.epic.childRepos.length ? ` | filhas em ${r.epic.childRepos.join(', ')}` : ''}` +
        `${r.epic.relates.length ? ` | relacionados ${r.epic.relates.join(', ')}` : ''}`,
    );
    if (r.siblings.length) {
      const more = r.siblings.length - 8;
      lines.push(
        `irmãs: ${r.siblings.slice(0, 8).map((x) => `${x.key} (${x.repos.join('/') || '-'})`).join(', ')}` +
          (more > 0 ? ` (+${more}; recall_task({ taskKey: '${r.epic.key}' }) mostra o épico inteiro)` : ''),
      );
    }
  } else {
    lines.push('epic: não identificado na memória');
  }
  const st: Record<string, string> = { OPEN: 'aberto', MERGED: 'mergeado', CLOSED: 'fechado' };
  if (r.prs.length) {
    lines.push(
      `PRs: ${r.prs
        .map((p) => `${p.key} ${st[p.state] ?? p.state}${p.replaces.length ? ` (substitui ${p.replaces.join(',')})` : ''}`)
        .join(', ')}`,
    );
  }
  if (r.folder) lines.push(`pasta: ${r.folder}${r.aliases.length ? ` (antes: ${r.aliases.join(', ')})` : ''}`);
  lines.push(`decisões: ${r.decisions.own} da task, ${r.decisions.family} da família (find_decisions({ taskId: '${r.task}' }))`);
  if (r.plans.length) lines.push(`planos: ${r.plans.join(', ')}`);
  // repo:nome, sem o caminho: o caminho inteiro custava ~60 tokens por arquivo
  const short = (k: string): string => `${k.split(':')[0]}:${k.split('/').pop()}`;
  if (r.files.length) lines.push(`arquivos: ${r.files.slice(0, 4).map((f) => `${short(f.key)} (${f.writes})`).join(', ')}`);
  return lines.join('\n');
}

export function registerRecallTaskTool(server: McpServer): void {
  server.registerTool(
    'recall_task',
    {
      description:
        'Structural index of a Jira task from memory, no snippets (~300 tokens): repos and sessions, parent epic with sibling tasks in other repos (front/back of the same feature), PRs (state, which closed PR each one replaces), the live task folder, decision counts, plans and most-written files. Use it first when a task key comes up, then drill in with find_decisions / search_memory. Given an EPIC key it returns the whole epic in one call instead: every child task grouped by repo with sessions, last activity, PR states and decision count, plus the children never worked on. Working a whole epic: call it once with the epic key, not once per child.',
      inputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async (args) => {
      try {
        // adoção (workflowMetrics): só registra que foi chamada
        logToolUse('recall_task', resolveCallerSession(), args.taskKey, 0, 0);
        const r = await recallTask(args.taskKey);
        const text = r ? formatTaskRecall(r) : `nada na memória sobre ${args.taskKey}.`;
        return withStructured({ content: [{ type: 'text', text }] }, r ?? {});
      } catch (e) {
        const err = toToolError(e);
        return withStructured(
          { isError: true, content: [{ type: 'text', text: `recall_task ${err.errorType}: ${err.message}` }] },
          err,
        );
      }
    },
  );
}
