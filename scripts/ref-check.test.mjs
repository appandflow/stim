import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { checkPlannedWork } from './ref-check.mjs';

const script = fileURLToPath(new URL('./ref-check.mjs', import.meta.url));
const ref = (target) => ['@ref', target].join(' ');
const doc = [
  '# LLP 0001',
  '**Type:** Decision',
  '**Status:** Active',
  '**Systems:** Test',
  '**Author:** Stim',
  '**Date:** 2026-11-12',
  '',
  '## 2. Workspace \u2013 Caf\u00e9',
  '```md',
  '## In a fence',
  '```',
].join('\n');
let root;

function write(path, contents) {
  const destination = join(root, path);
  mkdirSync(dirname(destination), { recursive: true });
  writeFileSync(destination, contents);
}

function git(...args) {
  execFileSync('git', args, { cwd: root, stdio: 'pipe' });
}

function check(options = [], cwd = root, executable = script) {
  const result = spawnSync(process.execPath, [executable, ...options], { cwd, encoding: 'utf8' });
  return { status: result.status, stdout: result.stdout };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'stim-ref-check-'));
  git('init', '-q');
  write('llp/0001-workspace.decision.md', doc);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

test('checks staged and new Git files while skipping ignored files, JSON and nested corpora', () => {
  write('.gitignore', 'ignored.ts\n');
  write('ignored.ts', ref('LLP 9999'));
  write('transcript.json', JSON.stringify(ref('LLP 9999')));
  write('fixtures/subproject/llp/0001-nested.decision.md', doc);
  write('fixtures/subproject/source.ts', ref('LLP 9999'));
  write(
    'source.ts',
    [
      `// ${ref('LLP 1#2 -- why')}`,
      `// ${ref('LLP 0001#2-workspace--caf\u00e9')}`,
      `// ${ref('https://example.com/path')}`,
    ].join('\n'),
  );
  write('README.md', [ref('LLP 9999'), `<!-- ${ref('llp/0001-workspace.decision.md#2 [implements]')} -->`].join('\n'));
  git('add', 'source.ts', 'llp/0001-workspace.decision.md');
  expect(check(['--root', root], tmpdir())).toMatchObject({
    status: 0,
    stdout: expect.stringContaining('1 LLP docs, 4 refs'),
  });

  write('source.ts', `// ${ref('LLP 9999')}`);
  expect(check()).toMatchObject({
    status: 1,
    stdout: expect.stringContaining('source.ts:1: broken ref: LLP 9999 not found'),
  });
});

test('reports unresolved paths and anchors, malformed targets, and optional unchecked details', () => {
  write(
    'source.ts',
    [
      `// ${ref('LLP 0001#in-a-fence')}`,
      `// ${ref('LLP 10000')}`,
      `// ${ref('missing.ts')}`,
      `// ${ref('https://localhost')}`,
      `// ${ref('NAME#heading')}`,
    ].join('\n'),
  );
  write('README.md', `# Read me\n\n<!-- ${ref('LLP 0001#typo')} -->`);
  const result = check(['--verbose']);
  expect(result.status).toBe(1);
  for (const diagnostic of [
    'source.ts:1: broken ref: no anchor #in-a-fence',
    'source.ts:2: malformed LLP target',
    'source.ts:3: broken ref: path not found: missing.ts',
    'source.ts:4: malformed URL target: https://localhost',
    'README.md:3: broken ref: no anchor #typo',
    'source.ts:5: unchecked shorthand: NAME#heading',
  ])
    expect(result.stdout).toContain(diagnostic);
  expect(check().stdout).not.toContain('unchecked shorthand');
});

test.skipIf(process.platform === 'win32')('runs when invoked through a symlink', () => {
  const alias = join(root, 'checker.mjs');
  symlinkSync(script, alias);
  expect(check([], root, alias)).toMatchObject({ status: 0, stdout: expect.stringContaining('1 LLP docs') });
});

test.skipIf(process.platform === 'win32')('checks literal POSIX filesystem traversal', () => {
  write('existing.md', '# Heading');
  write('source.ts', [`// ${ref('absent/../existing.md')}`, `// ${ref('existing.md/')}`].join('\n'));
  const result = check();
  expect(result.status).toBe(1);
  expect(result.stdout).toContain('broken ref: path not found: absent/../existing.md');
  expect(result.stdout).toContain('broken ref: path not found: existing.md/');
});

