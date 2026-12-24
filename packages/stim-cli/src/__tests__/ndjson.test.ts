import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseNdjsonText, createNdjsonWriter, createTieredNdjsonWriter } from '../ndjson.ts';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'stim-ndjson-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('createNdjsonWriter', () => {
  test.skipIf(process.platform === 'win32')('a new log and a wider logs directory end up owner-only', () => {
    const logs = join(dir, 'logs');
    mkdirSync(logs, { mode: 0o755 });
    chmodSync(logs, 0o755);
    const file = join(logs, 'metro.ndjson');
    const w = createNdjsonWriter(file);
    expect(w.write({ src: 'metro', level: 'info', msg: 'hello' })).toBe(true);
    w.close();
    expect(statSync(logs).mode & 0o777).toBe(0o700);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  test('exposes the running drop count without closing', () => {
    const blocker = join(dir, 'logs');
    writeFileSync(blocker, 'file');
    const w = createNdjsonWriter(join(blocker, 'metro.ndjson'));
    w.write({ src: 'metro', level: 'error', msg: 'boom' });
    expect(w.dropped).toBe(1);
    expect(w.written).toBe(0);
    w.close();
  });

  test('drops an unserializable record instead of throwing', () => {
    const file = join(dir, 'metro.ndjson');
    const w = createNdjsonWriter(file);
    const circular: Record<string, unknown> = { src: 'metro', level: 'info', msg: 'loop' };
    circular.self = circular;
    expect(w.write(circular)).toBe(false);
    w.write({ src: 'metro', level: 'info', msg: 'fine' });
    const stats = w.close();
    expect(stats.written).toBe(1);
    expect(stats.dropped).toBe(1);
    expect(parseNdjsonText(readFileSync(file, 'utf-8')).map((r) => r.msg)).toEqual(['fine']);
  });

  test('with reportFailures a failing log logs what it dropped when it recovers', () => {
    const file = join(dir, 'daemon.ndjson');
    mkdirSync(file);
    {
      const w = createNdjsonWriter(file, { reportFailures: true });
      expect(w.write({ msg: 'lost 1' })).toBe(false);
      expect(w.write({ msg: 'lost 2' })).toBe(false);
      rmSync(file, { recursive: true });
      expect(w.write({ msg: 'back' })).toBe(true);
      w.close();
    }
    const records = parseNdjsonText(readFileSync(file, 'utf-8'));
    expect(records.map((r) => r.event ?? r.msg)).toEqual(['back', 'log_writer_dropped']);
    expect(records[1]).toMatchObject({ dropped: 2 });
  });
});

test('a tiered log keeps actions taken long-term and drops a zero-byte build output deletion that repeats its target, unless its size walk timed out', () => {
  const file = join(dir, 'daemon.ndjson');
  const writer = createTieredNdjsonWriter(file);
  const action = (bytes: number, minutes: number, why = 'a cleaner kept it') => ({
    src: 'stimd',
    level: 'info',
    event: 'pressure_action',
    msg: `rung 1: did delete build outputs /w/target (${bytes}K freed): ${why} ${minutes} minutes ago`,
    kind: 'delete-build-outputs',
    target: '/w/target',
    outcome: 'done',
    bytes,
  });
  const dormant = {
    src: 'stimd',
    level: 'info',
    event: 'pressure_action',
    msg: 'rung 4: did dormant stage /w (0K freed): no owned device to delete; archived its logs',
    kind: 'dormant-stage',
    target: '/w',
    outcome: 'done',
    bytes: 0,
  };
  writer.write({ src: 'stimd', level: 'debug', event: 'daemon_tick', msg: 'tick' });
  writer.write(action(0, 868));
  writer.write(action(0, 869));
  writer.write(action(0, 870, 'in use by a build'));
  writer.write(action(4096, 871));
  writer.write(action(0, 872));
  writer.write({ ...action(0, 873), partial: true });
  writer.write(dormant);
  writer.write(dormant);
  writer.write({ src: 'stimd', level: 'info', event: 'daemon_started', msg: 'started' });
  writer.close();
  const read = (path: string) =>
    readFileSync(path, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
  expect(
    read(file).map((record) => `${record.event} ${record.bytes ?? ''}${record.partial ? ' partial' : ''}`),
  ).toEqual([
    'pressure_action 4096',
    'pressure_action 0 partial',
    'pressure_action 0',
    'pressure_action 0',
    'daemon_started ',
  ]);
  expect(read(join(dir, 'daemon-recent.ndjson')).map((record) => record.msg)).toEqual([
    'tick',
    expect.stringContaining('a cleaner kept it 868'),
    expect.stringContaining('in use by a build'),
    expect.stringContaining('a cleaner kept it 872'),
  ]);
});
