import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fingerprintNativeInputs } from '../integrations/native-inputs.ts';

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'stim-native-inputs-'));
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));
const write = (path: string, content: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
};
const snapshot = (root: string, excluded: string[] = [], parameters = { variant: 'debug' }) =>
  fingerprintNativeInputs([{ name: 'project', path: root }], { excluded, parameters });

test.skipIf(process.platform === 'win32')(
  'linked external source bytes participate and output links are refused',
  async () => {
    const root = join(directory, 'project');
    const external = join(directory, 'external');
    mkdirSync(root);
    write(join(external, 'Resources/data.txt'), 'one');
    symlinkSync('../external', join(root, 'shared'));
    const before = await snapshot(root);
    write(join(external, 'Resources/data.txt'), 'two');
    expect((await snapshot(root)).hash).not.toBe(before.hash);
    await expect(snapshot(root, [external])).rejects.toThrow('links into an excluded output');
  },
);

test.skipIf(process.platform === 'win32')('cyclic and dangling links refuse a partial input identity', async () => {
  const root = join(directory, 'project');
  mkdirSync(root);
  symlinkSync('.', join(root, 'loop'));
  await expect(snapshot(root)).rejects.toThrow('cycle');
  rmSync(join(root, 'loop'));
  symlinkSync('../missing', join(root, 'dangling'));
  await expect(snapshot(root)).rejects.toThrow('Could not read native build inputs');
});

test('cancelling a streamed fingerprint rejects without a partial identity and leaves other calls usable', async () => {
  const root = join(directory, 'project');
  mkdirSync(root);
  writeFileSync(join(root, 'large'), Buffer.alloc(32 * 1024 * 1024, 1));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('stop hashing')), 5);
  try {
    await expect(
      fingerprintNativeInputs([{ name: 'project', path: root }], {
        parameters: null,
        signal: controller.signal,
      }),
    ).rejects.toThrow('stop hashing');
    const recovered = await fingerprintNativeInputs([{ name: 'project', path: root }], { parameters: null });
    expect(recovered.entries.find((entry) => entry.path === 'project/large')?.sha256).toBe(
      'e35460e26db59551591797d5d9f6c5dcc1177e7b9ad3947eaafe1fe7432e84ee',
    );
  } finally {
    clearTimeout(timer);
  }
});

test('cancelling at any point of a file read rejects without an unhandled stream error', async () => {
  const root = join(directory, 'project');
  for (let index = 0; index < 50; index++) write(join(root, `file-${index}`), 'contents');
  for (let attempt = 0; attempt < 40; attempt++) {
    const controller = new AbortController();
    const walk = fingerprintNativeInputs([{ name: 'project', path: root }], {
      parameters: null,
      memo: join(directory, 'memo.json'),
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(new Error('stop hashing')), attempt % 4);
    await expect(
      walk.then(
        () => 'done',
        (error: Error) => error.message,
      ),
    ).resolves.toMatch(/^(done|stop hashing)$/);
  }
  await new Promise((resolve) => setTimeout(resolve, 20));
});

test('a memo hit skips reading the file, and new contents under a restored size and mtime are read again', async () => {
  const root = join(directory, 'project');
  const file = join(root, 'App.swift');
  const mtime = 1_700_000_000;
  write(file, 'one');
  utimesSync(file, mtime, mtime);
  const memo = join(directory, 'memo.json');
  const walk = (withMemo: boolean) =>
    fingerprintNativeInputs([{ name: 'project', path: root }], { parameters: null, ...(withMemo ? { memo } : {}) });
  const digest = async () => (await walk(true)).entries.find((entry) => entry.path === 'project/App.swift')?.sha256;
  // A file whose change time is within 50 ms of a walk's start is never memoized, so each walk starts a minute later.
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 60_000 });
  expect((await walk(true)).hash).toBe((await walk(false)).hash);
  const stored = JSON.parse(readFileSync(memo, 'utf8'));
  for (const entry of Object.values<[string, string]>(stored.files)) entry[1] = '0'.repeat(64);
  writeFileSync(memo, JSON.stringify(stored));
  vi.setSystemTime(Date.now() + 60_000);
  expect(await digest()).toBe('0'.repeat(64));
  const changed = lstatSync(file, { bigint: true }).ctimeNs;
  do {
    writeFileSync(file, 'two');
    utimesSync(file, mtime, mtime);
  } while (lstatSync(file, { bigint: true }).ctimeNs === changed);
  vi.setSystemTime(Date.now() + 60_000);
  expect(await digest()).toBe('3fc4ccfe745870e2c0d99f71f30ff0656c8dedd41cc1d7d3d376b0dbe685e2f3');
});

test('a memo that cannot be written leaves the walk intact', async () => {
  const root = join(directory, 'project');
  write(join(root, 'App.swift'), 'one');
  write(join(directory, 'blocked'), '');
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 60_000 });
  const options = { parameters: null };
  expect(
    (
      await fingerprintNativeInputs([{ name: 'project', path: root }], {
        ...options,
        memo: join(directory, 'blocked', 'memo.json'),
      })
    ).hash,
  ).toBe((await fingerprintNativeInputs([{ name: 'project', path: root }], options)).hash);
});
