import type { StimContext } from '@stim-cli/core';
import { runOperationFile } from '../engine/operation-exec.ts';
import { childEnvironment } from './git-read.ts';
import { getExecutor, type ExecOptions } from '../exec.ts';
import { gitAsync, gitQuietAsync } from './git.ts';
import { WorkspaceProcessCleanupError } from '../engine/workspace-process-lock.ts';

const GH_TIMEOUT_MS = 20_000;
const GH_ENV = { GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1' };
const GH_SCALAR_FIELDS = 'number,state,url,headRefOid,mergedAt,closedAt,isCrossRepository,isDraft';
const GH_GRAPHQL_REPO_SELECTION = 'headRepository { name } headRepositoryOwner { login }';
const GH_DETAIL_FIELDS =
  'title reviewDecision commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 0) {' +
  ' checkRunCountsByState { state count } statusContextCountsByState { state count } } } } } }';
const SIGNED_OUT_EXIT = 4;
const RATE_LIMITED = /rate limit/i;

export interface GhPullRequest {
  number: number;
  state: string;
  url: string;
  headRefOid: string;
  mergedAt: string | null;
  closedAt: string | null;
  isCrossRepository?: boolean;
  isDraft?: boolean;
  headRepository?: { name?: string | null } | null;
  headRepositoryOwner?: { login?: string | null } | null;
  baseRepository?: { nameWithOwner?: string | null } | null;
  title?: string;
  reviewDecision?: string | null;
  commits?: { nodes?: { commit?: { statusCheckRollup?: GhCheckRollup | null } }[] };
}

interface GhStateCount {
  state: string;
  count: number;
}

export interface GhCheckRollup {
  contexts?: { checkRunCountsByState?: GhStateCount[]; statusContextCountsByState?: GhStateCount[] };
}

export interface CheckCounts {
  passing: number;
  failing: number;
  pending: number;
}

/**
 * The pull request whose head branch is the worktree's branch, or else the merged one GitHub associates with its HEAD,
 * and whose commits include the worktree's HEAD.
 * `containsHead` is false when the pull request's head is an ancestor of HEAD: HEAD has commits the pull request
 * never had. `endedAt` is when it was merged or closed, in epoch milliseconds, and null while it is open.
 */
export interface PullRequestFact {
  number: number;
  state: 'open' | 'merged' | 'closed';
  draft: boolean;
  url: string;
  head: string;
  containsHead: boolean;
  endedAt: number | null;
  /** Present when the lookup asked for detail. */
  title?: string;
  reviewDecision?: 'approved' | 'changes-requested' | 'review-required' | null;
  checks?: CheckCounts | null;
}

const PASSING = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED', 'COMPLETED']);
const FAILING = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'STALE']);
const PENDING = new Set(['QUEUED', 'IN_PROGRESS', 'WAITING', 'PENDING', 'REQUESTED', 'EXPECTED']);

/** Sums a head commit's check runs and commit statuses by outcome; null when the commit has no checks. */
export function checkCounts(rollup: GhCheckRollup | null | undefined): CheckCounts | null {
  if (!rollup) return null;
  const counts: CheckCounts = { passing: 0, failing: 0, pending: 0 };
  const contexts = rollup.contexts;
  for (const { state, count } of [
    ...(contexts?.checkRunCountsByState ?? []),
    ...(contexts?.statusContextCountsByState ?? []),
  ]) {
    if (!Number.isInteger(count) || count <= 0) continue;
    if (PASSING.has(state)) counts.passing += count;
    else if (FAILING.has(state)) counts.failing += count;
    else if (PENDING.has(state)) counts.pending += count;
  }
  return counts;
}

function reviewDecisionOf(value: string | null | undefined): PullRequestFact['reviewDecision'] {
  if (value === 'APPROVED') return 'approved';
  if (value === 'CHANGES_REQUESTED') return 'changes-requested';
  if (value === 'REVIEW_REQUIRED') return 'review-required';
  return null;
}

