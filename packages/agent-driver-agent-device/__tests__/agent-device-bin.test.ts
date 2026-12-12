import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveAgentDevice } from '../agent-device-bin.ts';

test.skipIf(process.platform === 'win32')('requires execute permission only for non-JavaScript launchers', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'stim-agent-device-bin-')));
  try {
    const bin = join(root, 'agent-device');
    const script = join(root, 'agent-device.mjs');
    const fixedDir = join(root, '.local', 'bin');
    mkdirSync(fixedDir, { recursive: true });
    writeFileSync(join(fixedDir, 'agent-device'), '', { mode: 0o700 });
    writeFileSync(bin, '', { mode: 0o600 });
    writeFileSync(script, '', { mode: 0o600 });

    expect(() => resolveAgentDevice({ HOME: root, STIM_AGENT_DEVICE_BIN: bin })).toThrow(/not executable/);
    expect(resolveAgentDevice({ HOME: root, STIM_AGENT_DEVICE_BIN: script })).toEqual({
      command: process.execPath,
      args: [script],
      source: 'explicit',
    });
    chmodSync(bin, 0o700);
    expect(resolveAgentDevice({ HOME: root, STIM_AGENT_DEVICE_BIN: bin })).toEqual({
      command: bin,
      args: [],
      source: 'explicit',
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('falls back to a fixed folder when STIM_AGENT_DEVICE_BIN does not exist, and prefers an existing explicit path', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'stim-agent-device-bin-')));
  try {
    const fixedDir = join(root, '.local', 'bin');
    mkdirSync(fixedDir, { recursive: true });
    const fixedBin = join(fixedDir, 'agent-device');
    writeFileSync(fixedBin, '', { mode: 0o700 });
    const missing = join(root, 'missing', 'agent-device');

    expect(resolveAgentDevice({ HOME: root, STIM_AGENT_DEVICE_BIN: missing })).toEqual({
      command: fixedBin,
      args: [],
      source: 'fixed-folder',
      missingExplicit: missing,
    });

    const explicit = join(root, 'explicit-agent-device');
    writeFileSync(explicit, '', { mode: 0o700 });
    expect(resolveAgentDevice({ HOME: root, STIM_AGENT_DEVICE_BIN: explicit })).toEqual({
      command: explicit,
      args: [],
      source: 'explicit',
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rejects a directory path at STIM_AGENT_DEVICE_BIN on every platform', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'stim-agent-device-dir-')));
  try {
    const dirBin = join(root, 'agent-device');
    mkdirSync(dirBin);
    expect(() => resolveAgentDevice({ HOME: root, STIM_AGENT_DEVICE_BIN: dirBin })).toThrow(/not executable/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test.skipIf(existsSync('/opt/homebrew/bin/agent-device') || existsSync('/usr/local/bin/agent-device'))(
  'names STIM_AGENT_DEVICE_BIN, the missing path, and the searched fixed folders when nothing is found',
  () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'stim-agent-device-bin-')));
    try {
      const missing = join(root, 'missing', 'agent-device');
      const expectedFixed = join(root, '.local', 'bin', 'agent-device');
      expect(() => resolveAgentDevice({ HOME: root, STIM_AGENT_DEVICE_BIN: missing })).toThrow(
        new RegExp(
          `STIM_AGENT_DEVICE_BIN.*${missing.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}.*${expectedFixed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`,
        ),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
