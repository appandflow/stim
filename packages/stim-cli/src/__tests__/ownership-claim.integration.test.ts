import assert from 'node:assert';
import { once } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { getExecutor } from '../exec.ts';
import { captureProcessToken, processTokenBootId } from '../process-identity.ts';
import {
  claimFailure,
  claimFilesRemoveCommand,
  claimLiveness,
  claimRemoveCommand,
  clearClaimChild,
  clearFreeClaimSet,
  exclusiveClaimDir,
  inspectClaimSet,
  isClaimRefusal,
  joinRemoveCommands,
  markClaimChildPending,
  readClaimSet,
  releaseClaim,
  setClaimChild,
  settleClaim,
  sharedClaimDir,
  tryAcquireClaim,
} from '../ownership-claim.ts';
import {
  IMPOSSIBLE_PID,
  earlierBootClaimOwner,
  goneClaimOwner,
  liveClaimOwner,
  otherPidNamespaceClaimOwner,
  plantClaim,
  recycledClaimOwner,
} from './_factories.ts';
import { waitForPid } from './_pid-file.ts';

const bootIdReadable = processTokenBootId(captureProcessToken(process.pid)) !== null;

let root: string;

beforeEach(() => {
  root = join(mkdtempSync(join(tmpdir(), 'stim-claim-')), 'build.lock');
});

afterEach(() => {
  rmSync(dirname(root), { recursive: true, force: true });
});

describe('exclusive claims', () => {
  test('one process holds it and the next reads who holds it', () => {
    const first = tryAcquireClaim({ root, mode: 'exclusive', details: { projectRoot: '/w/a' } });
    assert(first.acquired);
    expect(first.acquired.owner.pid).toBe(process.pid);

    const second = tryAcquireClaim({ root, mode: 'exclusive' });
    expect(second.acquired).toBe(undefined);
    assert(second.held);
    expect(second.held.claimId).toBe(first.acquired.claimId);
    expect(second.held.details).toEqual({ projectRoot: '/w/a' });
  });

  test('a released claim leaves nothing behind and can be taken again', () => {
    const first = tryAcquireClaim({ root, mode: 'exclusive' });
    assert(first.acquired);
    expect(releaseClaim(first.acquired)).toBe(true);
    expect(existsSync(exclusiveClaimDir(root))).toBe(false);
    expect(releaseClaim(first.acquired)).toBe(true);
    expect(tryAcquireClaim({ root, mode: 'exclusive' }).acquired).toBeTruthy();
  });

  test('release refuses when another process replaced the claim', () => {
    const first = tryAcquireClaim({ root, mode: 'exclusive' });
    assert(first.acquired);
    writeFileSync(
      first.acquired.path,
      JSON.stringify({ claimId: 'someone-else', mode: 'exclusive', owner: liveClaimOwner() }),
    );
    expect(releaseClaim(first.acquired)).toBe(false);
    expect(existsSync(first.acquired.path)).toBe(true);
  });

  test('age is never a reason: an ancient claim whose holder runs is still held', () => {
    const first = tryAcquireClaim({ root, mode: 'exclusive' });
    assert(first.acquired);
    const longAgo = new Date(Date.now() - 6 * 60 * 60 * 1000);
    utimesSync(first.acquired.path, longAgo, longAgo);
    utimesSync(exclusiveClaimDir(root), longAgo, longAgo);
    expect(tryAcquireClaim({ root, mode: 'exclusive' }).held?.claimId).toBe(first.acquired.claimId);
  });

  test('a claim whose holder is gone is reaped and reported', () => {
    plantClaim(root, 'exclusive', goneClaimOwner(), { claimId: 'dead-one', details: { projectRoot: '/gone' } });
    const got = tryAcquireClaim({ root, mode: 'exclusive' });
    assert(got.acquired);
    expect(got.reaped.map((h) => h.claimId)).toEqual(['dead-one']);
    expect(got.reaped[0]!.details).toEqual({ projectRoot: '/gone' });
    expect(readdirSync(exclusiveClaimDir(root))).toEqual([`${got.acquired.claimId}.claim`]);
  });

  test('a recycled pid is a gone holder, not a live one', () => {
    plantClaim(root, 'exclusive', recycledClaimOwner(), { claimId: 'recycled' });
    const got = tryAcquireClaim({ root, mode: 'exclusive' });
    assert(got.acquired);
    expect(got.reaped.map((h) => h.claimId)).toEqual(['recycled']);
  });

  test('an empty claim directory left by a crash blocks nothing', () => {
    mkdirSync(exclusiveClaimDir(root), { recursive: true });
    expect(tryAcquireClaim({ root, mode: 'exclusive' }).acquired).toBeTruthy();
  });
});

