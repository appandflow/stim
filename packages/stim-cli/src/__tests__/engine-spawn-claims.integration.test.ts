import assert from 'node:assert';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getExecutor } from '../exec.ts';
import { claimLiveness, readClaimSet, tryAcquireClaim } from '../ownership-claim.ts';

const url = (path: string) => new URL(path, import.meta.url).href;

let dir: string;
let root: string;
const alive = new Set<number>();

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'stim-fence-'));
  root = join(dir, 'build-slot');
});

afterEach(() => {
  for (const pid of alive) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {}
  }
  alive.clear();
  rmSync(dir, { recursive: true, force: true });
});

async function runOwner(lines: string[], until?: string): Promise<{ out: string; signal: NodeJS.Signals | null }> {
  const script = join(dir, 'owner.mjs');
  writeFileSync(
    script,
    [
      `const { tryAcquireClaim } = await import(${JSON.stringify(url('../ownership-claim.ts'))});`,
      `const { declareSpawnsOn, fenceDeclaredSpawns, spawnDeclared } = await import(${JSON.stringify(url('../engine/spawn-claims.ts'))});`,
      'const { spawn } = await import("node:child_process");',
      'const { once } = await import("node:events");',
      'const root = process.argv[2];',
      'const runsPastCapture = "setTimeout(() => {}, 100)";',
      'const start = (context, code) =>',
      '  spawnDeclared(context, () => spawn(process.execPath, ["-e", code], { detached: true, stdio: "ignore" }));',
      ...lines,
    ].join('\n'),
  );
  const owner = getExecutor().spawn(process.execPath, [script, root], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  owner.stdout?.on('data', (chunk) => {
    out += chunk;
    if (until && out.includes(until)) owner.kill('SIGTERM');
  });
  owner.stderr?.on('data', (chunk) => (err += chunk));
  const [code, signal] = (await once(owner, 'exit')) as [number | null, NodeJS.Signals | null];
  if (code !== null && code !== 0) throw new Error(err || `owner exited ${code}`);
  for (const line of out.split('\n')) if (/^\d+$/.test(line)) alive.add(Number(line));
  return { out, signal };
}

const fencedOwner = [
  'const context = {};',
  'declareSpawnsOn(context, tryAcquireClaim({ root, mode: "exclusive" }).acquired);',
  'fenceDeclaredSpawns(context);',
];
const die = 'process.kill(process.pid, "SIGKILL");';

describe.skipIf(process.platform === 'win32')(
  'a fence whose owner died (POSIX process groups; skipped on win32)',
  () => {
    test('settles as dead once the children it recorded have exited', async () => {
      await runOwner([
        ...fencedOwner,
        'await once(start(context, runsPastCapture), "exit");',
        'await once(start(context, runsPastCapture), "exit");',
        die,
      ]);
      const survey = readClaimSet(root);
      expect(survey.unresolved).toEqual([]);
      expect(survey.dead.length).toBe(1);
      expect(tryAcquireClaim({ root, mode: 'exclusive' }).acquired).toBeTruthy();
    });

    test('settles as dead when a child that exited before its identity was read is followed by a recorded one', async () => {
      await runOwner([
        ...fencedOwner,
        'const { spawnSync } = await import("node:child_process");',
        'const exited = spawnDeclared(context, () => {',
        '  const child = spawn(process.execPath, ["-e", ""], { detached: true, stdio: "ignore" });',
        '  spawnSync(process.execPath, ["-e", "setTimeout(() => {}, 1500)"]);',
        '  return child;',
        '});',
        'await once(exited, "exit");',
        'await once(start(context, runsPastCapture), "exit");',
        die,
      ]);
      expect(readClaimSet(root).dead.length).toBe(1);
    });

    test('stays held while a child it recorded runs, and settles as dead once that child exits', async () => {
      const { out } = await runOwner([
        ...fencedOwner,
        'await once(start(context, runsPastCapture), "exit");',
        'console.log(start(context, "setInterval(() => {}, 1000)").pid);',
        die,
      ]);
      const pid = Number(out.trim());
      assert(pid > 0);
      const [holder, ...others] = readClaimSet(root).live;
      assert(holder);
      expect(others).toEqual([]);
      expect(claimLiveness(holder)).toBe('live');
      expect(tryAcquireClaim({ root, mode: 'exclusive' }).acquired).toBe(undefined);

      process.kill(pid, 'SIGKILL');
      await vi.waitFor(() => expect(readClaimSet(root).dead.length).toBe(1), { timeout: 5000 });
    });

    test('stays unresolved when a child that shares its group left a process behind', async () => {
      const helper = [
        'const helper = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { stdio: "ignore" });',
        'helper.unref();',
        'console.log(helper.pid);',
      ].join(' ');
      await runOwner([
        ...fencedOwner,
        `const launcher = spawnDeclared(context, () => spawn(process.execPath, ["-e", ${JSON.stringify(helper)}], { stdio: "inherit" }));`,
        'await once(launcher, "exit");',
        'await once(start(context, runsPastCapture), "exit");',
        die,
      ]);
      expect(alive.size).toBe(1);
      expect(readClaimSet(root).unresolved.length).toBe(1);
    });

    test('a claim that joins the fence later stays unresolved for a child the fence ran before it joined', async () => {
      await runOwner([
        ...fencedOwner,
        'await once(spawnDeclared(context, () => spawn(process.execPath, ["-e", ""], { stdio: "ignore" })), "exit");',
        'declareSpawnsOn(context, tryAcquireClaim({ root: `${root}-joined`, mode: "exclusive" }).acquired);',
        'fenceDeclaredSpawns(context);',
        'await once(start(context, runsPastCapture), "exit");',
        die,
      ]);
      expect(readClaimSet(`${root}-joined`).unresolved.length).toBe(1);
    });

    test('stays unresolved after a managed compiler exited, since its daemons leave its group', async () => {
      await runOwner([
        `const { spawnManagedCapture } = await import(${JSON.stringify(url('../exec.ts'))});`,
        'const context = { signal: new AbortController().signal, env: process.env };',
        'declareSpawnsOn(context, tryAcquireClaim({ root, mode: "exclusive" }).acquired);',
        'const { child } = await spawnManagedCapture(context, process.execPath, ["-e", runsPastCapture], { stdio: ["ignore", "pipe", "pipe"] });',
        'await once(child, "exit");',
        die,
      ]);
      expect(readClaimSet(root).unresolved.length).toBe(1);
    });

    test('stays unresolved when it died before recording any child', async () => {
      await runOwner([...fencedOwner, die]);
      const survey = readClaimSet(root);
      expect(survey.unresolved.length).toBe(1);
      expect(survey.unresolved[0]?.reason).toMatch(/killed before recording which one/);
    });

    test('stays unresolved when it died while starting a child, even though the child it recorded exited', async () => {
      await runOwner([
        ...fencedOwner,
        'await once(start(context, runsPastCapture), "exit");',
        'spawnDeclared(context, () => process.kill(process.pid, "SIGKILL"));',
      ]);
      expect(readClaimSet(root).unresolved.length).toBe(1);
    });

    test('stays unresolved when a child it started could leave processes outside its group', async () => {
      await runOwner([
        `const { keepFencesPending } = await import(${JSON.stringify(url('../engine/spawn-claims.ts'))});`,
        'const context = {};',
        'const claim = tryAcquireClaim({ root, mode: "exclusive" }).acquired;',
        'declareSpawnsOn(context, claim);',
        'fenceDeclaredSpawns(context);',
        'keepFencesPending([claim]);',
        'await once(start(context, runsPastCapture), "exit");',
        die,
      ]);
      expect(readClaimSet(root).unresolved.length).toBe(1);
    });

    test('a SIGTERM after the fenced child exited leaves a claim the next build takes (#7065)', async () => {
      const { signal } = await runOwner(
        [
          `const { runProcessOperation } = await import(${JSON.stringify(url('../cli-operation.ts'))});`,
          `const { getExecutor } = await import(${JSON.stringify(url('../exec.ts'))});`,
          'await runProcessOperation(process.cwd(), async (context) => {',
          '  declareSpawnsOn(context, tryAcquireClaim({ root, mode: "exclusive" }).acquired);',
          '  fenceDeclaredSpawns(context);',
          '  await getExecutor().runFileAsync(process.execPath, ["-e", runsPastCapture], {',
          '    timeoutMs: 10_000,',
          '    signal: context.signal,',
          '    context,',
          '    declareFor: context,',
          '  });',
          '  console.log("evaluated");',
          '  setInterval(() => {}, 1000);',
          '  await new Promise(() => {});',
          '});',
        ],
        'evaluated',
      );
      expect(signal).toBe('SIGTERM');
      const survey = readClaimSet(root);
      expect(survey.unresolved).toEqual([]);
      expect(survey.dead.length).toBe(1);
      expect(tryAcquireClaim({ root, mode: 'exclusive' }).acquired).toBeTruthy();
    });
  },
);
