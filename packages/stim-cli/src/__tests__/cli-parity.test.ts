import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { CliUsageError, runCli, type Op } from '../cli/define-op.ts';
import deviceCommand from '../commands/device.ts';
import doctorCommand from '../commands/doctor.ts';
import gcOp from '../commands/gc.ts';
import guideCommand from '../commands/guide.ts';
import logsOp from '../commands/logs.ts';
import portsOp from '../commands/ports.ts';
import remoteCommand from '../commands/remote.ts';
import settingsCommand from '../commands/settings.ts';
import shareCommand from '../commands/share.ts';
import statusOp from '../commands/status.ts';
import stopOp from '../commands/stop.ts';
import worktreeOp from '../commands/worktree.ts';
import iosCommand from '../commands/ios.ts';
import androidCommand from '../commands/android.ts';
import macosCommand from '../commands/macos.ts';
import agentDeviceCommand from '../commands/agent-device.ts';
import pairingsCommand from '../commands/pairings.ts';
import serveOp from '../commands/serve.ts';
import testOp from '../commands/test.ts';

const OPS = [
  statusOp,
  settingsCommand,
  guideCommand,
  portsOp,
  remoteCommand,
  logsOp,
  doctorCommand,
  gcOp,
  deviceCommand,
  shareCommand,
  stopOp,
  worktreeOp,
  iosCommand,
  androidCommand,
  macosCommand,
  pairingsCommand,
  serveOp,
  testOp,
];

interface Outcome {
  ran?: { path: string[]; args: unknown[]; options: unknown; parent: unknown };
  error?: string;
  out: string;
  err: string;
  exitCode: number;
}

function capture(): { out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => out.push(String(chunk)) > 0);
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => err.push(String(chunk)) > 0);
  return { out, err };
}

function spy(op: Op, path: string[], ran: (outcome: Outcome['ran']) => void): Op {
  const here = [...path, op.name];
  return {
    ...op,
    commands: op.commands.map((sub) => spy(sub, here, ran)),
    run: op.run && (({ args, options, parent }) => ran({ path: here, args: [...args], options, parent })),
  };
}

async function viaDefineOp(op: Op, args: string[]): Promise<Outcome> {
  const outcome: Outcome = { out: '', err: '', exitCode: 0 };
  const { out, err } = capture();
  try {
    outcome.exitCode = await runCli(
      spy(op, [], (ran) => (outcome.ran = ran)),
      args,
      { version: '9.9.9' },
    );
  } catch (error) {
    if (!(error instanceof CliUsageError)) throw error;
    outcome.error = error.message;
    outcome.exitCode = 1;
  } finally {
    vi.restoreAllMocks();
  }
  return { ...outcome, out: out.join(''), err: err.join('') };
}

afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * commander 15.0.0's outcome for each row, recorded at 7a95812da by declaring each op through commander's own API; the gc
 * rows are recorded from defineOp since gc's options changed in 2.0, and the test rows from defineOp, whose variadic
 * argument arrives as flat operands.
 */
const recorded: Record<string, Outcome> = JSON.parse(
  readFileSync(new URL('fixtures/cli-parity.json', import.meta.url), 'utf8'),
);

