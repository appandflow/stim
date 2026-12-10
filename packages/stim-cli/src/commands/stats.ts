import { sccacheDescriptor, sizeCaches } from '../cache/caches.ts';
import { formatBytes } from '../fs-util.ts';
import { getSwiftpmCacheUsage } from '../devices/swiftpm-cache-usage.ts';
import { swiftpmCacheLines } from '../devices/swiftpm-cache-usage-output.ts';
import { getAgentDeviceUsage } from '../devices/agent-device-usage.ts';
import { agentDeviceLines } from '../devices/agent-device-usage-output.ts';
import chalk from 'chalk';
import { defineOp, type Op } from '../cli/define-op.ts';
import { formatLongDuration } from '../command-output.ts';
import { archivedUsage, readArchives } from '@stim-cli/core/state';
import type { OffloadSummary, StatsBucket, StatsPlatform } from '../engine/stats.ts';
import { findProjectRoot } from '../workspace/project.ts';
import { readProjectStats } from '../engine/stats-report.ts';

const PLATFORMS: StatsPlatform[] = ['ios', 'android'];
const PLATFORM_WIDTH = 9;
const RECENT_PLACEMENTS = 5;

const statsOp: Op = defineOp({
  name: 'stats',
  description:
    'Show how many `ios` and `android` runs this project and this machine have recorded, how many hit the build ' +
    'cache, and an estimate of the time that cache saved.',
  options: { json: { flags: '--json', description: 'print the aggregates as JSON' } },
  async run({ options: opts }) {
    const rustCache = sccacheDescriptor();
    const sccache = rustCache ? (await sizeCaches([rustCache]))[0] : undefined;
    const agentDevice = await getAgentDeviceUsage();
    const swiftpmCache = await getSwiftpmCacheUsage();
    const { report, note } = await readProjectStats(findProjectRoot(process.cwd()), process.env);
    report.agentDevice = agentDevice;
    report.swiftpmCache = swiftpmCache;
    if (note) console.error(chalk.dim(note));
    const { machine, project, offload } = report;
    if (opts.json) {
      console.log(
        JSON.stringify(sccache ? { ...report, sccache: { dir: sccache.dir, bytes: sccache.bytes ?? null } } : report),
      );
      return;
    }

    const lines: string[] = [];
    if (project) lines.push(`project ${project.key}`, ...sectionLines(project));
    lines.push('machine', ...sectionLines(machine));
    const usage = archivedUsage(readArchives());
    lines.push('archive', `  archived workspaces: ${usage.count}, ${formatBytes(usage.bytes)}`);
    if (offload.placements.length || Object.keys(offload.machines).length) lines.push(...placementLines(offload));
    const reclaimedWaits = (report.capacityWaits ?? []).filter((event) => event.reclaimed);
    if (reclaimedWaits.length) lines.push('device queue reclaim');
    for (const wait of reclaimedWaits) {
      lines.push(
        chalk.dim(
          `  ${wait.at} ${wait.platform} device slot wait ${formatLongDuration(wait.ms)}, reclaimed ${wait.reclaimed}`,
        ),
      );
    }
    const agentLines = agentDeviceLines(report.agentDevice);
    if (agentLines.length)
      lines.push(
        ...agentLines,
        chalk.dim(
          "  Stim never trims or deletes the shared runner builds, sessions, logs and other state or the hosted driver dir; a workspace's own agent-device dir goes only with its workspace.",
        ),
      );
    lines.push(...swiftpmCacheLines(report.swiftpmCache));
    if (sccache)
      lines.push(
        `sccache: ${sccache.bytes === undefined ? 'size unavailable' : formatBytes(sccache.bytes)} (${sccache.dir})`,
      );
    for (const line of lines) console.log(line);
  },
});

export default statsOp;

function sectionLines(scope: Partial<Record<StatsPlatform, StatsBucket | null>>): string[] {
  const lines = PLATFORMS.filter((platform) => scope[platform]).map((platform) =>
    bucketLine(platform, scope[platform] as StatsBucket),
  );
  return lines.length ? lines : [chalk.dim('  no runs recorded')];
}

function placementLines(offload: OffloadSummary): string[] {
  const { here, offloaded, fellBack } = offload.today;
  const lines = [
    'build placement',
    `  ${'today'.padEnd(PLATFORM_WIDTH)}${here} here, ${offloaded} offloaded, ${fellBack} fell back`,
  ];
  for (const [name, { today, total }] of Object.entries(offload.machines)) {
    const saved =
      total.savedMs === 0
        ? ''
        : `, ${total.savedMs > 0 ? 'saved' : 'lost'} ~${formatLongDuration(Math.abs(total.savedMs))} (estimated)`;
    lines.push(
      `  ${name}: today ${today.offloaded} offloaded, ${today.fallbacks} fell back; ` +
        `total ${total.offloaded} offloaded (${average(total.offloadedMs, total.offloaded)} avg)${saved}, ${total.fallbacks} fell back`,
    );
  }
  for (const placement of offload.placements.slice(0, RECENT_PLACEMENTS)) {
    const where = placement.decision === 'here' ? 'here' : `${placement.decision} ${placement.machine ?? ''}`.trim();
    lines.push(
      chalk.dim(
        `  ${placement.at.slice(0, 16).replace('T', ' ')}Z ${placement.platform} ${where}: ${placement.reason}`,
      ),
    );
  }
  return lines;
}

function bucketLine(platform: string, bucket: StatsBucket): string {
  const finished = bucket.runs - bucket.failed;
  const cells = [
    `${bucket.runs} runs${bucket.failed > 0 ? ` (${bucket.failed} failed)` : ''}`,
    `${bucket.hits} hits (${finished > 0 ? `${Math.round((bucket.hits / finished) * 100)}%` : '-'})`,
    `cold run ${average(bucket.coldRunMs - (bucket.coldCleanupMs ?? 0), bucket.coldRuns)} avg`,
    `hit run ${average(bucket.hitRunMs - (bucket.hitCleanupMs ?? 0), bucket.hitRuns)} avg`,
    ...(bucket.offloadedRuns
      ? [
          `offloaded run ${average((bucket.offloadedRunMs ?? 0) - (bucket.offloadedCleanupMs ?? 0), bucket.offloadedRuns)} avg (${bucket.offloadedRuns}, last on ${bucket.lastOffloadHost ?? '?'})`,
        ]
      : []),
    ...(Math.round(bucket.timeSavedMs / 1000) > 0
      ? [`saved ~${formatLongDuration(bucket.timeSavedMs)} (estimated)`]
      : []),
    `since ${bucket.firstRunAt.slice(0, 10)}`,
  ];
  return `  ${platform.padEnd(PLATFORM_WIDTH)}${cells.join('   ')}`;
}

function average(totalMs: number, runs: number): string {
  return runs > 0 ? formatLongDuration(Math.round(totalMs / runs)) : '-';
}
