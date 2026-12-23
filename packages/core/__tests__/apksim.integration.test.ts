import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { randomUUID } from 'node:crypto';
import { expect, test, vi } from 'vitest';
import { ApkSimRejection, apkSimRequest, apkSimRequests } from '../apksim.ts';

test('reads binary payloads without waiting for EOF and rechecks ownership on a new connection', async ({
  onTestFinished,
}) => {
  const path = process.platform === 'win32' ? '\\\\.\\pipe\\' + randomUUID() : join(tmpdir(), randomUUID());
  const server = createServer((socket) => {
    socket.once('data', (data) => {
      if (data.toString() === 'screenshot\n') {
        socket.write('OK ');
        socket.write(Buffer.from([51, 10, 0, 10, 255]));
      } else if (data.toString() === 'tap\ntap\n') socket.write('OK 1\naOK 1\nb');
      else socket.end('ERR private text\n');
    });
  });
  server.listen(path);
  await once(server, 'listening');
  onTestFinished(() => {
    server.close();
  });
  const resolve = vi.fn<() => Promise<string>>(async () => path);
  expect(await apkSimRequest(resolve, 'screenshot')).toEqual(Buffer.from([0, 10, 255]));
  await expect(apkSimRequest(resolve, 'text "private text"')).rejects.toMatchObject({
    constructor: ApkSimRejection,
    message: 'APKSim rejected the request.',
  });
  expect(await apkSimRequests(resolve, ['tap', 'tap'])).toEqual([Buffer.from('a'), Buffer.from('b')]);
  expect(resolve).toHaveBeenCalledTimes(3);
  await expect(apkSimRequest(resolve, 'tap 1 2\nquit')).rejects.toThrow('Invalid APKSim command');
});
