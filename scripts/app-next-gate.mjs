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
  WALK_LIMIT,
} from './next-publish-commit.mjs';

const APP_WORKFLOWS = { desktop: 'desktop.yml', mobile: 'mobile.yml' };
const CI_WORKFLOW = 'ci.yml';
const UNIT_CHECKS = ['test (node 22)', 'test (node 24)'];

// YAML allows blank lines and comments inside the list. Any other line this cannot read refuses the whole list.
function pushPaths(workflow) {
  const lines = workflow.split(/\r?\n/).filter((line) => !/^\s*(#.*)?$/.test(line));
  const push = lines.indexOf('  push:');
  const after = push < 0 ? [] : lines.slice(push + 1);
  const block = after.slice(
    0,
    [...after, ''].findIndex((line) => !line.startsWith('    ')),
  );
  const key = block.indexOf('    paths:');
  const rest = key < 0 ? [] : block.slice(key + 1);
  const paths = rest
    .slice(
      0,
      [...rest, '    end'].findIndex((line) => /^ {4}[^ -]/.test(line)),
    )
    .map((line) => {
      const path = line.match(/^ +- '([^']+)'( +#.*)?$/)?.[1];
      if (!path) throw new Error(`unreadable push path: ${line}`);
      return path;
    });
  if (!paths.length) throw new Error('the workflow has no readable push paths list');
  return paths;
}

// GitHub's filter syntax: `*` stops at a slash, `**` does not, and the last pattern that matches a file wins.
function globRegExp(glob) {
  if (/[?+[\]{}]/.test(glob)) throw new Error(`unsupported push path: ${glob}`);
  const source = glob
    .split(/(\*\*\/|\*\*|\*)/)
    .map((part) => ({ '**/': '(?:.*/)?', '**': '.*', '*': '[^/]*' })[part] ?? part.replace(/[.^$|()\\]/g, '\\$&'))
    .join('');
  return new RegExp(`^${source}$`, 's');
}

function triggers(paths, files) {
  const rules = paths.map((path) => ({
    include: !path.startsWith('!'),
    pattern: globRegExp(path.replace(/^!/, '')),
  }));
  return files.some((file) => rules.findLast((rule) => rule.pattern.test(file))?.include);
}

/**
 * The head of main, `commits[0]`, is eligible when its gate passed. Otherwise ci.yml's push paths must skip it
 * and every commit below it down to one whose gate passed, and the newest of those skipped commits that the app
 * workflow's push paths cover must have a successful run of it. `gated` is the commit whose gate passed.
 */
async function appHeadGate({ commits, app, checkRunsAt, workflowRunsAt, changedFiles, workflowAt }) {
  const appWorkflow = APP_WORKFLOWS[app];
  const runsOn = (workflow, sha) => triggers(pushPaths(workflowAt(workflow, sha)), changedFiles(sha));
  const latestWorkflowRun = async (workflow, sha) =>
    (await workflowRunsAt(workflow, sha)).toSorted((a, b) => b.id - a.id)[0];
  let appIndex = -1;
  for (const [index, sha] of commits.entries()) {
    const checkRuns = await checkRunsAt(sha);
    if (gatePassed(checkRuns)) {
      if (appIndex >= 0) {
        const appCommit = commits[appIndex];
        let newest;
        for (const newer of commits.slice(0, appIndex + 1)) {
          const run = await latestWorkflowRun(appWorkflow, newer);
          if (run) {
            newest = { run, commit: newer };
            break;
          }
        }
        if (!newest) return { reason: `${appWorkflow} has not run on ${appCommit}` };
        if (newest.run.conclusion !== 'success') {
          return { reason: `${appWorkflow} on ${newest.commit} is ${newest.run.conclusion ?? newest.run.status}` };
        }
      }
      return { sha: commits[0], gated: sha };
    }
    const ci = await latestWorkflowRun(CI_WORKFLOW, sha);
    const ciSkipped = !runsOn(CI_WORKFLOW, sha);
    const gateChecks = ciSkipped ? ['merge gate', ...UNIT_CHECKS] : ['merge gate', ...CI_GATE];
    const ran = gateChecks.some((name) => latestRun(checkRuns, name));
    if (ran || (ci && ci.conclusion !== 'success')) {
      const run = ci ? `, ${CI_WORKFLOW}: ${ci.conclusion ?? ci.status}` : '';
      return { reason: `${sha} has not passed its gate (${gateState(checkRuns)}${run})` };
    }
    if (!ciSkipped) return { reason: `${CI_WORKFLOW} has not run on ${sha}` };
    if (appIndex < 0 && runsOn(appWorkflow, sha)) appIndex = index;
  }
  return { reason: `none of the newest ${commits.length} commits on main passed its gate` };
}

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

async function main() {
  const app = process.argv[2];
  if (!APP_WORKFLOWS[app]) throw new Error(`Unknown app: ${app}`);
  const api = githubApi(process.env.GITHUB_REPOSITORY);
  const head = process.env.HEAD_SHA;
  const result = await appHeadGate({
    app,
    commits: git('rev-list', '--first-parent', `--max-count=${WALK_LIMIT}`, head).trim().split('\n'),
    checkRunsAt: checkRunsReader(api),
    workflowRunsAt: async (workflow, sha) =>
      (await api(`actions/workflows/${workflow}/runs?head_sha=${sha}&per_page=100`)).workflow_runs,
    changedFiles: (sha) =>
      git('diff', '--name-only', '--no-renames', '-z', `${sha}^1`, sha).split('\0').filter(Boolean),
    workflowAt: (workflow, sha) => git('show', `${sha}:.github/workflows/${workflow}`),
  });
  if (!result.sha) {
    console.log(`::notice::${result.reason}; not publishing ${head}`);
    output('skip=true');
    return;
  }
  console.log(`${result.sha} is eligible; the gate passed on ${result.gated}`);
  output(`sha=${result.sha}`);
  output(`gated=${result.gated}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}

export { appHeadGate };
