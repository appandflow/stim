import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveAgentDevice } from '../agent-device-bin.ts';

test.skipIf(process.platform === 'win32')('requires execute permission only for non-JavaScript launchers', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'stim-agent-device-bin-')));
  try {
    const bin = join(root, 'agent-device');
    const script = join(root, 'agent-device.mjs');
    writeFileSync(bin, '', { mode: 0o600 });
    writeFileSync(script, '', { mode: 0o600 });

    expect(() => resolveAgentDevice({ STIM_AGENT_DEVICE_BIN: bin })).toThrow(/not executable/);
    expect(resolveAgentDevice({ STIM_AGENT_DEVICE_BIN: script })).toEqual({
      command: process.execPath,
      args: [script],
    });
    chmodSync(bin, 0o700);
    expect(resolveAgentDevice({ STIM_AGENT_DEVICE_BIN: bin })).toEqual({ command: bin, args: [] });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
