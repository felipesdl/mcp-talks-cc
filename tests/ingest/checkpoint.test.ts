import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// config.ts lê CACHE_DIR no load: precisa estar no ambiente antes do import.
let dir: string;
let file: string;
let sample: string;

async function load(tag: string) {
  return (await import(`../../src/ingest/checkpoint.ts?${tag}`)) as typeof import('../../src/ingest/checkpoint.ts');
}

describe('ingest checkpoint', () => {
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mcp-talks-checkpoint-'));
    process.env.CACHE_DIR = dir;
    file = join(dir, 'checkpoint.json');
    sample = join(dir, 'session.jsonl');
    await writeFile(sample, '{"type":"user"}\n');
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('grava JSON válido e não deixa arquivo temporário', async () => {
    const cp = await load('valid');
    await cp.markIngested(sample);
    await cp.save();
    const parsed = JSON.parse(await readFile(file, 'utf8')) as Record<string, { sha256: string }>;
    assert.equal(typeof parsed[sample]?.sha256, 'string');
    assert.deepEqual((await readdir(dir)).filter((f) => f.endsWith('.tmp')), []);
  });

  it('troca o arquivo por rename em vez de truncar no lugar', async () => {
    const cp = await load('rename');
    await cp.markIngested(sample);
    await cp.save();
    const before = (await stat(file)).ino;
    await cp.save();
    // inode novo = arquivo novo no lugar do antigo; escrita no lugar manteria o
    // inode e passaria por um estado de 0 bytes.
    assert.notEqual((await stat(file)).ino, before);
  });

  it('checkpoint de 0 bytes vira estado vazio e o próximo save conserta', async () => {
    await writeFile(file, '');
    const cp = await load('empty');
    assert.equal(await cp.isUnchanged(sample), false);
    await cp.markIngested(sample);
    await cp.save();
    assert.equal(await (await load('reread')).isUnchanged(sample), true);
  });
});