describe('claim storage failures', () => {
  test.each(['exclusive', 'shared'] as const)(
    'a dangling claim-store ancestor reports ENOENT for %s claims',
    (mode) => {
      const home = dirname(root);
      const link = join(home, 'dangling');
      symlinkSync(join(home, 'missing'), link);
      const blocked = join(link, 'build.lock');
      try {
        expect(() => tryAcquireClaim({ root: blocked, mode })).toThrow(expect.objectContaining({ code: 'ENOENT' }));
      } finally {
        rmSync(link);
      }
    },
  );

  test('a dangling shared-publication directory refuses without replacing it', () => {
    mkdirSync(root);
    const link = sharedClaimDir(root);
    symlinkSync(join(root, 'missing'), link);
    expect(() => tryAcquireClaim({ root, mode: 'shared' })).toThrow(
      expect.objectContaining({ code: 'STIM_CLAIM_REFUSED', claimPath: link }),
    );
    expect(readlinkSync(link)).toBe(join(root, 'missing'));
  });

  test.each(['root', 'exclusive', 'shared'])('keeps orphan records through a linked %s claim directory', (mode) => {
    const outside = join(dirname(root), 'outside');
    const orphan = join(outside, ...(mode === 'root' ? ['exclusive'] : []), 'report.child');
    mkdirSync(dirname(orphan), { recursive: true });
    writeFileSync(orphan, 'keep');
    const link = mode === 'root' ? root : join(root, mode);
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(outside, link, 'junction');

    expect(clearFreeClaimSet({ root }).status).toBe('refused');
    expect(readFileSync(orphan, 'utf8')).toBe('keep');
  });
});

