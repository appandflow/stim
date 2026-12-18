import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let home: string;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'stim-disk-full-')));
  vi.stubEnv('STIM_HOME', home);
  vi.resetModules();
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const fullRecords = () =>
  readFileSync(join(home, 'daemon', 'daemon.ndjson'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
    .filter((record) => record.event === 'disk_full');

test('disk_full is written once per volume every 10 minutes across processes, retried when it could not be written', async () => {
  const first = await import('../disk-full.ts');
  first.reportDiskFull('appending to daemon.ndjson', home, () => false);
  first.reportDiskFull('gc_history_fallback', home);
  first.reportDiskFull('stim ios', home);
  vi.resetModules();
  const another = await import('../disk-full.ts');
  another.reportDiskFull('stim android', home);
  expect(fullRecords()).toEqual([
    expect.objectContaining({ level: 'warn', operation: 'gc_history_fallback', volume: expect.any(String) }),
  ]);

  vi.advanceTimersByTime(10 * 60_000);
  another.reportDiskFull('stim android', home);
  expect(fullRecords().map((record) => record.operation)).toEqual(['gc_history_fallback', 'stim android']);
});

test('the inotify watch limit, which Linux also reports as ENOSPC, is not a full disk', async () => {
  const { isDiskFull } = await import('../disk-full.ts');
  const watchers = Object.assign(new Error('ENOSPC: System limit for number of file watchers reached, watch'), {
    code: 'ENOSPC',
  });
  expect(isDiskFull(watchers)).toBe(false);
  expect(isDiskFull(Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }))).toBe(true);
});
