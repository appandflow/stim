import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lastWrittenFor } from '../stimd/logs/interruption.ts';

test('a resumed stream backfills after its last app error, not before it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stim-log-interruption-'));
  try {
    const file = join(dir, 'device.ndjson');
    const records = [
      { ts: 1, src: 'device', streamId: 's', msg: 'app ready' },
      { ts: 2, src: 'device', streamId: 's', event: 'app_error', level: 'error', msg: 'Renderer Error: boom' },
      { ts: 3, src: 'device', streamId: 's', event: 'collector_stopped', msg: 'stopped' },
    ];
    writeFileSync(file, records.map((record) => JSON.stringify(record)).join('\n') + '\n');
    expect(await lastWrittenFor(file, 's')).toEqual({ line: 2, record: 3 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