describe('refusing instead of guessing', () => {
  const refusal = (fn: () => unknown) => {
    try {
      fn();
    } catch (err) {
      if (!isClaimRefusal(err)) throw err;
      return err;
    }
    throw new Error('the claim was resolved when it could not be');
  };

  test('a record with no usable process token refuses, names the claim and the command, and removes nothing', () => {
    const path = plantClaim(root, 'exclusive', { pid: 4242, processToken: 'not-a-token' }, { claimId: 'mystery' });
    const err = refusal(() => tryAcquireClaim({ root, mode: 'exclusive', label: 'ios build' }));
    expect(err.claimPath).toBe(path);
    expect(err.removeCommand).toBe(claimRemoveCommand(path));
    expect(err.message).toContain(path);
    expect(err.message).toContain(process.platform === 'win32' ? claimRemoveCommand(path) : `rm -f '${path}'`);
    expect(err.message).toContain('ios build');
    expect(existsSync(path)).toBe(true);
  });

  test('an unreadable record is not a dead holder', () => {
    const dir = exclusiveClaimDir(root);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'truncated.claim'), '{"claimId":"truncated","owner":{"pid"');
    refusal(() => tryAcquireClaim({ root, mode: 'exclusive' }));
    expect(existsSync(join(dir, 'truncated.claim'))).toBe(true);
  });

  test('a claim that declared a child and never recorded it refuses', () => {
    plantClaim(root, 'exclusive', goneClaimOwner(), { claimId: 'spawning', child: { record: null } });
    const err = refusal(() => tryAcquireClaim({ root, mode: 'exclusive' }));
    expect(err.message).toMatch(/killed before recording which one/);
  });

  test.skipIf(!bootIdReadable)(
    'an unrecorded child is reaped once its owner was recorded in an earlier boot (skipped where tokens carry no boot id)',
    () => {
      plantClaim(root, 'exclusive', earlierBootClaimOwner(), { claimId: 'rebooted', child: { record: null } });
      const got = tryAcquireClaim({ root, mode: 'exclusive' });
      expect(got.acquired).toBeTruthy();
      expect(got.reaped.map((holder) => holder.claimId)).toEqual(['rebooted']);
    },
  );

  test.skipIf(process.platform !== 'linux')(
    'an unrecorded child from another PID namespace of this boot refuses',
    () => {
      plantClaim(root, 'exclusive', otherPidNamespaceClaimOwner(), { claimId: 'container', child: { record: null } });
      expect(refusal(() => tryAcquireClaim({ root, mode: 'exclusive' })).claimPath).toContain('container.claim');
    },
  );

  test.skipIf(process.platform !== 'linux')('a child list from another PID namespace of this boot refuses', () => {
    const path = plantClaim(root, 'exclusive', otherPidNamespaceClaimOwner(), {
      claimId: 'container',
      child: { record: null, records: [otherPidNamespaceClaimOwner(IMPOSSIBLE_PID + 1)] },
    });
    expect(refusal(() => tryAcquireClaim({ root, mode: 'exclusive' })).claimPath).toBe(path);
    expect(existsSync(path)).toBe(true);
  });

  test.skipIf(!bootIdReadable)('a child list is reaped after a confirmed reboot', () => {
    plantClaim(root, 'exclusive', earlierBootClaimOwner(), {
      claimId: 'rebooted-list',
      child: { record: null, records: [] },
    });
    const got = tryAcquireClaim({ root, mode: 'exclusive' });
    expect(got.acquired).toBeTruthy();
    expect(got.reaped.map((holder) => holder.claimId)).toEqual(['rebooted-list']);
  });

  test.skipIf(!bootIdReadable)('an earlier boot does not release a child marker that is not an explicit null', () => {
    plantClaim(root, 'exclusive', earlierBootClaimOwner(), { claimId: 'garbled', child: { record: { pid: 1 } } });
    expect(refusal(() => tryAcquireClaim({ root, mode: 'exclusive' })).claimPath).toContain('garbled.claim');
  });

  test('a child marker Stim cannot read is not a claim it may reap', () => {
    const path = plantClaim(root, 'exclusive', goneClaimOwner(), { claimId: 'stuck' });
    mkdirSync(join(exclusiveClaimDir(root), 'stuck.child', 'not-empty'), { recursive: true });
    refusal(() => tryAcquireClaim({ root, mode: 'exclusive' }));
    expect(existsSync(path)).toBe(true);
  });

  test.skipIf(process.getuid?.() === 0 || process.platform === 'win32')(
    'a reap that fails for any reason but ENOENT refuses (POSIX directory permissions; skipped on win32)',
    () => {
      const path = plantClaim(root, 'exclusive', goneClaimOwner(), { claimId: 'unremovable' });
      chmodSync(exclusiveClaimDir(root), 0o500);
      try {
        const err = refusal(() => tryAcquireClaim({ root, mode: 'exclusive' }));
        expect(err.message).toMatch(/could not be removed/);
        expect(existsSync(path)).toBe(true);
      } finally {
        chmodSync(exclusiveClaimDir(root), 0o700);
      }
    },
  );

  test('the remedy for a claim that declared a child clears it in one go', () => {
    const path = plantClaim(root, 'exclusive', goneClaimOwner(), { claimId: 'spawned', child: { record: null } });
    refusal(() => tryAcquireClaim({ root, mode: 'exclusive' }));
    rmSync(path, { force: true });
    expect(tryAcquireClaim({ root, mode: 'exclusive' }).acquired).toBeTruthy();
  });

  test('a claim path that is a file says so, rather than retrying until it gives up', () => {
    rmSync(root, { recursive: true, force: true });
    mkdirSync(dirname(root), { recursive: true });
    writeFileSync(root, 'not a claim directory');
    const err = refusal(() => tryAcquireClaim({ root, mode: 'exclusive' }));
    expect(err.claimPath).toBe(root);
    expect(err.message).toContain('blocked by a non-directory path');
  });

  describe.skipIf(process.platform === 'win32')(
    'remedies the test runs as a shell command (POSIX mv, rm and POSIX quoting; cmd.exe cannot parse them; skipped on win32)',
    () => {
      test.each(['exclusive', 'shared'] as const)(
        'a %s claim remedy preserves the actual blocking ancestor and its siblings',
        (mode) => {
          const home = dirname(root);
          const blocker = join(home, "warm locks' file");
          const bystander = join(home, 'keep');
          writeFileSync(blocker, 'unrelated contents');
          writeFileSync(bystander, 'keep');
          const blocked = join(blocker, 'repository.lock');
          try {
            const err = refusal(() => tryAcquireClaim({ root: blocked, mode }));
            expect(err.claimPath).toBe(blocker);
            expect(err.removeCommand).toMatch(/^mv -i /);
            getExecutor().runFile('/bin/sh', ['-c', err.removeCommand], { timeoutMs: 60_000 });
            expect(readFileSync(`${blocker}.stim-backup`, 'utf8')).toBe('unrelated contents');
            expect(readFileSync(bystander, 'utf8')).toBe('keep');
            const acquired = tryAcquireClaim({ root: blocked, mode }).acquired;
            expect(acquired).toBeDefined();
            releaseClaim(acquired);
          } finally {
            rmSync(blocker, { recursive: true, force: true });
            rmSync(`${blocker}.stim-backup`, { force: true });
            rmSync(bystander, { force: true });
          }
        },
      );

      test('the printed remedy, run as printed, clears the claim and nothing beside it', () => {
        const home = mkdtempSync(join(tmpdir(), 'stim-claim-remedy-'));
        const bystander = join(home, 'cache');
        mkdirSync(bystander, { recursive: true });
        writeFileSync(join(bystander, 'artifact'), 'not mine to delete');
        try {
          for (const awkward of ['cache home', "it's cache"]) {
            const set = join(home, awkward, 'build.lock');
            const planted = plantClaim(set, 'exclusive', { pid: 4242, processToken: 'not-a-token' });
            const err = refusal(() => tryAcquireClaim({ root: set, mode: 'exclusive' }));
            expect(err.removeCommand).toBe(claimRemoveCommand(planted));
            getExecutor().runFile('/bin/sh', ['-c', err.removeCommand], { timeoutMs: 60_000 });
            expect(existsSync(planted)).toBe(false);
            expect(existsSync(join(bystander, 'artifact'))).toBe(true);
            expect(tryAcquireClaim({ root: set, mode: 'exclusive' }).acquired).toBeTruthy();

            getExecutor().runFile('/bin/sh', ['-c', claimRemoveCommand(set)], { timeoutMs: 60_000 });
            expect(existsSync(set)).toBe(false);
            expect(existsSync(join(bystander, 'artifact'))).toBe(true);
          }
        } finally {
          rmSync(home, { recursive: true, force: true });
        }
      });
    },
  );

  test('a claim directory holding foreign files refuses rather than being overwritten', () => {
    const dir = exclusiveClaimDir(root);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'notes.txt'), 'hello');
    const err = refusal(() => tryAcquireClaim({ root, mode: 'exclusive' }));
    expect(err.message).toMatch(/files Stim did not write/);
  });
});

