import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, test } from 'vitest';

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'stim-cli-removed-env-'));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const cli = fileURLToPath(new URL('../../bin/cli.ts', import.meta.url));
const run = (args: string[], env: NodeJS.ProcessEnv, cwd?: string) =>
  spawnSync(process.execPath, [cli, ...args], {
    cwd,
    env: { ...process.env, STIM_HOME: home, ...env },
    encoding: 'utf8',
    timeout: 60_000,
  });

test('a command the daemon governs refuses while STIM_MAINTENANCE is set, naming STIM_DAEMON', () => {
  const refused = run(['gc', '--json'], { STIM_MAINTENANCE: 'off' });
  expect(refused.status).toBe(1);
  expect(JSON.parse(refused.stdout)).toEqual({
    code: 'STIM_BAD_ARG',
    message: expect.stringContaining('STIM_MAINTENANCE (maintenance.mode) was removed; use STIM_DAEMON'),
    remedy: expect.stringContaining('Unset STIM_MAINTENANCE'),
  });
  expect(refused.stderr).toContain('STIM_BAD_ARG: STIM_MAINTENANCE (maintenance.mode) was removed');
});

test('a command the daemon does not govern still runs with a removed variable set', () => {
  const read = run(['settings', 'get', 'daemon.mode'], { STIM_MAINTENANCE: 'off', STIM_DAEMON: 'report' });
  expect(read.status).toBe(0);
  expect(read.stdout.trim()).toBe('report');
});

test.each([
  ['maintenance.mode off', { maintenance: { mode: 'off' } }, 'stim settings set daemon.mode off', 'maintenance.mode'],
  [
    'maintenance.mode report',
    { maintenance: { mode: 'report' } },
    'stim settings set daemon.mode report',
    'maintenance.mode',
  ],
])(
  'a governed command refuses while the machine config holds %s, naming the commands that migrate it',
  (_, machine, set, unset) => {
    writeFileSync(join(home, 'config.json'), JSON.stringify({ version: 2, projects: {}, repos: {}, ...machine }));
    const refused = run(['gc', '--json'], { STIM_DAEMON: '' });
    expect(refused.status).toBe(1);
    const payload = JSON.parse(refused.stdout);
    expect(payload.code).toBe('STIM_BAD_ARG');
    expect(payload.remedy).toContain(`\`${set}\``);
    expect(payload.remedy).toContain(`stim settings unset ${unset} --scope machine`);
  },
);

test.skipIf(process.platform === 'win32')(
  'a command run from a removed directory says so instead of reporting a crash',
  () => {
    const gone = join(home, 'gone');
    const result = spawnSync(
      'sh',
      ['-c', 'mkdir "$1" && cd "$1" && rmdir "$1" && exec "$2" "$3" status', 'sh', gone, process.execPath, cli],
      {
        env: { ...process.env, STIM_HOME: home },
        encoding: 'utf8',
        timeout: 60_000,
      },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('The current working directory no longer exists');
    expect(result.stderr).not.toContain('Unexpected error');
  },
);