test.skipIf(process.platform === 'win32')('resolves parent traversal from the symlink target directory', () => {
  write('actual/parent.md', '# Heading');
  mkdirSync(join(root, 'actual', 'nested'));
  symlinkSync(join(root, 'actual', 'nested'), join(root, 'alias'));
  write('source.ts', `// ${ref('alias/../parent.md#heading')}`);
  expect(check()).toMatchObject({ status: 0, stdout: expect.stringContaining('1 LLP docs, 1 refs') });
});

test('reports duplicate document numbers and invalid metadata', () => {
  write('llp/0001-duplicate.explainer.md', '# Another doc\n**Type:** Decision\n**Status:** Active');
  const result = check();
  expect(result.status).toBe(1);
  expect(result.stdout).toContain('duplicate LLP number 0001');
  expect(result.stdout).toContain('missing required metadata field **Systems:**');
  expect(result.stdout).toContain("filename type '.explainer.md' != **Type:** Decision");
});

test('index scan reads subsections, strips link fragments and ignores inline code examples', () => {
  write(
    'llp/0000-stim-decisions.explainer.md',
    [
      '# LLP 0000',
      '**Type:** Explainer',
      '**Status:** Active',
      '**Systems:** Repo',
      '**Author:** Stim',
      '**Date:** 2026-11-12',
      '',
      '## Documents',
      '',
      '- Use `` ``` `` with [`LLP 0001`](./0001-workspace.decision.md) and `bar`.',
      '- [LLP 0002](./0002-fragment.decision.md#some-anchor) covers fragment.',
      '- Example: `` ``` `` and `[LLP 0003](./0003-code.decision.md)` is code only.',
      '- Wrapped `example',
      '  [LLP 0005](./0005-wrapped.decision.md)` stays code.',
      '- Malformed [LLP 0006](<./0006-malformed.decision.md>`oops`) is plain text.',
      '- Stray `backtick in one bullet does not affect the next bullet.',
      '- [LLP 0008](./0008-next-bullet.decision.md) and `[LLP 0009](./0009-next-code.decision.md)` work independently.',
      '### Subsection',
      '- [LLP 0004](./0004-sub.decision.md) covers subsection.',
      '## Notes',
      '- [LLP 0007](./0007-after.decision.md) is outside Documents.',
    ].join('\n'),
  );
  write('llp/0002-fragment.decision.md', doc.replace('LLP 0001', 'LLP 0002'));
  write('llp/0003-code.decision.md', doc.replace('LLP 0001', 'LLP 0003'));
  write('llp/0004-sub.decision.md', doc.replace('LLP 0001', 'LLP 0004'));
  write('llp/0005-wrapped.decision.md', doc.replace('LLP 0001', 'LLP 0005'));
  write('llp/0006-malformed.decision.md', doc.replace('LLP 0001', 'LLP 0006'));
  write('llp/0007-after.decision.md', doc.replace('LLP 0001', 'LLP 0007'));
  write('llp/0008-next-bullet.decision.md', doc.replace('LLP 0001', 'LLP 0008'));
  write('llp/0009-next-code.decision.md', doc.replace('LLP 0001', 'LLP 0009'));
  const result = check();
  expect(result.status).toBe(1);
  expect(result.stdout).toContain('index is missing LLP 0003 (llp/0003-code.decision.md)');
  expect(result.stdout).toContain('index is missing LLP 0005 (llp/0005-wrapped.decision.md)');
  expect(result.stdout).toContain('index is missing LLP 0006 (llp/0006-malformed.decision.md)');
  expect(result.stdout).toContain('index is missing LLP 0007 (llp/0007-after.decision.md)');
  expect(result.stdout).toContain('index is missing LLP 0009 (llp/0009-next-code.decision.md)');
  expect(result.stdout).not.toContain('LLP 0001');
  expect(result.stdout).not.toContain('LLP 0002');
  expect(result.stdout).not.toContain('LLP 0004');
  expect(result.stdout).not.toContain('LLP 0008');
});

