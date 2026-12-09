import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStatusSnapshots } from '../stimd/status-snapshot.ts';

vi.mock('node:worker_threads', async () => {
  const { EventEmitter } = await import('node:events');
  class Worker extends EventEmitter {
    unref() {}
    postMessage() {
      this.emit('message', { json: '{"environments":[]}' });
    }
    terminate() {
      this.emit('exit', 0);
      return Promise.resolve(0);
    }
  }
  return { Worker };
});

test.each([
  ['sets an override that stimd lacks', undefined, '/project/agent-device'],
  ['sets a different override', '/project/agent-device', '/missing/agent-device'],
  ['omits the override that stimd kept', '/project/agent-device', undefined],
])('status refuses the snapshot when the caller %s', async (_name, daemonBin, callerBin) => {
  const cwd = mkdtempSync(join(tmpdir(), 'stim-status-snapshot-'));
  const snapshots = createStatusSnapshots(() => {}, join(cwd, 'status-cwds.json'));
  onTestFinished(() => {
    snapshots.close();
    vi.unstubAllEnvs();
    rmSync(cwd, { recursive: true, force: true });
  });
  const fingerprints = () =>
    Object.fromEntries(
      Object.entries(process.env).flatMap(([name, value]) =>
        name.startsWith('STIM_') && value !== undefined
          ? [[name, createHash('sha256').update(value).digest('hex').slice(0, 16)]]
          : [],
      ),
    );

  vi.stubEnv('STIM_AGENT_DEVICE_BIN', daemonBin);
  const env = fingerprints();
  expect(JSON.parse(await snapshots.answer({ cwd, env, fresh: true }))).toMatchObject({ status: { environments: [] } });

  vi.stubEnv('STIM_AGENT_DEVICE_BIN', callerBin);
  const caller = fingerprints();
  vi.stubEnv('STIM_AGENT_DEVICE_BIN', daemonBin);
  expect(JSON.parse(await snapshots.answer({ cwd, env: caller }))).toEqual({
    op: 'status',
    error: "the caller's STIM_ settings differ from stimd's",
  });
});
