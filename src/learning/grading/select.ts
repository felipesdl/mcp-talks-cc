import type { Grade, QueryLogEntry } from '../types.ts';

/**
 * Quais buscas o self-tune grada nesta rodada.
 *
 * - `new`: só o que veio depois do checkpoint (rodada normal do hook).
 * - `from`: tudo depois de um instante, gradado ou não. É o conserto manual pra
 *   quando o grader muda (`--regrade-from=all` ou um ISO).
 * - `stale`: o que é novo MAIS o que está na janela sem echo calibrado. É o que
 *   o hook roda 1x por semana. Regradar a janela inteira custava ~18s por busca
 *   em prioridade baixa (40 min pra 138 buscas, segurando o lock do ingest), e
 *   só a grade sem echo precisa de conserto: ela foi gravada antes de a
 *   calibração fechar e o checkpoint já passou por ela.
 */
export type GradeMode = { kind: 'new' } | { kind: 'from'; ts: string } | { kind: 'stale'; sinceTs: string };

export function selectGradable(args: {
  entries: readonly QueryLogEntry[];
  priorGrades: readonly Grade[];
  /** checkpoint gravado: última busca já gradada */
  storedTs: string;
  /** só grada busca mais velha que isto (espera follow-up e ingest do transcript) */
  settledTs: string;
  mode: GradeMode;
  max: number;
}): QueryLogEntry[] {
  const { mode, storedTs } = args;
  const hasEcho = new Map(args.priorGrades.map((g) => [g.queryTs, g.signals.echoCalibrated !== null]));
  const wanted = (e: QueryLogEntry): boolean => {
    if (mode.kind === 'from') return e.ts > mode.ts;
    if (e.ts > storedTs) return true;
    return mode.kind === 'stale' && e.ts >= mode.sinceTs && hasEcho.get(e.ts) !== true;
  };
  return args.entries
    .filter((e) => e.tool === 'search_memory' && e.ts <= args.settledTs && wanted(e))
    .sort((a, b) => a.ts.localeCompare(b.ts))
    .slice(0, args.max);
}
