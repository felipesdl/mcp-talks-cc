/**
 * Corte da conversa em trechos pra destilação.
 *
 * A destilação lia os primeiros 24 mil caracteres de entrega da sessão, uma
 * vez. Servia quando sessão era uma task; com sessão de épico inteiro (milhares
 * de mensagens, dias aberta) ficava quase tudo de fora. Medido em 60 dias: 42
 * de 119 sessões passavam do teto, só 47% do texto de entrega era lido, e 51
 * tinham crescido depois de destiladas sem nunca serem relidas.
 *
 * Cada chamada agora pega um trecho a partir de um cursor (`distilledUpTo`, o
 * timestamp da última mensagem já lida) e devolve até onde foi. Sessão grande
 * vira vários trechos, um por rodada; sessão que cresce ganha trecho novo.
 */

export interface SegmentMessage {
  role: string;
  text: string;
  ts: string;
}

export interface Segment {
  text: string;
  /** timestamp da última mensagem consumida (lida ou descartada), null se não havia nenhuma */
  upTo: string | null;
  /** ficou mensagem depois do corte */
  more: boolean;
}

export const SEGMENT_MAX_CHARS = 24_000;
const MAX_HUMAN_TURNS = 15;
const MIN_TURN_CHARS = 20;

/**
 * `head` são blocos que abrem o trecho (planos, só no primeiro). `clean` tira
 * wrappers do harness. Pedido do humano entra com até 600 chars e no máximo 15
 * por trecho (restrições moram ali, mas colagem longa não); entrega do
 * assistant com até 1500.
 */
export function buildSegment(
  msgs: readonly SegmentMessage[],
  head: readonly string[] = [],
  clean: (t: string) => string = (t) => t,
  maxChars = SEGMENT_MAX_CHARS,
): Segment {
  let text = '';
  for (const h of head) {
    if (text.length + h.length > maxChars) break;
    text += `${h}\n\n`;
  }
  let humans = 0;
  let upTo: string | null = null;
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i]!;
    const t = clean(m.text);
    let part: string | null = null;
    if (t.length >= MIN_TURN_CHARS) {
      if (m.role === 'user') {
        if (++humans <= MAX_HUMAN_TURNS) part = `## USER\n${t.slice(0, 600)}`;
      } else {
        part = `## ASSISTANT\n${t.slice(0, 1500)}`;
      }
    }
    if (part) {
      // não coube: este fica pro próximo trecho. O 1º sempre entra, senão um
      // cabeçalho grande travaria o cursor no mesmo lugar pra sempre.
      if (text.length + part.length > maxChars && upTo !== null) return { text, upTo, more: true };
      text += `${part.slice(0, maxChars)}\n\n`;
    }
    upTo = m.ts;
  }
  return { text, upTo, more: false };
}