describe('clearing a claim set that holds nothing', () => {
  test('clears a set left by an interrupted publication, and keeps content it did not write', () => {
    plantClaim(root, 'exclusive', goneClaimOwner(), { claimId: 'dead-one' });
    mkdirSync(join(root, '.staging-interrupted'), { recursive: true });
    writeFileSync(join(root, '.staging-interrupted', 'half.claim'), '{');
    writeFileSync(join(root, 'notes.txt'), 'someone else put this here');

    expect(clearFreeClaimSet({ root })).toEqual({ status: 'failed', reason: 'it still holds notes.txt' });
    expect(existsSync(join(root, 'notes.txt'))).toBe(true);
    expect(existsSync(join(root, '.staging-interrupted'))).toBe(false);
    expect(readClaimSet(root).dead).toEqual([]);

    rmSync(join(root, 'notes.txt'));
    expect(clearFreeClaimSet({ root })).toEqual({ status: 'cleared' });
    expect(existsSync(root)).toBe(false);
  });

  test.skipIf(process.getuid?.() === 0 || process.platform === 'win32')(
    'a staging deletion failure releases the cleanup claim and preserves the payload (POSIX directory permissions; skipped on win32)',
    () => {
      const staging = join(root, '.staging-interrupted');
      const payload = join(staging, 'partial.claim');
      mkdirSync(staging, { recursive: true });
      writeFileSync(payload, '{');
      chmodSync(staging, 0);
      try {
        expect(clearFreeClaimSet({ root })).toEqual({ status: 'failed', reason: expect.stringContaining('EACCES') });
        expect(readClaimSet(root).live).toEqual([]);
        expect(existsSync(staging)).toBe(true);
      } finally {
        chmodSync(staging, 0o700);
      }
      expect(readFileSync(payload, 'utf-8')).toBe('{');
      expect(clearFreeClaimSet({ root })).toEqual({ status: 'cleared' });
      expect(existsSync(root)).toBe(false);
    },
  );

  test('a set a live process holds is left exactly as it was', () => {
    const got = tryAcquireClaim({ root, mode: 'exclusive' });
    assert(got.acquired);
    const cleared = clearFreeClaimSet({ root });
    expect(cleared.status).toBe('held');
    expect(existsSync(got.acquired.path)).toBe(true);
    expect(readClaimSet(root).live.map((h) => h.claimId)).toEqual([got.acquired.claimId]);
  });
});

