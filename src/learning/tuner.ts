import { isAutomationPath } from '../ingest/actor.ts';
import { confidenceFromVec } from '../mcp/scoreCalibration.ts';
import { benchGate, pct, suggestGate } from './confidenceGate.ts';
import { MIN_ECHO_SAMPLES, MIN_SCORE_SAMPLES, TUNING_BOUNDS, type EchoCalibration, type Grade, type Profile, type QueryLogEntry, type ScoreCalibration, type Tuning } from './types.ts';

export const MIN_SAMPLES = 30;
const MIN_HITS_PER_BUCKET = 20;
const MIN_PROJECT_ARG_QUERIES = 10;

/**
 * Fração mínima do janela que precisa carregar echo CALIBRADO pra existir
 * proposta. `calibration.ready` não serve como gate: `gradeEntry` congela
 * `echoCalibrated` no momento da gradação, e a recalibração roda DEPOIS no mesmo
 * run (ver cli/selfTune.ts). Então no run em que o echo fecha, 100% das grades
 * antigas seguem com `echoCalibrated: null` e `credit: 0` — arquivo diz ready,
 * dado ainda é zero estrutural. Medido em 2026-08-25: echo ready com 31 amostras,
 * 1 de 42 grades calibrada, 4 de 236 credits > 0, e a proposta voltou a ser
 * penalidade (0.902 em conversation). Grade velha não se conserta sozinha: o
 * checkpoint já passou por ela, precisa de `--regrade-from=all`.
 * Metade é o piso porque abaixo disso o agregado é dominado pelo fallback neutro
 * de utility 0.5 (grading/grade.ts), que empurra utility por fonte pra zero.
 */
const MIN_CALIBRATED_SHARE = 0.5;

function clamp(v: number, b: { min: number; max: number }): number {
  return Math.min(b.max, Math.max(b.min, v));
}

export interface TuningProposal {
  candidate: Tuning | null; // null = sem proposta possível
  /** Por que não houve proposta. Vai pro log do self-tune — "dados
   *  insuficientes" genérico já mandou diagnóstico pro lado errado antes. */
  blockedBy?: string;
  rationale: string;
}

/**
 * Utility média POR HIT (credit × confidence sobre todos os hits): a mesma
 * conta de cada bucket de fonte e de projeto, então é com ela que um bucket se
 * compara. A média por QUERY do profile (`lastEval.meanUtility`) é outra
 * unidade: a nota de uma busca vale pelo melhor hit dela, e a maioria dos hits
 * de uma busca boa tem credit 0. Comparado com ela todo bucket ficava abaixo da
 * média e a proposta penalizava todas as fontes, toda semana.
 */
export function hitMeanUtility(searches: Array<{ entry: QueryLogEntry; grade: Grade }>): number {
  let sum = 0;
  let hits = 0;
  for (const { entry, grade } of searches) {
    const credits = new Map(grade.hitCredits.map((c) => [c.id, c.credit]));
    for (const hit of entry.hits) {
      sum += (credits.get(hit.id) ?? 0) * grade.confidence;
      hits++;
    }
  }
  return hits > 0 ? sum / hits : 0;
}

/**
 * Tuner coadjuvante: propõe SÓ boosts de ranking bounded, nunca aplica.
 * lambda/hybridVecWeight ficam como observação textual no rationale.
 */
