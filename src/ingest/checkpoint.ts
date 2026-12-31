import { readFile, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { config } from '../config.ts';
import { writeAtomic } from '../learning/fsUtil.ts';

const FILE = join(config.paths.cacheDir, 'checkpoint.json');

type Entry = { mtimeMs: number; sha256: string; ingestedAt: string };
type CheckpointMap = Record<string, Entry>;

let _state: CheckpointMap | null = null;

async function load(): Promise<CheckpointMap> {
  if (_state) return _state;
  let raw: string | null = null;
  try {
    raw = await readFile(FILE, 'utf8');
  } catch {
    // sem arquivo: primeiro run nesta máquina
  }
  if (raw === null) {
    _state = {};
    return _state;
  }
  try {
    _state = JSON.parse(raw) as CheckpointMap;
  } catch {
    // Não dá pra recuperar, mas não pode passar em silêncio: checkpoint vazio
    // significa reler todas as sessões, e isso tem que aparecer no ingest.log.
    console.error(`[ingest] checkpoint ilegível (${raw.length} bytes), relendo tudo: ${FILE}`);
    _state = {};
  }
  return _state!;
}

/**
 * Grava por tmp + rename, nunca em cima do arquivo. O handler de SIGTERM do
 * ingest chama isto com o processo já morrendo: com `writeFile` direto, um
 * abort entre o truncate e a escrita deixava o checkpoint com 0 bytes e o run
 * seguinte relia todas as sessões.
 */
export async function save(): Promise<void> {
  if (!_state) return;
  await writeAtomic(FILE, JSON.stringify(_state, null, 2));
}

export type Fingerprint = { mtimeMs: number; sha256: string };

async function hashFile(path: string): Promise<Fingerprint> {
  const [st, content] = await Promise.all([stat(path), readFile(path)]);
  const sha256 = createHash('sha256').update(content).digest('hex');
  return { mtimeMs: st.mtimeMs, sha256 };
}

/** Returns true if file is unchanged since last ingest. */
export async function isUnchanged(path: string): Promise<boolean> {
  const state = await load();
  const prev = state[path];
  if (!prev) return false;
  const st = await stat(path).catch(() => null);
  if (!st) return false;
  if (st.mtimeMs === prev.mtimeMs) return true;
  // mtime differs — confirm via hash
  const { sha256 } = await hashFile(path);
  return sha256 === prev.sha256;
}

/**
 * Snapshot do arquivo pra gravar no checkpoint. Tirar ANTES de ler o conteúdo:
 * se o arquivo crescer (sessão viva) ou sumir durante parse+embed, o checkpoint
 * fica com a versão antiga e o próximo run re-ingere, em vez de marcar como
 * visto um conteúdo que nunca entrou no grafo.
 */
export function fingerprint(path: string): Promise<Fingerprint> {
  return hashFile(path);
}

export async function markIngested(path: string, print?: Fingerprint): Promise<void> {
  const state = await load();
  const { mtimeMs, sha256 } = print ?? (await hashFile(path));
  state[path] = { mtimeMs, sha256, ingestedAt: new Date().toISOString() };
}
