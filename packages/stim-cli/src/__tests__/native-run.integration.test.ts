import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { runStop, stopWorkspaceNow } from '../commands/stop.ts';
import { workspaceNativeRunClaim } from '@stim-cli/core/state';
import {
  cancelledFailure,
  decideStopAction,
  NATIVE_RUN_LOCK,
  nativeRunWaitNotice,
  runCancellation,
  withNativeBuildRun,
  type NativeRunHolder,
} from '../engine/native-run.ts';
import { spawnDeclared } from '../engine/spawn-claims.ts';
import { workspaceProcessLockPath } from '../engine/workspace-process-lock.ts';
import { testContext } from './_context.ts';
import { getExecutor } from '../exec.ts';
import { isClaimRefusal, readClaimSet, type ClaimHolder } from '../ownership-claim.ts';
import { upsertProject } from '../workspace/config.ts';
import { workspaceDir } from '../workspace/paths.ts';
import { writeWorkspaceState } from '../workspace/workspace-state.ts';

const ios = (slot = 'default'): Omit<NativeRunHolder, 'takesSignals'> => ({ command: 'ios', platform: 'ios', slot });

describe('decideStopAction', () => {
  test.each([
    [
      'a build whose owner is gone while its tool holds the claim is refused, not signalled',
      undefined,
      ios(),
      'gone',
      ['default'],
      'refuse',
    ],
    ['a build whose owner pid was reused is refused', 'default', ios(), 'different', ['default'], 'refuse'],
    [
      'another stop is waited on',
      undefined,
      { command: 'stop', platform: null, slot: 'default' },
      'same',
      ['default'],
      'wait',
    ],
    [
      'a web share start in stim-server is waited on, never interrupted',
      undefined,
      { command: 'share', platform: null, slot: 'default' },
      'same',
      ['default'],
      'wait',
    ],
  ] as const)('%s', (_name, stopSlot, holder, ownerIdentity, deviceSlots, action) => {
    expect(decideStopAction({ stopSlot, holder, ownerIdentity, deviceSlots }).action).toBe(action);
  });
});

test('a wait on the native-run lock is announced at once, per holder, and every 30 seconds', () => {
  let at = Date.parse('2026-09-25T12:12:00Z');
  const lines: string[] = [];
  const notice = nativeRunWaitNotice({ write: (line) => lines.push(line), now: () => at });
  const holder = (claimId: string, details: Record<string, unknown>) =>
    ({
      claimId,
      owner: { pid: 4242, processToken: 't' },
      startedAt: '2026-09-25T12:00:00Z',
      details,
    }) as unknown as ClaimHolder;
  const build = holder('a', { command: 'ios', platform: 'ios', slot: 'default' });
  notice(build);
  at += 29_000;
  notice(build);
  at += 1_000;
  notice(build);
  notice(holder('b', { command: 'android', platform: 'android', slot: 'tablet' }));
  notice(holder('c', {}));
  expect(lines).toEqual([
    'waiting for `stim ios` (pid 4242, running for 12m00s) in this workspace to finish',
    'still waiting for `stim ios` (pid 4242, running for 12m30s)',
    'waiting for `stim android --slot tablet` (pid 4242, running for 12m30s) in this workspace to finish',
    'waiting for another Stim run (pid 4242, running for 12m30s) in this workspace to finish',
  ]);
});