describe('shared and exclusive', () => {
  test('shared claims coexist and hold an exclusive acquirer off until the last one goes', () => {
    const a = tryAcquireClaim({ root, mode: 'shared' });
    const b = tryAcquireClaim({ root, mode: 'shared' });
    assert(a.acquired && b.acquired);
    expect(readClaimSet(root).live.length).toBe(2);

    const writer = tryAcquireClaim({ root, mode: 'exclusive' });
    expect(writer.acquired).toBe(undefined);
    assert(writer.pending && writer.waitingFor);
    expect(writer.waitingFor.length).toBe(2);

    releaseClaim(a.acquired);
    expect(settleClaim(writer.pending).acquired).toBe(undefined);
    releaseClaim(b.acquired);
    expect(settleClaim(writer.pending).acquired?.claimId).toBe(writer.pending.claimId);
  });

  test('a reader yields to a live exclusive claim and leaves no claim of its own behind', () => {
    const writer = tryAcquireClaim({ root, mode: 'exclusive' });
    assert(writer.acquired);
    const reader = tryAcquireClaim({ root, mode: 'shared' });
    expect(reader.acquired).toBe(undefined);
    expect(reader.held?.claimId).toBe(writer.acquired.claimId);
    expect(existsSync(sharedClaimDir(root))).toBe(false);
  });

  test('a waiting writer keeps its claim, so new readers wait rather than starving it', () => {
    const reader = tryAcquireClaim({ root, mode: 'shared' });
    assert(reader.acquired);
    const writer = tryAcquireClaim({ root, mode: 'exclusive' });
    assert(writer.pending);
    expect(tryAcquireClaim({ root, mode: 'shared' }).acquired).toBe(undefined);
    releaseClaim(reader.acquired);
    expect(settleClaim(writer.pending).acquired).toBeTruthy();
  });

  test('a shared claim whose holder is gone is reaped', () => {
    plantClaim(root, 'shared', goneClaimOwner(), { claimId: 'dead-reader' });
    const got = tryAcquireClaim({ root, mode: 'exclusive' });
    assert(got.acquired);
    expect(got.reaped.map((h) => h.claimId)).toEqual(['dead-reader']);
  });
});

