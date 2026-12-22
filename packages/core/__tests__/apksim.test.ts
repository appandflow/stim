import { once } from 'node:events';
import { createServer } from 'node:net';
import { randomUUID } from 'node:crypto';
import { expect, test, vi } from 'vitest';
import { apkSimRequest } from '../apksim.ts';

test('reads binary payloads without waiting for EOF and rechecks ownership on a new connection', async ({
  onTestFinished,
}) => {
  const path = process.platform === 'win32' ? '\\\\.\\pipe\\' + randomUUID() : '/tmp/' + randomUUID();
  const server = createServer((socket) => {
    socket.once('data', (data) => {
      if (data.toString() === 'screenshot\n') {
        socket.write('OK ');
        socket.write(Buffer.from([51, 10, 0, 10, 255]));
      } else socket.end('ERR private text\n');
    });
  });
  server.listen(path);
  await once(server, 'listening');
  onTestFinished(() => {
    server.close();
  });
  const resolve = vi.fn<() => Promise<string>>(async () => path);
  expect(await apkSimRequest(resolve, 'screenshot')).toEqual(Buffer.from([0, 10, 255]));
  await expect(apkSimRequest(resolve, 'text "private text"')).rejects.toThrow('APKSim rejected the request.');
  expect(resolve).toHaveBeenCalledTimes(2);
  await expect(apkSimRequest(resolve, 'tap 1 2\nquit')).rejects.toThrow('Invalid APKSim command');
});
