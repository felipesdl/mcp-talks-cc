// Loop de auto-avaliação: grada queries do query-log (echo/reformulação/drill-in),
// recomputa profile + primer e PROPÕE tuning.candidate.json (nunca aplica —
// promoção é manual via `npm run self-tune:accept`).
// Disparado pelo session-ingest.sh depois do ingest; idempotente e com lock.
import { appendFile, open, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { withSession, closeDriver } from '../neo4j/driver.ts';
import { learningPaths } from '../learning/paths.ts';
import { readQueryLog } from '../learning/queryLog.ts';
import { readJson, readJsonl, writeAtomic } from '../learning/fsUtil.ts';
import { gradeEntry } from '../learning/grading/grade.ts';
import { calibrateEcho } from '../learning/grading/echo.ts';
import { buildProfile } from '../learning/profile.ts';
import { buildPrimer, type PendingCandidateInfo } from '../learning/primer.ts';
import { buildTuningProposal } from '../learning/tuner.ts';
import { getTuning, sanitizeTuning, setTuningOverride, tuningEquals } from '../mcp/tuning.ts';
import { benchNotWorse, readEvalCases, runRecallBench } from '../learning/recallBench.ts';
import { mergedScoreCalibration } from '../learning/scoreSamples.ts';
import { usageSection, usageStats } from '../learning/usage.ts';
import { isAutomationPath, isAutomationPrompt } from '../ingest/actor.ts';
import { selectGradable, type GradeMode } from '../learning/grading/select.ts';
import { gradeSchema, MIN_ECHO_SAMPLES, MIN_SCORE_SAMPLES, type EchoCalibration, type Grade, type QueryLogEntry, type Tuning, type TuningRejection } from '../learning/types.ts';

const SETTLE_MS = 45 * 60 * 1000; // espera sinais de follow-up + ingest do transcript
const LOCK_STALE_MS = 30 * 60 * 1000;
const WINDOW_DAYS = 30;
const MAX_GRADES_PER_RUN = 200; // cap de CPU por sessão (embedding local)

async function acquireLock(): Promise<boolean> {
  try {
    const fh = await open(learningPaths.selfTuneLock, 'wx');
    await fh.writeFile(JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
    await fh.close();
    return true;
  } catch {
    const st = await stat(learningPaths.selfTuneLock).catch(() => null);
    if (st && Date.now() - st.mtimeMs > LOCK_STALE_MS) {
      // lock velho de processo morto — assume
      await rm(learningPaths.selfTuneLock, { force: true });
      return acquireLock();
    }
    return false;
  }
}

interface GradeCheckpoint {
  lastGradedTs: string;
}

// `--regrade-from=all` (ou um ISO) re-grada queries já gradadas. Serve pra
// quando o grader em si muda ou estava quebrado: grade antiga com sinal nulo
// não se conserta sozinha, o checkpoint já passou por ela.
const { values: cliArgs } = parseArgs({
  options: { 'regrade-from': { type: 'string' } },
  allowPositionals: true,
});
// `window` = na janela que o tuner lê (WINDOW_DAYS), só a grade sem echo
// calibrado: é o que o hook roda 1x por semana. Grade gravada antes de a
// calibração do echo fechar fica com echoCalibrated nulo pra sempre e o tuner
// para de propor. Ver selectGradable.
const regradeArg = cliArgs['regrade-from'];
const mode: GradeMode =
  regradeArg === undefined
    ? { kind: 'new' }
    : regradeArg === 'window'
      ? { kind: 'stale', sinceTs: new Date(Date.now() - WINDOW_DAYS * 86_400_000).toISOString() }
      : { kind: 'from', ts: regradeArg === 'all' ? '' : regradeArg };

/** Mantém 1 grade por queryTs (a mais recente), senão regrade duplica amostra. */
function dedupeGrades(grades: Grade[]): Grade[] {
  const byTs = new Map<string, Grade>();
  for (const g of grades) {
    const prev = byTs.get(g.queryTs);
    if (!prev || g.ts >= prev.ts) byTs.set(g.queryTs, g);
  }
  return [...byTs.values()];
}

/**
 * Candidate só vira pendência se não piorar o gabarito (learning/recallBench.ts).
 * Sem gabarito, passa: o comportamento anterior (proposta sempre cobrada) segue
 * valendo pra quem não montou o eval. O resultado vai pro rationale.
 */
let benchNote = '';
async function candidatePassesBench(candidate: Tuning): Promise<boolean> {
  const cases = readEvalCases();
  if (!cases) {
    benchNote = '## bench do candidate\nsem gabarito (recall-eval.jsonl), proposta não validada.\n';
    return true;
  }
  // searchMemory() chamado direto não passa pelo handler da tool, então o
  // bench não entra no query-log (não envenena a calibração).
  try {
    const current = await runRecallBench(cases);
    setTuningOverride(sanitizeTuning(candidate));
    const cand = await runRecallBench(cases);
    const ok = benchNotWorse(cand, current);
    const f = (r: { recallAtK: number; mrr: number }): string => `r@8=${(r.recallAtK * 100).toFixed(1)}% MRR=${r.mrr.toFixed(3)}`;
    benchNote = `## bench do candidate\natual ${f(current)} | candidate ${f(cand)} → ${ok ? 'ok, pode aplicar' : 'PIORA, descartado'}\n`;
    return ok;
  } finally {
    setTuningOverride(null);
  }
}

async function main(): Promise<void> {
  if (!(await acquireLock())) {
    console.log('[self-tune] outra instância rodando, saindo.');
    return;
  }
  try {
    const stored =
      (await readJson<GradeCheckpoint>(learningPaths.gradeCheckpoint)) ?? { lastGradedTs: '' };
    if (mode.kind === 'from') console.log(`[self-tune] regrade a partir de "${mode.ts || 'início'}"`);
    if (mode.kind === 'stale') console.log(`[self-tune] regrade do que está sem echo desde ${mode.sinceTs}`);
    const { entries } = await readQueryLog(0);
    const priorGrades = dedupeGrades(
      (await readJsonl<Grade>(learningPaths.grades)).filter(
        (g) => gradeSchema.safeParse(g).success,
      ),
    );
    const calibration = await readJson<EchoCalibration>(learningPaths.echoCalibration);

    // gradáveis: search_memory, fora da janela de settling, depois do checkpoint
    const settled = new Date(Date.now() - SETTLE_MS).toISOString();
    const gradable = selectGradable({
      entries,
      priorGrades,
      storedTs: stored.lastGradedTs,
      settledTs: settled,
      mode,
      max: MAX_GRADES_PER_RUN,
    });
    // `from` recomeça o checkpoint no ponto pedido (a rodada seguinte continua
    // dali); nos outros modos ele só anda pra frente, senão regradar uma busca
    // antiga faria a próxima rodada regradar tudo depois dela.
    let checkpointTs = mode.kind === 'from' ? mode.ts : stored.lastGradedTs;

    const newGrades: Grade[] = [];
    if (gradable.length > 0) {
      console.log(`[self-tune] gradando ${gradable.length} queries...`);
      await withSession(async (s) => {
        for (const entry of gradable) {
          const later = entries.filter((e) => e.ts > entry.ts);
          try {
            const grade = await gradeEntry(s, entry, later, calibration);
            newGrades.push(grade);
            await appendFile(learningPaths.grades, JSON.stringify(grade) + '\n');
            // checkpoint avança por entrada graded (crash-safe)
            if (entry.ts > checkpointTs) {
              checkpointTs = entry.ts;
              await writeAtomic(
                learningPaths.gradeCheckpoint,
                JSON.stringify({ lastGradedTs: entry.ts }, null, 2),
              );
            }
          } catch (e) {
            console.error(`[self-tune] grade falhou em ${entry.ts}:`, e instanceof Error ? e.message : e);
          }
        }
      });
    } else {
      console.log('[self-tune] nada novo pra gradar.');
    }

    // newGrades vence prior no mesmo queryTs (regrade sobrescreve)
    const allGrades = dedupeGrades([...priorGrades, ...newGrades]).sort((a, b) =>
      a.queryTs.localeCompare(b.queryTs),
    );

    // regrade deixa linhas velhas no jsonl; reescreve o arquivo já deduplicado
    if (mode.kind !== 'new' && newGrades.length > 0) {
      await writeFile(
        learningPaths.grades,
        allGrades.map((g) => JSON.stringify(g)).join('\n') + '\n',
      );
    }

    // recalibra echo com TODAS as observações (iterativo: grades novas usaram a calibração antiga)
    const echoRaws = allGrades
      .map((g) => g.signals.echoRaw)
      .filter((v): v is number => v !== null);
    const newCalibration = calibrateEcho(echoRaws, MIN_ECHO_SAMPLES);
    await writeAtomic(learningPaths.echoCalibration, JSON.stringify(newCalibration, null, 2));

    // calibração de score: CDF empírica de vec_score (e da margem sobre o piso
    // da query) que dá sentido ao `confidence` do search_memory. Últimas N
    // amostras reais + probe sintético, sem janela de tempo: ver
    // src/learning/scoreSamples.ts pro porquê.
    const scoreCalibration = mergedScoreCalibration(entries);
    await writeAtomic(
      learningPaths.scoreCalibration,
      JSON.stringify(scoreCalibration, null, 2),
    );

    // janela trailing p/ profile/tuner
    const windowStart = new Date(Date.now() - WINDOW_DAYS * 24 * 3600 * 1000).toISOString();
    const entryByTs = new Map<string, QueryLogEntry>(entries.map((e) => [e.ts, e]));
    const graded = allGrades
      .filter((g) => g.queryTs >= windowStart)
      .map((g) => ({ grade: g, entry: entryByTs.get(g.queryTs) }))
      .filter((x): x is { grade: Grade; entry: QueryLogEntry } => x.entry !== undefined);

    // Denominador da adoção: sessão de PESSOA, ativa na janela e com conversa
    // (sessão aberta e fechada sem mensagem não teve onde buscar). A de
    // automação sai da conta e é reportada à parte.
    const sessionCounts = await withSession(async (s) => {
      const r = await s.run(
        `MATCH (se:Session) WHERE coalesce(se.endedAt, se.startedAt) >= $w
         RETURN sum(CASE WHEN coalesce(se.actor, 'human') = 'human' AND se.messageCount > 2 THEN 1 ELSE 0 END) AS human,
                [x IN collect(CASE WHEN se.actor = 'automation' THEN se.id END) WHERE x IS NOT NULL] AS automationIds`,
        { w: windowStart },
      );
      const rec = r.records[0];
      return { human: Number(rec?.get('human') ?? 0), automationIds: new Set((rec?.get('automationIds') as string[]) ?? []) };
    }).catch(() => null);
    const automationIds = sessionCounts?.automationIds ?? new Set<string>();
    // Pelo id (grafo) e pelo cwd/prompt (log): sessão recente demais pra ter
    // sido ingerida ainda não tem `actor`, mas o caminho já diz o que ela é.
    const isAutomation = (e: QueryLogEntry): boolean =>
      (!!e.sessionId && automationIds.has(e.sessionId)) ||
      isAutomationPath(e.callerProject) ||
      (e.tool === 'push' && isAutomationPrompt(e.query));
    const usage = usageStats(entries, windowStart, WINDOW_DAYS, sessionCounts?.human ?? null, {
      isAutomation,
      automationSessions: sessionCounts ? automationIds.size : null,
    });
    const crossRules = await withSession(async (s) => {
      const r = await s.run(
        `MATCH (d:Decision { status: 'active', scope: 'cross' }) WHERE d.kind IN ['rule', 'gotcha']
         RETURN d.kind AS kind, d.text AS text, d.repo AS repo ORDER BY d.createdAt DESC LIMIT 4`,
      );
      return r.records.map((rec) => ({ kind: rec.get('kind') as string, text: rec.get('text') as string, repo: rec.get('repo') as string | null }));
    }).catch(() => []);
    const correctionRules = await withSession(async (s) => {
      const r = await s.run(
        `MATCH (d:Decision { status: 'active', source: 'correction' }) WHERE coalesce(d.coveredBySkill, false) = false
         RETURN d.text AS text, d.correctionCount AS n, d.correctionSessions AS ss, d.skill AS skill, d.where AS w
         ORDER BY d.correctionCount DESC LIMIT 3`,
      );
      return r.records.map((rec) => ({
        text: rec.get('text') as string,
        count: Number(rec.get('n') ?? 0),
        sessions: Number(rec.get('ss') ?? 0),
        skill: rec.get('skill') as string | null,
        where: rec.get('w') as string | null,
      }));
    }).catch(() => []);
    const workflow = await readFile(join(learningPaths.cacheDir, 'workflow-metrics.jsonl'), 'utf8')
      .then((raw) => {
        const rows = raw.split('\n').filter(Boolean).map((l) => JSON.parse(l) as { at: string; label: string | null; summary: Record<string, unknown>; baseline?: Record<string, unknown> | null });
        const last = rows[rows.length - 1];
        const zero = rows.find((r) => r.label === 'marco-zero') ?? null;
        // `baseline` do snapshot é o marco zero recalculado com as definições de
        // hoje; snapshot antigo não tem, cai no resumo gravado na época.
        return last ? { at: last.at, summary: last.summary, baseline: last.baseline ?? zero?.summary ?? null } : null;
      })
      .catch(() => null);
    const profile = { ...buildProfile(graded, WINDOW_DAYS, scoreCalibration), usage, crossRules, correctionRules, workflow };
    await writeAtomic(learningPaths.profile, JSON.stringify(profile, null, 2));

    // candidate antes do primer: o primer avisa sobre pendência de tuning
    const { candidate, rationale, blockedBy } = buildTuningProposal(
      graded,
      profile,
      getTuning(),
      newCalibration,
      scoreCalibration,
    );
    await writeAtomic(learningPaths.tuningRationale, `${rationale}\n\n${usageSection(usage)}`);
    const rejection = await readJson<TuningRejection>(learningPaths.tuningRejected);
    let pendingCandidate: PendingCandidateInfo | null = null;
    if (candidate && tuningEquals(sanitizeTuning(candidate), getTuning())) {
      // Proposta idêntica ao tuning já aplicado não é pendência. Sem esse ramo,
      // todo run pós-accept regenera o mesmo candidate e o primer cobra um
      // accept que já aconteceu.
      await rm(learningPaths.tuningCandidate, { force: true });
      console.log(
        `[self-tune] candidate == tuning aplicado (${graded.length} grades), nada a promover. Detalhe: ${learningPaths.tuningRationale}`,
      );
    } else if (
      candidate &&
      rejection &&
      tuningEquals(sanitizeTuning(candidate), sanitizeTuning(rejection.tuning))
    ) {
      // Mesma proposta já recusada: não vira pendência de novo. Sem esse ramo o
      // reject não gruda, porque o candidate é regenerado a cada run.
      await rm(learningPaths.tuningCandidate, { force: true });
      console.log(
        `[self-tune] candidate == proposta recusada em ${rejection.rejectedAt} (${graded.length} grades), sem cobrança. Detalhe: ${learningPaths.tuningRationale}`,
      );
    } else if (candidate && !(await candidatePassesBench(candidate))) {
      // Fase 7: o grader ainda é proxy fraco (echo mede tema, não uso). Proposta
      // que piora o gabarito não vira cobrança no primer; fica só no log.
      await rm(learningPaths.tuningCandidate, { force: true });
      console.log(`[self-tune] candidate piora o bench:recall, descartado. Detalhe: ${learningPaths.tuningRationale}`);
    } else if (candidate) {
      // mesmo conteúdo do run anterior -> preserva updatedAt p/ o primer mostrar a idade real da pendência
      await appendFile(learningPaths.tuningRationale, `\n${benchNote}`);
      const prev = await readJson<Tuning>(learningPaths.tuningCandidate);
      const sameContent =
        prev &&
        JSON.stringify({ ...prev, updatedAt: '' }) === JSON.stringify({ ...candidate, updatedAt: '' });
      if (sameContent && prev) candidate.updatedAt = prev.updatedAt;
      await writeAtomic(learningPaths.tuningCandidate, JSON.stringify(candidate, null, 2));
      pendingCandidate = { proposedAt: candidate.updatedAt, nGrades: graded.length };
      console.log(
        `[self-tune] candidate proposto (${graded.length} grades). Revisar: ${learningPaths.tuningRationale} | aplicar: npm run self-tune:accept`,
      );
    } else {
      await rm(learningPaths.tuningCandidate, { force: true });
      console.log(
        `[self-tune] sem candidate: ${blockedBy ?? 'motivo não informado'} (${graded.length} grades). Detalhe: ${learningPaths.tuningRationale}`,
      );
    }

    const primer = buildPrimer(profile, pendingCandidate);
    if (primer) {
      await writeAtomic(learningPaths.primer, primer);
    } else {
      console.log('[self-tune] sem dado aprendido ainda — primer não gerado.');
    }
    console.log(
      `[self-tune] done: +${newGrades.length} grades, mean utility ${profile.lastEval.meanUtility.toFixed(2)}, ` +
        `echo ${newCalibration.ready ? 'calibrado' : `${newCalibration.nSamples}/${MIN_ECHO_SAMPLES}`}, ` +
        `score ${scoreCalibration.ready ? 'calibrado' : `${scoreCalibration.nSamples}/${MIN_SCORE_SAMPLES}`}`,
    );
  } finally {
    await unlink(learningPaths.selfTuneLock).catch(() => {});
    await closeDriver();
  }
}

await main();