describe('a claim whose work runs in a spawned process group', () => {
  test.skipIf(process.platform === 'win32')(
    'the claim stays held while a descendant of the recorded child is alive, and is reaped once the group exits (POSIX process groups; skipped on win32)',
    async ({ onTestFinished }) => {
      const dir = mkdtempSync(join(tmpdir(), 'stim-claim-group-'));
      onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
      const leader = join(dir, 'leader.mjs');
      const pidFile = join(dir, 'grandchild.pid');
      writeFileSync(
        leader,
        [
          'const { spawn } = await import("node:child_process");',
          'const { writeFileSync } = await import("node:fs");',
          'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });',
          'child.unref();',
          `writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
        ].join('\n'),
      );

      const held = tryAcquireClaim({ root, mode: 'exclusive' });
      assert(held.acquired);
      const group = getExecutor().spawn(process.execPath, [leader], { detached: true, stdio: 'ignore' });
      assert(group.pid);
      const childRecord = { pid: group.pid, processToken: captureProcessToken(group.pid)! };
      expect(childRecord.processToken).toBeTruthy();
      markClaimChildPending(held.acquired);
      setClaimChild(held.acquired, childRecord);
      await once(group, 'exit');

      const grandchild = await waitForPid(pidFile, 4000);

      try {
        const dead = goneClaimOwner();
        writeFileSync(
          held.acquired.path,
          JSON.stringify({
            claimId: held.acquired.claimId,
            mode: 'exclusive',
            owner: dead,
            startedAt: '',
            details: {},
          }),
        );
        const survey = readClaimSet(root);
        expect(survey.live.length).toBe(1);
        expect(claimLiveness(survey.live[0]!)).toBe('live');
        expect(tryAcquireClaim({ root, mode: 'exclusive' }).acquired).toBe(undefined);

        process.kill(grandchild, 'SIGKILL');
        for (let i = 0; i < 200 && readClaimSet(root).live.length > 0; i++) {
          await new Promise((r) => setTimeout(r, 20));
        }
        expect(readClaimSet(root).dead.length).toBe(1);
        expect(tryAcquireClaim({ root, mode: 'exclusive' }).acquired).toBeTruthy();
      } finally {
        try {
          process.kill(grandchild, 'SIGKILL');
        } catch {}
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  test('a recycled child pid is unresolvable, not a live holder', () => {
    const got = tryAcquireClaim({ root, mode: 'exclusive' });
    assert(got.acquired);
    setClaimChild(got.acquired, recycledClaimOwner());
    writeFileSync(
      got.acquired.path,
      JSON.stringify({ claimId: got.acquired.claimId, mode: 'exclusive', owner: goneClaimOwner(), details: {} }),
    );
    const survey = readClaimSet(root);
    expect(survey.live.length).toBe(0);
    expect(survey.dead.length).toBe(0);
    expect(survey.unresolved.length).toBe(1);
  });

  test('clearing the child record hands liveness back to the owner', () => {
    const got = tryAcquireClaim({ root, mode: 'exclusive' });
    assert(got.acquired);
    markClaimChildPending(got.acquired);
    expect(readClaimSet(root).unresolved.length).toBe(0);
    clearClaimChild(got.acquired);
    expect(readClaimSet(root).live.length).toBe(1);
  });
});

const STRESS_TIMEOUT_MS = process.platform === 'win32' ? 120_000 : 60_000;

describe('a real race between real processes', { timeout: 30_000 }, () => {
  test('exactly one of six processes takes the claim, and a dead claim does not stop them', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'stim-claim-race-'));
    const script = join(dir, 'racer.mjs');
    const url = new URL('../ownership-claim.ts', import.meta.url).href;
    writeFileSync(
      script,
      [
        `const { tryAcquireClaim } = await import(${JSON.stringify(url)});`,
        'const got = tryAcquireClaim({ root: process.argv[2], mode: "exclusive", details: { name: process.argv[3] } });',
        'await new Promise((r) => setTimeout(r, 1200));',
        'console.log(JSON.stringify({ acquired: Boolean(got.acquired), held: got.held?.details ?? null }));',
      ].join('\n'),
    );
    plantClaim(root, 'exclusive', goneClaimOwner(), { claimId: 'left-by-a-crash' });

    const run = (name: string) =>
      new Promise<string>((resolve, reject) => {
        const child = getExecutor().spawn(process.execPath, [script, root, name], {
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let out = '';
        let err = '';
        child.stdout?.on('data', (d) => (out += d));
        child.stderr?.on('data', (d) => (err += d));
        child.on('error', reject);
        child.on('exit', (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(err || `exit ${code}`))));
      });

    try {
      const answers = (await Promise.all(['a', 'b', 'c', 'd', 'e', 'f'].map(run))).map((line) => JSON.parse(line));
      expect(answers.filter((a) => a.acquired).length).toBe(1);
      const losers = answers.filter((a) => !a.acquired);
      expect(losers.length).toBe(5);
      for (const loser of losers) expect(typeof loser.held.name).toBe('string');
      expect(existsSync(join(exclusiveClaimDir(root), 'left-by-a-crash.claim'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test(
    'many processes cycling the same claim set never overlap and never surface a raw errno',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'stim-claim-stress-'));
      const script = join(dir, 'cycle.mjs');
      const url = new URL('../ownership-claim.ts', import.meta.url).href;
      writeFileSync(
        script,
        [
          `const { tryAcquireClaim, releaseClaim } = await import(${JSON.stringify(url)});`,
          'const { existsSync, writeFileSync, rmSync } = await import("node:fs");',
          'const [root, witness, mode, rounds] = process.argv.slice(2);',
          'let acquired = 0;',
          'let overlaps = 0;',
          'for (let i = 0; i < Number(rounds); i++) {',
          '  let got;',
          '  try {',
          '    got = tryAcquireClaim({ root, mode });',
          '  } catch (err) {',
          '    console.log(JSON.stringify({ threw: err.code ?? String(err), reason: err.reason, path: err.claimPath, iteration: i }));',
          '    process.exit(0);',
          '  }',
          '  if (got.pending) releaseClaim(got.pending);',
          '  if (!got.acquired) continue;',
          '  acquired++;',
          '  if (mode === "exclusive") {',
          '    if (existsSync(witness)) overlaps++;',
          '    writeFileSync(witness, String(process.pid));',
          '  }',
          '  if (mode === "exclusive") rmSync(witness, { force: true });',
          '  releaseClaim(got.acquired);',
          '}',
          'console.log(JSON.stringify({ acquired, overlaps }));',
        ].join('\n'),
      );

      const run = (mode: string) =>
        new Promise<{ acquired?: number; overlaps?: number; threw?: string; reason?: string; path?: string }>(
          (resolve, reject) => {
            const child = getExecutor().spawn(process.execPath, [script, root, join(dir, 'witness'), mode, '150'], {
              stdio: ['ignore', 'pipe', 'pipe'],
            });
            let out = '';
            let err = '';
            child.stdout?.on('data', (d) => (out += d));
            child.stderr?.on('data', (d) => (err += d));
            child.on('error', reject);
            child.on('close', (code) => {
              if (code !== 0) return reject(new Error(err || `exit ${code}`));
              resolve(JSON.parse(out.trim().split('\n').at(-1)!));
            });
          },
        );

      try {
        const exclusive = await Promise.all(['exclusive', 'exclusive', 'exclusive', 'exclusive'].map(run));
        expect(exclusive.filter((a) => a.threw)).toEqual([]);
        expect(exclusive.reduce((sum, a) => sum + (a.overlaps ?? 0), 0)).toBe(0);
        expect(exclusive.reduce((sum, a) => sum + (a.acquired ?? 0), 0)).toBeGreaterThan(0);

        rmSync(root, { recursive: true, force: true });
        const shared = await Promise.all(['shared', 'shared', 'shared', 'shared'].map(run));
        expect(shared.filter((a) => a.threw)).toEqual([]);
        expect(shared.every((a) => (a.acquired ?? 0) > 0)).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    STRESS_TIMEOUT_MS,
  );

  test('a holder killed without releasing leaves a claim the next process takes over', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'stim-claim-kill-'));
    const script = join(dir, 'suicide.mjs');
    const url = new URL('../ownership-claim.ts', import.meta.url).href;
    writeFileSync(
      script,
      [
        `const { tryAcquireClaim } = await import(${JSON.stringify(url)});`,
        'tryAcquireClaim({ root: process.argv[2], mode: "exclusive" });',
        'process.kill(process.pid, "SIGKILL");',
      ].join('\n'),
    );
    const child = getExecutor().spawn(process.execPath, [script, root], { stdio: 'ignore' });
    await once(child, 'exit');
    try {
      expect(readClaimSet(root).live.length).toBe(0);
      const state = inspectClaimSet(root);
      expect(state.exclusive).toBe(null);
      expect(state.reaped.length).toBe(1);
      expect(tryAcquireClaim({ root, mode: 'exclusive' }).acquired).toBeTruthy();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('claimFailure', () => {
  test('an unavailable claim without a remedy still gives a retry instruction', () => {
    const error = Object.assign(new Error('Cannot verify the child.'), { code: 'STIM_CLAIM_UNAVAILABLE' });
    const failure = claimFailure(error, 'stim gc');
    expect(failure?.remedy).not.toContain('undefined');
    expect(failure?.remedy).toContain('`stim gc`');
  });
});

test('claim remedies print POSIX commands, and PowerShell commands on Windows', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const dir = join(mkdtempSync(join(tmpdir(), 'stim-claim-pwsh-')), "it's cache");
  const claim = join(dir, 'owner.claim');
  const child = join(dir, 'owner.child');
  const posix = (path: string) => `'${path.replaceAll("'", "'\\''")}'`;
  const powershell = (path: string) => `'${path.replaceAll("'", "''")}'`;
  mkdirSync(dir);
  writeFileSync(claim, '');
  try {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    expect(claimFilesRemoveCommand(claim)).toBe(`rm -f ${posix(claim)} ${posix(child)}`);
    expect(joinRemoveCommands(['a', 'b'])).toBe('a && b');
    Object.defineProperty(process, 'platform', { value: 'win32' });
    expect(claimRemoveCommand(dir)).toBe(`Remove-Item -Recurse -Force -LiteralPath ${powershell(dir)}`);
    expect(claimFilesRemoveCommand(claim)).toBe(`Remove-Item -Force -LiteralPath ${powershell(claim)}`);
    writeFileSync(child, '');
    expect(claimFilesRemoveCommand(claim)).toBe(
      `Remove-Item -Force -LiteralPath ${powershell(claim)}, ${powershell(child)}`,
    );
    expect(joinRemoveCommands(['a', 'b'])).toBe('a; b');
  } finally {
    if (platform) Object.defineProperty(process, 'platform', platform);
    rmSync(dirname(dir), { recursive: true, force: true });
  }
});
