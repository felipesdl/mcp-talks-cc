import type { Session } from 'neo4j-driver';
import { config } from '../config.ts';
import { isAutomationPath } from '../ingest/actor.ts';

/**
 * A que repo uma decisão destilada pertence.
 *
 * O default é o repo da sessão (cwd). Isso erra quando a sessão roda num
 * diretório que não é repo nenhum e fala de vários: um agente de review numa
 * pasta de automação, ou uma conversa aberta na raiz do workspace. Medido: a
 * pasta de um bot de review era o maior "repo" do grafo em decisões, e nenhuma
 * delas ganhava o boost de projeto quando a pessoa trabalhava no repo de verdade.
 *
 * Nesses casos (sessão "hub") o repo sai da evidência do próprio item, nesta
 * ordem: o que o modelo declarou, os arquivos que o item cita, o nome do repo
 * no texto. Sem evidência única, fica o da sessão.
 */

export interface KnownRepo {
  name: string;
  path: string;
}

export type AttributionSource = 'model' | 'files' | 'text' | 'session-links';

/** Sessão cujo cwd não é um repo: pasta de automação ou a raiz do workspace. */
export function isHubProject(path: string | null | undefined): boolean {
  if (!path) return false;
  return isAutomationPath(path) || path === config.paths.codeHome;
}

/** Projetos que são repo de verdade, do mais usado pro menos (1 por nome). */
export async function knownRepos(s: Session): Promise<KnownRepo[]> {
  const r = await s.run(
    `MATCH (p:Project) WHERE p.name IS NOT NULL
     OPTIONAL MATCH (p)-[:HAS_SESSION]->(se:Session)
     WITH p, count(se) AS n, EXISTS { (p)-[:HAS_DOC]->() } AS docs
     WHERE n >= 2 OR docs
     RETURN p.name AS name, p.path AS path ORDER BY n DESC`,
  );
  const out: KnownRepo[] = [];
  const seen = new Set<string>();
  for (const rec of r.records) {
    const name = rec.get('name') as string;
    const path = rec.get('path') as string;
    if (name.length < 3 || seen.has(name) || isHubProject(path)) continue;
    seen.add(name);
    out.push({ name, path });
  }
  return out;
}

/** Repos dos arquivos citados (caminho relativo ao repo, como o modelo devolve). */
export async function reposOfFiles(s: Session, files: string[]): Promise<string[]> {
  if (files.length === 0) return [];
  const r = await s.run(
    `UNWIND $files AS fp
     MATCH (f:File) WHERE f.path = fp OR f.path ENDS WITH ('/' + fp)
     RETURN collect(DISTINCT f.repo) AS repos`,
    { files },
  );
  return (r.records[0]?.get('repos') as string[]) ?? [];
}

const escapeRe = (x: string): string => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Nomes de repo conhecidos que aparecem no texto como token inteiro. */
export function reposMentioned(text: string, repos: readonly KnownRepo[]): KnownRepo[] {
  return repos.filter((r) => new RegExp(`(?<![\\w-])${escapeRe(r.name)}(?![\\w-])`).test(text));
}

const PR_URL_RE = /github\.com\/[\w.-]+\/([\w.-]+)\/pull\/\d+/g;
const PR_SHORT_RE = /(?:^|[\s(])([A-Za-z][\w.-]{2,60})#\d{1,6}\b/g;

/** Repos conhecidos citados por link ou referência de PR (`repo#12`) no texto. */
export function reposLinked(text: string, repos: readonly KnownRepo[]): KnownRepo[] {
  const byName = new Map(repos.map((r) => [r.name, r]));
  const found = new Set<KnownRepo>();
  for (const re of [PR_URL_RE, PR_SHORT_RE]) {
    re.lastIndex = 0;
    for (const m of text.matchAll(re)) {
      const repo = byName.get(m[1]!);
      if (repo) found.add(repo);
    }
  }
  return [...found];
}

/**
 * Repo de um item de sessão hub, ou null quando a evidência não é única (o
 * caller mantém o da sessão). Só aceita repo conhecido: nome inventado pelo
 * modelo não cria projeto.
 */
export function pickDecisionRepo(args: {
  itemRepo?: string | null;
  fileRepos: readonly string[];
  text: string;
  repos: readonly KnownRepo[];
}): { repo: KnownRepo; by: AttributionSource } | null {
  const byName = new Map(args.repos.map((r) => [r.name, r]));
  const declared = args.itemRepo ? byName.get(args.itemRepo.trim()) : undefined;
  if (declared) return { repo: declared, by: 'model' };
  const fromFiles = [...new Set(args.fileRepos)].map((n) => byName.get(n)).filter((r): r is KnownRepo => !!r);
  if (fromFiles.length === 1) return { repo: fromFiles[0]!, by: 'files' };
  const mentioned = reposMentioned(args.text, args.repos);
  if (mentioned.length === 1) return { repo: mentioned[0]!, by: 'text' };
  return null;
}
