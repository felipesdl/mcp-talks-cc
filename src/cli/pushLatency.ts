import { closeDriver } from '../neo4j/driver.ts';
import { readQueryLog } from '../learning/queryLog.ts';
import { formatPushLatency, pushLatency } from '../learning/pushLatency.ts';
import { BUDGET_MS } from '../mcp/warmSocket.ts';
import { isAutomationPath, isAutomationPrompt } from '../ingest/actor.ts';
import type { QueryLogEntry } from '../learning/types.ts';

/**
 * De onde vem a cauda de latência do push (ver src/learning/pushLatency.ts).
 *
 *   npm run report:push-latency                 # o que o log gravou (últimos 30 dias)
 *   npm run report:push-latency -- --days=7
 *   npm run report:push-latency -- --bench=40   # mede agora: 1 busca fria + N quentes
 *
 * O --bench refaz, neste processo, os prompts reais mais recentes do log pelo
 * mesmo caminho do hook (searchMemory fast, k=3). A primeira busca paga a carga
 * do modelo, como um server recém-aberto ou que descarregou por ociosidade; as
 * outras medem a busca com tudo quente. Não grava nada no log.
 */

const arg = (n: string): string | undefined =>
  process.argv.find((a) => a.startsWith(`--${n}=`))?.split('=').slice(1).join('=');
const DAYS = Number(arg('days') ?? 30);
const BENCH = arg('bench') !== undefined ? Number(arg('bench')) : process.argv.includes('--bench') ? 40 : 0;

const { entries } = await readQueryLog();
const since = new Date(Date.now() - DAYS * 86_400_000).toISOString();
const human = (e: QueryLogEntry): boolean =>
  !isAutomationPath(e.callerProject ?? null) && !(e.query && isAutomationPrompt(e.query));
const window = entries.filter((e) => e.ts >= since && human(e));

if (!BENCH) {
  console.log(formatPushLatency(pushLatency(window, BUDGET_MS), `push: latência por fase, ${DAYS} dias`));
} else {
  const { searchMemory } = await import('../mcp/tools/searchMemory.ts');
  const seen = new Set<string>();
  const sample: QueryLogEntry[] = [];
  for (let i = window.length - 1; i >= 0 && sample.length < BENCH + 1; i--) {
    const e = window[i]!;
    if (e.tool !== 'push' || !e.query || seen.has(e.query)) continue;
    seen.add(e.query);
    sample.push(e);
  }
  if (sample.length < 2) {
    console.log('sem prompts de push no log pra refazer');
  } else {
    const run = async (e: QueryLogEntry): Promise<QueryLogEntry> => {
      const t0 = Date.now();
      const r = await searchMemory({
        query: e.query!,
        k: 3,
        fast: true,
        ...(e.project ? { project: e.project } : {}),
        ...(e.sessionId ? { excludeSessions: [e.sessionId] } : {}),
      });
      return { ...e, latencyMs: Date.now() - t0, ...(r.phases ? { phases: r.phases } : {}) };
    };
    const cold = await run(sample[0]!);
    const warm: QueryLogEntry[] = [];
    for (const e of sample.slice(1)) warm.push(await run(e));
    const p = cold.phases;
    console.log(
      `### busca fria (1ª do processo): ${cold.latencyMs}ms` +
        (p ? ` = carga ${p.load} + embed ${p.embed} + recall ${p.recall} + rank ${p.rank} + expand ${p.expand}` : ''),
    );
    console.log(formatPushLatency(pushLatency(warm, BUDGET_MS), `push refeito agora, modelo quente (${warm.length} prompts reais)`));
    const byLen = (lo: number, hi: number): QueryLogEntry[] => warm.filter((e) => e.query!.length >= lo && e.query!.length < hi);
    for (const [label, lo, hi] of [['< 100 chars', 0, 100], ['100-299', 100, 300], ['>= 300', 300, 1e9]] as const) {
      const xs = byLen(lo, hi);
      if (xs.length === 0) continue;
      const r = pushLatency(xs, BUDGET_MS);
      console.log(`  prompt ${label}: n=${r.n}, p50 ${r.total!.p50}ms, p90 ${r.total!.p90}ms, embed p50 ${r.phases?.embed.p50 ?? '-'}ms`);
    }
  }
}
await closeDriver();