function detailOf(pull: GhPullRequest): Pick<PullRequestFact, 'title' | 'reviewDecision' | 'checks'> {
  if (typeof pull.title !== 'string') return {};
  return {
    title: pull.title,
    reviewDecision: reviewDecisionOf(pull.reviewDecision),
    checks: checkCounts(pull.commits?.nodes?.[0]?.commit?.statusCheckRollup),
  };
}

type GhAlias = { nodes?: unknown; associatedPullRequests?: { nodes?: unknown } | null } | string | null;

export type PullRequestLookup = { pullRequest: PullRequestFact | null } | { unavailable: string };

function stateOf(state: string): PullRequestFact['state'] | null {
  if (state === 'OPEN') return 'open';
  if (state === 'MERGED') return 'merged';
  if (state === 'CLOSED') return 'closed';
  return null;
}

function epoch(text: string | null): number | null {
  const at = text ? Date.parse(text) : NaN;
  return Number.isFinite(at) ? at : null;
}

function headRepoOf(pull: GhPullRequest): string | null {
  const owner = pull.headRepositoryOwner?.login;
  const name = pull.headRepository?.name;
  return owner && name ? `${owner.toLowerCase()}/${name.toLowerCase()}` : null;
}

function knownPullRequests(pulls: readonly GhPullRequest[], ownRepos: ReadonlySet<string>) {
  return pulls.flatMap((pull) => {
    if (!pull || typeof pull !== 'object') return [];
    const state = stateOf(pull.state);
    if (!state || !pull.headRefOid) return [];
    if (pull.isCrossRepository) {
      const repo = headRepoOf(pull);
      if (!repo || !ownRepos.has(repo)) return [];
    }
    return [{ pull, state }];
  });
}

/**
 * Picks the pull request that describes `head` among those `gh pr list --head <branch>` returned. One whose head is
 * `head` wins, then one whose head contains `head`, then one whose head `head` contains. An open one wins a tier,
 * then the newest. A pull request unrelated to `head` is from an earlier use of the branch name and is ignored. A
 * cross-repository pull request is kept only when its head repository is one of `ownRepos` (this checkout's own git
 * remotes, lowercased "owner/name"); otherwise it only shares the branch name with a stranger's fork and is ignored.
 * `isAncestor(a, b)` answers whether commit `a` is an ancestor of commit `b`, and false when git cannot tell.
 */
export function selectPullRequest(
  pulls: readonly GhPullRequest[],
  head: string,
  isAncestor: (ancestor: string, descendant: string) => boolean,
  ownRepos: ReadonlySet<string> = new Set(),
): PullRequestFact | null {
  const known = knownPullRequests(pulls, ownRepos);
  const tiers = [
    known.filter(({ pull }) => pull.headRefOid === head),
    known.filter(({ pull }) => pull.headRefOid !== head && isAncestor(head, pull.headRefOid)),
    known.filter(({ pull }) => pull.headRefOid !== head && isAncestor(pull.headRefOid, head)),
  ];
  const tier = tiers.findIndex((entries) => entries.length > 0);
  if (tier < 0) return null;
  const best = tiers[tier]!.toSorted(
    (a, b) => Number(b.state === 'open') - Number(a.state === 'open') || b.pull.number - a.pull.number,
  )[0]!;
  const { pull, state } = best;
  return {
    number: pull.number,
    state,
    draft: pull.isDraft === true,
    url: pull.url,
    head: pull.headRefOid,
    containsHead: tier < 2,
    endedAt: state === 'merged' ? epoch(pull.mergedAt) : state === 'closed' ? epoch(pull.closedAt) : null,
    ...detailOf(pull),
  };
}

function firstLine(error: unknown): string {
  const { stderr, message } = error as { stderr?: unknown; message?: string };
  const text = String(stderr ?? '').trim() || String(message ?? error);
  return text.split('\n')[0] ?? text;
}

