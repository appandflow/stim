import { readFileSync } from 'node:fs';
import { appHeadGate } from './app-next-gate.mjs';

const CI_JOBS = ['test (node 22)', 'test (node 24)', 'published runtime (node 22.12.0)'];
const FILES = {
  cli: ['packages/stim-cli/src/exec.ts'],
  desktop: ['apps/desktop/Sources/StimDesktop/App.swift', 'apps/desktop/Tests/StimKitTests/AppTests.swift'],
  desktopNotes: ['apps/desktop/RELEASING.md'],
  frames: ['apps/desktop/Sources/SimulatorFrames/Frames.swift'],
  mobile: ['apps/mobile/app/index.tsx'],
  lineBreak: ['apps/desktop/Sources/StimKit/New\nFile.swift'],
  vectors: ['apps/desktop/Tests/StimKitTests/Fixtures/log-entries-vectors.json'],
  website: ['website/docs/intro.md'],
};

const passed = { checks: CI_JOBS, ci: 'success' };
const workflow = (name) => readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), 'utf8');
const run = (conclusion) =>
  conclusion === 'queued' ? { id: 1, conclusion: null, status: 'queued' } : { id: 1, conclusion, status: 'completed' };
const sha = (name) => name.padEnd(40, '0');

// Commits are listed head first. `checks` are the passed check runs, `ci`, `desktop` and `mobile` the workflow runs.
function gate(history, { app = 'desktop', workflowAt = workflow } = {}) {
  const at = (commit) => history.find((entry) => sha(entry.name) === commit);
  return appHeadGate({
    app,
    commits: history.map((entry) => sha(entry.name)),
    checkRunsAt: async (commit) => (at(commit).checks ?? []).map((name, id) => ({ id, name, conclusion: 'success' })),
    workflowRunsAt: async (name, commit) => {
      const conclusion = at(commit)[name.replace('.yml', '')];
      return conclusion ? [run(conclusion)] : [];
    },
    changedFiles: (commit) => FILES[at(commit).files],
    workflowAt,
  });
}
const base = { name: 'a1', files: 'cli', ...passed };
const held = (commit) => ({ reason: expect.stringContaining(sha(commit)) });

test.each([
  ['the CI jobs', { files: 'cli', ...passed, desktop: 'failure' }],
  ['the merge gate', { files: 'desktop', checks: ['merge gate'] }],
])('a head that passed %s is eligible whatever its app run says', async (_gate, head) => {
  expect(await gate([{ name: 'b2', ...head }, base])).toEqual({ sha: sha('b2'), gated: sha('b2') });
});

test('a Desktop-only head with a passing Desktop run is eligible, gated by its parent', async () => {
  expect(await gate([{ name: 'b2', files: 'desktop', desktop: 'success' }, base])).toEqual({
    sha: sha('b2'),
    gated: sha('a1'),
  });
});

test.each([
  ['its Desktop run has not started', { files: 'desktop' }],
  ['its Desktop run is queued', { files: 'desktop', desktop: 'queued' }],
  ['its Desktop run was cancelled', { files: 'desktop', desktop: 'cancelled' }],
  ['its Desktop run failed', { files: 'desktop', desktop: 'failure' }],
  ['its Desktop run failed on a file name with a line break', { files: 'lineBreak', desktop: 'failure' }],
  ['CI covers it and has not started', { files: 'cli' }],
  ['CI covers a re-included Desktop path and has not started', { files: 'frames', desktop: 'success' }],
  ['a CI run on it has not finished', { files: 'desktop', desktop: 'success', ci: 'queued' }],
  ['a CI run on it failed', { files: 'desktop', desktop: 'success', ci: 'failure' }],
  ['CI passed only some gate jobs', { files: 'cli', checks: CI_JOBS.slice(1) }],
])('the head is not eligible when %s', async (_state, head) => {
  expect(await gate([{ name: 'b2', ...head }, base])).toEqual(held('b2'));
});