describe('stop against a real native-run holder', { timeout: 30_000 }, () => {
  let dir: string;
  let root: string;
  let script: string;
  const children: ChildProcess[] = [];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'stim-native-run-'));
    process.env.STIM_HOME = join(dir, 'home');
    root = join(dir, 'app');
    mkdirSync(root);
    script = join(dir, 'holder.mjs');
    const nativeRun = new URL('../engine/native-run.ts', import.meta.url).href;
    const spawnClaims = new URL('../engine/spawn-claims.ts', import.meta.url).href;
    const exec = new URL('../exec.ts', import.meta.url).href;
    const buildSlots = new URL('../engine/build-slots.ts', import.meta.url).href;
    const admission = new URL('../engine/device-capacity.ts', import.meta.url).href;
    const cliOperation = new URL('../cli-operation.ts', import.meta.url).href;
    const operationStateUrl = new URL('../engine/operation-state.ts', import.meta.url).href;
    const fingerprintOwnership = new URL('../engine/fingerprint-ownership.ts', import.meta.url).href;
    writeFileSync(
      script,
      [
        `const { cancelledFailure, runCancellation, runCancellationSignal, withNativeBuildRun } = await import(${JSON.stringify(nativeRun)});`,
        `const { spawnDeclared } = await import(${JSON.stringify(spawnClaims)});`,
        `const { getExecutor, spawnManagedCapture } = await import(${JSON.stringify(exec)});`,
        `const { releaseBuildSlot, tryAcquireBuildSlot } = await import(${JSON.stringify(buildSlots)});`,
        `const { withDeviceBootAdmission } = await import(${JSON.stringify(admission)});`,
        `const { processContext, runProcessOperation } = await import(${JSON.stringify(cliOperation)});`,
        `const { operationState } = await import(${JSON.stringify(operationStateUrl)});`,
        `const { withFingerprintOwnership } = await import(${JSON.stringify(fingerprintOwnership)});`,
        'const { once } = await import("node:events");',
        'const [root, command, slot, tool] = process.argv.slice(2);',
        'const embedded = async (root, fn) => {',
        '  const controller = new AbortController();',
        '  const context = processContext(root, controller.signal);',
        '  operationState(context).abortOperation = (reason) => controller.abort(reason);',
        '  return { value: await fn(context) };',
        '};',
        'const operate = tool.startsWith("embedded") ? embedded : (root, fn) => runProcessOperation(root, fn, { hangup: tool === "fingerprint-hangup" });',
        'if (tool === "stubborn") process.on("SIGINT", () => {});',
        'const { value: result } = await operate(root, (context) => withNativeBuildRun(context, root, { command, platform: command, slot }, async () => {',
        '  console.log("holding");',
        '  if (tool === "compiler-fingerprint") {',
        '    const buildSlot = tryAcquireBuildSlot({ max: 1, root, context });',
        '    if (!buildSlot?.claim) throw new Error("no build slot");',
        '    try {',
        '      const compiler = await spawnManagedCapture(context, process.execPath, ["-e", "process.on(\'SIGTERM\', () => console.log(\'compiler-sigterm\')); console.log(\'compiler-ready\'); setInterval(() => {}, 1000)"], { stdio: ["ignore", "pipe", "ignore"] });',
        '      await new Promise((resolve) => {',
        '        let buf = "";',
        '        compiler.child.stdout.on("data", (chunk) => {',
        '          buf += chunk.toString();',
        '          if (buf.includes("compiler-ready")) resolve();',
        '          if (buf.includes("compiler-sigterm")) console.log("compiler-sigterm");',
        '        });',
        '      });',
        '      const fp = withFingerprintOwnership(context, root, async () => {',
        '        console.log(`tool:${compiler.child.pid}`);',
        '        const keep = setInterval(() => {}, 1000);',
        '        if (!context.signal.aborted) await once(context.signal, "abort");',
        '        clearInterval(keep);',
        '      });',
        '      await compiler.result.catch(() => {});',
        '      await compiler.finish().catch(() => {});',
        '      await fp.catch(() => {});',
        '    } finally { releaseBuildSlot(buildSlot); }',
        '    return runCancellation(context);',
        '  }',
        '  if (tool.endsWith("-fingerprint")) {',
        '    const buildSlot = tryAcquireBuildSlot({ max: 1, root, context });',
        '    if (!buildSlot?.claim) throw new Error("no build slot");',
        '    try {',
        '      const compiler = await spawnManagedCapture(context, process.execPath, ["-e", ""], { stdio: "ignore" });',
        '      await compiler.result;',
        '      await compiler.finish();',
        '      await withFingerprintOwnership(context, root, async () => {',
        '        if (tool === "kill-fingerprint") {',
        '          const child = spawnDeclared(context, () => getExecutor().spawn(process.execPath, ["-e", `const poll = setInterval(() => {',
        '          if (require("node:fs").existsSync(process.argv[1])) { clearInterval(poll); clearTimeout(limit); }',
        '        }, 20); const limit = setTimeout(() => clearInterval(poll), 15_000);`, `${root}/release`], { detached: true, stdio: "ignore" }), { detached: true });',
        '          console.log(`fingerprint group:${child.pid}`);',
        '        }',
        '        for (const detached of tool === "shared-group-fingerprint" ? [false, true] : [true]) {',
        '          await getExecutor().runFileAsync(process.execPath, ["-e", "process.stdin.resume()"], {',
        '            declareFor: context, ownProcessGroup: detached, input: "", timeoutMs: 5000,',
        '          });',
        '        }',
        '        const keep = setInterval(() => {}, 1000);',
        '        console.log("build ok; fingerprinting");',
        '        try {',
        '          await once(context.signal, "abort");',
        '          const interrupted = once(process, "SIGINT");',
        '          console.log("terminating");',
        '          await interrupted;',
        '        } finally { clearInterval(keep); }',
        '      }, { recordChildren: true });',
        '    } finally { releaseBuildSlot(buildSlot); }',
        '    return runCancellation(context);',
        '  }',
        '  if (tool === "queue") {',
        '    try {',
        '      await withDeviceBootAdmission({ platform: command, key: "new" }, async () => console.log("booted"), {',
        '        root, max: 1, signal: runCancellationSignal(context),',
        '        sources: { config: null, sims: [], booting: [{ platform: "ios", key: "other" }] },',
        '        waitingFor: (info) => { if (info) console.log("queued"); },',
        '      });',
        '    } catch (error) {',
        '      return cancelledFailure(context, command, { code: error.name });',
        '    }',
        '  }',
        '  if (tool === "tool" || tool === "stubborn-tool" || tool === "embedded") {',
        '    const body = tool !== "stubborn-tool" ? "setInterval(() => {}, 1000)" : "process.on(\'SIGINT\', () => {}); setInterval(() => {}, 1000)";',
        '    const child = spawnDeclared(context, () => getExecutor().spawn(process.execPath, ["-e", body], { stdio: "ignore" }));',
        '    console.log(`tool:${child.pid}`);',
        '    await once(child, "exit");',
        '    return runCancellation(context);',
        '  }',
        '  if (tool.startsWith("fingerprint")) {',
        '    await withFingerprintOwnership(context, root, async () => {',
        '      const body = tool === "fingerprint-running" ? "setInterval(() => {}, 1000)" : "";',
        '      const child = spawnDeclared(context, () => getExecutor().spawn(process.execPath, ["-e", body], { stdio: "ignore" }));',
        '      const exited = once(child, "exit");',
        '      if (tool === "fingerprint" || tool === "fingerprint-hangup") await exited;',
        '      console.log(`tool:${child.pid}`);',
        '      const keep = setInterval(() => {}, 1000);',
        '      if (!context.signal.aborted) await once(context.signal, "abort");',
        '      clearInterval(keep);',
        '      child.kill("SIGTERM");',
        '      await exited;',
        '    });',
        '    if (runCancellation(context)) return runCancellation(context);',
        '    console.log("after the fingerprint");',
        '  }',
        '  await new Promise((resolve) => setTimeout(resolve, 20_000));',
        '  return "finished";',
        '}, { write: (line) => console.error(line) }));',
        'console.log(JSON.stringify({ result }));',
      ].join('\n'),
    );
  });

  afterEach(() => {
    for (const child of children.splice(0)) child.kill('SIGKILL');
    delete process.env.STIM_HOME;
    rmSync(dir, { recursive: true, force: true });
  });

  async function startHolder(
    command: string,
    slot: string,
    tool:
      | 'tool'
      | 'stubborn-tool'
      | 'embedded'
      | 'embedded-sleep'
      | 'sleep'
      | 'stubborn'
      | 'queue'
      | 'stop-fingerprint'
      | 'kill-fingerprint'
      | 'shared-group-fingerprint'
      | 'fingerprint'
      | 'fingerprint-running'
      | 'fingerprint-hangup'
      | 'compiler-fingerprint',
  ) {
    const child = getExecutor().spawn(process.execPath, [script, root, command, slot, tool], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    });
    children.push(child);
    const exited = once(child, 'exit');
    let out = '';
    let err = '';
    child.stdout?.on('data', (chunk) => (out += chunk));
    child.stderr?.on('data', (chunk) => (err += chunk));
    const ready =
      tool === 'queue'
        ? 'queued'
        : tool.endsWith('-fingerprint') && tool !== 'compiler-fingerprint'
          ? 'build ok; fingerprinting'
          : tool.endsWith('tool') ||
              tool === 'embedded' ||
              tool.startsWith('fingerprint') ||
              tool === 'compiler-fingerprint'
            ? 'tool:'
            : 'holding';
    while (!out.includes(ready)) {
      if (child.exitCode !== null) throw new Error(`holder exited early: ${err}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return { child, exited, output: () => ({ out, err }) };
  }

  const stopped = async () => ({
    ok: true,
    outcomes: { device: { ios: null, android: null } } as unknown as Awaited<ReturnType<typeof runStop>>['outcomes'],
    summary: 'stopped',
  });

  test.skipIf(process.platform === 'win32')(
    'a build that ignores SIGINT is refused by name within the bounded wait',
    async () => {
      const holder = await startHolder('android', 'default', 'stubborn');
      const lines: string[] = [];
      const result = await stopWorkspaceNow({
        root,
        interruptWaitMs: 300,
        report: (line) => lines.push(line),
        endRemote: () => null,
        stop: stopped,
      });
      expect(result).toMatchObject({ refusal: { code: 'STIM_STOP_BLOCKED' } });
      const { message, remedy } = (result as { refusal: { message: string; remedy: string } }).refusal;
      expect(message).toContain(`pid ${holder.child.pid}`);
      expect(message).toContain(join('native-run.lock', 'exclusive'));
      expect(remedy).toContain(`kill ${holder.child.pid}`);
      expect(holder.child.exitCode).toBe(null);
    },
  );

  test.skipIf(process.platform === 'win32')(
    'aborting one of two operations in one process cancels only its own run and build tool',
    async () => {
      const operations = ['first', 'second'].map((name) => {
        const path = join(dir, name);
        mkdirSync(path);
        const controller = new AbortController();
        return { path, controller, context: testContext({ signal: controller.signal }) };
      });
      const tools = new Map<number, ChildProcess>();
      const runs = operations.map(({ path, context }, at) =>
        withNativeBuildRun(
          context,
          path,
          { command: 'ios', platform: 'ios' },
          async () => {
            const tool = spawnDeclared(context, () =>
              getExecutor().spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }),
            );
            tools.set(at, tool);
            await once(tool, 'exit');
            return runCancellation(context);
          },
          { write: () => {} },
        ),
      );
      await vi.waitFor(() => expect(tools.size).toBe(2));
      const [first, second] = operations;
      const [firstRun, secondRun] = runs;
      first?.controller.abort('SIGINT');
      expect(await firstRun).toBe('cancelled by an interrupt');
      expect(tools.get(1)?.exitCode).toBe(null);
      expect(runCancellation(second?.context)).toBe(null);
      tools.get(1)?.kill('SIGKILL');
      expect(await secondRun).toBe(null);
    },
  );

  describe.skipIf(process.platform === 'win32')('a signal inside a fingerprint fence', () => {
    test('SIGKILL after the post-build fingerprint child exits leaves both claims dead', async () => {
      const holder = await startHolder('ios', 'default', 'stop-fingerprint');
      const claimRoots = [workspaceNativeRunClaim(root), join(dir, 'home', 'build-slots', 'slot-0')];
      for (const path of claimRoots) expect(readClaimSet(path).live).toHaveLength(1);
      holder.child.kill('SIGKILL');
      expect(await holder.exited).toEqual([null, 'SIGKILL']);
      expect(claimRoots.map((path) => readClaimSet(path))).toMatchObject(
        claimRoots.map(() => ({ live: [], dead: [{ owner: { pid: holder.child.pid } }], unresolved: [] })),
      );
    });

    test('SIGKILL after an inherited-group child exits leaves both claims pending', async () => {
      const holder = await startHolder('ios', 'default', 'shared-group-fingerprint');
      holder.child.kill('SIGKILL');
      expect(await holder.exited).toEqual([null, 'SIGKILL']);
      const claimRoots = [workspaceNativeRunClaim(root), join(dir, 'home', 'build-slots', 'slot-0')];
      expect(claimRoots.map((path) => readClaimSet(path))).toMatchObject(
        claimRoots.map(() => ({ live: [], dead: [], unresolved: [{ pendingChild: true }] })),
      );
    });

    test('SIGKILL during a fingerprint keeps both claims live and stop names the surviving group', async () => {
      const holder = await startHolder('ios', 'default', 'kill-fingerprint');
      const claimRoots = [workspaceNativeRunClaim(root), join(dir, 'home', 'build-slots', 'slot-0')];
      try {
        holder.child.kill('SIGKILL');
        expect(await holder.exited).toEqual([null, 'SIGKILL']);
        expect(claimRoots.map((path) => readClaimSet(path))).toMatchObject(
          claimRoots.map(() => ({ live: [{ owner: { pid: holder.child.pid } }], dead: [], unresolved: [] })),
        );
        const group = holder.output().out.match(/fingerprint group:(\d+)/)?.[1];
        expect(group).toBeDefined();
        const interrupt = vi.fn<(pid: number) => void>();
        const result = await stopWorkspaceNow({ root, interrupt, endRemote: () => null, stop: stopped });
        expect(result).toMatchObject({
          refusal: {
            code: 'STIM_STOP_BLOCKED',
            message: expect.stringContaining(`fingerprint process group ${group}`),
            remedy: expect.stringContaining(`fingerprint process group ${group}`),
          },
        });
        expect(interrupt).not.toHaveBeenCalled();
      } finally {
        writeFileSync(join(root, 'release'), '');
      }
      await vi.waitFor(() => {
        for (const path of claimRoots) expect(readClaimSet(path).dead).toHaveLength(1);
      });
    });

    test.each(['SIGTERM', 'SIGINT'] as const)(
      'stop after %s lets the post-build fingerprint drain and releases both claims',
      async (signal) => {
        const holder = await startHolder('ios', 'default', 'stop-fingerprint');
        const closed = once(holder.child, 'close');
        const claimRoots = [workspaceNativeRunClaim(root), join(dir, 'home', 'build-slots', 'slot-0')];
        for (const path of claimRoots) expect(readClaimSet(path).live).toMatchObject([{ childDeclared: true }]);
        holder.child.kill(signal);
        await vi.waitFor(() => expect(holder.output().out).toContain('terminating'));
        const lines: string[] = [];
        const result = await stopWorkspaceNow({
          root,
          interruptWaitMs: 5_000,
          report: (line) => lines.push(line),
          endRemote: () => null,
          stop: stopped,
        }).catch((error: unknown) => {
          if (!isClaimRefusal(error)) throw error;
          return { code: error.code };
        });
        const exit = await closed;
        expect({ result, exit, claims: claimRoots.map((path) => readClaimSet(path)) }).toMatchObject({
          result: { ok: true },
          exit: [0, null],
          claims: claimRoots.map(() => ({ live: [], dead: [], unresolved: [], orphans: [] })),
        });
        expect(lines.join('\n')).toContain('sent SIGINT');
        expect(holder.output().out).toContain(
          signal === 'SIGTERM' ? `cancelled by \`stim stop\` (pid ${process.pid})` : 'cancelled by an interrupt',
        );
      },
    );

    test.each([
      ['SIGTERM', 'whose child already exited', 'fingerprint', { code: null, by: 'SIGTERM' }],
      ['SIGTERM', 'whose child still runs', 'fingerprint-running', { code: null, by: 'SIGTERM' }],
      ['SIGINT', 'whose child already exited', 'fingerprint', { code: 130, by: null }],
      ['SIGINT', 'whose child still runs', 'fingerprint-running', { code: 0, by: null }],
      ['SIGHUP', 'whose child already exited', 'fingerprint-hangup', { code: 129, by: null }],
    ] as const)('%s inside a fence %s ends the run once the fence closes', async (signal, _child, tool, end) => {
      const holder = await startHolder('ios', 'default', tool);
      holder.child.kill(signal);
      const [code, by] = await holder.exited;
      expect({ code, by }).toEqual(end);
      expect(holder.output().out).not.toContain('after the fingerprint');
      const records = readdirSync(join(dir, 'home'), { recursive: true })
        .map(String)
        .filter((entry) => entry.endsWith('.child'))
        .map((entry) => readFileSync(join(dir, 'home', entry), 'utf8'));
      expect(records).not.toContainEqual(expect.stringContaining('"record":null'));
    });

    test('a second SIGTERM during an overlapping managed compiler and fingerprint fence escalates and clears claims', async () => {
      const holder = await startHolder('ios', 'default', 'compiler-fingerprint');
      const claimRoots = [workspaceNativeRunClaim(root), join(dir, 'home', 'build-slots', 'slot-0')];
      for (const path of claimRoots) expect(readClaimSet(path).live).toHaveLength(1);
      holder.child.kill('SIGTERM');
      await vi.waitFor(() => expect(holder.output().out).toContain('compiler-sigterm'));
      const startedEscalation = Date.now();
      holder.child.kill('SIGTERM');
      const [code, by] = await holder.exited;
      expect(Date.now() - startedEscalation).toBeLessThan(1_500);
      expect({ code, by }).toEqual({ code: null, by: 'SIGTERM' });
      expect(claimRoots.map((path) => readClaimSet(path))).toMatchObject(
        claimRoots.map(() => ({ live: [], unresolved: [], orphans: [] })),
      );
      const records = readdirSync(join(dir, 'home'), { recursive: true })
        .map(String)
        .filter((entry) => entry.endsWith('.child'))
        .map((entry) => readFileSync(join(dir, 'home', entry), 'utf8'));
      expect(records).not.toContainEqual(expect.stringContaining('"record":null'));
    });
  });

  test('a cancelled native run preserves the EAS cleanup remedy', async () => {
    const controller = new AbortController();
    const context = testContext({ signal: controller.signal });
    const remedy =
      'Run `eas simulator:list --name stim-run-abcdef` and stop any live session with `eas simulator:stop --id <id>`.';
    const result = await withNativeBuildRun(
      context,
      root,
      { command: 'ios', platform: 'ios' },
      async () => {
        controller.abort('SIGINT');
        return cancelledFailure(context, 'ios', { code: 'STIM_REMOTE_SESSION_CLEANUP', remedy });
      },
      { write: () => {} },
    );
    expect(result).toMatchObject({ code: 'STIM_CANCELLED', remedy });
  });

  test('stopping another slot leaves the build running and does not wait for its lock', async () => {
    const holder = await startHolder('ios', 'default', 'sleep');
    const lines: string[] = [];
    const calls: { slot?: string }[] = [];
    const result = await stopWorkspaceNow({
      root,
      slot: 'tablet',
      report: (line) => lines.push(line),
      deviceSlots: () => ['default', 'tablet'],
      recordedSlots: () => ['default', 'tablet'],
      stop: async (options) => {
        calls.push(options);
        return stopped();
      },
    });
    expect(result).toMatchObject({ ok: true });
    expect(calls).toEqual([{ root, slot: 'tablet' }]);
    expect(lines.join('\n')).toContain(`leaving \`stim ios\` (pid ${holder.child.pid}`);
    expect(holder.child.exitCode).toBe(null);
  });

  test('an unknown slot is refused with the recorded slots before stop waits on the build', async () => {
    const holder = await startHolder('ios', 'default', 'sleep');
    upsertProject(root, { deviceSlots: { tablet: { ios: { deviceUdid: 'TABLET', owned: true } } } });
    writeWorkspaceState(root, { collectors: { 'android:fold': { pid: 1, processToken: 'fold' } } });
    let stops = 0;
    const result = await stopWorkspaceNow({
      root,
      slot: 'nonexistent',
      endRemote: () => null,
      stop: async () => {
        stops += 1;
        return stopped();
      },
    });
    expect(result).toMatchObject({
      refusal: {
        code: 'STIM_BAD_ARG',
        message: 'This workspace has no device slot named nonexistent. Its slots are default, fold, tablet.',
      },
    });
    expect(stops).toBe(0);
    expect(holder.child.exitCode).toBe(null);
  });

  test.skipIf(process.platform === 'win32')(
    'a slot no record names yet is known while its own first build holds the lock, and that build is interrupted',
    async () => {
      const holder = await startHolder('ios', 'phone', 'tool');
      const calls: { slot?: string }[] = [];
      const result = await stopWorkspaceNow({
        root,
        slot: 'phone',
        deviceSlots: () => [],
        stop: async (options) => {
          calls.push(options);
          return stopped();
        },
      });
      expect(result).toMatchObject({ ok: true });
      expect(calls).toEqual([{ root, slot: 'phone' }]);
      const [code] = await holder.exited;
      expect(code).toBe(0);
    },
  );
});

test("the claim a web share start takes in stim-server is the workspace's native-run lock", () => {
  expect(workspaceNativeRunClaim('/work/app')).toBe(
    workspaceProcessLockPath(workspaceDir('/work/app'), NATIVE_RUN_LOCK, true),
  );
});