function ghFailure(error: unknown, command: string): { unavailable: string; sticky: boolean } {
  if ((error as { status?: number }).status === SIGNED_OUT_EXIT) {
    return { unavailable: 'gh is not signed in; run `gh auth login`', sticky: true };
  }
  if ((error as NodeJS.ErrnoException).code === 'ETIMEDOUT') {
    return { unavailable: `${command} did not answer within ${GH_TIMEOUT_MS / 1000}s`, sticky: true };
  }
  if (RATE_LIMITED.test(firstLine(error))) {
    return { unavailable: `${command} was rate limited by GitHub: ${firstLine(error)}`, sticky: true };
  }
  return { unavailable: `${command} failed: ${firstLine(error)}`, sticky: false };
}

/** Why `gh` cannot be asked at all, or null when it is installed. */
export function ghMissing(): string | null {
  return getExecutor().findExecutable('gh') ? null : 'gh is not installed';
}

const REMOTE_URL_RE =
  /^(?:https?:\/\/(?:[^/@]+@)?[^/]+\/|ssh:\/\/(?:[^/@]+@)?[^/]+\/|(?:[^/@:]+@)?[^/:]+:)([^/]+)\/([^/]+?)(?:\.git)?\/?$/i;

/**
 * "owner/name", lowercased, parsed out of a git remote URL, or null when it doesn't match: https, `ssh://`, or
 * scp-like (`[user@]host:owner/name`, which also covers an `~/.ssh/config` host alias in place of `user@host`).
 */
export function parseRemoteRepo(url: string): string | null {
  const match = REMOTE_URL_RE.exec(url.trim());
  const [, owner, name] = match ?? [];
  return owner && name ? `${owner.toLowerCase()}/${name.toLowerCase()}` : null;
}

// `git remote -v`, not `git config --get-regexp`, so a pushurl and an `insteadOf` rewrite both count.
function remoteRepos(out: string | null): ReadonlySet<string> {
  const repos = new Set<string>();
  for (const line of out ? out.split('\n') : []) {
    const url = /^\S+\s+(\S+)\s+\((?:fetch|push)\)$/.exec(line)?.[1];
    const repo = url ? parseRemoteRepo(url) : null;
    if (repo) repos.add(repo);
  }
  return repos;
}

function gitExecution(operation?: StimContext): Partial<ExecOptions> {
  return {
    ...(operation ? childEnvironment(operation.env) : {}),
    signal: operation?.signal,
    declareFor: operation,
    cwd: operation?.cwd,
    killSignal: 'SIGKILL',
  };
}

/** Whether commit `a` is an ancestor of `b`; null when git cannot tell, as when a commit or ref is not in the repository. */
async function isAncestorAsync(cwd: string, a: string, b: string, operation?: StimContext): Promise<boolean | null> {
  try {
    await gitAsync(cwd, ['merge-base', '--is-ancestor', a, b], gitExecution(operation));
    return true;
  } catch (error) {
    if (error instanceof WorkspaceProcessCleanupError || (error instanceof Error && 'reportCleanup' in error))
      throw error;
    (operation?.signal ?? getExecutor().reportSignal?.())?.throwIfAborted();
    return error instanceof Error && 'status' in error && error.status === 1 ? false : null;
  }
}

async function selectPullRequestAsync(
  cwd: string,
  pulls: readonly GhPullRequest[],
  head: string,
  ownRepos: ReadonlySet<string>,
  operation?: StimContext,
): Promise<PullRequestFact | null> {
  const ancestors = new Map<string, boolean>();
  for (const { pull } of knownPullRequests(pulls, ownRepos)) {
    if (pull.headRefOid === head) continue;
    for (const [a, b] of [
      [head, pull.headRefOid],
      [pull.headRefOid, head],
    ] as const) {
      const key = `${a}:${b}`;
      if (!ancestors.has(key)) ancestors.set(key, (await isAncestorAsync(cwd, a, b, operation)) === true);
    }
  }
  operation?.signal.throwIfAborted();
  return selectPullRequest(pulls, head, (a, b) => ancestors.get(`${a}:${b}`) ?? false, ownRepos);
}