test('reports LLP documents missing from the 0000 explainer index', () => {
  const header = [
    '# LLP 0000',
    '**Type:** Explainer',
    '**Status:** Active',
    '**Systems:** Repo',
    '**Author:** Stim',
    '**Date:** 2026-11-12',
    '',
    'See [LLP 0002](./0002-extra.decision.md) in prose.',
    '',
    '## Documents',
    '',
    '- [LLP 0001](./0001-workspace.decision.md) covers workspace.',
  ];
  write(
    'llp/0000-stim-decisions.explainer.md',
    [
      ...header,
      '- [LLP 0003](./0003-topic.decision.md) and [LLP 0003](0003-topic.decision.md) use only the basename.',
      '<!--',
      '## Commented heading',
      '- [LLP 0004](./0004-commented.decision.md) is commented out.',
      '-->',
      '- [LLP 0006](topics/0006-after-comment.decision.md) follows a commented heading without ./ prefix.',
      '',
      '## Notes',
      '',
      'See [LLP 0005](./0005-after.decision.md) after the index.',
    ].join('\n'),
  );
  write('llp/0002-extra.decision.md', doc.replace('LLP 0001', 'LLP 0002'));
  write('llp/topics/0003-topic.decision.md', doc.replace('LLP 0001', 'LLP 0003'));
  write('llp/0004-commented.decision.md', doc.replace('LLP 0001', 'LLP 0004'));
  write('llp/0005-after.decision.md', doc.replace('LLP 0001', 'LLP 0005'));
  write('llp/topics/0006-after-comment.decision.md', doc.replace('LLP 0001', 'LLP 0006'));
  const result = check();
  expect(result.status).toBe(1);
  for (const missing of [
    'llp/0000-stim-decisions.explainer.md: index is missing LLP 0002 (llp/0002-extra.decision.md)',
    'llp/0000-stim-decisions.explainer.md: index is missing LLP 0003 (llp/topics/0003-topic.decision.md)',
    'llp/0000-stim-decisions.explainer.md: index is missing LLP 0004 (llp/0004-commented.decision.md)',
    'llp/0000-stim-decisions.explainer.md: index is missing LLP 0005 (llp/0005-after.decision.md)',
  ])
    expect(result.stdout).toContain(missing);
  expect(result.stdout).not.toContain('LLP 0001');
  expect(result.stdout).not.toContain('LLP 0006');

  write(
    'llp/0000-stim-decisions.explainer.md',
    [
      ...header,
      '- [LLP 0002](0002-extra.decision.md) covers extra.',
      '- [LLP 0003](./topics/0003-topic.decision.md) covers topic.',
      '- [LLP 0004](./0004-commented.decision.md) covers commented.',
      '- [LLP 0005](./0005-after.decision.md) covers after.',
      '- [LLP 0006](topics/0006-after-comment.decision.md) covers after-comment.',
    ].join('\n'),
  );
  expect(check()).toMatchObject({ status: 0, stdout: expect.stringContaining('ref-check: ok') });
});

test('checks Planned marker syntax without looking up the issue number during lint', () => {
  const path = 'llp/0001-workspace.decision.md';
  write(
    path,
    [
      doc,
      '````md',
      '```',
      'Planned: intentionally invalid inside a longer fence',
      '````',
      '~~~md',
      'Planned: intentionally invalid inside a tilde fence',
      '~~~',
      'Planned: #9999999999',
    ].join('\n'),
  );
  expect(check()).toMatchObject({ status: 0, stdout: expect.stringContaining('ref-check: ok') });

  write(path, [doc, 'Planned: owner/repo#123'].join('\n'));
  expect(check()).toMatchObject({
    status: 1,
    stdout: expect.stringContaining(`${path}:12: expected Planned: #N for a same-repository issue or pull request`),
  });
});

test('reports closed, merged and unverified items, and looks up a shared issue once', async () => {
  const path = 'llp/0001-workspace.decision.md';
  const planned = ['123', '124', '125', '124', '126', '127'].map((number, index) => ({
    path,
    line: index + 10,
    number,
  }));
  const lookup = vi.fn(async (number) => {
    if (number === '127') throw new Error('GitHub returned HTTP 404');
    return {
      123: { state: 'open' },
      124: { state: 'closed' },
      125: { state: 'closed', pull_request: { merged_at: '2026-11-12T20:00:00Z' } },
      126: {},
    }[number];
  });
  expect(await checkPlannedWork(planned, lookup)).toEqual([
    `${path}:11: #124 is closed; update or remove this Planned marker`,
    `${path}:12: #125 is merged; update or remove this Planned marker`,
    `${path}:13: #124 is closed; update or remove this Planned marker`,
    `${path}:14: could not verify #126: GitHub returned no valid issue or pull request state`,
    `${path}:15: could not verify #127: GitHub returned HTTP 404`,
  ]);
  expect(lookup.mock.calls.flat()).toEqual(['123', '124', '125', '126', '127']);
});
