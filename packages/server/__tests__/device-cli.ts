import { once } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { withAmbientContext } from '@stim-cli/core';
import { stimdSocket } from '@stim-cli/core/state';
import { onTestFinished, vi } from 'vitest';
import { runCli } from '../../stim-cli/src/cli/define-op.ts';
import { CliExit, processContext } from '../../stim-cli/src/cli-operation.ts';
import device from '../../stim-cli/src/commands/device.ts';
import * as daemon from '../../stim-cli/src/daemon/client.ts';
import type { RunningServer } from '../src/server.ts';

export async function deviceCli(
  server: RunningServer,
  workspace: string,
): Promise<(...args: string[]) => Promise<Record<string, unknown>>> {
  writeFileSync(join(workspace, 'package.json'), '{"name":"fixture"}');
  const path = stimdSocket();
  if (process.platform !== 'win32') mkdirSync(dirname(path), { recursive: true });
  const local = createServer(server.acceptLocal);
  local.listen(path);
  await once(local, 'listening');
  const connection = vi.spyOn(daemon, 'connectNet').mockImplementation(async () => {
    const socket = connect(path);
    await once(socket, 'connect');
    return socket;
  });
  onTestFinished(() => {
    connection.mockRestore();
    local.close();
  });
  return async (...args) => {
    let stdout = '';
    const context = processContext(workspace, new AbortController().signal, (stream, text) => {
      if (stream === 'stdout') stdout += text;
    });
    try {
      await withAmbientContext({ ...context, cwd: workspace }, () =>
        runCli(device, [...args, '--json'], { version: '1' }),
      );
    } catch (error) {
      if (!(error instanceof CliExit && error.exitCode === 1)) throw error;
    }
    return JSON.parse(stdout);
  };
}
