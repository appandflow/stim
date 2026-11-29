import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readClaimSet, releaseClaim, tryAcquireClaim } from '../ownership-claim.ts';
import { buildClaimRoot } from '../engine-store/claims.ts';
import { collectStore } from '../engine-store/gc.ts';
import { takeLock } from '../engine-store/locks.ts';
import { goneClaimOwner, plantClaim } from './_factories.ts';
import { machineCopy } from './fixtures/machine-copy.ts';

const PACKAGE = fileURLToPath(new URL('../..', import.meta.url));

test.skipIf(process.platform === 'win32')(
  'the built flip wrapper runs the staged engine selector with its staged settings',
  async () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'stim-real-flip-')));
    const home = join(tmp, 'home');
    const root = join(tmp, 'engine');
    const work = join(tmp, 'work');
    const installed = (name: string) => join(tmp, name, 'lib', 'node_modules', 'stim');
    const read = (file: string) => JSON.parse(readFileSync(file, 'utf8'));
    const env = { ...process.env, HOME: tmp, STIM_HOME: home, STIM_ENGINE_ROOT: root };
    mkdirSync(work);
    mkdirSync(home);
    writeFileSync(join(home, 'schema.json'), JSON.stringify({ schema: 1, by: 'fixture' }));
    try {
      machineCopy(PACKAGE, join(tmp, 'a'));
      cpSync(installed('a'), installed('b'), { recursive: true, verbatimSymlinks: true });
      const manifest = read(join(installed('b'), 'package.json'));
      appendFileSync(join(installed('b'), 'dist', 'cli.mjs'), '\n// staged fixture\n');
      cpSync(installed('a'), installed('c'), { recursive: true, verbatimSymlinks: true });
      const older = read(join(installed('c'), 'package.json'));
      const major = Number(older.version.split('.')[0]);
      manifest.version = `${major + 1}.0.0-next.1`;
      older.version = `${major}.${Number(older.version.split('.')[1]) + 1}.0`;
      writeFileSync(join(installed('b'), 'package.json'), JSON.stringify(manifest));
      writeFileSync(join(installed('c'), 'package.json'), JSON.stringify(older));
      appendFileSync(join(installed('c'), 'dist', 'cli.mjs'), '\n// older fixture\n');
      const select = (name: string, args: string[]) => {
        const result = spawnSync(process.execPath, [join(installed(name), 'dist', 'engine-select.mjs'), ...args], {
          cwd: work,
          env,
          encoding: 'utf8',
        });
        if (result.status !== 0) throw new Error(result.stderr || String(result.error));
        return JSON.parse(result.stdout);
      };
      const install = spawnSync(process.execPath, [join(installed('a'), 'bin', 'stim.mjs'), 'engine', 'install'], {
        cwd: work,
        env,
        encoding: 'utf8',
      });
      expect(install.status).toBe(0);
      const a: string = read(join(root, 'current.json')).dir;
      const lock = await takeLock(root, '.lock.sock');
      if (!lock) throw new Error('fixture promotion lock unavailable');
      try {
        expect(select('b', ['--set-by', 'update:desktop', '--explicit', '--channel', 'next'])).toEqual({ busy: true });
        expect(read(join(root, 'current.json')).dir).toBe(a);
        expect(existsSync(join(root, 'staged.json'))).toBe(false);
      } finally {
        await lock.release();
      }
      const claim = tryAcquireClaim({
        root: buildClaimRoot(root, a),
        mode: 'shared',
        details: { drained: false },
      }).acquired;
      if (!claim) throw new Error('fixture claim unavailable');
      try {
        const stateFile = join(root, 'state.json');
        const state = read(stateFile);
        writeFileSync(
          stateFile,
          JSON.stringify({
            ...state,
            bad: [{ version: manifest.version, build: 'bbbbbbbbbbbb', at: new Date().toISOString() }],
          }),
        );
        expect(select('b', ['--set-by', 'update:desktop', '--explicit', '--channel', 'next'])).toEqual({
          refused: expect.stringContaining('marked bad'),
        });
        const currentFile = join(root, 'current.json');
        const current = read(currentFile);
        const pinned = { ...current, channel: 'next', pinned: true, pinReason: 'fixture rollback' };
        writeFileSync(currentFile, JSON.stringify(pinned));
        expect(select('b', ['--set-by', 'update:desktop', '--explicit'])).toEqual({
          refused: expect.stringContaining('marked bad'),
        });
        expect(read(currentFile)).toEqual(pinned);
        writeFileSync(currentFile, JSON.stringify(current));
        expect(read(join(root, 'current.json')).dir).toBe(a);
        expect(existsSync(join(root, 'staged.json'))).toBe(false);
        expect(select('c', ['--set-by', 'update:desktop'])).toEqual({
          refused: expect.stringContaining('marked bad'),
        });
        writeFileSync(
          stateFile,
          JSON.stringify({
            ...state,
            bad: [
              { version: manifest.version, build: 'bbbbbbbbbbbb', at: new Date().toISOString() },
              { version: older.version, build: 'cccccccccccc', at: new Date().toISOString() },
            ],
          }),
        );
        expect(select('c', ['--set-by', 'auto-update'])).toEqual({
          refused: expect.stringContaining('marked bad'),
        });
        expect(existsSync(join(root, 'staged.json'))).toBe(false);
        writeFileSync(
          stateFile,
          JSON.stringify({
            ...state,
            bad: [{ version: manifest.version, build: 'bbbbbbbbbbbb', at: new Date().toISOString() }],
          }),
        );
        expect(select('c', ['--set-by', 'auto-update'])).toHaveProperty('staged');
        expect(read(join(root, 'staged.json')).version).toBe(older.version);
        rmSync(join(root, 'staged.json'));
        writeFileSync(stateFile, JSON.stringify(state));

        const rolledBack = { ...current, channel: 'next' };
        writeFileSync(currentFile, JSON.stringify(rolledBack));
        expect(select('b', ['--set-by', 'auto-update'])).toEqual({
          refused: expect.stringContaining('current engine major'),
        });
        expect(read(currentFile)).toEqual(rolledBack);
        expect(existsSync(join(root, 'staged.json'))).toBe(false);
        writeFileSync(currentFile, JSON.stringify(current));

        expect(
          select('b', ['--explicit', '--pin', 'fixture pin', '--channel', 'next', '--set-by', 'fixture']),
        ).toHaveProperty('staged');
        const pending = read(join(root, 'staged.json'));
        expect(select('c', ['--set-by', 'auto-update'])).toEqual({
          refused: expect.stringContaining('already staged'),
        });
        expect(select('b', ['--set-by', 'update:desktop', '--explicit', '--channel', 'next'])).toEqual({
          staged: pending.dir,
        });
        expect(select('c', ['--set-by', 'update:desktop'])).toEqual({ staged: pending.dir });
        expect(read(join(root, 'staged.json'))).toEqual(pending);
      } finally {
        releaseClaim(claim);
      }
      const staged = read(join(root, 'staged.json'));
      const flip = spawnSync(process.execPath, [join(root, a, 'dist', 'engine-flip.mjs')], {
        cwd: work,
        env,
        encoding: 'utf8',
        timeout: 30_000,
      });
      expect(flip.status).toBe(0);
      expect(JSON.parse(flip.stdout)).toEqual({ flipped: staged.dir });
      expect(read(join(root, 'current.json'))).toMatchObject({
        dir: staged.dir,
        pinned: true,
        pinReason: 'fixture pin',
        channel: 'next',
        setBy: 'fixture',
      });
      expect(read(join(home, 'schema.json'))).toMatchObject({ schema: 1, by: staged.version });
    } finally {
      if (process.platform !== 'win32') execFileSync('chmod', ['-R', 'u+w', tmp]);
      rmSync(tmp, { recursive: true, force: true });
    }
  },
  120_000,
);

