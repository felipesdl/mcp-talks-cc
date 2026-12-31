import type { QueryLogEntry } from './types.ts';

/**
 * De onde vem a cauda de latência do push por prompt.
 *
 * O hook tem prazo curto e o ponteiro que passa do prazo é descartado, então a
 * pergunta que importa antes de mexer em prazo é: o estouro é espera pelo
 * modelo (server frio, ou descarregado por ociosidade) ou é a busca em si?
 * Lê as fases que o push grava no query-log (`phases`).
 */

export type Phase = 'load' | 'embed' | 'recall' | 'rank' | 'expand';
export const PHASES: Phase[] = ['load', 'embed', 'recall', 'rank', 'expand'];

export interface PushLatencyReport {
  budgetMs: number;
  /** pushes por prompt na janela (com e sem fases) */
  n: number;
  total: { p50: number; p90: number; p99: number } | null;
  overBudget: number;
  /** só os que têm fases gravadas */
  withPhases: number;
  phases: Record<Phase, { p50: number; p90: number }> | null;
  over: {
    n: number;
    /** esperou carga do modelo */
    cold: number;
    /** caberia no orçamento sem a carga */
    fitsWithoutLoad: number;
    /** fase mais cara de cada estouro, fora a carga */
    dominant: Record<Exclude<Phase, 'load'>, number>;
  } | null;
  /** quente (sem carga): quantos estouram mesmo assim */
  warm: { n: number; over: number; p50: number; p90: number } | null;
  /**
   * Por tempo desde o push anterior da mesma sessão. Funciona em log sem
   * fases: o modelo descarrega depois de `idleMin` parado, então o balde
   * "parado" é onde a recarga aparece.
   */
  byGap: Array<{ label: string; n: number; over: number; p50: number; p90: number }>;
}

export function pct(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[i]!;
}

const asc = (xs: number[]): number[] => [...xs].sort((a, b) => a - b);

function gapBuckets(pushes: readonly QueryLogEntry[], budgetMs: number, idleMin: number): PushLatencyReport['byGap'] {
  const labels = ['1º push da sessão', '< 1 min', `1 a ${idleMin} min`, `parado > ${idleMin} min`];
  const buckets: number[][] = labels.map(() => []);
  const last = new Map<string, number>();
  for (const e of [...pushes].sort((a, b) => a.ts.localeCompare(b.ts))) {
    if (!e.sessionId) continue;
    const at = Date.parse(e.ts);
    const prev = last.get(e.sessionId);
    last.set(e.sessionId, at);
    const gapMin = prev === undefined ? null : (at - prev) / 60_000;
    buckets[gapMin === null ? 0 : gapMin < 1 ? 1 : gapMin <= idleMin ? 2 : 3]!.push(e.latencyMs);
  }
  return labels
    .map((label, i) => {
      const xs = asc(buckets[i]!);
      return { label, n: xs.length, over: xs.filter((x) => x > budgetMs).length, p50: pct(xs, 50), p90: pct(xs, 90) };
    })
    .filter((b) => b.n > 0);
}

export function pushLatency(entries: readonly QueryLogEntry[], budgetMs: number, idleMin = 15): PushLatencyReport {
  // push por arquivo não busca (query null): fica fora
  const pushes = entries.filter((e) => e.tool === 'push' && e.query !== null);
  const lat = asc(pushes.map((e) => e.latencyMs));
  const timed = pushes.filter((e) => e.phases);
  const report: PushLatencyReport = {
    budgetMs,
    n: pushes.length,
    total: lat.length ? { p50: pct(lat, 50), p90: pct(lat, 90), p99: pct(lat, 99) } : null,
    overBudget: pushes.filter((e) => e.latencyMs > budgetMs).length,
    withPhases: timed.length,
    phases: null,
    over: null,
    warm: null,
    byGap: gapBuckets(pushes, budgetMs, idleMin),
  };
  if (timed.length === 0) return report;

  report.phases = Object.fromEntries(
    PHASES.map((ph) => {
      const xs = asc(timed.map((e) => e.phases![ph]));
      return [ph, { p50: pct(xs, 50), p90: pct(xs, 90) }];
    }),
  ) as Record<Phase, { p50: number; p90: number }>;

  const over = timed.filter((e) => e.latencyMs > budgetMs);
  const dominant = { embed: 0, recall: 0, rank: 0, expand: 0 };
  for (const e of over) {
    const ph = e.phases!;
    const top = (['embed', 'recall', 'rank', 'expand'] as const).reduce((a, b) => (ph[b] > ph[a] ? b : a));
    dominant[top]++;
  }
  report.over = {
    n: over.length,
    cold: over.filter((e) => e.phases!.load > 0).length,
    fitsWithoutLoad: over.filter((e) => e.phases!.load > 0 && e.latencyMs - e.phases!.load <= budgetMs).length,
    dominant,
  };

  const warm = timed.filter((e) => e.phases!.load === 0);
  const wl = asc(warm.map((e) => e.latencyMs));
  report.warm = warm.length
    ? { n: warm.length, over: warm.filter((e) => e.latencyMs > budgetMs).length, p50: pct(wl, 50), p90: pct(wl, 90) }
    : null;
  return report;
}

const share = (a: number, b: number): string => (b === 0 ? '-' : `${Math.round((100 * a) / b)}%`);

export function formatPushLatency(r: PushLatencyReport, title = 'push: latência por fase'): string {
  const out = [`### ${title} (orçamento ${r.budgetMs}ms)`];
  if (!r.total) return [...out, '  sem push na janela'].join('\n');
  out.push(
    `  ${r.n} pushes | total p50 ${r.total.p50}ms, p90 ${r.total.p90}ms, p99 ${r.total.p99}ms | acima do orçamento: ${r.overBudget} (${share(r.overBudget, r.n)})`,
  );
  if (r.byGap.length > 1) {
    out.push('  por tempo desde o push anterior da sessão:');
    for (const b of r.byGap) {
      out.push(`    ${b.label.padEnd(20)} n=${String(b.n).padStart(4)}  p50 ${String(b.p50).padStart(5)}ms  p90 ${String(b.p90).padStart(5)}ms  estouram ${share(b.over, b.n)}`);
    }
  }
  if (!r.phases || !r.over) return [...out, '  nenhum com fases gravadas ainda (o log passa a ter a partir desta versão)'].join('\n');
  out.push(`  com fases: ${r.withPhases}`);
  for (const ph of PHASES) out.push(`    ${ph.padEnd(7)} p50 ${String(r.phases[ph].p50).padStart(5)}ms  p90 ${String(r.phases[ph].p90).padStart(5)}ms`);
  out.push(
    `  estouros: ${r.over.n} | esperaram carga do modelo: ${r.over.cold} (${share(r.over.cold, r.over.n)}), dos quais ${r.over.fitsWithoutLoad} caberiam sem ela`,
  );
  const d = r.over.dominant;
  out.push(`  fase mais cara nos estouros (fora a carga): embed ${d.embed}, recall ${d.recall}, rank ${d.rank}, expand ${d.expand}`);
  if (r.warm) out.push(`  modelo quente: ${r.warm.n} pushes, p50 ${r.warm.p50}ms, p90 ${r.warm.p90}ms, estouram ${r.warm.over} (${share(r.warm.over, r.warm.n)})`);
  return out.join('\n');
}