/** Whether every pull request found by branch name ended and is known to be unrelated to `head`. */
async function allUnrelatedAsync(
  cwd: string,
  pulls: readonly GhPullRequest[],
  head: string,
  operation?: StimContext,
): Promise<boolean> {
  for (const pull of pulls) {
    if (pull?.state !== 'MERGED' && pull?.state !== 'CLOSED') return false;
    if ((await isAncestorAsync(cwd, head, pull.headRefOid, operation)) !== false) return false;
    if ((await isAncestorAsync(cwd, pull.headRefOid, head, operation)) !== false) return false;
  }
  return true;
}

/**
 * A worktree whose pull request {@link pullRequestLookups} looks up: its path, branch and full HEAD commit. A null
 * branch is a detached HEAD, looked up by commit only.
 */
export interface PullRequestQuery {
  cwd: string;
  branch: string | null;
  head: string;
}

function branchesQuery(queries: readonly PullRequestQuery[], detail: boolean): string {
  const variables = queries
    .map(({ branch }, i) => `, $c${i}: GitObjectID!${branch === null ? '' : `, $b${i}: String!`}`)
    .join('');
  const fragment =
    `fragment P on PullRequest { ${GH_SCALAR_FIELDS.replaceAll(',', ' ')} ${GH_GRAPHQL_REPO_SELECTION}` +
    ` baseRepository { nameWithOwner }${detail ? ` ${GH_DETAIL_FIELDS}` : ''} }`;
  const fields = queries
    .map(
      ({ branch }, i) =>
        ` c${i}: object(oid: $c${i}) { ... on Commit { associatedPullRequests(first: ${branch === null ? 20 : 5}) {` +
        ` nodes { ...P } } } }` +
        (branch === null
          ? ''
          : ` b${i}: pullRequests(headRefName: $b${i}, states: [OPEN, CLOSED, MERGED], first: 20,` +
            ` orderBy: {field: CREATED_AT, direction: DESC}) { nodes { ...P } }`),
    )
    .join('');
  return `query($owner: String!, $repo: String!${variables}) { repository(owner: $owner, name: $repo) { nameWithOwner${fields} } } ${fragment}`;
}

/**
 * The merged pull request of this repository whose head is `head` or contains it, among those GitHub associates with
 * the commit `head`. The association also lists pull requests that only include the commit, ones of other
 * repositories in the fork network, and open or closed ones; none of those count. Neither does any unless git says the
 * default branch does not contain `head`: a merge that keeps the commits leaves new work started from the default
 * branch on one.
 */
async function selectCommitPullRequestAsync(
  cwd: string,
  pulls: readonly GhPullRequest[],
  head: string,
  repository: string,
  ownRepos: ReadonlySet<string>,
  operation?: StimContext,
): Promise<PullRequestFact | null> {
  // @ref LLP 0002#a-detached-head-is-finished-only-by-a-merged-pull-request -- merged, same repository, head is or contains HEAD
  const merged = pulls.filter(
    (pull) =>
      pull?.state === 'MERGED' && pull.baseRepository?.nameWithOwner?.toLowerCase() === repository.toLowerCase(),
  );
  if (!merged.length) return null;
  if ((await isAncestorAsync(cwd, head, 'refs/remotes/origin/HEAD', operation)) !== false) return null;
  const fact = await selectPullRequestAsync(cwd, merged, head, ownRepos, operation);
  return fact?.containsHead ? fact : null;
}

/**
 * Looks up the pull requests of every branch of one repository in one fixed `gh api graphql` call run from `repo`,
 * which asks for the same 20 newest pull requests of each head branch that `gh pr list --head` returns, and for the
 * pull requests GitHub associates with each HEAD commit, which answer for a detached HEAD and for a branch whose name
 * finds only ended ones unrelated to HEAD, or none. `gh` fills `{owner}` and `{repo}` from the remotes
 * of `repo`; branch names and commits travel as variables. Once `gh` is missing, signed
 * out, rate limited or times out, every later call through the same function answers `unavailable` without running it again.
 * With `detail`, it also asks for each pull request's title, review decision and head commit check counts.
 */
