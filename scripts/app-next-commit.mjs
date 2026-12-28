import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CI_GATE,
  checkRunsReader,
  gatePassed,
  gateState,
  githubApi,
  latestRun,
  output,
  selectNextCommit,
  skip,
} from './next-publish-commit.mjs';

const APP_WORKFLOWS = { desktop: 'desktop.yml', mobile: 'mobile.yml' };
const CI_WORKFLOW = 'ci.yml';
const HISTORY_LIMIT = 200;

function pushPaths(workflow) {
  const list = workflow.match(/^ {2}push:\n(?: {4}.*\n)*? {4}paths:\n((?: {6}.*\n)+)/m)?.[1];
  if (!list) throw new Error('the workflow has no push paths list');
  return list
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => {
      const path = line.match(/^- '([^']+)'$/)?.[1];
      if (!path) throw new Error(`unreadable push path: ${line}`);
      return path;
    });
}

// GitHub's filter syntax: `*` stops at a slash, `**` does not, and the last pattern that matches a file wins.
function globRegExp(glob) {
  if (/[?+[\]{}]/.test(glob)) throw new Error(`unsupported push path: ${glob}`);
  const source = glob
    .split(/(\*\*\/|\*\*|\*)/)
    .map((part) => ({ '**/': '(?:.*/)?', '**': '.*', '*': '[^/]*' })[part] ?? part.replace(/[.^$|()\\]/g, '\\$&'))
    .join('');
  return new RegExp(`^${source}$`);
}

const runState = (run) => run.conclusion ?? run.status;

function triggers(paths, files) {
  const rules = paths.map((path) => ({
    include: !path.startsWith('!'),
    pattern: globRegExp(path.replace(/^!/, '')),
  }));
  return files.some((file) => rules.findLast((rule) => rule.pattern.test(file))?.include);
}

/**
 * A commit is checked when `merge gate` passed on it, or when both of these hold. CI: its release-gate jobs
 * passed, or ci.yml's push paths skip it and its first parent's CI holds. App: the app workflow passed on it,
 * or that workflow's push paths skip it and its first parent's app checks hold.
 */
function appChecks({ commits, app, checkRunsAt, workflowRunsAt, changedFiles, workflowAt }) {
  const appWorkflow = APP_WORKFLOWS[app];
  const positions = new Map(commits.map((commit, position) => [commit.sha, position]));
  const runsOn = (workflow, sha) => triggers(pushPaths(workflowAt(workflow, sha)), changedFiles(sha));
  const latestWorkflowRun = async (workflow, sha) =>
    (await workflowRunsAt(workflow, sha)).toSorted((a, b) => b.id - a.id)[0];

  async function ciProblem(position) {
    const sha = commits[position]?.sha;
    if (!sha) return `no commit CI passed on within ${commits.length} commits`;
    const checkRuns = await checkRunsAt(sha);
    if (gatePassed(checkRuns)) return null;
    const run = await latestWorkflowRun(CI_WORKFLOW, sha);
    const ran = ['merge gate', ...CI_GATE].some((name) => latestRun(checkRuns, name));
    if (ran || (run && run.conclusion !== 'success')) {
      return `${sha} has not passed its gate (${gateState(checkRuns)}${run ? `, ${CI_WORKFLOW}: ${runState(run)}` : ''})`;
    }
    if (runsOn(CI_WORKFLOW, sha)) return `${CI_WORKFLOW} has not run on ${sha}`;
    return ciProblem(position + 1);
  }

  async function appProblem(position) {
    const sha = commits[position]?.sha;
    if (!sha) return `no ${appWorkflow} run within ${commits.length} commits`;
    if (latestRun(await checkRunsAt(sha), 'merge gate')?.conclusion === 'success') return null;
    const run = await latestWorkflowRun(appWorkflow, sha);
    if (run) return run.conclusion === 'success' ? null : `${appWorkflow} on ${sha} is ${runState(run)}`;
    if (runsOn(appWorkflow, sha)) return `${appWorkflow} has not run on ${sha}`;
    return appProblem(position + 1);
  }

  return {
    heldBy: async (commit) => {
      const position = positions.get(commit.sha);
      return (await ciProblem(position)) ?? (await appProblem(position));
    },
    // The newest commit up to `sha` that CI covers: a stim package built from it or later matches `sha`.
    ciCommit: (sha) => commits.slice(positions.get(sha)).find((commit) => runsOn(CI_WORKFLOW, commit.sha))?.sha ?? sha,
  };
}

async function selectAppCommit({ nextVersion, log, ...sources }) {
  const { heldBy, ciCommit } = appChecks(sources);
  const selected = await selectNextCommit({ commits: sources.commits, heldBy, nextVersion, log });
  return selected.sha ? { sha: selected.sha, ciSha: ciCommit(selected.sha) } : selected;
}

function memo(read) {
  const results = new Map();
  return (...args) => {
    const key = args.join(' ');
    if (!results.has(key)) results.set(key, read(...args));
    return results.get(key);
  };
}

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

async function main() {
  const app = process.argv[2];
  if (!APP_WORKFLOWS[app]) throw new Error(`Unknown app: ${app}`);
  const api = githubApi(process.env.GITHUB_REPOSITORY);
  const head = process.env.HEAD_SHA;
  const commits = git('log', '--first-parent', `--max-count=${HISTORY_LIMIT}`, '--format=%H %cI', head)
    .trim()
    .split('\n')
    .map((line) => line.split(' '))
    .map(([sha, date], position, lines) => ({ sha, date, parents: [lines[position + 1]?.[0]] }));
  console.log(`head of main: ${head}; last preview: ${process.env.NEXT_VERSION || 'none'}`);
  const selected = await selectAppCommit({
    app,
    commits,
    nextVersion: process.env.NEXT_VERSION,
    log: console.log,
    checkRunsAt: memo(checkRunsReader(api)),
    workflowRunsAt: memo(
      async (workflow, sha) =>
        (await api(`actions/workflows/${workflow}/runs?head_sha=${sha}&per_page=100`)).workflow_runs,
    ),
    changedFiles: memo((sha) =>
      git('diff', '--name-only', '--no-renames', '-z', `${sha}^1`, sha).split('\0').filter(Boolean),
    ),
    workflowAt: memo((workflow, sha) => git('show', `${sha}:.github/workflows/${workflow}`)),
  });
  if (!selected.sha) return skip(selected.reason);
  console.log(`${selected.sha} is the newest commit on main that passed its checks`);
  output(`sha=${selected.sha}`);
  output(`ci_sha=${selected.ciSha}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}

export { selectAppCommit };