test.each(
  [
    ['status', '--watch', '--json', '--fresh'],
    ['status', '--jso'],
    ['status', '--json=true'],
    ['status', '--bogus', '--help'],
    ['status', 'extra', 'more'],
    ['status', '-V'],
    ['status', '-abc'],
    ['status', '--', '--json'],
    ['status', '-5'],
    ['settings'],
    ['settings', 'bogus'],
    ['settings', 'help', 'get'],
    ['settings', '--help', 'get'],
    ['settings', '--json', 'get', 'idle.minutes'],
    ['settings', 'get', 'idle.minutes', '--json', '--scope', 'machine'],
    ['settings', 'get'],
    ['settings', 'get', 'k', '--scope'],
    ['settings', 'get', 'k', '--scop', 'x'],
    ['settings', '--bogus', 'get', 'k'],
    ['settings', 'unset', 'idle.minutes', '--scope=machine', '--json'],
    ['settings', '--', 'get', 'idle.minutes', '--json'],
    ['settings', '--help'],
    ['guide', '--', '--version'],
    ['ports', '--json', 'get', 'api'],
    ['ports', 'get', 'api', '--json'],
    ['ports', '--version'],
    ['ports', 'stop', 'api', '--dry'],
    ['remote'],
    ['remote', 'ad'],
    ['remote', 'help'],
    ['remote', 'help', 'add'],
    ['remote', 'help', 'bogus'],
    ['remote', 'add', 'a', 'b'],
    ['logs', '--bogus', '--slot', 'web'],
    ['logs', '--source', 'metro', 'client', '--json'],
    ['logs', '--source', 'metro', '--source', 'client'],
    ['logs', '--source=metro', 'client'],
    ['logs', '--source', 'gc', '--tail', '-5'],
    ['logs', '--grep', '--json'],
    ['doctor', '--platform', 'web'],
    ['doctor', 'extra'],
    ['doctor', '--fix', '--platform=ios'],
    ['gc', '--pressure', 'max'],
    ['gc', '--dry-run', '--pressure', 'critical', '--json'],
    ['device', 'lock', 'ios', '--slot', 'bad/slot'],
    ['device', 'push', 'ios'],
    ['device', 'push', 'ios', '--bogus'],
    ['device', 'push', 'ios', 'extra'],
    ['device', 'lock', '--help'],
    ['device', '--help'],
    ['share', 'ios', '--view-password', '-'],
    ['share', 'ios', '--view-password', '--', 'x'],
    ['share', '--view-password', 'ios'],
    ['stop', '--slot', 'web'],
    ['stop', '--slot', 'bad/slot'],
    ['worktree', 'add', '-b', 'feature', '../wt', 'origin/main'],
    ['worktree', 'add', '../wt', '-b'],
    ['worktree', 'bogus'],
    ['ios'],
    ['ios', '--remote-build', 'mini', '--no-build-cache', '--json'],
    ['ios', '--device'],
    ['ios', '--device', '--json'],
    ['ios', '--device', '-5'],
    ['ios', '--device=', '--plan'],
    ['ios', '--wait', '5', '--no-wait'],
    ['ios', '--no-wait', '--wait', '5'],
    ['ios', '--no-wait=1'],
    ['ios', '--metro-check'],
    ['ios', '--slot', 'bad/slot'],
    ['ios', '--slot', 'web'],
    ['ios', '--remote', 'bad name'],
    ['ios', '--remote-build', ''],
    ['ios', '--remote-build', 'bad name!'],
    ['ios', '--remote', 'mini'],
    ['android', '--remote', 'bad name'],
    ['android', '--slot', 'web'],
    ['android', '--wiat', '5'],
    ['android', '--slot', 'tablet', '--remote', 'mini'],
    ['macos', '--remote-build', 'bad name!'],
    ['serve'],
    [
      'serve',
      '--port',
      '1',
      '--loopback-only',
      '--share',
      '--tailnet',
      '--service',
      '--env',
      'A=1',
      '--env',
      'B',
      '--path-prepend',
      '/a',
      '--path-prepend',
      '/b',
    ],
    ['serve', '--help'],
    ['serve', '--service=x'],
    ['test', '--', 'npx', 'jest', '--ci'],
    ['test', '--no-wait', '--wait', '30', '--', 'vitest', 'run'],
    ['test', '--remote', 'remote-only', '--', 'vitest', 'run'],
    ['test', 'jest', '--ci'],
    ['pairings', '--help'],
    ['pairings', 'list', '--help'],
  ].map((argv) => [argv]),
)('%j parses as commander parsed it', async ([name = '', ...args]) => {
  const op = OPS.find((each) => each.name === name);
  if (!op) throw new Error(`no op named ${name}`);
  expect(await viaDefineOp(op, args)).toEqual(recorded[JSON.stringify([name, ...args])]);
});

test.each([
  [['--help']],
  [['--version']],
  [['help', 'snapshot']],
  [['--json', 'snapshot', '--slot', 'phone']],
  [['snapshot', '--platform', 'ios', '--', '--json']],
])('agent-device %j reaches agent-device unchanged', async (args) => {
  let passed: unknown;
  const { out, err } = capture();
  try {
    const code = await runCli({ ...agentDeviceCommand, run: ({ args: given }) => void (passed = given) }, args, {
      version: '9.9.9',
    });
    expect(code).toBe(0);
  } finally {
    vi.restoreAllMocks();
  }
  expect(passed).toEqual(args);
  expect([out.join(''), err.join('')]).toEqual(['', '']);
});

test('help agent-device prints its usage instead of running it', async () => {
  let ran = false;
  const { out } = capture();
  try {
    await runCli({ ...agentDeviceCommand, run: () => void (ran = true) }, ['--help', 'snapshot'], {
      version: '9.9.9',
      help: true,
    });
  } finally {
    vi.restoreAllMocks();
  }
  expect(ran).toBe(false);
  expect(out.join('')).toMatch(/^Usage: stim agent-device \[args\.\.\.\]\n/);
});

test.each([['--json'], ['reverse', '8081', '--json']])(
  'ports refuses outside a project with one JSON payload (%j)',
  async (...args) => {
    const dir = mkdtempSync(join(tmpdir(), 'stim-ports-refusal-'));
    const previousExit = process.exitCode;
    vi.stubEnv('STIM_HOME', join(dir, 'state'));
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    const stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await runCli(portsOp, args, { version: 'test' });
      expect(stdout).toHaveBeenCalledTimes(1);
      expect(JSON.parse(stdout.mock.calls.map(([value]) => value).join('\n'))).toMatchObject({
        code: 'STIM_NO_PROJECT',
        message: 'No package.json was found from this directory.',
        remedy: 'Run stim ports from the workspace that owns the server.',
      });
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = previousExit;
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
