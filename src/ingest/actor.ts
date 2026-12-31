import { config } from '../config.ts';

/**
 * Quem conduz a sessão. `automation` = aberta por agendador ou orquestrador
 * (bot que roda de hora em hora, agente disparado por outro agente).
 *
 * Por que existe: num mês medido, 92% das sessões eram de automação. Elas
 * entravam no denominador da adoção (que saía 5% com o uso real perto de 78%),
 * diluíam correção por prompt e viravam "projeto quente" no primer. O conteúdo
 * delas continua indexado e buscável; o que muda é quem conta como pessoa nas
 * métricas e quem recebe ponteiro de push.
 */
export type SessionActor = 'human' | 'automation';

/** Caminho igual a uma pasta de automação ou dentro dela (nunca só prefixo de nome). */
export function isAutomationPath(
  path: string | null | undefined,
  dirs: readonly string[] = config.automation.dirs,
): boolean {
  if (!path) return false;
  return dirs.some((d) => path === d || path.startsWith(`${d}/`));
}

/** Prompt que é o disparo do agendador, não fala de pessoa. */
export function isAutomationPrompt(
  text: string | null | undefined,
  prefixes: readonly string[] = config.automation.promptPrefixes,
): boolean {
  if (!text) return false;
  const t = text.trimStart();
  return prefixes.some((p) => t.startsWith(p));
}

export function actorOf(
  session: { projectPath: string | null; firstPrompt: string | null },
  dirs: readonly string[] = config.automation.dirs,
  prefixes: readonly string[] = config.automation.promptPrefixes,
): SessionActor {
  return isAutomationPath(session.projectPath, dirs) || isAutomationPrompt(session.firstPrompt, prefixes)
    ? 'automation'
    : 'human';
}

/** Filtro Cypher pra sessão de pessoa. Sessão sem `actor` (grafo antigo) conta como pessoa. */
export const HUMAN_SESSION = (alias: string): string => `coalesce(${alias}.actor, 'human') = 'human'`;
