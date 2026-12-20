import assert from 'node:assert';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readLiveShareLinks, readShareLinks, type StatusPayload } from '@stim-cli/core/state';
import * as shareLinks from 'stim/internal/share-links';
import { shareMethod, type ShareMethodContext } from '../src/handlers/share.ts';
import type { ErrorCode, RequestId } from '../src/protocol.ts';
import { ShareHub } from '../src/share.ts';

vi.mock('stim/internal/share-links', async (importOriginal) => ({
  ...(await importOriginal<typeof shareLinks>()),
}));

function gate() {
  let open: () => void = () => {};
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

function makeHub(workspace: string): ShareHub {
  const status: StatusPayload = {
    environments: [
      {
        path: workspace,
        live: true,
        memoryMb: 0,
        warnings: [],
        issues: [],
        ios: { udid: 'SIM-1', owned: true, state: 'Booted', name: 'stim-app (iPhone 17)' },
        slots: [
          {
            slot: 'tablet',
            ios: { udid: 'SIM-2', owned: true, state: 'Booted', name: 'stim-app (iPad)' },
            android: null,
          },
        ],
      },
    ],
    capacity: { liveCount: 1, committedMb: 0, totalMemoryMb: 16_384, overCapacity: false },
    deviceLeases: [],
    unprovisionedWorktrees: [],
    simctlAvailable: true,
    machine: null,
  };
  return new ShareHub({
    frames: {
      subscribe: () => () => {},
      keyframe: () => {},
      congested: () => {},
    },
    control: {
      begin: async () => ({ code: 'action-failed', message: 'unused' }),
      input: async () => null,
      release: () => {},
      deviceKeyboard: () => {},
      targetOf: () => null,
      endFor: () => {},
      endById: () => false,
    },
    subscribeStatus: (listener) => {
      listener.item(status);
      return () => {};
    },
    route: {
      open: async () => ({ url: 'https://mac.tail.ts.net:10000', port: 10000 }),
      close: async () => {},
      stranded: () => null,
      removeStranded: async () => {},
    },
  });
}

function makeContext(shares: ShareHub) {
  const replies: unknown[] = [];
  const ctx: ShareMethodContext = {
    local: true,
    shares,
    socket: {
      OPEN: 1,
      readyState: 1,
      send: (raw: unknown) => {
        if (typeof raw === 'string') replies.push(JSON.parse(raw));
      },
    },
    error: (id: RequestId, code: ErrorCode, message: string) => {
      replies.push({ id, error: { code, message } });
    },
  };
  return { ctx, replies };
}

describe('shareMethod concurrent start and stop', () => {
  let root: string;
  let home: string;
  let workspace: string;
  let hub: ShareHub;
  const previousHome = process.env.STIM_HOME;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'stim-share-handler-')));
    home = join(root, 'home');
    workspace = join(root, 'app');
    mkdirSync(home, { recursive: true });
    mkdirSync(workspace, { recursive: true });
    process.env.STIM_HOME = home;
    writeFileSync(join(home, 'config.json'), JSON.stringify({ projects: { [workspace]: {} } }));
    hub = makeHub(workspace);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await hub.close();
    if (previousHome === undefined) delete process.env.STIM_HOME;
    else process.env.STIM_HOME = previousHome;
    rmSync(root, { recursive: true, force: true });
  });

  it('marks the saved link stopped when id-scoped share.stop races between ShareHub.start and saveShareLinkAsync', async () => {
    const saveEntered = gate();
    const allowSave = gate();
    const pauseFinished = gate();
    const allowStopOne = gate();

    const realSave = shareLinks.saveShareLinkAsync;
    vi.spyOn(shareLinks, 'saveShareLinkAsync').mockImplementationOnce(async (...args) => {
      saveEntered.open();
      await allowSave.promise;
      await realSave(...args);
    });

    const realPause = shareLinks.pauseShareLinkAsync;
    vi.spyOn(shareLinks, 'pauseShareLinkAsync').mockImplementationOnce(async (...args) => {
      await realPause(...args);
      pauseFinished.open();
    });

    const realStopOne = hub.stopOne.bind(hub);
    vi.spyOn(hub, 'stopOne').mockImplementationOnce(async (...args) => {
      await allowStopOne.promise;
      return realStopOne(...args);
    });

    const startClient = makeContext(hub);
    const stopClient = makeContext(hub);

    const starting = shareMethod(startClient.ctx, 1, 'share.start', { workspace, platform: 'ios' });
    await saveEntered.promise;

    const first = hub.list()[0];
    assert(first);
    const shareId = first.id;

    const stopping = shareMethod(stopClient.ctx, 2, 'share.stop', { workspace, id: shareId });
    await pauseFinished.promise;

    allowSave.open();
    await starting;

    allowStopOne.open();
    await stopping;

    expect(hub.list()).toEqual([]);
    expect(stopClient.replies).toEqual([{ id: 2, result: { stopped: [expect.objectContaining({ id: shareId })] } }]);
    expect(readShareLinks(workspace).ios?.state).toBe('stopped');
    expect(readLiveShareLinks()).toEqual([]);
  });

  it.each([
    { label: 'workspace-wide', slot: undefined, key: 'ios' },
    { label: 'slot-scoped', slot: 'tablet', key: 'ios@tablet' },
  ])(
    'marks the saved link stopped when $label share.stop races between ShareHub.start and saveShareLinkAsync',
    async ({ slot, key }) => {
      const saveEntered = gate();
      const allowSave = gate();
      const pauseFinished = gate();
      const allowStop = gate();

      const realSave = shareLinks.saveShareLinkAsync;
      vi.spyOn(shareLinks, 'saveShareLinkAsync').mockImplementationOnce(async (...args) => {
        saveEntered.open();
        await allowSave.promise;
        await realSave(...args);
      });

      const realPauseAll = shareLinks.pauseShareLinksAsync;
      vi.spyOn(shareLinks, 'pauseShareLinksAsync').mockImplementationOnce(async (...args) => {
        await realPauseAll(...args);
        pauseFinished.open();
      });

      const realStop = hub.stop.bind(hub);
      vi.spyOn(hub, 'stop').mockImplementationOnce(async (...args) => {
        await allowStop.promise;
        return realStop(...args);
      });

      const startClient = makeContext(hub);
      const stopClient = makeContext(hub);

      const starting = shareMethod(startClient.ctx, 1, 'share.start', {
        workspace,
        platform: 'ios',
        ...(slot ? { slot } : {}),
      });
      await saveEntered.promise;

      const stopping = shareMethod(stopClient.ctx, 2, 'share.stop', {
        workspace,
        ...(slot ? { slot } : {}),
      });
      await pauseFinished.promise;

      allowSave.open();
      await starting;

      allowStop.open();
      await stopping;

      expect(hub.list()).toEqual([]);
      expect(readShareLinks(workspace)[key]?.state).toBe('stopped');
      expect(readLiveShareLinks()).toEqual([]);
    },
  );

  it('does not pause a reused live share with the same token when an older id-scoped share.stop finishes late', async () => {
    const token = 'A'.repeat(43);
    const password = 'reuse-password-1';
    const client = makeContext(hub);

    await shareMethod(client.ctx, 1, 'share.start', { workspace, platform: 'ios', token, password });
    const first = hub.list()[0];
    assert(first);

    const postPauseEntered = gate();
    const allowPostPause = gate();
    const realPause = shareLinks.pauseShareLinkAsync;
    let pauseCalls = 0;
    vi.spyOn(shareLinks, 'pauseShareLinkAsync').mockImplementation(async (...args) => {
      pauseCalls++;
      if (pauseCalls === 2) {
        postPauseEntered.open();
        await allowPostPause.promise;
      }
      await realPause(...args);
    });

    const stopping = shareMethod(client.ctx, 2, 'share.stop', { workspace, id: first.id });
    await postPauseEntered.promise;

    await shareMethod(client.ctx, 3, 'share.start', { workspace, platform: 'ios', token, password });
    expect(hub.list()).toHaveLength(1);
    expect(readShareLinks(workspace).ios?.state).toBe('live');

    allowPostPause.open();
    await stopping;

    expect(hub.list()).toHaveLength(1);
    expect(readShareLinks(workspace).ios?.state).toBe('live');
  });

  it('does not pause a newer live share when an older workspace-wide share.stop finishes after stop()', async () => {
    const firstToken = 'A'.repeat(43);
    const secondToken = 'B'.repeat(43);
    const client = makeContext(hub);

    await shareMethod(client.ctx, 1, 'share.start', { workspace, platform: 'ios', token: firstToken });
    expect(hub.list()).toHaveLength(1);

    const postPauseEntered = gate();
    const allowPostPause = gate();
    const realPause = shareLinks.pauseShareLinkAsync;
    vi.spyOn(shareLinks, 'pauseShareLinkAsync').mockImplementationOnce(async (...args) => {
      postPauseEntered.open();
      await allowPostPause.promise;
      await realPause(...args);
    });

    const stopping = shareMethod(client.ctx, 2, 'share.stop', { workspace });
    await postPauseEntered.promise;

    await shareMethod(client.ctx, 3, 'share.start', { workspace, platform: 'ios', token: secondToken });
    expect(readShareLinks(workspace).ios?.token).toBe(secondToken);
    expect(readShareLinks(workspace).ios?.state).toBe('live');

    allowPostPause.open();
    await stopping;

    expect(hub.list()).toHaveLength(1);
    expect(readShareLinks(workspace).ios?.token).toBe(secondToken);
    expect(readShareLinks(workspace).ios?.state).toBe('live');
  });

  it('does not overwrite or pause a newer live share when a stopped share finishes saveShareLinkAsync late', async () => {
    const firstToken = 'A'.repeat(43);
    const secondToken = 'B'.repeat(43);
    const client = makeContext(hub);

    const firstSaveEntered = gate();
    const allowFirstSave = gate();
    const realSave = shareLinks.saveShareLinkAsync;
    vi.spyOn(shareLinks, 'saveShareLinkAsync').mockImplementationOnce(async (...args) => {
      firstSaveEntered.open();
      await allowFirstSave.promise;
      await realSave(...args);
    });

    const firstStart = shareMethod(client.ctx, 1, 'share.start', { workspace, platform: 'ios', token: firstToken });
    await firstSaveEntered.promise;

    const first = hub.list()[0];
    assert(first);
    await shareMethod(client.ctx, 2, 'share.stop', { workspace, id: first.id });
    expect(hub.list()).toEqual([]);

    await shareMethod(client.ctx, 3, 'share.start', { workspace, platform: 'ios', token: secondToken });
    expect(readShareLinks(workspace).ios?.token).toBe(secondToken);
    expect(readShareLinks(workspace).ios?.state).toBe('live');

    allowFirstSave.open();
    await firstStart;

    expect(hub.list()).toHaveLength(1);
    expect(readShareLinks(workspace).ios?.token).toBe(secondToken);
    expect(readShareLinks(workspace).ios?.state).toBe('live');
  });
});