test.each([undefined, 'queued', 'cancelled', 'failure'])(
  'a commit CI skipped is not eligible while the CI run of its parent is %s',
  async (ci) => {
    const history = [{ name: 'c3', files: 'desktop', desktop: 'success' }, { name: 'b2', files: 'cli', ci }, base];
    expect(await gate(history)).toEqual(held('b2'));
  },
);

test.each([
  ['success', { sha: sha('c3'), gated: sha('a1') }],
  ['cancelled', held('b2')],
])(
  'a head neither workflow covers follows the Desktop run of the newest skipped commit: %s',
  async (desktop, result) => {
    expect(await gate([{ name: 'c3', files: 'website' }, { name: 'b2', files: 'desktop', desktop }, base])).toEqual(
      result,
    );
  },
);

test('a push runs Desktop on its last commit, and a partial CI run below it is no gate run', async () => {
  const history = [
    { name: 'c3', files: 'website', desktop: 'success' },
    { name: 'b2', files: 'desktop', ci: 'success', checks: ['published runtime (node 22.12.0)'] },
    base,
  ];
  expect(await gate(history)).toEqual({ sha: sha('c3'), gated: sha('a1') });
});

test.each([
  ['success', { sha: sha('c3'), gated: sha('a1') }],
  ['failure', held('c3')],
  ['cancelled', held('c3')],
])('a Desktop run on the head decides the gate, not an older passing run: %s', async (desktop, result) => {
  const history = [
    { name: 'c3', files: 'website', desktop },
    { name: 'b2', files: 'desktop', desktop: 'success' },
    base,
  ];
  expect(await gate(history)).toEqual(result);
});

test('a passing Desktop run supersedes the cancelled run of an older skipped commit', async () => {
  const history = [
    { name: 'c3', files: 'desktop', desktop: 'success' },
    { name: 'b2', files: 'desktop', desktop: 'cancelled' },
    base,
  ];
  expect(await gate(history)).toEqual({ sha: sha('c3'), gated: sha('a1') });
});

test('Markdown under apps/desktop needs no Desktop run', async () => {
  expect(await gate([{ name: 'b2', files: 'desktopNotes' }, base])).toEqual({ sha: sha('b2'), gated: sha('a1') });
});

test.each([
  ['success', { sha: sha('b2'), gated: sha('a1') }],
  ['failure', held('b2')],
])('a Mobile-only head follows its Mobile run: %s', async (mobile, result) => {
  expect(await gate([{ name: 'b2', files: 'mobile', mobile }, base], { app: 'mobile' })).toEqual(result);
});

const spaced = (name, after) => (file) =>
  file === name ? workflow(file).replace(`${after}\n`, `${after}\n\n  # note\n      # note\n\n`) : workflow(file);

test('blank lines and comments in the Mobile path list do not drop the entries after them', async () => {
  const workflowAt = spaced('mobile.yml', "- 'apps/mobile/**'");
  expect(await gate([{ name: 'b2', files: 'vectors' }, base], { app: 'mobile', workflowAt })).toEqual(held('b2'));
});

test('blank lines and comments in the CI path list do not drop the re-included paths after them', async () => {
  const workflowAt = spaced('ci.yml', "- '!.github/workflows/demo-server*.yml'");
  expect(await gate([{ name: 'b2', files: 'frames', desktop: 'success' }, base], { workflowAt })).toEqual(held('b2'));
});

test.each([
  ['a double-quoted entry', "- 'apps/desktop/**'", '- "apps/desktop/**"'],
  ['a flow list', 'paths:\n', "paths: ['**']\n    ignored:\n"],
])('a path list with %s refuses the run', async (_form, from, to) => {
  const workflowAt = (file) => workflow(file).replace(from, to);
  await expect(gate([{ name: 'b2', files: 'desktop', desktop: 'success' }, base], { workflowAt })).rejects.toThrow(
    /push path/,
  );
});
