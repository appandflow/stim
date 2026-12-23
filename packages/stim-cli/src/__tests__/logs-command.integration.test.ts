import assert from 'node:assert';
import { type ChildProcess, spawn } from 'node:child_process';
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type NdjsonRecord, parseNdjsonLine } from '../ndjson.ts';
import { workspaceDir, workspaceLogsDir } from '../workspace/paths.ts';
import logsOp, {
  ERRORS_PRINT_CAP,
  formatRecord,
  formatTime,
  formatStackFrame,
  parseTail,
  validateLevel,
  validateSources,
} from '../commands/logs.ts';
import { getConfigPath, upsertProject } from '../workspace/config.ts';
import { resetExecutor, setExecutor } from '../exec.ts';
import * as processIdentity from '../process-identity.ts';
import { captureProcessIdentity, inspectProcessIdentity } from '../process-identity.ts';
import { readWorkspaceState, writeWorkspaceState } from '../workspace/workspace-state.ts';

function parsedMsgs(lines: string[]): unknown[] {
  return lines.map((l) => {
    const record = parseNdjsonLine(l);
    assert(record);
    return record.msg;
  });
}

describe('formatting', () => {
  test('formatTime renders local wall clock to the millisecond', async () => {
    const ts = Date.UTC(2026, 7, 25, 12, 34, 56, 789);
    const d = new Date(ts);
    const pad = (n: number, w = 2) => String(n).padStart(w, '0');
    const expected = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
    expect(formatTime(ts)).toBe(expected);
    expect(formatTime(ts)).toMatch(/^\d{2}:\d{2}:\d{2}\.\d{3}$/);
  });

  test('formatTime renders a record with no usable ts without crashing', async () => {
    expect(formatTime(undefined)).toBe('--:--:--.---');
    expect(formatTime('nope')).toBe('--:--:--.---');
  });

  test('formatStackFrame degrades when fields are missing', async () => {
    expect(formatStackFrame({ file: 'src/App.js', line: 12 })).toBe('at src/App.js:12');
    expect(formatStackFrame({ fn: 'render' })).toBe('at render');
    expect(formatStackFrame({})).toBe(null);
  });

  test('stack frames follow the message, indented', async () => {
    const line = formatRecord({
      ts: 0,
      src: 'client',
      level: 'error',
      msg: 'redbox',
      stack: [
        { file: 'src/App.js', line: 12, column: 3, fn: 'render' },
        { file: 'src/index.js', line: 1, column: 1 },
      ],
    });
    const lines = line.split('\n');
    expect(lines.length).toBe(3);
    expect(lines[0]).toMatch(/redbox$/);
    expect(lines[1]).toBe('    at render (src/App.js:12:3)');
    expect(lines[2]).toBe('    at src/index.js:1:1');
  });

  test('a multi-line message keeps its own lines, indented under the first', async () => {
    const line = formatRecord({ ts: 0, src: 'metro', level: 'error', msg: 'first\nsecond' });
    const lines = line.split('\n');
    expect(lines[0]).toMatch(/first$/);
    expect(lines[1]).toBe('    second');
  });

  test('a record missing src or msg still renders', async () => {
    const line = formatRecord({ ts: 0, level: 'info' });
    expect(line).toMatch(/^\d{2}:\d{2}:\d{2}\.\d{3} info /);
  });

  test('formatRecord paints only the level, and defaults to no colour', async () => {
    const line = formatRecord({ ts: 0, src: 'metro', level: 'warn', msg: 'hm' }, { paint: (t) => `<${t}>` });
    expect(line).toMatch(/<warn >/);
    expect(formatRecord({ ts: 0, src: 'metro', level: 'warn', msg: 'hm' }).includes('<')).toBe(false);
  });
});

describe('option validation', () => {
  test('parseTail accepts a non-negative integer', async () => {
    expect(parseTail('50')).toEqual({ n: 50 });
    expect(parseTail('0')).toEqual({ n: 0 });
  });

  test('parseTail rejects garbage with a message instead of NaN', async () => {
    for (const bad of ['abc', '-1', '1.5', '', ' ']) {
      const r = parseTail(bad);
      expect(r.n).toBe(undefined);
      expect(r.error).toMatch(/--tail/);
    }
  });

  test('validateSources accepts the Contract-1 sources and rejects a typo', async () => {
    expect(validateSources(['metro', 'client'])).toEqual({ sources: ['metro', 'client'] });
    expect(validateSources(undefined)).toEqual({ sources: undefined });
    const r = validateSources(['metrro']);
    expect(r.sources).toBe(undefined);
    expect(r.error).toMatch(/metrro/);
    expect(r.error).toMatch(/metro, client, device, build, agent/);
  });

  test('validateSources expands all to every Contract-1 source', async () => {
    expect(validateSources(['all'])).toEqual({
      sources: ['metro', 'client', 'device', 'build', 'agent', 'maintenance', 'placement'],
    });
    expect(validateSources(['client', 'all'])).toEqual({
      sources: ['metro', 'client', 'device', 'build', 'agent', 'maintenance', 'placement'],
    });
    expect(validateSources(['metrro']).error).toMatch(/or all/);
  });

  test('validateSources takes gc alone, keeps it out of all, and refuses it beside other sources', async () => {
    expect(validateSources(['gc'])).toEqual({ sources: ['gc'] });
    expect(validateSources(['all']).sources).not.toContain('gc');
    expect(validateSources(['gc', 'metro']).error).toMatch(/cannot be combined/);
    expect(validateSources(['gc', 'all']).error).toMatch(/cannot be combined/);
  });

  test('validateSources takes builds alone, keeps it out of all, and refuses it beside other sources', async () => {
    expect(validateSources(['builds'])).toEqual({ sources: ['builds'] });
    expect(validateSources(['all']).sources).not.toContain('builds');
    expect(validateSources(['builds', 'metro']).error).toMatch(/cannot be combined/);
    expect(validateSources(['builds', 'gc']).error).toMatch(/cannot be combined/);
  });

  test('validateLevel accepts the Contract-1 levels and names the valid set otherwise', async () => {
    expect(validateLevel('warn')).toEqual({ level: 'warn' });
    const r = validateLevel('loud');
    expect(r.level).toBe(undefined);
    expect(r.error).toMatch(/debug/);
    expect(r.error).toMatch(/fatal/);
  });
});

