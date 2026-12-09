import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { artifactLinksContained } from '../artifact-store.ts';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'stim-artifact-links-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

test('accepts a regular file artifact and rejects a missing path', () => {
  const apk = join(root, 'app.apk');
  writeFileSync(apk, 'apk');
  expect(artifactLinksContained(apk)).toBe(true);
  expect(artifactLinksContained(join(root, 'missing.app'))).toBe(false);
});

describe.skipIf(process.platform === 'win32')('symbolic link containment', () => {
  test('allows in-bundle relative links including chained framework links', () => {
    const app = join(root, 'App.app');
    mkdirSync(join(app, 'Frameworks', 'Example.framework', 'Versions', 'A'), { recursive: true });
    writeFileSync(join(app, 'Frameworks', 'Example.framework', 'Versions', 'A', 'Example'), 'bin');
    symlinkSync('A', join(app, 'Frameworks', 'Example.framework', 'Versions', 'Current'));
    symlinkSync('Versions/Current/Example', join(app, 'Frameworks', 'Example.framework', 'Example'));

    expect(artifactLinksContained(app)).toBe(true);
  });

  test('refuses a direct escaping link', () => {
    const app = join(root, 'staging', 'App.app');
    mkdirSync(app, { recursive: true });
    writeFileSync(join(root, 'outside'), 'secret');
    symlinkSync('../../outside', join(app, 'escape'));

    expect(artifactLinksContained(app)).toBe(false);
  });

  test('refuses a chained escaping link that passes lexical checks', () => {
    const app = join(root, 'staging', 'App.app');
    mkdirSync(join(app, 'x', 'y'), { recursive: true });
    writeFileSync(join(app, 'outside'), 'decoy');
    writeFileSync(join(root, 'outside'), 'secret');
    symlinkSync('..', join(app, 'x', 'y', 'up'));
    symlinkSync('x/y/up/../../../outside', join(app, 'escape'));

    expect(artifactLinksContained(app)).toBe(false);
  });

  test('refuses absolute links whether targeting outside or inside the bundle', () => {
    const outsideApp = join(root, 'Outside.app');
    mkdirSync(outsideApp, { recursive: true });
    const outsideFile = join(root, 'outside');
    writeFileSync(outsideFile, 'secret');
    symlinkSync(outsideFile, join(outsideApp, 'abs'));
    expect(artifactLinksContained(outsideApp)).toBe(false);

    const insideApp = join(root, 'Inside.app');
    mkdirSync(insideApp, { recursive: true });
    const innerFile = join(insideApp, 'Info.plist');
    writeFileSync(innerFile, 'plist');
    symlinkSync(innerFile, join(insideApp, 'abs'));
    expect(artifactLinksContained(insideApp)).toBe(false);
  });

  test('refuses a symlinked root, dangling link, or link loop', () => {
    const target = join(root, 'Real.app');
    mkdirSync(target, { recursive: true });
    const linkedRoot = join(root, 'Linked.app');
    symlinkSync(target, linkedRoot);
    expect(artifactLinksContained(linkedRoot)).toBe(false);

    const danglingApp = join(root, 'Dangling.app');
    mkdirSync(danglingApp, { recursive: true });
    symlinkSync('../../missing', join(danglingApp, 'dangling'));
    expect(artifactLinksContained(danglingApp)).toBe(false);

    const loopApp = join(root, 'Loop.app');
    mkdirSync(loopApp, { recursive: true });
    symlinkSync('b', join(loopApp, 'a'));
    symlinkSync('a', join(loopApp, 'b'));
    expect(artifactLinksContained(loopApp)).toBe(false);
  });
});
