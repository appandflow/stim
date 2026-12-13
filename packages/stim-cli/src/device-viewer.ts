import { on, once } from 'node:events';
import type { FrameEvent, Methods, ServerEvent, ProtocolError, WorkspaceFrameTarget } from '@stim-cli/core/protocol';
import { ensureNet } from './daemon/client.ts';
import { openLocal } from './local-server.ts';
import { STIM_VERSION } from './stim-version.ts';

type ViewerMethod =
  | 'hello'
  | 'frames.subscribe'
  | 'unsubscribe'
  | 'control.begin'
  | 'control.end'
  | 'input.touch'
  | 'input.scroll'
  | 'input.text'
  | 'input.key';

export interface Viewer {
  call<M extends ViewerMethod>(method: M, params: Methods[M]['params']): Promise<Methods[M]['result']>;
  frame(target: WorkspaceFrameTarget): Promise<FrameEvent>;
}

export async function withViewer<T>(action: (viewer: Viewer) => Promise<T>): Promise<T> {
  let local = await openLocal(5000);
  if (!local) {
    const server = await ensureNet(true);
    if (!server?.listening) throw new Error(server?.message ?? 'Could not start the local Stim server.');
    local = await openLocal(5000);
  }
  if (!local) throw new Error('Could not connect to the local Stim server.');
  const socket = local;
  const signal = AbortSignal.timeout(30_000);
  const messages = on(socket, 'message', { signal, close: ['close'] });
  async function next<M extends ViewerMethod>(): Promise<
    ServerEvent | { id: number; result: Methods[M]['result'] } | { id: number; error: ProtocolError }
  > {
    const message = await messages.next();
    if (message.done) throw new Error('The local Stim server disconnected.');
    return JSON.parse(String(message.value[0]));
  }
  let id = 0;
  async function call<M extends ViewerMethod>(method: M, params: Methods[M]['params']): Promise<Methods[M]['result']> {
    socket.send(JSON.stringify({ id: ++id, method, params }));
    for (;;) {
      const reply = await next<M>();
      if (!('id' in reply) || reply.id !== id) continue;
      if ('error' in reply) throw new Error(`${reply.error.code}: ${reply.error.message}`);
      return reply.result;
    }
  }
  async function frame(target: WorkspaceFrameTarget) {
    const { subscription } = await call('frames.subscribe', target);
    try {
      for (;;) {
        const event = await next();
        if (!('subscription' in event) || event.subscription !== subscription) continue;
        if (event.event === 'error') throw new Error(event.error.message);
        if (event.event === 'frame') {
          if (!(event.width > 0 && event.height > 0 && event.data)) throw new Error('The server sent an empty frame.');
          return event;
        }
      }
    } finally {
      await call('unsubscribe', { subscription }).catch(() => {});
    }
  }
  try {
    await once(socket, 'open', { signal });
    await call('hello', { client: { name: 'stim', version: STIM_VERSION } });
    return await action({ call, frame });
  } finally {
    socket.terminate();
    await messages.return?.();
  }
}