export function buildTuningProposal(
  graded: Array<{ entry: QueryLogEntry; grade: Grade }>,
  profile: Profile,
  current: Tuning,
  calibration: EchoCalibration | null,
  scoreCalibration: ScoreCalibration | null = null,
): TuningProposal {
  const searches = graded.filter((g) => g.entry.tool === 'search_memory');
  const n = searches.length;
  const lines: string[] = [
    '# tuning-rationale',
    '',
    `gerado em ${new Date().toISOString()} | ${n} queries graded | mean utility ${profile.lastEval.meanUtility.toFixed(2)}`,
    '',
  ];

  if (calibration) {
    lines.push(
      `## echo`,
      calibration.ready
        ? `calibrado com ${calibration.nSamples} amostras: floor=p40=${calibration.floor.toFixed(3)}, ceil=p90=${calibration.ceil.toFixed(3)}`
        : `coletando distribuição: ${calibration.nSamples}/${MIN_ECHO_SAMPLES} amostras — echo com peso 0 na utility até calibrar`,
      `percentis: ${Object.entries(calibration.percentiles).map(([k, v]) => `${k}=${v.toFixed(3)}`).join(' ')}`,
      '',
    );
  }

  // Distribuição observada de confidence: é daqui que saem os cortes do
  // CLAUDE.md ("cita se conf >= X"), em vez de número chutado.
  if (scoreCalibration) {
    lines.push('## score / confidence');
    if (scoreCalibration.ready) {
      // passa o piso da query pra confidence do rationale bater com a que o
      // search_memory reporta (min entre percentil absoluto e de margem)
      const confs = searches
        .flatMap((g) =>
          g.entry.hits.map((h) =>
            confidenceFromVec(h.vecScore, scoreCalibration, g.entry.poolVecMedian),
          ),
        )
        .filter((v): v is number => v !== null)
        .sort((a, b) => a - b);
      const q = (p: number): string => pct(confs, p)?.toFixed(2) ?? '-';
      const topConfs = searches
        .map((g) => {
          const vs = g.entry.hits.map(
            (h) => confidenceFromVec(h.vecScore, scoreCalibration, g.entry.poolVecMedian) ?? 0,
          );
          return vs.length > 0 ? Math.max(...vs) : 0;
        })
        .sort((a, b) => a - b);
      const qt = (p: number): string => pct(topConfs, p)?.toFixed(2) ?? '-';
      // gate vem de suggestGate, não recalculado aqui: é o mesmo número que o
      // primer publica (ver comentário em suggestGate)
      const gate = suggestGate(graded, scoreCalibration, benchGate());
      lines.push(
        `calibrado com ${scoreCalibration.nSamples} vec_scores | percentis vec: ${Object.entries(scoreCalibration.percentiles).map(([k, v]) => `${k}=${v.toFixed(3)}`).join(' ')}`,
        `confidence de todos os hits: p25=${q(25)} p50=${q(50)} p75=${q(75)} p90=${q(90)}`,
        `confidence do MELHOR hit por query: p25=${qt(25)} p50=${qt(50)} p75=${qt(75)} p90=${qt(90)}`,
        gate
          ? `sugestão de gate pro CLAUDE.md: forte >= ${gate.strong.toFixed(2)}, fraco entre ${gate.floor.toFixed(2)} e ${gate.strong.toFixed(2)}, ignorar < ${gate.floor.toFixed(2)}`
          : 'sugestão de gate pro CLAUDE.md: sem amostra suficiente',
        '',
      );
    } else {
      lines.push(
        `coletando: ${scoreCalibration.nSamples}/${MIN_SCORE_SAMPLES} vec_scores — search_memory devolve confidence=null até calibrar`,
        '',
      );
    }
  }

  if (n < MIN_SAMPLES) {
    lines.push(`## proposta`, '', `dados insuficientes (${n}/${MIN_SAMPLES} grades). Nenhum candidate gerado; search_memory segue com defaults/tuning atual.`);
    return {
      candidate: null,
      blockedBy: `grades insuficientes (${n}/${MIN_SAMPLES})`,
      rationale: lines.join('\n'),
    };
  }

  // Gate de echo: sem calibração pronta, `applyCalibration` devolve null e todo
  // credit por hit cai no `?? 0` (grading/grade.ts). Utility observada vira 0 por
  // construção, não por medição, e `1 + 0.3 * (0 - meanUtility)` transforma isso
  // em PENALIDADE nas fontes mais usadas. Medido em 2026-08-24: 198 hitCredits
  // todos 0, propondo 0.936 em conversation, web-panel e mobile-app, que
  // são 78% do tráfego real. Todo campo proposto abaixo (perSourceKind,
  // perProject, projectBoost) deriva de credit, então nesse estado não existe
  // proposta honesta a fazer — só `k`, que é passthrough do tuning atual.
  if (!calibration?.ready) {
    const have = calibration ? `${calibration.nSamples}/${MIN_ECHO_SAMPLES}` : 'sem amostra';
    lines.push(
      '## proposta',
      '',
      `sem proposta: echo não calibrado (${have} amostras).`,
      'Nesse estado todo credit por hit é 0 por construção, e boost derivado disso seria',
      'penalidade fabricada justamente nas fontes que você mais usa. search_memory segue',
      'com defaults/tuning atual até a calibração fechar.',
    );
    return {
      candidate: null,
      blockedBy: `echo não calibrado (${have})`,
      rationale: lines.join('\n'),
    };
  }

  // Segundo gate: calibração pronta não significa grades calibradas (ver
  // MIN_CALIBRATED_SHARE). Sem isso o run em que o echo fecha propõe penalidade.
  const nCalibrated = searches.filter((g) => g.grade.signals.echoCalibrated !== null).length;
  const calibratedShare = n > 0 ? nCalibrated / n : 0;
  if (calibratedShare < MIN_CALIBRATED_SHARE) {
    lines.push(
      '## proposta',
      '',
      `sem proposta: echo calibrado, mas só ${nCalibrated}/${n} grades carregam echo calibrado ` +
        `(${(calibratedShare * 100).toFixed(0)}%, mínimo ${MIN_CALIBRATED_SHARE * 100}%).`,
      'Grade é gravada com o echo da calibração VIGENTE naquele momento, e a recalibração roda',
      'depois: as grades anteriores ao fechamento do echo ficaram com echoCalibrated=null e',
      'credit=0. O agregado ainda é zero estrutural, então boost daqui sairia penalidade.',
      '',
      'Conserta re-gradando o histórico com a calibração de agora:',
      '```',
      'npm run self-tune -- --regrade-from=all',
      '```',
    );
    return {
      candidate: null,
      blockedBy: `grades sem echo calibrado (${nCalibrated}/${n}); rode: npm run self-tune -- --regrade-from=all`,
      rationale: lines.join('\n'),
    };
  }

  // Base de comparação na MESMA unidade dos buckets (ver hitMeanUtility).
  const meanUtility = hitMeanUtility(searches);

  // perSourceKind: boost proporcional ao desvio da média, com gate de amostra
  const perSourceKind: Record<string, number> = {};
  lines.push('## perSourceKind', `média por hit: ${meanUtility.toFixed(2)} (base de comparação de fonte e projeto)`);
  for (const [source, { meanUtility: u, n: hits }] of Object.entries(profile.sourceKindUtility)) {
    if (hits < MIN_HITS_PER_BUCKET) {
      lines.push(`- ${source}: ${hits} hits graded (< ${MIN_HITS_PER_BUCKET}), sem proposta`);
      continue;
    }
    const boost = clamp(1 + 0.3 * (u - meanUtility), TUNING_BOUNDS.perSourceKind);
    perSourceKind[source] = Number(boost.toFixed(3));
    lines.push(`- ${source}: utility ${u.toFixed(2)} vs média ${meanUtility.toFixed(2)} em ${hits} hits → boost ${boost.toFixed(3)}`);
  }

  // perProject: afinidade aprendida (aplica mesmo sem arg project)
  const perProject: Record<string, number> = {};
  lines.push('', '## perProject');
  const projHits = new Map<string, { sum: number; n: number }>();
  for (const { entry, grade } of searches) {
    const credits = new Map(grade.hitCredits.map((c) => [c.id, c.credit]));
    for (const hit of entry.hits) {
      // pasta de automação não é projeto do user: a nota das buscas dele não
      // ajusta o que os bots recebem das próprias conversas
      if (!hit.project || isAutomationPath(hit.project)) continue;
      const p = projHits.get(hit.project) ?? { sum: 0, n: 0 };
      p.sum += (credits.get(hit.id) ?? 0) * grade.confidence;
      p.n++;
      projHits.set(hit.project, p);
    }
  }
  for (const [project, { sum, n: hits }] of projHits) {
    if (hits < MIN_HITS_PER_BUCKET) continue;
    const u = sum / hits;
    const boost = clamp(1 + 0.3 * (u - meanUtility), TUNING_BOUNDS.perProject);
    perProject[project] = Number(boost.toFixed(3));
    lines.push(`- ${project}: utility ${u.toFixed(2)} em ${hits} hits → boost ${boost.toFixed(3)}`);
  }
  if (Object.keys(perProject).length === 0) lines.push('- nenhum projeto com amostra suficiente');

  // projectBoost: compara utility de hits same-repo vs cross-repo quando arg project foi usado
  let projectBoost = current.projectBoost;
  lines.push('', '## projectBoost (soft boost do arg project)');
  const withProject = searches.filter((g) => g.entry.project && !g.entry.projectStrict);
  if (withProject.length >= MIN_PROJECT_ARG_QUERIES) {
    let same = { sum: 0, n: 0 };
    let cross = { sum: 0, n: 0 };
    for (const { entry, grade } of withProject) {
      const credits = new Map(grade.hitCredits.map((c) => [c.id, c.credit]));
      for (const hit of entry.hits) {
        const bucket = hit.project === entry.project ? same : cross;
        bucket.sum += (credits.get(hit.id) ?? 0) * grade.confidence;
        bucket.n++;
      }
    }
    if (same.n >= MIN_HITS_PER_BUCKET && cross.n >= MIN_HITS_PER_BUCKET) {
      const uSame = same.sum / same.n;
      const uCross = cross.sum / cross.n;
      projectBoost = Number(clamp(1 + 0.5 * (uSame - uCross), TUNING_BOUNDS.projectBoost).toFixed(3));
      lines.push(
        `- same-repo utility ${uSame.toFixed(2)} (${same.n} hits) vs cross-repo ${uCross.toFixed(2)} (${cross.n} hits) → projectBoost ${projectBoost}`,
      );
    } else {
      lines.push(`- amostra por bucket insuficiente (same=${same.n}, cross=${cross.n}), mantém ${projectBoost}`);
    }
  } else {
    lines.push(`- só ${withProject.length} queries com arg project (< ${MIN_PROJECT_ARG_QUERIES}), mantém ${projectBoost}`);
  }

  // observações (NUNCA viram candidate): lambda / hybridVecWeight
  const reformRate = searches.filter((g) => g.grade.signals.reformulated === true).length / n;
  const zeroHitRate = searches.filter((g) => g.grade.signals.zeroHit).length / n;
  lines.push(
    '',
    '## observações (sem proposta — lambda e peso hybrid não são tunados)',
    `- taxa de reformulação: ${(reformRate * 100).toFixed(0)}%${reformRate > 0.25 ? ' (alta — considere diversity maior em queries amplas, ou queries mais específicas)' : ''}`,
    `- taxa de zero-hit: ${(zeroHitRate * 100).toFixed(0)}%${zeroHitRate > 0.15 ? ` (alta — termos problemáticos: ${profile.queryShapes.zeroHitTerms.slice(0, 5).join(', ') || '-'})` : ''}`,
    `- literal vs NL: ${profile.queryShapes.literalVsNL.lit} lit / ${profile.queryShapes.literalVsNL.nl} nl (BM25 só ativa com tokens literais)`,
  );

  const candidate: Tuning = {
    v: 1,
    updatedAt: new Date().toISOString(),
    projectBoost,
    perSourceKind,
    perProject,
    // Passthrough deliberado: o loop NÃO aprende a demoção por valor nesta fase.
    // Sem echo calibrado o credit é zero por construção, e a proposta viraria
    // penalidade fabricada justamente nas fontes mais usadas (medido em
    // 2026-08-24: 198 credits zerados propondo 0.936 em `conversation`). Numa
    // dimensão com piso 0.5 isso desligaria metade do acervo por engano.
    valueDemote: current.valueDemote,
    entityBoost: current.entityBoost,
    k: current.k,
  };

  lines.push('', '## aplicar', '', '```', 'npm run self-tune:accept', '```');
  return { candidate, rationale: lines.join('\n') };
}
