import type { DoctorRunRecord, ProjectRecord } from '@stim-cli/core/state';

/**
 * The doctor runs that count for `projectRoot`, per platform: a run counts for the repository, so a linked
 * worktree also takes the main checkout's run. A current run of either wins; otherwise the newer one.
 * @ref LLP 0029#a-doctor-run-counts-for-the-repository -- a main checkout's run covers its linked worktrees
 */
export function repositoryDoctorRuns(
  projects: Record<string, ProjectRecord>,
  projectRoot: string,
  main: string | null,
  current: (run: DoctorRunRecord) => boolean = () => false,
): NonNullable<ProjectRecord['doctorRuns']> {
  const own = projects[projectRoot]?.doctorRuns ?? {};
  const shared = (main && projects[main]?.doctorRuns) || {};
  const runs: NonNullable<ProjectRecord['doctorRuns']> = {};
  for (const platform of ['ios', 'android'] as const) {
    const candidates = [own[platform], shared[platform]].filter((run) => run != null);
    const run =
      candidates.find(current) ?? candidates.toSorted((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0))[0];
    if (run) runs[platform] = run;
  }
  return runs;
}