test.skipIf(process.platform === 'win32')(
  'selecting the current engine under a shared claim updates its settings without staging',
  () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'stim-current-select-')));
    const home = join(tmp, 'home');
    const root = join(tmp, 'engine');
    const work = join(tmp, 'work');
    const read = (file: string) => JSON.parse(readFileSync(file, 'utf8'));
    const env = { ...process.env, HOME: tmp, STIM_HOME: home, STIM_ENGINE_ROOT: root };
    mkdirSync(work);
    mkdirSync(home);
    try {
      const installed = machineCopy(PACKAGE, join(tmp, 'a'));
      const install = spawnSync(process.execPath, [join(installed, 'bin', 'stim.mjs'), 'engine', 'install'], {
        cwd: work,
        env,
        encoding: 'utf8',
      });
      expect(install.status).toBe(0);
      const current = read(join(root, 'current.json'));
      const a: string = current.dir;
      const channel = current.channel === 'latest' ? 'next' : 'latest';
      const claim = tryAcquireClaim({
        root: buildClaimRoot(root, a),
        mode: 'shared',
        details: { drained: false },
      }).acquired;
      if (!claim) throw new Error('fixture claim unavailable');
      try {
        const select = spawnSync(
          process.execPath,
          [
            join(root, a, 'dist', 'engine-select.mjs'),
            '--source',
            join(root, a),
            '--explicit',
            '--pin',
            'fixture pin',
            '--channel',
            channel,
            '--set-by',
            'fixture',
          ],
          { cwd: work, env, encoding: 'utf8' },
        );
        expect(select.status).toBe(0);
        expect(JSON.parse(select.stdout)).toEqual({ flipped: a });
        expect(existsSync(join(root, 'staged.json'))).toBe(false);
        expect(read(join(root, 'current.json'))).toMatchObject({
          dir: a,
          pinned: true,
          pinReason: 'fixture pin',
          channel,
          setBy: 'fixture',
        });
      } finally {
        releaseClaim(claim);
      }
    } finally {
      if (process.platform !== 'win32') execFileSync('chmod', ['-R', 'u+w', tmp]);
      rmSync(tmp, { recursive: true, force: true });
    }
  },
  120_000,
);

test.skipIf(process.platform === 'win32')(
  'GC keeps a build an orphan of a dead stimd still runs from, and removes it once the orphan exits',
  async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'stim-orphan-build-')));
    const build = 'aaaaaaaaaaaa';
    const script = join(root, build, 'dist', 'orphan.cjs');
    mkdirSync(join(root, build, 'dist'), { recursive: true });
    writeFileSync(script, 'setInterval(() => {}, 1000);\n');
    writeFileSync(join(root, build, '.stim-manifest.json'), JSON.stringify({ format: 1, build, version: '1' }));
    const gone = goneClaimOwner();
    plantClaim(buildClaimRoot(root, build), 'shared', gone, { claimId: 'dead-stimd', details: { drained: false } });
    const orphan = spawn(process.execPath, [script], { stdio: 'ignore' });
    const exited = once(orphan, 'exit');
    try {
      expect(readClaimSet(buildClaimRoot(root, build))).toMatchObject({ unresolved: [] });
      expect(collectStore(root)).toEqual([]);
      expect(existsSync(join(root, build))).toBe(true);
      orphan.kill('SIGKILL');
      await exited;
      expect(collectStore(root)).toEqual([build]);
    } finally {
      orphan.kill('SIGKILL');
      rmSync(root, { recursive: true, force: true });
    }
  },
  30_000,
);