describe('logs command', () => {
  let tmpHome: string;
  let project: string;
  let logsDir: string;
  let cwd: string;
  let out: string[];
  let errOut: string[];
  let exitCode: string | number | null | undefined;
  let origLog: typeof console.log;
  let origError: typeof console.error;
  let origExit: typeof process.exit;

  beforeEach(() => {
    tmpHome = mkdtempSync(join(tmpdir(), 'stim-logscmd-home-'));
    process.env.STIM_HOME = tmpHome;
    project = realpathSync.native(mkdtempSync(join(tmpdir(), 'stim-logscmd-')));
    writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'demo' }));
    logsDir = workspaceLogsDir(project);
    mkdirSync(logsDir, { recursive: true });
    cwd = process.cwd();
    process.chdir(project);

    out = [];
    errOut = [];
    exitCode = null;
    origLog = console.log;
    origError = console.error;
    origExit = process.exit;
    console.log = (...a) => out.push(a.join(' '));
    console.error = (...a) => errOut.push(a.join(' '));
    process.exit = (code) => {
      exitCode = code;
      throw new Error('exit');
    };
  });

  afterEach(() => {
    console.log = origLog;
    console.error = origError;
    process.exit = origExit;
    process.chdir(cwd);
    rmSync(tmpHome, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
    delete process.env.STIM_HOME;
  });

  function writeLog(name: string, records: unknown[]) {
    writeFileSync(join(logsDir, name), records.map((r) => `${JSON.stringify(r)}\n`).join(''));
  }

  async function run(opts: Record<string, unknown>) {
    try {
      await logsOp.run?.({ args: [], options: opts, parent: {}, version: '9.9.9' });
    } catch (err) {
      if ((err as Error).message !== 'exit') throw err;
    }
  }

  test('prints the merged timeline, one line per record', async () => {
    writeLog('metro.ndjson', [{ ts: 1, src: 'metro', level: 'info', msg: 'bundling' }]);
    writeLog('client.ndjson', [{ ts: 2, src: 'client', level: 'warn', msg: 'deprecated' }]);
    await run({});
    expect(exitCode).toBe(null);
    expect(out.length).toBe(2);
    expect(out[0]).toMatch(/ info  metro  bundling$/);
    expect(out[1]).toMatch(/ warn  client deprecated$/);
  });

  test('reading workspace logs records workspace use, so idle stop counts it as a Stim command', async () => {
    writeLog('metro.ndjson', [{ ts: 1, src: 'metro', level: 'info', msg: 'bundling' }]);
    const before = Date.now();
    await run({});
    expect(Date.parse(String(readWorkspaceState(project)?.lastUsedAt))).toBeGreaterThanOrEqual(before);
  });

  test.each([false, true])('logs remain readable with an unreadable hosted slot in JSON mode %s', async (json) => {
    writeWorkspaceState(project, { deviceSlots: { tablet: { ios: { host: { machine: 'mini', session: '' } } } } });
    const record = { ts: 1, src: 'metro', level: 'info', msg: 'bundling' };
    writeLog('metro.ndjson', [record]);
    await run({ json });
    expect(exitCode).toBe(null);
    expect(out).toHaveLength(1);
    expect(out[0]).toContain('bundling');
  });

  describe('--source gc', () => {
    const gcRecord = (ts: number, status: string, level: string, label: string) => ({
      ts,
      src: 'gc',
      level,
      msg: `${status} ${label}`,
      event: 'gc_item',
      runId: 'r1',
      trigger: 'manual',
      kind: 'worktree',
      status,
      label,
      id: null,
      path: label,
      bytes: null,
      detail: null,
    });

    beforeEach(() => {
      mkdirSync(join(tmpHome, 'gc'), { recursive: true });
      writeFileSync(
        join(tmpHome, 'gc', 'gc.ndjson'),
        [gcRecord(1, 'done', 'info', '/w/a'), gcRecord(2, 'failed', 'error', '/w/b')]
          .map((r) => `${JSON.stringify(r)}\n`)
          .join(''),
      );
      writeLog('metro.ndjson', [{ ts: 1, src: 'metro', level: 'info', msg: 'bundling' }]);
    });

    test('prints the machine gc log without the workspace timeline', async () => {
      await run({ source: ['gc'], json: true });
      expect(out.map((line) => parseNdjsonLine(line)?.label)).toEqual(['/w/a', '/w/b']);
    });

    test('filters by level and tail like any other source', async () => {
      await run({ source: ['gc'], json: true, errors: true });
      expect(out.map((line) => parseNdjsonLine(line)?.label)).toEqual(['/w/b']);
      out.length = 0;
      await run({ source: ['gc'], json: true, tail: '1' });
      expect(out.map((line) => parseNdjsonLine(line)?.label)).toEqual(['/w/b']);
    });

    test('works from a directory that is no workspace', async () => {
      process.chdir(tmpHome);
      await run({ source: ['gc'], json: true });
      expect(exitCode).toBe(null);
      expect(out).toHaveLength(2);
    });

    test('returns the maintenance pass records written beside the items, and --errors keeps its failures', async () => {
      const pass = { ts: 3, src: 'gc', level: 'info', event: 'maintenance_pass', runId: 'p-1', trigger: 'maintenance' };
      const failure = { ...pass, ts: 4, level: 'error', event: 'maintenance_failure' };
      appendFileSync(
        join(tmpHome, 'gc', 'gc.ndjson'),
        [pass, failure].map((r) => `${JSON.stringify({ ...r, msg: r.event })}\n`).join(''),
      );
      await run({ source: ['gc'], json: true });
      expect(out.map((line) => parseNdjsonLine(line)?.event)).toEqual([
        'gc_item',
        'gc_item',
        'maintenance_pass',
        'maintenance_failure',
      ]);
      out.length = 0;
      await run({ source: ['gc'], json: true, errors: true });
      expect(out.map((line) => parseNdjsonLine(line)?.event)).toEqual(['gc_item', 'maintenance_failure']);
    });

    test('refuses gc beside another source', async () => {
      await run({ source: ['gc', 'metro'] });
      expect(exitCode).toBe(1);
      expect(errOut.join('\n')).toMatch(/cannot be combined/);
    });
  });

  describe('--source builds', () => {
    const buildRecord = (ts: number, id: string, outcome: string, level: string) => ({
      ts,
      src: 'builds',
      level,
      msg: `${outcome} ${id}`,
      event: 'build',
      id,
      platform: 'ios',
      outcome,
      placement: { where: 'local' },
      cache: { result: 'miss', key: null, fingerprint: null },
    });

    beforeEach(() => {
      mkdirSync(join(tmpHome, 'builds'), { recursive: true });
      writeFileSync(
        join(tmpHome, 'builds', 'builds.ndjson'),
        [buildRecord(1, 'a', 'succeeded', 'info'), buildRecord(2, 'b', 'failed', 'error')]
          .map((r) => `${JSON.stringify(r)}\n`)
          .join(''),
      );
    });

    test('prints the machine build ledger from a directory that is no workspace', async () => {
      process.chdir(tmpHome);
      await run({ source: ['builds'], json: true });
      expect(exitCode).toBe(null);
      expect(out.map((line) => parseNdjsonLine(line)?.id)).toEqual(['a', 'b']);
    });

    test('filters by level and tail like any other source', async () => {
      await run({ source: ['builds'], json: true, errors: true });
      expect(out.map((line) => parseNdjsonLine(line)?.id)).toEqual(['b']);
      out.length = 0;
      await run({ source: ['builds'], json: true, tail: '1' });
      expect(out.map((line) => parseNdjsonLine(line)?.id)).toEqual(['b']);
    });

    test('--follow with --tail prints a build that finished or was re-recorded after it started, and no older one, when the ledger is rewritten', async () => {
      const file = join(tmpHome, 'builds', 'builds.ndjson');
      const before = new Set([...process.listeners('SIGINT'), ...process.listeners('SIGTERM')]);
      try {
        await run({ source: ['builds'], json: true, tail: '1', follow: true });
        expect(out.map((line) => parseNdjsonLine(line)?.id)).toEqual(['b']);
        const next = [
          buildRecord(1, 'a', 'succeeded', 'info'),
          buildRecord(2, 'b', 'failed', 'error'),
          buildRecord(3, 'c', 'succeeded', 'info'),
          buildRecord(4, 'a', 'failed', 'error'),
        ];
        writeFileSync(`${file}.tmp`, next.map((r) => `${JSON.stringify(r)}\n`).join(''));
        renameSync(`${file}.tmp`, file);
        await vi.waitFor(() => expect(out.length).toBeGreaterThan(1), { timeout: 4000 });
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(out.map((line) => parseNdjsonLine(line)?.id)).toEqual(['b', 'c', 'a']);
      } finally {
        for (const signal of ['SIGINT', 'SIGTERM'] as const) {
          for (const listener of process.listeners(signal)) {
            if (before.has(listener)) continue;
            process.removeListener(signal, listener);
            try {
              Reflect.apply(listener, undefined, []);
            } catch {}
          }
        }
      }
    });
  });

  test('--json emits the raw records, one valid NDJSON object per line', async () => {
    const record = { ts: 1, src: 'metro', level: 'error', msg: 'boom', event: 'bundling_error' };
    writeLog('metro.ndjson', [record]);
    await run({ json: true });
    expect(out.length).toBe(1);
    expect(parseNdjsonLine(out[0])).toEqual(record);
  });

  test.each([{}, { errors: true }, { errors: true, tail: '1' }])(
    'logs %j shows every string and structured stack frame while JSON stays raw',
    async (options) => {
      const frames = Array.from({ length: 13 }, (_, i) => ({ file: 'app.tsx', line: i + 1, fn: `render${i}` }));
      const record = {
        ts: 1,
        src: 'client',
        level: 'error',
        msg: 'x'.repeat(1100),
        stack: frames,
        componentStack: frames.map((f) => `at ${f.fn} (${f.file}:${f.line}:1)`).join('\n'),
      };
      writeLog('client.ndjson', [record]);
      await run(options);
      expect(out[0]).toContain(record.msg);
      expect(out[0]?.match(/render12/g)).toHaveLength(2);
      expect(out[0]).toContain('Component stack:');
      expect(out[0]).not.toContain('more frames');
      expect(out[0]).not.toContain('Stack preview:');
      out.length = 0;
      await run({ errors: true, json: true });
      expect(parseNdjsonLine(out[0])).toEqual(record);
    },
  );

  test('exits 0 and prints nothing to stdout when nothing matches', async () => {
    writeLog('metro.ndjson', [{ ts: 1, src: 'metro', level: 'info', msg: 'fine' }]);
    await run({ errors: true });
    expect(exitCode).toBe(null);
    expect(out).toEqual([]);
  });

  test.each([{}, { json: true }])(
    'refuses logs %j without a timeline and does not create workspace state',
    async (options) => {
      rmSync(workspaceDir(project), { recursive: true, force: true });
      await run(options);
      expect(exitCode).toBe(1);
      expect(out).toEqual([]);
      expect(errOut.join('\n')).toContain('STIM_NO_PROJECT');
      expect(errOut.join('\n')).toContain(`No Stim workspace has run in ${project}`);
      expect(existsSync(workspaceDir(project))).toBe(false);
      expect(existsSync(getConfigPath())).toBe(false);
    },
  );

  test('refuses an existing logs directory that has never captured a timeline', async () => {
    await run({});
    expect(exitCode).toBe(1);
    expect(out).toEqual([]);
    expect(errOut.join('\n')).toContain('STIM_NO_PROJECT');
    expect(existsSync(logsDir)).toBe(true);
    expect(existsSync(getConfigPath())).toBe(false);
  });

  test('suggests the nearest registered descendant app that has logs', async () => {
    const [app, deeperApp] = [join(project, 'apps', 'mobile'), join(project, 'apps', 'mobile', 'example')].map(
      (path) => {
        mkdirSync(path, { recursive: true });
        writeFileSync(join(path, 'package.json'), JSON.stringify({ dependencies: { expo: '54.0.0' } }));
        const canonical = realpathSync(path);
        mkdirSync(workspaceLogsDir(canonical), { recursive: true });
        writeFileSync(join(workspaceLogsDir(canonical), 'metro.ndjson'), '');
        upsertProject(canonical, {});
        return canonical;
      },
    );
    rmSync(workspaceDir(project), { recursive: true, force: true });
    await run({});
    expect(exitCode).toBe(1);
    expect(out).toEqual([]);
    expect(errOut.join('\n')).toContain(`The nearest registered app with logs is ${app}`);
    expect(errOut.join('\n')).not.toContain(deeperApp);
  });

  test('a zero-byte timeline is a valid empty workspace query', async () => {
    writeFileSync(join(logsDir, 'metro.ndjson'), '');
    await run({ errors: true });
    expect(exitCode).toBe(null);
    expect(out).toEqual([]);
    expect(errOut.join('\n')).toContain('No matching log records');
  });

  test('--errors applies the marker window across sources', async () => {
    writeLog('client.ndjson', [
      { ts: 10, src: 'client', level: 'error', msg: 'stale' },
      { ts: 30, src: 'client', level: 'error', msg: 'fresh' },
    ]);
    writeLog('build-ios.ndjson', [{ ts: 20, src: 'build', level: 'info', msg: 'launched', marker: true }]);
    await run({ errors: true, json: true });
    expect(parsedMsgs(out)).toEqual(['fresh']);
  });

  test('--errors keeps Expo code and call-stack lines with their error in human output', async () => {
    const event = 'expo_stdout';
    const error = {
      ts: 1,
      src: 'metro',
      level: 'error',
      raw: true,
      event,
      msg: 'ERROR  [Error: STIM_BENCH_LAUNCH_CRASH_1427F780936F]',
    };
    writeLog('metro.ndjson', [
      error,
      { ts: 2, src: 'metro', level: 'info', raw: true, event, msg: 'Code: _layout.tsx' },
      { ts: 3, src: 'metro', level: 'info', raw: true, event, msg: '> 27 |   throw new Error(...)' },
      { ts: 4, src: 'metro', level: 'info', raw: true, event, msg: '     |                  ^' },
      { ts: 5, src: 'metro', level: 'info', raw: true, event, msg: 'Call Stack' },
      { ts: 6, src: 'metro', level: 'info', raw: true, event, msg: '  RootLayout (app/_layout.tsx:27:18)' },
      { ts: 7, src: 'metro', level: 'info', raw: true, event, msg: '  at app/index.tsx:1:1' },
      { ts: 8, src: 'metro', level: 'info', raw: true, event, msg: 'iOS Bundled 50ms' },
    ]);

    await run({ errors: true });
    expect(out).toHaveLength(1);
    expect(out[0]).toContain('Code: _layout.tsx');
    expect(out[0]).toContain('RootLayout (app/_layout.tsx:27:18)');
    expect(out[0]).toContain('at app/index.tsx:1:1');
    expect(out[0]).not.toContain('iOS Bundled');

    out.length = 0;
    await run({ errors: true, json: true });
    expect(out).toHaveLength(1);
    expect(parseNdjsonLine(out[0])).toEqual({
      ...error,
      context: [
        'Code: _layout.tsx',
        '> 27 |   throw new Error(...)',
        '     |                  ^',
        'Call Stack',
        '  RootLayout (app/_layout.tsx:27:18)',
        '  at app/index.tsx:1:1',
      ],
    });

    out.length = 0;
    await run({ json: true });
    expect(out).toHaveLength(8);
    expect(parseNdjsonLine(out[0])).toEqual(error);
  });

  test('--errors keeps an Expo stack whole when a bundle response record lands between its lines', async () => {
    const event = 'expo_stdout';
    const line = (ts: number, msg: string) => ({ ts, src: 'metro', level: 'info', raw: true, event, msg });
    writeLog('metro.ndjson', [
      { ts: 1, src: 'metro', level: 'error', raw: true, event, marker: true, msg: 'iOS Bundling failed 2604ms' },
      {
        ts: 1,
        src: 'metro',
        level: 'error',
        raw: true,
        event,
        msg: ' ERROR  SyntaxError: /app/App.js: Unexpected token (5:19)',
      },
      line(1, '  3 |'),
      { ts: 1, src: 'metro', level: 'error', event: 'bundle_response_failed', msg: 'ios bundle response failed' },
      line(2, '> 5 |   const broken = {;'),
      line(2, '    |                   ^'),
      line(2, '    at FlowParserMixin.raise (/app/node_modules/@babel/parser/lib/index.js:1:2)'),
      line(2, '    at /app/node_modules/@babel/parser/lib/index.js:3:4'),
      line(3, 'iOS Bundled 50ms'),
    ]);

    await run({ errors: true });
    const syntaxError = out.find((entry) => entry.includes('SyntaxError')) ?? '';
    expect(syntaxError).toContain('> 5 |   const broken = {;');
    expect(syntaxError).toContain('at FlowParserMixin.raise');
    expect(syntaxError).toContain('at /app/node_modules/@babel/parser/lib/index.js:3:4');
    expect(out.join('\n')).not.toContain('iOS Bundled');
    expect(out.some((entry) => entry.includes('ios bundle response failed'))).toBe(true);
  });

  test('--errors groups split Android frames into one complete stack before limiting error records', async () => {
    const base = { ts: 1000, src: 'device', level: 'error', platform: 'android', proc: 'ReactNativeJS(42)' };
    const records = [
      { ...base, msg: 'Error: broken' },
      ...Array.from({ length: 25 }, (_, i) => ({
        ...base,
        ts: 1001 + i,
        msg: `    at react${i} (node_modules/react/index.js:${i + 1}:2)`,
      })),
      { ...base, ts: 1030, msg: '    at Screen (app/Screen.tsx:5:2)' },
      { ...base, ts: 1031, msg: 'Error: another failure' },
    ];
    writeLog('device.ndjson', records);
    await run({ errors: true, source: 'device' });
    expect(out).toHaveLength(2);
    expect(out[0]).toContain('app/Screen.tsx:5:2');
    expect(out[0]?.match(/  at /g)).toHaveLength(26);
    expect(out[0]?.match(/Error stack/g)).toHaveLength(1);
    expect(out[0]).not.toContain('more frames');
    expect(out[1]).toContain('another failure');
    out.length = 0;
    await run({ errors: true, source: 'device', json: true });
    expect(out).toHaveLength(records.length);
  });

  test('--errors keeps bare React Native symbolication with its error in human output', async () => {
    const error = { ts: 1, src: 'client', level: 'error', msg: '[Error: STIM_BARE_LAUNCH_CRASH]' };
    writeLog('client.ndjson', [
      error,
      {
        ts: 2,
        src: 'client',
        level: 'info',
        event: 'client_symbolication',
        msg: 'Code: /app/App.tsx:18:8\n> 18 | throw new Error("STIM_BARE_LAUNCH_CRASH")\nCall Stack',
        stack: [{ file: '/app/App.tsx', line: 18, column: 8, fn: 'App' }],
      },
      {
        ts: 3,
        src: 'client',
        level: 'info',
        event: 'client_symbolication',
        msg: 'Code: /app/App.tsx:16:35\n> 16 | function App()\nCall Stack',
        stack: [
          { file: '/app/App.tsx', line: 18, column: 8, fn: 'App' },
          { file: '/app/App.tsx', line: 16, column: 35, fn: 'App' },
        ],
      },
    ]);

    await run({ errors: true });
    expect(out).toHaveLength(3);
    expect(out[0]).toContain('[Error: STIM_BARE_LAUNCH_CRASH]');
    expect(out[1]).toContain('Metro symbolication context (not correlated to a specific client error)');
    expect(out[1]).toContain('Code: /app/App.tsx:18:8');
    expect(out[1]).toContain('at App (/app/App.tsx:18:8)');
    expect(out[2]).toContain('Code: /app/App.tsx:16:35');

    out.length = 0;
    await run({ errors: true, json: true });
    expect(out).toHaveLength(1);
    expect(parseNdjsonLine(out[0])).toEqual(error);
  });

  test('--errors reports reordered bare symbolication separately from client errors', async () => {
    writeLog('client.ndjson', [
      {
        ts: 1,
        src: 'client',
        level: 'info',
        event: 'client_symbolication',
        msg: 'Code: /app/First.tsx:1:1\n> 1 | throw first\nCall Stack',
      },
      { ts: 2, src: 'client', level: 'error', msg: '[Error: first]' },
      { ts: 3, src: 'client', level: 'error', msg: '[Error: second]' },
    ]);

    await run({ errors: true });
    expect(out).toHaveLength(3);
    expect(out[0]).toContain('not correlated to a specific client error');
    expect(out[0]).toContain('First.tsx');
    expect(out[1]).not.toContain('First.tsx');
    expect(out[2]).not.toContain('First.tsx');
  });

  test('--since also bounds bare context when a launch marker exists', async () => {
    const now = Date.now();
    writeLog('build-ios.ndjson', [
      { ts: now - 60 * 60 * 1000, src: 'build', level: 'info', msg: 'launched', marker: true },
    ]);
    writeLog('client.ndjson', [
      {
        ts: now - 30 * 60 * 1000,
        src: 'client',
        level: 'info',
        event: 'client_symbolication',
        msg: 'old context',
      },
      {
        ts: now - 60 * 1000,
        src: 'client',
        level: 'info',
        event: 'client_symbolication',
        msg: 'recent context',
      },
      { ts: now, src: 'client', level: 'error', msg: '[Error: recent]' },
    ]);

    await run({ errors: true, since: '5m' });
    expect(out.join('\n')).toContain('recent context');
    expect(out.join('\n')).not.toContain('old context');
  });

  test('--source, --level, --grep and --tail reach the query', async () => {
    writeLog('metro.ndjson', [
      { ts: 1, src: 'metro', level: 'debug', msg: 'noise' },
      { ts: 2, src: 'metro', level: 'error', msg: 'Unable to resolve module a' },
      { ts: 3, src: 'metro', level: 'error', msg: 'Unable to resolve module b' },
    ]);
    writeLog('client.ndjson', [{ ts: 4, src: 'client', level: 'error', msg: 'Unable to resolve module c' }]);
    await run({ source: ['metro'], level: 'error', grep: 'resolve module', tail: '1', json: true });
    expect(parsedMsgs(out)).toEqual(['Unable to resolve module b']);
  });

  test('a bad --since exits 1 with a message naming the accepted forms', async () => {
    writeLog('metro.ndjson', [{ ts: 1, src: 'metro', level: 'info', msg: 'x' }]);
    await run({ since: 'soon' });
    expect(exitCode).toBe(1);
    expect(errOut.join('\n')).toMatch(/soon/);
    expect(errOut.join('\n')).toMatch(/30s|5m|2h/);
    expect(out).toEqual([]);
  });

  test('a typo in --source exits 1 rather than reporting an empty pass', async () => {
    writeLog('metro.ndjson', [{ ts: 1, src: 'metro', level: 'error', msg: 'boom' }]);
    await run({ source: ['metrro'], errors: true });
    expect(exitCode).toBe(1);
    expect(errOut.join('\n')).toMatch(/metrro/);
    expect(out).toEqual([]);
  });

  test('a bad --level exits 1', async () => {
    await run({ level: 'loud' });
    expect(exitCode).toBe(1);
    expect(errOut.join('\n')).toMatch(/loud/);
  });

  test('a bad --tail exits 1', async () => {
    await run({ tail: 'lots' });
    expect(exitCode).toBe(1);
    expect(errOut.join('\n')).toMatch(/--tail/);
  });

  test('a bad --grep exits 1 rather than throwing a RegExp stack', async () => {
    await run({ grep: '[unterminated' });
    expect(exitCode).toBe(1);
    expect(errOut.join('\n')).toMatch(/grep/);
  });

  test('outside a project it exits 1 and says so', async () => {
    const bare = mkdtempSync(join(tmpdir(), 'stim-logscmd-bare-'));
    process.chdir(bare);
    let refusedWith;
    try {
      await run({ json: true });
      refusedWith = process.exitCode;
    } finally {
      process.exitCode = undefined;
      process.chdir(project);
      rmSync(bare, { recursive: true, force: true });
    }
    expect(refusedWith).toBe(1);
    expect(errOut.join('\n')).toContain('STIM_NO_PROJECT');
    expect(out).toEqual([]);
  });

  test('--since is honoured against real timestamps', async () => {
    const now = Date.now();
    writeLog('metro.ndjson', [
      { ts: now - 3600000, src: 'metro', level: 'info', msg: 'an hour ago' },
      { ts: now - 1000, src: 'metro', level: 'info', msg: 'a second ago' },
    ]);
    await run({ since: '30s', json: true });
    expect(parsedMsgs(out)).toEqual(['a second ago']);
  });

  test('--follow does not re-emit a native crash captured at startup', async () => {
    const since = Date.now() - 5000;
    const launch = {
      appId: 'app.test',
      deviceId: 'emulator-5556',
      metroPort: null,
      release: true,
      launchedAt: new Date(since).toISOString(),
    };
    writeLog('launch.ndjson', [
      { event: 'launch_attempt', platform: 'android', ts: since, appId: launch.appId, deviceId: launch.deviceId },
    ]);
    writeWorkspaceState(project, { launches: { android: launch } });
    upsertProject(project, { platforms: { android: { owned: true, avdName: 'stim-own' } } });
    const secs = Math.floor((since + 1000) / 1000);
    setExecutor({
      runFileQuiet: (_file, args) =>
        args.includes('date')
          ? String(Date.now())
          : args.includes('emu')
            ? 'stim-own\nOK'
            : [
                `${secs}.000 E/AndroidRuntime( 44): FATAL EXCEPTION: main`,
                `${secs}.001 E/AndroidRuntime( 44): Process: app.test, PID: 44`,
                `${secs}.002 E/AndroidRuntime( 44): java.lang.IllegalStateException: failed`,
              ].join('\n'),
    });
    const before = new Set([...process.listeners('SIGINT'), ...process.listeners('SIGTERM')]);
    try {
      await run({ follow: true, errors: true, json: true });
      appendFileSync(
        join(logsDir, 'client.ndjson'),
        `${JSON.stringify({ ts: Date.now(), src: 'client', level: 'error', msg: 'after follow' })}\n`,
      );
      await vi.waitFor(() => expect(out.some((line) => line.includes('after follow'))).toBe(true), { timeout: 4000 });
    } finally {
      resetExecutor();
      for (const signal of ['SIGINT', 'SIGTERM'] as const) {
        for (const listener of process.listeners(signal)) {
          if (before.has(listener)) continue;
          process.removeListener(signal, listener);
          try {
            (listener as () => void)();
          } catch {}
        }
      }
    }
    expect(out.filter((line) => line.includes('IllegalStateException'))).toHaveLength(1);
  });

  test('agent logs match the journal by live claim, state directory and lifetime', async () => {
    const stateDir = join(workspaceDir(project), 'agent-device.noindex');
    const claims = join(tmpHome, 'device-claims');
    const other = join(tmpHome, 'other');
    vi.stubEnv('AGENT_DEVICE_CLAIMS_DIR', claims);
    vi.stubEnv('AGENT_DEVICE_STATE_DIR', other);
    const start = vi
      .spyOn(processIdentity, 'inspectProcessStart')
      .mockReturnValue({ status: 'running', startedAtMs: 1000 });
    try {
      mkdirSync(claims, { recursive: true });
      const device = { id: 'emulator-5582', name: 'stim-journals-7551' };
      const claim = {
        stateDir,
        session: 'stim-default-android',
        device,
        ownerPid: 100,
        ownerStartTime: 'posix:1000',
        createdAtMs: Date.parse('2026-12-23T03:36:14Z'),
      };
      const file = join(claims, 'android.json');
      writeFileSync(file, JSON.stringify(claim));
      for (const root of [stateDir, other]) {
        const dir = join(root, 'session-journals', '527c6a84-d5af-47f0-8b0b-f35c8288a5a1');
        mkdirSync(dir, { recursive: true });
        cpSync(
          join(import.meta.dirname, 'fixtures', 'agent-device-0.22.5', 'android.ndjson'),
          join(dir, 'events.ndjson'),
        );
      }
      upsertProject(project, {
        platforms: { android: { owned: true, consolePort: 5582, avdName: device.name } },
        deviceSlots: {
          second: { android: { owned: true, consolePort: 5584, avdName: 'second' } },
          third: { android: { owned: true, consolePort: 5586, avdName: 'third' } },
        },
      });
      writeLog('metro.ndjson', [{ ts: 1, src: 'metro', level: 'info', msg: 'started' }]);
      await run({ source: ['agent'], json: true });
      expect(parsedMsgs(out)).toEqual(['Opened com.android.settings', 'Tapped @e2', 'Typed text']);
      out.length = 0;
      writeFileSync(file, JSON.stringify({ ...claim, createdAtMs: Date.parse('2026-12-23T04:00:00Z') }));
      await run({ source: ['agent'], json: true });
      expect(out).toEqual([]);
      writeFileSync(file, JSON.stringify(claim));
      for (const [name, id] of [
        ['second', 'emulator-5584'],
        ['third', 'emulator-5586'],
      ] as const) {
        writeFileSync(join(claims, `${name}.json`), JSON.stringify({ ...claim, device: { id, name } }));
        await run({ source: ['agent'], json: true });
        expect(out).toEqual([]);
      }
    } finally {
      start.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  test('merges agent-device actions on owned devices, and --errors takes them only when selected', async () => {
    const agentHome = mkdtempSync(join(tmpdir(), 'stim-logscmd-agent-'));
    cpSync(join(import.meta.dirname, 'fixtures', 'agent-device'), join(agentHome, '.agent-device'), {
      recursive: true,
    });
    vi.stubEnv('HOME', agentHome);
    vi.stubEnv('USERPROFILE', agentHome);
    for (const name of ['AGENT_DEVICE_STATE_DIR', 'AGENT_DEVICE_CLAIMS_DIR', 'AGENT_DEVICE_IOS_RUNNER_LEASE_DIR'])
      vi.stubEnv(name, '');
    try {
      upsertProject(project, {
        platforms: { ios: { owned: true, deviceUdid: 'AD45387C-599D-4EDB-A62B-18176FF3A2A7' } },
      });
      writeLog('metro.ndjson', [
        { ts: Date.parse('2026-09-25T12:00:00Z'), src: 'metro', level: 'error', msg: 'metro error' },
      ]);
      await run({ source: ['agent'], json: true });
      expect(parsedMsgs(out)).toEqual([
        'Opened com.appandflow.stim',
        'Tapped (201, 542)',
        'Failed press: COMMAND_FAILED',
        'Captured screenshot home-light.png',
      ]);
      out.length = 0;
      await run({ errors: true, json: true });
      expect(parsedMsgs(out)).toEqual(['metro error']);
      out.length = 0;
      await run({ errors: true, source: ['all'], json: true });
      expect(parsedMsgs(out)).toEqual(['metro error', 'Failed press: COMMAND_FAILED']);
    } finally {
      vi.unstubAllEnvs();
      rmSync(agentHome, { recursive: true, force: true });
    }
  });

  describe('--errors, after the field test', () => {
    test('the device stream is out of scope by default', async () => {
      writeLog('device.ndjson', [
        { ts: 1, src: 'device', level: 'error', msg: 'nw_socket_handle_socket_event [C1:2] Socket SO_ERROR [54]' },
        { ts: 2, src: 'device', level: 'fatal', msg: 'UIScene lifecycle will soon be required' },
      ]);
      await run({ errors: true });
      expect(exitCode).toBe(null);
      expect(out).toEqual([]);
    });

    test('--source device puts it back, and so does --source all', async () => {
      writeLog('device.ndjson', [{ ts: 1, src: 'device', level: 'error', msg: 'native crash' }]);
      writeLog('client.ndjson', [{ ts: 2, src: 'client', level: 'error', msg: 'js crash' }]);

      await run({ errors: true, source: ['device'], json: true });
      expect(parsedMsgs(out)).toEqual(['native crash']);

      out.length = 0;
      await run({ errors: true, source: ['all'], json: true });
      expect(parsedMsgs(out)).toEqual(['native crash', 'js crash']);
    });

    test('a plain logs (no --errors) still prints the device stream', async () => {
      writeLog('device.ndjson', [{ ts: 1, src: 'device', level: 'error', msg: 'device line' }]);
      await run({});
      expect(out.length).toBe(1);
      expect(out[0]).toMatch(/device line$/);
    });

    test(`--errors prints at most ${ERRORS_PRINT_CAP} errors plus context and says how many are left`, async () => {
      const many = [];
      for (let i = 0; i < 3004; i += 1) {
        many.push({ ts: 1000 + i, src: 'client', level: 'error', msg: `boom ${i}` });
      }
      writeLog('client.ndjson', many);
      await run({ errors: true });
      expect(out.length).toBe(ERRORS_PRINT_CAP + 1);
      expect(out[0]).toMatch(/boom 0$/);
      expect(out[ERRORS_PRINT_CAP - 1]).toMatch(/boom 19$/);
      const hidden = 3004 - ERRORS_PRINT_CAP;
      expect(out[ERRORS_PRINT_CAP]).toContain(`${hidden} not shown`);
      expect(out[ERRORS_PRINT_CAP]).toContain('--tail 3004');
      expect(out[ERRORS_PRINT_CAP]).toMatch(/--json/);
    });

    test('the error cap includes context around visible errors without counting it as an error', async () => {
      const symbolication = (ts: number, msg: string) => ({
        ts,
        src: 'client',
        level: 'info',
        event: 'client_symbolication',
        msg,
      });
      const records: NdjsonRecord[] = [symbolication(1, 'before visible errors')];
      for (let i = 0; i < ERRORS_PRINT_CAP; i += 1) {
        records.push({ ts: 2 + i, src: 'client', level: 'error', msg: `boom ${i}` });
      }
      records.push(symbolication(22, 'after visible errors'));
      records.push({ ts: 23, src: 'client', level: 'error', msg: 'hidden error' });
      records.push(symbolication(24, 'after hidden error'));
      writeLog('client.ndjson', records);

      await run({ errors: true });
      expect(out.join('\n')).toContain('before visible errors');
      expect(out.join('\n')).toContain('after visible errors');
      expect(out.join('\n')).not.toContain('after hidden error');
      expect(out.at(-1)).toContain('1 not shown');
    });

    test('the cap remedy includes raw copies so grouping cannot hide errors from the suggested tail', async () => {
      const records = Array.from({ length: 21 }, (_, i) => ({
        ts: i * 2000,
        level: 'error',
        platform: 'ios',
        msg: `Error: boom ${i}\n  at render (app.tsx:${i + 1}:2)`,
      }));
      writeLog(
        'client.ndjson',
        records.map((r) => ({ ...r, src: 'client' })),
      );
      writeLog(
        'metro.ndjson',
        records.map((r) => ({ src: 'metro', ts: r.ts + 100, level: r.level, platform: r.platform, msg: r.msg })),
      );
      await run({ errors: true });
      expect(out.at(-1)).toContain('20 of 21 matching error records');
      expect(out.at(-1)).toContain('--tail 42');
      out.length = 0;
      await run({ errors: true, tail: '42' });
      expect(out).toHaveLength(21);
      expect(out.at(-1)).toContain('boom 20');
    });

    test('the cap does not apply to --json, or to an explicit --tail', async () => {
      const many = [];
      for (let i = 0; i < 25; i += 1) many.push({ ts: 1000 + i, src: 'client', level: 'error', msg: `boom ${i}` });
      writeLog('client.ndjson', many);

      await run({ errors: true, json: true });
      expect(out.length).toBe(25);

      out.length = 0;
      await run({ errors: true, tail: '25' });
      expect(out.length).toBe(25);
    });

    test('a result at the cap prints no trailer', async () => {
      const many = [];
      for (let i = 0; i < ERRORS_PRINT_CAP; i += 1)
        many.push({ ts: 1000 + i, src: 'client', level: 'error', msg: `boom ${i}` });
      writeLog('client.ndjson', many);
      await run({ errors: true });
      expect(out.length).toBe(ERRORS_PRINT_CAP);
      expect(!out.join('\n').includes('more')).toBeTruthy();
    });

    test('a bundle marker one second after a startup crash does not hide it', async () => {
      const at = (sec: number) => Date.parse(`2026-08-24T16:03:${sec}Z`);
      writeLog('build-ios.ndjson', [{ ts: at(50), src: 'build', level: 'info', msg: 'launched', marker: true }]);
      writeLog('client.ndjson', [
        { ts: at(54), src: 'client', level: 'error', msg: '[Error: Exception in HostFunction]' },
      ]);
      writeLog('metro.ndjson', [
        { ts: at(55), src: 'metro', level: 'info', msg: 'bundle build done (1)', marker: true },
      ]);
      await run({ errors: true, json: true });
      expect(parsedMsgs(out)).toEqual(['[Error: Exception in HostFunction]']);
    });
  });
});

describe.skipIf(process.platform === 'win32')(
  'logs --follow when its reader is gone; skipped on win32, where a zero-length pipe write is not known to report a closed reader',
  () => {
    const cli = join(import.meta.dirname, '..', '..', 'bin', 'cli.ts');
    let root: string;
    let project: string;
    let child: ChildProcess | null = null;

    beforeEach(() => {
      root = realpathSync.native(mkdtempSync(join(tmpdir(), 'stim-follow-')));
      process.env.STIM_HOME = join(root, 'home');
      project = join(root, 'app');
      mkdirSync(project);
      writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'demo' }));
      const logsDir = workspaceLogsDir(project);
      mkdirSync(logsDir, { recursive: true });
      writeFileSync(
        join(logsDir, 'metro.ndjson'),
        `${JSON.stringify({ ts: Date.now(), src: 'metro', level: 'info', msg: 'ready' })}\n`,
      );
    });

    afterEach(async () => {
      if (child && child.exitCode === null && child.signalCode === null) {
        const exited = new Promise((resolve) => child!.once('exit', resolve));
        child.kill('SIGKILL');
        await exited;
      }
      child = null;
      rmSync(root, { recursive: true, force: true });
      delete process.env.STIM_HOME;
    });

    const args = [cli, 'logs', '--json', '--follow', '--tail', '1'];
    const env = () => ({ STIM_HOME: process.env.STIM_HOME, HOME: root, PATH: join(root, 'bin') });

    async function until(check: () => boolean, ms: number) {
      const deadline = Date.now() + ms;
      while (!check()) {
        if (Date.now() > deadline) throw new Error('timed out');
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }

    test('exits when stdout closes and no record arrives', async () => {
      const proc = spawn(process.execPath, args, { cwd: project, env: env(), stdio: ['ignore', 'pipe', 'ignore'] });
      child = proc;
      const exited = new Promise<number | null>((resolve) => proc.on('exit', (code) => resolve(code)));
      let out = '';
      proc.stdout!.on('data', (chunk: Buffer) => (out += chunk.toString()));
      await until(() => out.includes('\n'), 20_000);
      const closedAt = Date.now();
      proc.stdout!.destroy();
      expect(await exited).toBe(0);
      expect(Date.now() - closedAt).toBeLessThan(6000);
    }, 30_000);

    test('exits when the process reading it is killed', async () => {
      const middleman = spawn(
        process.execPath,
        [
          '-e',
          `const w = require('node:child_process').spawn(process.execPath, ${JSON.stringify(args)}, { cwd: ${JSON.stringify(project)}, env: ${JSON.stringify(env())}, stdio: ['ignore', 'pipe', 'ignore'] });
          w.stdout.once('data', () => console.log(w.pid));
          setInterval(() => {}, 1000);`,
        ],
        { stdio: ['ignore', 'pipe', 'ignore'] },
      );
      child = middleman;
      let out = '';
      middleman.stdout!.on('data', (chunk: Buffer) => (out += chunk.toString()));
      await until(() => out.includes('\n'), 20_000);
      const follower = Number(out.trim());
      const captured = captureProcessIdentity(follower);
      assert(captured.ok);
      const identity = { pid: follower, processToken: captured.token };
      middleman.kill('SIGKILL');
      try {
        await until(() => inspectProcessIdentity(identity) !== 'same', 6000);
        expect(inspectProcessIdentity(identity)).not.toBe('same');
      } finally {
        if (inspectProcessIdentity(identity) === 'same') process.kill(follower, 'SIGKILL');
      }
    }, 30_000);
  },
);