export function pullRequestLookups({ detail = false, operation }: { detail?: boolean; operation?: StimContext } = {}): (
  repo: string,
  queries: readonly PullRequestQuery[],
) => Promise<PullRequestLookup[]> {
  let unavailable: string | null | undefined;
  return async (repo, queries) => {
    operation?.signal.throwIfAborted();
    const exec = getExecutor();
    if (unavailable === undefined) unavailable = ghMissing();
    const all = (lookup: PullRequestLookup) => queries.map(() => lookup);
    if (unavailable) return all({ unavailable });
    if (!queries.length) return [];
    const args = ['api', 'graphql', '-F', 'owner={owner}', '-F', 'repo={repo}'];
    queries.forEach(({ branch, head }, i) => {
      args.push('-f', `c${i}=${head}`);
      if (branch !== null) args.push('-f', `b${i}=${branch}`);
    });
    args.push('-f', `query=${branchesQuery(queries, detail)}`);
    let out: string;
    try {
      out = await runOperationFile(operation, exec, 'gh', args, { cwd: repo, timeoutMs: GH_TIMEOUT_MS, env: GH_ENV });
    } catch (error) {
      if (error instanceof WorkspaceProcessCleanupError || (error instanceof Error && 'reportCleanup' in error))
        throw error;
      operation?.signal.throwIfAborted();
      const failure = ghFailure(error, 'gh api graphql');
      if (failure.sticky) unavailable = failure.unavailable;
      return all({ unavailable: failure.unavailable });
    }
    let found: Record<string, GhAlias | undefined> | undefined;
    try {
      found = (JSON.parse(out) as { data?: { repository?: Record<string, GhAlias> } }).data?.repository;
    } catch {
      return all({ unavailable: 'gh api graphql printed no JSON' });
    }
    if (!found) return all({ unavailable: 'gh api graphql printed no repository' });
    const ownRepos = remoteRepos(await gitQuietAsync(repo, ['remote', '-v'], gitExecution(operation)));
    const results: PullRequestLookup[] = [];
    const repository = typeof found.nameWithOwner === 'string' ? found.nameWithOwner : null;
    const aliases = found;
    const alias = (key: string) => {
      const answer = aliases[key];
      return typeof answer === 'object' ? answer : null;
    };
    for (const [i, { cwd, branch, head }] of queries.entries()) {
      operation?.signal.throwIfAborted();
      const named = branch === null ? null : alias(`b${i}`)?.nodes;
      const byCommit = alias(`c${i}`)?.associatedPullRequests?.nodes;
      let pullRequest = Array.isArray(named)
        ? await selectPullRequestAsync(cwd, named, head, ownRepos, operation)
        : null;
      if (
        !pullRequest &&
        repository &&
        Array.isArray(byCommit) &&
        byCommit.length &&
        (branch === null || (Array.isArray(named) && (await allUnrelatedAsync(cwd, named, head, operation))))
      )
        pullRequest = await selectCommitPullRequestAsync(cwd, byCommit, head, repository, ownRepos, operation);
      results.push({ pullRequest });
    }
    return results;
  };
}

/** The merged or closed pull request whose commits include HEAD, which makes the worktree removable. */
export function endedPullRequest(lookup: PullRequestLookup | null | undefined): PullRequestFact | null {
  const pr = lookup && 'pullRequest' in lookup ? lookup.pullRequest : null;
  return pr && pr.state !== 'open' && pr.containsHead ? pr : null;
}

/** "PR #123 merged", for reports. */
export function describePullRequest(pr: Pick<PullRequestFact, 'number' | 'state'>): string {
  return `PR #${pr.number} ${pr.state}`;
}
