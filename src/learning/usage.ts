import type { QueryLogEntry } from './types.ts';

/**
 * Métricas de USO, separadas da utility.
 *
 * A pergunta "a memória está sendo consultada ao longo da conversa?" não se
 * responde com grade: grade só existe pra busca que aconteceu. Antes disto o
 * único jeito de ver adoção era cruzar query-log com o grafo na mão (medido em
 * 2026-09-29: 53 de 150 sessões com busca, 35%).
 */

/** Janela pra casar um push com um expand do mesmo id. */
const PUSH_EXPAND_WINDOW_MS = 30 * 60 * 1000;

export interface UsageStats {
  windowDays: number;
  sessionsInWindow: number | null;
  sessionsWithSearch: number;
  /** sessões com busca OU ponteiro expandido ÷ sessões na janela */
  adoption: number | null;
  searches: number;
  searchesPerActiveSession: number;
  expands: number;
  /** undelivered: ponteiro que passou no gate mas não chegou no hook (prazo/curl desistiu). */
  pushes: { evaluated: number; fired: number; undelivered: number; expanded: number; expandRate: number | null };
  /**
   * O que ficou FORA da conta acima por ser de automação (src/ingest/actor.ts).
   * Opcional: profile gravado antes deste campo segue válido.
   */
  automation?: { sessions: number | null; searches: number; pushesEvaluated: number; pushesFired: number };
}

export interface UsageOptions {
  /** Entrada do log que é de sessão de automação. Sem isto, tudo conta como pessoa. */
  isAutomation?: (e: QueryLogEntry) => boolean;
  /** Sessões de automação na janela, só pra reportar. */
  automationSessions?: number | null;
}

/**
 * `sessionsInWindow` é o denominador da adoção e tem que ser de PESSOA: sessão
 * de automação aberta de hora em hora derruba a taxa sem dizer nada sobre uso.
 */
export function usageStats(
  entries: QueryLogEntry[],
  windowStartIso: string,
  windowDays: number,
  sessionsInWindow: number | null,
  opts: UsageOptions = {},
): UsageStats {
  const inWindow = entries.filter((e) => e.ts >= windowStartIso);
  const isAuto = opts.isAutomation ?? ((): boolean => false);
  const auto = inWindow.filter(isAuto);
  const win = inWindow.filter((e) => !isAuto(e));
  const searches = win.filter((e) => e.tool === 'search_memory');
  const expands = win.filter((e) => e.tool === 'expand_hits');
  const pushes = win.filter((e) => e.tool === 'push');
  const fired = pushes.filter((p) => p.hits.length > 0);

  let expanded = 0;
  const activeSessions = new Set(searches.map((e) => e.sessionId).filter((s): s is string => !!s));
  for (const p of fired) {
    const id = p.hits[0]!.id;
    const t = Date.parse(p.ts);
    const hit = expands.some(
      (x) =>
        x.sessionId === p.sessionId &&
        Date.parse(x.ts) > t &&
        Date.parse(x.ts) - t <= PUSH_EXPAND_WINDOW_MS &&
        (x.refChunkIds ?? []).includes(id),
    );
    if (hit) {
      expanded++;
      if (p.sessionId) activeSessions.add(p.sessionId);
    }
  }

  const withSearch = new Set(searches.map((e) => e.sessionId).filter(Boolean)).size;
  return {
    windowDays,
    sessionsInWindow,
    sessionsWithSearch: withSearch,
    adoption: sessionsInWindow ? activeSessions.size / sessionsInWindow : null,
    searches: searches.length,
    searchesPerActiveSession: withSearch > 0 ? searches.length / withSearch : 0,
    expands: expands.length,
    pushes: {
      evaluated: pushes.length,
      fired: fired.length,
      undelivered: pushes.filter((p) => p.delivered === false).length,
      expanded,
      expandRate: fired.length > 0 ? expanded / fired.length : null,
    },
    ...(opts.isAutomation
      ? {
          automation: {
            sessions: opts.automationSessions ?? null,
            searches: auto.filter((e) => e.tool === 'search_memory').length,
            pushesEvaluated: auto.filter((e) => e.tool === 'push').length,
            pushesFired: auto.filter((e) => e.tool === 'push' && e.hits.length > 0).length,
          },
        }
      : {}),
  };
}

export function usageSection(u: UsageStats): string {
  const pct = (v: number | null): string => (v === null ? '-' : `${(v * 100).toFixed(0)}%`);
  return [
    '## uso',
    `- adoção: ${pct(u.adoption)} das ${u.sessionsInWindow ?? '?'} sessões de pessoa em ${u.windowDays}d (busca ou ponteiro expandido); meta >= 70%`,
    `- buscas: ${u.searches} em ${u.sessionsWithSearch} sessões (${u.searchesPerActiveSession.toFixed(1)}/sessão ativa)`,
    `- expand_hits: ${u.expands} chamadas`,
    `- push: ${u.pushes.fired} ponteiros de ${u.pushes.evaluated} prompts avaliados, ${u.pushes.expanded} expandidos (${pct(u.pushes.expandRate)}); abaixo de 25% o gate está frouxo` +
      (u.pushes.undelivered > 0 ? `; ${u.pushes.undelivered} passaram no gate e não chegaram (prazo do hook)` : ''),
    ...(u.automation
      ? [
          `- automação, fora da conta: ${u.automation.sessions ?? '?'} sessões, ${u.automation.searches} buscas, ` +
            `${u.automation.pushesFired} ponteiros de ${u.automation.pushesEvaluated} prompts`,
        ]
      : []),
    '',
  ].join('\n');
}
