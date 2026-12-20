import assert from 'node:assert';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  readLiveShareLinks,
  readShareLinks,
  workspaceMetadataFile,
  workspaceShareLinksFile,
  type StatusPayload,
} from '@stim-cli/core/state';
import * as shareLinks from 'stim/internal/share-links';
import { shareMethod, type ShareMethodContext } from '../src/handlers/share.ts';
import type { ErrorCode, RequestId } from '../src/protocol.ts';
import { restoreSavedShares } from '../src/share-restore.ts';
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

function makeHub(workspace: string, options: { idle?: () => void } = {}): ShareHub {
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
    ...(options.idle ? { idle: options.idle } : {}),
  });
}

function makeContext(shares: ShareHub, onSend?: () => void) {
  const replies: unknown[] = [];
  const ctx: ShareMethodContext = {
    local: true,
    shares,
    socket: {
      OPEN: 1,
      readyState: 1,
      send: (raw: unknown) => {
        if (typeof raw === 'string') replies.push(JSON.parse(raw));
        onSend?.();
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
    mkdirSync(dirname(workspaceMetadataFile(workspace)), { recursive: true });
    writeFileSync(workspaceMetadataFile(workspace), JSON.stringify({ projectRoot: workspace }));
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
    let stoppedInHub = false;
    const realStopOne = hub.stopOne.bind(hub);
    vi.spyOn(hub, 'stopOne').mockImplementationOnce(async (...args) => {
      const result = await realStopOne(...args);
      stoppedInHub = true;
      return result;
    });
    const realPause = shareLinks.pauseShareLinkAsync;
    vi.spyOn(shareLinks, 'pauseShareLinkAsync').mockImplementation(async (...args) => {
      if (stoppedInHub) {
        stoppedInHub = false;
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
    expect(readLiveShareLinks()).toHaveLength(1);

    allowPostPause.open();
    await stopping;

    expect(hub.list()).toHaveLength(1);
    expect(readShareLinks(workspace).ios?.state).toBe('live');
    expect(readLiveShareLinks()).toHaveLength(1);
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

  it('stops a concurrent restore that slips in after share.stop removes a raced share', async () => {
    const token = 'R'.repeat(43);
    const password = 'restore-password-1';
    const saveEntered = gate();
    const allowSave = gate();
    const pauseFinished = gate();
    const allowStopOne = gate();
    const postPauseEntered = gate();
    const allowPostPause = gate();
    let stoppedInHub = false;

    const realSave = shareLinks.saveShareLinkAsync;
    vi.spyOn(shareLinks, 'saveShareLinkAsync').mockImplementationOnce(async (...args) => {
      saveEntered.open();
      await allowSave.promise;
      await realSave(...args);
    });

    const realPause = shareLinks.pauseShareLinkAsync;
    vi.spyOn(shareLinks, 'pauseShareLinkAsync').mockImplementation(async (...args) => {
      if (!stoppedInHub) {
        await realPause(...args);
        pauseFinished.open();
        return;
      }
      stoppedInHub = false;
      postPauseEntered.open();
      await allowPostPause.promise;
      await realPause(...args);
    });

    const realStopOne = hub.stopOne.bind(hub);
    vi.spyOn(hub, 'stopOne').mockImplementationOnce(async (...args) => {
      await allowStopOne.promise;
      const result = await realStopOne(...args);
      stoppedInHub = true;
      return result;
    });

    const client = makeContext(hub);
    const starting = shareMethod(client.ctx, 1, 'share.start', { workspace, platform: 'ios', token, password });
    await saveEntered.promise;

    const first = hub.list()[0];
    assert(first);
    const stopping = shareMethod(client.ctx, 2, 'share.stop', { workspace, id: first.id });
    await pauseFinished.promise;

    allowSave.open();
    await starting;
    const liveLinks = readLiveShareLinks();
    expect(liveLinks).toHaveLength(1);

    allowStopOne.open();
    await postPauseEntered.promise;

    await restoreSavedShares(
      {
        start: async (params, origin) => {
          const started = await hub.start(
            {
              workspace,
              platform: 'ios',
              control: false,
              expiresMinutes: 60,
              token: typeof params.token === 'string' ? params.token : token,
              password,
              expiresAt: typeof params.expiresAt === 'string' ? Date.parse(params.expiresAt) : Date.now() + 3_600_000,
            },
            { restore: true, origin },
          );
          return 'code' in started ? started : { started: true, id: started.id };
        },
        wanted: ({ workspace: dir, key, share }) => {
          const saved = readShareLinks(dir)[key];
          return saved?.state === 'live' && saved.token === share.token && saved.expiresAt === share.expiresAt;
        },
        refused: async () => null,
        leave: async () => false,
        end: async ({ workspace: dir }, shareId) => {
          await hub.stopOne(dir, shareId);
        },
        wait: async () => {},
        closed: () => false,
        log: () => {},
      },
      liveLinks,
    );
    expect(hub.list()).toHaveLength(1);

    allowPostPause.open();
    await stopping;

    expect(hub.list()).toEqual([]);
    expect(readShareLinks(workspace).ios?.state).toBe('stopped');
    expect(readLiveShareLinks()).toEqual([]);
  });

  it('pauses the stopped target even when another target in the same workspace starts the same slug', async () => {
    const slug = 'shared-demo';
    const password = 'slug-password-1';
    const saveEntered = gate();
    const allowSave = gate();
    const pauseFinished = gate();
    const allowStopOne = gate();
    const postPauseEntered = gate();
    const allowPostPause = gate();
    let stoppedInHub = false;

    const realSave = shareLinks.saveShareLinkAsync;
    vi.spyOn(shareLinks, 'saveShareLinkAsync').mockImplementationOnce(async (...args) => {
      saveEntered.open();
      await allowSave.promise;
      await realSave(...args);
    });

    const realPause = shareLinks.pauseShareLinkAsync;
    vi.spyOn(shareLinks, 'pauseShareLinkAsync').mockImplementation(async (...args) => {
      if (!stoppedInHub) {
        await realPause(...args);
        pauseFinished.open();
        return;
      }
      stoppedInHub = false;
      postPauseEntered.open();
      await allowPostPause.promise;
      await realPause(...args);
    });

    const realStopOne = hub.stopOne.bind(hub);
    vi.spyOn(hub, 'stopOne').mockImplementationOnce(async (...args) => {
      await allowStopOne.promise;
      const result = await realStopOne(...args);
      stoppedInHub = true;
      return result;
    });

    const client = makeContext(hub);
    const starting = shareMethod(client.ctx, 1, 'share.start', { workspace, platform: 'ios', slug, password });
    await saveEntered.promise;

    const first = hub.list()[0];
    assert(first);
    const stopping = shareMethod(client.ctx, 2, 'share.stop', { workspace, id: first.id });
    await pauseFinished.promise;

    allowSave.open();
    await starting;

    allowStopOne.open();
    await postPauseEntered.promise;

    await shareMethod(client.ctx, 3, 'share.start', { workspace, platform: 'ios', slot: 'tablet', slug, password });
    expect(readShareLinks(workspace)['ios@tablet']?.state).toBe('live');

    allowPostPause.open();
    await stopping;

    expect(readShareLinks(workspace).ios?.state).toBe('stopped');
    expect(readShareLinks(workspace)['ios@tablet']?.state).toBe('live');

    const tablet = hub.list()[0];
    assert(tablet);
    await shareMethod(client.ctx, 4, 'share.stop', { workspace, id: tablet.id });

    expect(hub.list()).toEqual([]);
    expect(readShareLinks(workspace).ios?.state).toBe('stopped');
    expect(readShareLinks(workspace)['ios@tablet']?.state).toBe('stopped');
    expect(readLiveShareLinks()).toEqual([]);
  });

  it('keeps a share-only hub busy through share.stop persistence and reply before reporting idle', async () => {
    const events: string[] = [];
    const idleHub = makeHub(workspace, { idle: () => events.push('idle') });
    const postPauseEntered = gate();
    const allowPostPause = gate();
    let stoppedInHub = false;

    const realStopOne = idleHub.stopOne.bind(idleHub);
    vi.spyOn(idleHub, 'stopOne').mockImplementationOnce(async (...args) => {
      const result = await realStopOne(...args);
      stoppedInHub = true;
      return result;
    });
    const realPause = shareLinks.pauseShareLinkAsync;
    vi.spyOn(shareLinks, 'pauseShareLinkAsync').mockImplementation(async (...args) => {
      if (stoppedInHub) {
        stoppedInHub = false;
        postPauseEntered.open();
        await allowPostPause.promise;
      }
      await realPause(...args);
    });

    const client = makeContext(idleHub, () => events.push('reply'));

    try {
      await shareMethod(client.ctx, 1, 'share.start', { workspace, platform: 'ios' });
      const first = idleHub.list()[0];
      assert(first);
      events.length = 0;

      const stopping = shareMethod(client.ctx, 2, 'share.stop', { workspace, id: first.id });
      await postPauseEntered.promise;
      await Promise.resolve();
      expect(idleHub.isIdle()).toBe(false);
      expect(events).toEqual([]);

      allowPostPause.open();
      await stopping;
      await Promise.resolve();
      await Promise.resolve();

      expect(idleHub.isIdle()).toBe(true);
      expect(events).toEqual(['reply', 'idle']);
    } finally {
      await idleHub.close();
    }
  });

  it('preserves an unrelated live saved link when a concurrently started share is stopped before saving', async () => {
    const pendingToken = 'P'.repeat(43);
    const newToken = 'N'.repeat(43);
    await shareLinks.saveShareLinkAsync(workspace, 'ios', () => ({
      platform: 'ios',
      slot: 'default',
      physical: false,
      control: false,
      token: pendingToken,
      password: 'pending-password-1',
      auth: 'set',
      viewAuth: null,
      origin: 'https://mac.tail.ts.net:10000',
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      state: 'live',
    }));

    const saveEntered = gate();
    const allowSave = gate();
    const realSave = shareLinks.saveShareLinkAsync;
    vi.spyOn(shareLinks, 'saveShareLinkAsync').mockImplementationOnce(async (...args) => {
      saveEntered.open();
      await allowSave.promise;
      await realSave(...args);
    });

    const client = makeContext(hub);
    const starting = shareMethod(client.ctx, 1, 'share.start', { workspace, platform: 'ios', token: newToken });
    await saveEntered.promise;

    const first = hub.list()[0];
    assert(first);
    await shareMethod(client.ctx, 2, 'share.stop', { workspace, id: first.id });
    expect(hub.list()).toEqual([]);

    allowSave.open();
    await starting;

    expect(readShareLinks(workspace).ios?.token).toBe(pendingToken);
    expect(readShareLinks(workspace).ios?.state).toBe('live');
    expect(readLiveShareLinks()).toHaveLength(1);
    expect(client.replies).toContainEqual({
      id: 1,
      error: { code: 'action-failed', message: 'The share was stopped while starting.' },
    });
  });

  it('does not recreate forgotten credentials or report saved when a stopped start finishes saving late', async () => {
    const token = 'F'.repeat(43);
    const saveEntered = gate();
    const allowSave = gate();
    const realSave = shareLinks.saveShareLinkAsync;
    vi.spyOn(shareLinks, 'saveShareLinkAsync').mockImplementationOnce(async (...args) => {
      saveEntered.open();
      await allowSave.promise;
      await realSave(...args);
    });

    const client = makeContext(hub);
    const starting = shareMethod(client.ctx, 1, 'share.start', {
      workspace,
      platform: 'ios',
      token,
      password: 'forget-password-1',
    });
    await saveEntered.promise;

    const first = hub.list()[0];
    assert(first);
    await shareMethod(client.ctx, 2, 'share.stop', { workspace, id: first.id });
    shareLinks.forgetShareLinks(workspace);
    expect(existsSync(workspaceShareLinksFile(workspace))).toBe(false);

    allowSave.open();
    await starting;

    expect(existsSync(workspaceShareLinksFile(workspace))).toBe(false);
    expect(readShareLinks(workspace)).toEqual({});
    expect(client.replies).toContainEqual({
      id: 1,
      error: { code: 'action-failed', message: 'The share was stopped while starting.' },
    });
  });

  it('does not overwrite a newer stopped link when an older stopped start finishes saving late', async () => {
    const firstToken = 'A'.repeat(43);
    const secondToken = 'B'.repeat(43);
    const saveEntered = gate();
    const allowSave = gate();
    const realSave = shareLinks.saveShareLinkAsync;
    vi.spyOn(shareLinks, 'saveShareLinkAsync').mockImplementationOnce(async (...args) => {
      saveEntered.open();
      await allowSave.promise;
      await realSave(...args);
    });

    const client = makeContext(hub);
    const firstStart = shareMethod(client.ctx, 1, 'share.start', {
      workspace,
      platform: 'ios',
      token: firstToken,
      password: 'first-password-1',
    });
    await saveEntered.promise;

    const first = hub.list()[0];
    assert(first);
    await shareMethod(client.ctx, 2, 'share.stop', { workspace, id: first.id });

    await shareMethod(client.ctx, 3, 'share.start', {
      workspace,
      platform: 'ios',
      token: secondToken,
      password: 'second-password-1',
    });
    const second = hub.list()[0];
    assert(second);
    await shareMethod(client.ctx, 4, 'share.stop', { workspace, id: second.id });
    expect(readShareLinks(workspace).ios?.token).toBe(secondToken);
    expect(readShareLinks(workspace).ios?.state).toBe('stopped');

    allowSave.open();
    await firstStart;

    expect(readShareLinks(workspace).ios?.token).toBe(secondToken);
    expect(readShareLinks(workspace).ios?.state).toBe('stopped');
    expect(client.replies).toContainEqual({
      id: 1,
      error: { code: 'action-failed', message: 'The share was stopped while starting.' },
    });
  });

  it('still reports idle after an empty-workspace share.stop when the grace check fires mid-stop', async () => {
    const events: string[] = [];
    const idleHub = makeHub(workspace, { idle: () => events.push('idle') });
    const pauseEntered = gate();
    const allowPause = gate();
    const realPauseAll = shareLinks.pauseShareLinksAsync;
    vi.spyOn(shareLinks, 'pauseShareLinksAsync').mockImplementationOnce(async (...args) => {
      pauseEntered.open();
      await allowPause.promise;
      await realPauseAll(...args);
    });

    const client = makeContext(idleHub, () => events.push('reply'));
    try {
      const stopping = shareMethod(client.ctx, 1, 'share.stop', { workspace });
      await pauseEntered.promise;

      idleHub.checkIdle();
      await Promise.resolve();
      expect(idleHub.isIdle()).toBe(false);
      expect(events).toEqual([]);

      allowPause.open();
      await stopping;
      await Promise.resolve();
      await Promise.resolve();

      expect(idleHub.isIdle()).toBe(true);
      expect(events).toEqual(['reply', 'idle']);
    } finally {
      await idleHub.close();
    }
  });

  it('still ends a replaced restored share when the replacement is stopped after saving', async () => {
    const restoredToken = 'O'.repeat(43);
    const replacementToken = 'M'.repeat(43);
    const restored = await hub.start(
      {
        workspace,
        platform: 'ios',
        control: false,
        expiresMinutes: 60,
        token: restoredToken,
        password: 'old-password-1',
      },
      { restore: true },
    );
    assert(!('code' in restored));
    await shareLinks.saveShareLinkAsync(workspace, 'ios', () => ({
      platform: 'ios',
      slot: 'default',
      physical: false,
      control: false,
      token: restoredToken,
      password: 'old-password-1',
      auth: 'set',
      viewAuth: null,
      origin: 'https://mac.tail.ts.net:10000',
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      state: 'live',
    }));

    const saveDone = gate();
    const allowContinue = gate();
    const realSave = shareLinks.saveShareLinkAsync;
    vi.spyOn(shareLinks, 'saveShareLinkAsync').mockImplementationOnce(async (...args) => {
      await realSave(...args);
      saveDone.open();
      await allowContinue.promise;
    });

    const client = makeContext(hub);
    const starting = shareMethod(client.ctx, 1, 'share.start', {
      workspace,
      platform: 'ios',
      token: replacementToken,
      password: 'new-password-1',
    });
    await saveDone.promise;

    const replacement = hub.list().find((row) => row.id !== restored.id);
    assert(replacement);
    await shareMethod(client.ctx, 2, 'share.stop', { workspace, id: replacement.id });

    allowContinue.open();
    await starting;

    expect(hub.list()).toEqual([]);
    expect(readShareLinks(workspace).ios?.token).toBe(replacementToken);
    expect(readShareLinks(workspace).ios?.state).toBe('stopped');
    expect(readLiveShareLinks()).toEqual([]);
  });
});
