import { readFileSync } from 'node:fs';
import { selectAppCommit } from './app-next-commit.mjs';

const CI_JOBS = ['test (node 22)', 'test (node 24)', 'published runtime (node 22.12.0)'];
const FILES = {
  cli: ['packages/stim-cli/src/exec.ts'],
  desktop: ['apps/desktop/Sources/StimDesktop/App.swift', 'apps/desktop/Tests/StimKitTests/AppTests.swift'],
  desktopNotes: ['apps/desktop/RELEASING.md'],
  frames: ['apps/desktop/Sources/SimulatorFrames/Frames.swift'],
  both: ['apps/desktop/Sources/StimDesktop/App.swift', 'packages/core/protocol.ts'],
  mobile: ['apps/mobile/app/index.tsx'],
  website: ['website/docs/intro.md'],
};

const passed = { checks: CI_JOBS, ci: 'success' };
const workflow = (name) => readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), 'utf8');
const run = (conclusion) =>
  conclusion === 'queued' ? { id: 1, conclusion: null, status: 'queued' } : { id: 1, conclusion, status: 'completed' };

// Commits are listed head first. `checks` are the passed check runs, `ci`, `desktop` and `mobile` the workflow runs.
function select(history, { app = 'desktop', last } = {}) {
  const commits = history.map((commit, position) => ({
    sha: commit.name.padEnd(40, '0'),
    date: new Date(Date.UTC(2026, 11, 1, 0, history.length - position)).toISOString(),
    parents: [history[position + 1]?.name.padEnd(40, '0')],
  }));
  const at = (sha) => history[commits.findIndex((commit) => commit.sha === sha)];
  const lastCommit = last && commits.find((commit) => commit.sha.startsWith(last));
  return selectAppCommit({
    app,
    commits,
    nextVersion: lastCommit && `0.8.0-next.${lastCommit.date.replace(/\D/g, '').slice(0, 14)}.g${last.padEnd(7, '0')}`,
    log: () => {},
    checkRunsAt: async (sha) => (at(sha).checks ?? []).map((name, id) => ({ id, name, conclusion: 'success' })),
    workflowRunsAt: async (name, sha) => {
      const conclusion = at(sha)[name.replace('.yml', '')];
      return conclusion ? [run(conclusion)] : [];
    },
    changedFiles: (sha) => FILES[at(sha).files],
    workflowAt: workflow,
  });
}
const picked = (result) => result.sha?.replace(/0+$/, '');
const base = { name: 'a1', files: 'both', ...passed, desktop: 'success', mobile: 'success' };

test('a Desktop-only head that CI skipped is selected, and needs a stim built from its parent', async () => {
  const result = await select([{ name: 'b2', files: 'desktop', desktop: 'success' }, base]);
  expect(picked(result)).toBe('b2');
  expect(result.ciSha).toBe(base.name.padEnd(40, '0'));
});

test.each([
  ['its Desktop run has not started', { files: 'desktop' }],
  ['its Desktop run is queued', { files: 'desktop', desktop: 'queued' }],
  ['its Desktop run was cancelled', { files: 'desktop', desktop: 'cancelled' }],
  ['its Desktop run failed', { files: 'desktop', desktop: 'failure' }],
  ['CI covers it and has not started', { files: 'cli' }],
  ['CI covers a re-included Desktop path and has not started', { files: 'frames', desktop: 'success' }],
  ['a CI run was requested on it and has not finished', { files: 'desktop', desktop: 'success', ci: 'queued' }],
  ['CI passed only some gate jobs', { files: 'cli', checks: CI_JOBS.slice(1), ci: 'failure' }],
  ['CI passed but its Desktop run failed', { files: 'both', ...passed, desktop: 'failure' }],
])('the head is held when %s', async (_state, head) => {
  expect(picked(await select([{ name: 'b2', ...head }, base]))).toBe('a1');
});

test.each(['cancelled', 'failure', 'queued'])('a commit CI skipped is held while its parent CI is %s', async (ci) => {
  const parent = { name: 'b2', files: 'cli', ci };
  expect(picked(await select([{ name: 'c3', files: 'desktop', desktop: 'success' }, parent, base]))).toBe('a1');
});

test('a passing Desktop commit supersedes the cancelled run of the one before it', async () => {
  const history = [
    { name: 'c3', files: 'desktop', desktop: 'success' },
    { name: 'b2', files: 'desktop', desktop: 'cancelled' },
    base,
  ];
  expect(picked(await select(history))).toBe('c3');
});

test('a commit neither workflow covers does not carry a red Desktop commit past its check', async () => {
  const history = [{ name: 'c3', files: 'website' }, { name: 'b2', files: 'desktop', desktop: 'failure' }, base];
  expect(picked(await select(history))).toBe('a1');
});

test('Markdown under apps/desktop needs no Desktop run', async () => {
  expect(picked(await select([{ name: 'b2', files: 'desktopNotes' }, base]))).toBe('b2');
});

test('a merge gate pass needs no other run', async () => {
  expect(picked(await select([{ name: 'b2', files: 'both', checks: ['merge gate'] }, base]))).toBe('b2');
});

test('a Mobile-only head is selected on its Mobile run', async () => {
  expect(picked(await select([{ name: 'b2', files: 'mobile', mobile: 'success' }, base], { app: 'mobile' }))).toBe(
    'b2',
  );
  expect(picked(await select([{ name: 'b2', files: 'mobile', mobile: 'failure' }, base], { app: 'mobile' }))).toBe(
    'a1',
  );
});

test('nothing older than the last preview is selected while a newer commit is held', async () => {
  const history = [{ name: 'c3', files: 'desktop', desktop: 'failure' }, { ...base, name: 'b2', checks: [] }, base];
  expect(await select(history, { last: 'b2' })).toEqual({ reason: expect.stringContaining('already carries') });
});
