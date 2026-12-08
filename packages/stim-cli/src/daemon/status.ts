import {
  daemonClaimRoot,
  daemonNdjsonFile,
  anyCrashLoop,
  CRASHES,
  daemonSnapshotFile,
  parseUnverifiedCleanups,
  parseUnverifiedConsoles,
  readDaemonSnapshot,
  readStimdBoots,
  type DaemonStatus,
  UNKNOWN_DEATHS,
  UPGRADE_GUIDE_URL,
} from '@stim-cli/core/state';
import { formatBytes } from '../fs-util.ts';
import { claimRemoveCommand, readClaimSet } from '@stim-cli/core/ownership-claim';
import { formatLongDuration } from '../command-output.ts';
import type { Finding } from '../diagnostics/doctor.ts';
import { sandboxedStimdRemedy } from '../diagnostics/sandbox.ts';
import { resolveSupervisorTarget } from '../stimd/metro/ownership.ts';
import { loadConfig } from '../workspace/config.ts';
import { readWorkspaceState } from '../workspace/workspace-state.ts';
import { listTestWaiting, listWaiting } from '../engine/wait-queue.ts';
import { crashHoldRemedy } from '../stimd/crash-hold.ts';
import { ownStoreEngine } from './engine-switch.ts';
import { isStimDaemonClaim, legacyDaemonStop } from './legacy-daemon.ts';
import { daemonMode, leftoverDaemonCap, parseDaemonMode, stricterDaemonMode } from './mode.ts';
import { diskPacerVolumes } from './pacer.ts';

const DAY_MS = 86_400_000;

/**
 * The daemon's mode, whether it runs, and its last tick. A running daemon reports the mode it runs in, from its last
 * tick or else the mode its claim recorded at start.
 */
export function daemonStatus(env: NodeJS.ProcessEnv = process.env): DaemonStatus {
  const leftover = leftoverDaemonCap(env);
  const setting = leftover ? stricterDaemonMode(daemonMode(env), leftover) : daemonMode(env);
  let holder: ReturnType<typeof readClaimSet>['live'][number] | undefined;
  // compat C32 until 2.1.0
  let older: ReturnType<typeof readClaimSet>['live'][number] | undefined;
  // compat end
  let unresolved: { path: string; reason: string } | undefined;
  try {
    const survey = readClaimSet(daemonClaimRoot());
    // compat C32 until 2.1.0
    older = survey.live.some((entry) => entry.mode === 'shared')
      ? undefined
      : survey.live.find((entry) => entry.mode === 'exclusive');
    // compat end
    holder = older ? undefined : survey.live[0];
    unresolved = survey.unresolved[0];
  } catch (error) {
    unresolved = { path: daemonClaimRoot(), reason: error instanceof Error ? error.message : String(error) };
  }
  const read = older ? null : readDaemonSnapshot();
  const snapshot = holder && read?.pid !== holder.owner.pid ? null : read;
  const waiting = listWaiting();
  const testWaiting = listTestWaiting();
  const runningMode = holder ? (parseDaemonMode(snapshot?.mode) ?? parseDaemonMode(holder.details.mode)) : null;
  const mode = runningMode ?? setting;
  const unverified = parseUnverifiedCleanups(holder?.details.unverified);
  const unverifiedConsoles = parseUnverifiedConsoles(holder?.details.unverifiedConsoles);
  const now = Date.now();
  const boots = readStimdBoots();
  const loop = anyCrashLoop(boots, now);
  const abnormalExits = boots
    .filter((boot) => boot.abnormal && now - (boot.exitedAt ?? boot.at) < DAY_MS)
    .map((boot) => {
      const exit = {
        at: new Date(boot.exitedAt ?? boot.at).toISOString(),
        build: boot.build,
        pid: boot.pid,
        reason: boot.reason ?? 'unknown',
        cause: boot.cause ?? 'engine',
      };
      return boot.home ? Object.assign(exit, { home: boot.home }) : exit;
    });
  return {
    mode,
    ...(mode === setting ? {} : { setting }),
    running: holder ? { pid: holder.owner.pid, since: holder.startedAt } : null,
    ...(holder?.details.sandbox === 'codex' ? { sandbox: 'codex' as const } : {}),
    // compat C32 until 2.1.0
    ...(older
      ? { older: { pid: older.owner.pid, stop: legacyDaemonStop(older.owner.pid), verified: isStimDaemonClaim(older) } }
      : {}),
    // compat end
    lastTickAt: snapshot?.tickAt ?? null,
    intervalMs: snapshot?.intervalMs ?? null,
    ...(holder && snapshot?.gcMarks ? { gcMarks: snapshot.gcMarks } : {}),
    ...(holder && snapshot?.diskPacer ? { diskPacer: diskPacerVolumes(snapshot.diskPacer) } : {}),
    ...(snapshot?.pressure ? { pressure: snapshot.pressure } : {}),
    ...(waiting.length ? { waiting } : {}),
    ...(testWaiting.length ? { testWaiting } : {}),
    ...(read?.recent?.length ? { recent: read.recent } : {}),
    ...(unverified.length ? { unverified } : {}),
    ...(unverifiedConsoles.length ? { unverifiedConsoles } : {}),
    ...(loop
      ? {
          crashHold: {
            build: loop.build,
            count: loop.count,
            until: new Date(loop.until).toISOString(),
            remedy: crashHoldRemedy(loop, ownStoreEngine() !== null),
          },
        }
      : {}),
    ...(abnormalExits.length ? { abnormalExits } : {}),
    ...(unresolved
      ? {
          claim: {
            unresolved: `${unresolved.path}: ${unresolved.reason}`,
            removeCommand: claimRemoveCommand(unresolved.path),
          },
        }
      : {}),
  };
}

/** The line that names a stimd running inside Codex's sandbox, when one does. */
export function sandboxLines(status: DaemonStatus): string[] {
  return status.sandbox && status.running ? [sandboxedStimdRemedy(status.running.pid)] : [];
}

/** One line per unresolved cleanup or console recovery the daemon reports. */
export function unverifiedLines(status: DaemonStatus, now: number = Date.now()): string[] {
  const age = (since: string) => formatLongDuration(Math.max(0, now - Date.parse(since)));
  return [
    ...(status.unverified ?? []).map(
      (entry) =>
        `Daemon waits ${age(entry.since)} for child ${entry.child}, whose cleanup was not verified: ${entry.message} ${entry.remedy}`,
    ),
    ...(status.unverifiedConsoles ?? []).map(
      (entry) => `Daemon has waited ${age(entry.since)} for a device console: ${entry.message} ${entry.remedy}`,
    ),
  ];
}

/** The hold, and the last abnormal exits with when and why, which `stim status` prints under the daemon line. */
export function crashLines(status: DaemonStatus): string[] {
  const hold = status.crashHold
    ? [`stimd is held after ${status.crashHold.count} abnormal exits in 10 minutes: ${status.crashHold.remedy}`]
    : [];
  return [
    ...hold,
    ...(status.abnormalExits ?? [])
      .slice(-3)
      .map((exit) => `stimd exited abnormally at ${exit.at} (build ${exit.build}): ${exit.reason.split('\n')[0]}`),
  ];
}

function clock(iso: string): string {
  return new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
}

export function daemonLine(
  status: DaemonStatus,
  now: number = Date.now(),
  env: NodeJS.ProcessEnv = process.env,
): string {
  const claim = status.claim ? `; unresolved claim ${status.claim.unresolved}; ${status.claim.removeCommand}` : '';
  // compat C32 until 2.1.0
  if (status.older)
    return `Daemon: pid ${status.older.pid} from an older stim holds the daemon claim; it is not this stim's daemon; ${status.older.verified ? `the next command that starts stimd stops it, or run ${status.older.stop}` : `stimd does not stop it, so run ${status.older.stop}`}${claim}`;
  // compat end
  if (status.mode === 'off' && !status.running) return `Daemon: off (daemon.mode); no automatic pass runs${claim}`;
  const tickAt = Date.parse(status.lastTickAt ?? '');
  const tick = Number.isFinite(tickAt)
    ? `last tick ${formatLongDuration(Math.max(0, now - tickAt))} ago`
    : 'no tick yet';
  const resolves = status.setting ? `; daemon.mode resolves to ${status.setting} here` : '';
  const leftover =
    status.mode === 'report' && leftoverDaemonCap(env) ? '; a leftover maintenance.mode holds it at report' : '';
  const label = `Daemon (${status.mode === 'report' ? 'report only' : status.mode}${leftover}${resolves})`;
  const pressure = status.pressure
    ? `; pressure ${status.pressure.level}${status.pressure.reasons.length ? ` (${status.pressure.reasons.join('; ')})` : ''}`
    : '';
  if (!status.running)
    return `${label}: not running, ${tick}${pressure}; start, ios, android, web, macos and revive start it${claim}`;
  const { pid, since } = status.running;
  const state = status.unanswered
    ? `holds the claim since ${clock(since)} (pid ${pid}), ${unansweredText(status.unanswered)}`
    : `running since ${clock(since)} (pid ${pid})`;
  return `${label}: ${state}, ${tick}${pressure}${claim}`;
}

/** The sentence the daemon line and the doctor finding give for a stimd that holds the claim and did not answer. */
export function unansweredText({ waitedMs, socketMissing }: NonNullable<DaemonStatus['unanswered']>): string {
  return `did not answer within ${waitedMs / 1000} s${socketMissing ? ' (its socket file is missing)' : ''}`;
}

/** The last action a daemon of this home took, or null before its first. */
export function lastActionLine(status: DaemonStatus, now: number = Date.now()): string | null {
  const recent = status.recent ?? [];
  const action = recent.at(-1);
  if (!action) return null;
  const at = Date.parse(action.at);
  const when = Number.isFinite(at) ? `${formatLongDuration(Math.max(0, now - at))} ago` : 'at an unknown time';
  const verb = action.outcome === 'would' ? 'would ' : action.outcome === 'failed' ? 'failed to ' : '';
  return `Last daemon action ${when}: ${verb}${action.kind.replaceAll('-', ' ')} ${action.target}${action.bytes ? ` (${formatBytes(action.bytes)})` : ''}${recent.length > 1 ? `; ${recent.length} recent in ${daemonSnapshotFile()}` : ''}`;
}

/** One line per run waiting for a build slot, a device boot or a test slot, in arrival order per resource. */
export function waitingLines(status: DaemonStatus, now: number = Date.now()): string[] {
  const age = (since: string) => formatLongDuration(Math.max(0, now - Date.parse(since)));
  return [
    ...(status.waiting ?? []).map(
      (waiter) =>
        `Waiting for ${waiter.resource === 'build' ? 'a build slot' : 'a device boot'}: #${waiter.position} ${waiter.label}${waiter.platform ? ` (${waiter.platform})` : ''}, ${age(waiter.since)}`,
    ),
    ...(status.testWaiting ?? []).map(
      (waiter) => `Waiting for a test slot: #${waiter.position} ${waiter.label}, ${age(waiter.since)}`,
    ),
  ];
}

/** The workspaces whose dev server runs, so a daemon should be deciding their idle stop. */
function servingWorkspaces(): string[] {
  return Object.entries(loadConfig()?.projects ?? {}).flatMap(([path, project]) =>
    resolveSupervisorTarget({
      state: readWorkspaceState(path)?.supervisor,
      record: project.supervisor,
      reservedPort: project.metroPort,
    }).status === 'ours'
      ? [path]
      : [],
  );
}

/** Whether a running daemon's last tick, or its start when it has not ticked yet, is older than three tick intervals. */
export function ticksLate(status: DaemonStatus, now: number = Date.now()): boolean {
  if (!status.running) return false;
  const tickAt = Date.parse(status.lastTickAt ?? '');
  const since = Math.max(Number.isFinite(tickAt) ? tickAt : 0, Date.parse(status.running.since) || 0);
  return now - since > 3 * (status.intervalMs ?? 60_000);
}

/**
 * A stuck daemon claim, a late or stopped daemon, or no daemon while a dev server runs. `probed` says the caller
 * probed a running stimd for an answer and put the result in `status.unanswered`: a late stimd that answered is
 * reported without a kill, and one that did not answer is left to the not-answering finding.
 */
export function daemonFindings(
  status: DaemonStatus,
  {
    now = Date.now(),
    serving = servingWorkspaces,
    probed = false,
  }: { now?: number; serving?: () => string[]; probed?: boolean } = {},
): Finding[] {
  const findings: Finding[] = [];
  if (status.sandbox && status.running)
    findings.push({
      level: 'cost',
      title: "stimd runs inside Codex's sandbox",
      detail: sandboxedStimdRemedy(status.running.pid),
      fix: 'Do not stop that stimd yourself: it serves every workspace in this Stim home. Ask the user to stop it from a shell outside the sandbox once no other command uses it.',
    });
  // compat C32 until 2.1.0
  if (status.older)
    findings.push({
      level: 'cost',
      title: 'A stim-daemon from an older Stim holds the daemon claim',
      detail: `pid ${status.older.pid} runs until every workspace in the home has been idle for idle.dormantDays, and while it runs this Stim's stimd cannot start, so no daemon of this version decides idle here.`,
      fix: status.older.verified
        ? `Run stim start, ios or android: stimd stops this daemon, or stop it yourself with \`${status.older.stop}\`. The other migration steps are at ${UPGRADE_GUIDE_URL}.`
        : `stimd does not stop this process because Stim cannot verify it as its own older daemon; stop it with \`${status.older.stop}\` if nothing needs it. The other migration steps are at ${UPGRADE_GUIDE_URL}.`,
    });
  // compat end
  if (status.claim)
    findings.push({
      level: 'cost',
      title: 'The stim-daemon claim cannot be resolved',
      detail: `${status.claim.unresolved}. While it stands no daemon decides idle in this Stim home.`,
      fix: `If no stim-daemon process runs, remove it with \`${status.claim.removeCommand}\`.`,
    });
  for (const entry of status.unverified ?? [])
    findings.push({
      level: 'cost',
      title: 'The stim-daemon waits for a child whose cleanup was not verified',
      detail: `Since ${entry.since}: ${entry.message} Until child ${entry.child} has stopped, the daemon does not exit when idle or switch engines, and the claims that child holds stay taken.`,
      fix: entry.remedy,
    });
  for (const entry of status.unverifiedConsoles ?? [])
    findings.push({
      level: 'cost',
      title: 'The stim-daemon could not recover a device console',
      detail: `Since ${entry.since}: ${entry.message}`,
      fix: entry.remedy,
    });
  if (status.crashHold)
    findings.push({
      level: 'cost',
      title: 'stimd is held after a crash loop',
      detail: `${status.crashHold.remedy} Until then no stimd starts in this Stim home, so no maintenance, idle stop or log capture runs.`,
      fix: `Run \`stim doctor --fix\` to clear the hold, fix the cause named in ${daemonNdjsonFile()}, or wait until ${status.crashHold.until}.`,
    });
  else if (status.abnormalExits?.length) {
    const last = status.abnormalExits[status.abnormalExits.length - 1];
    findings.push({
      level: 'note',
      title: `stimd exited abnormally ${status.abnormalExits.length === 1 ? 'once' : `${status.abnormalExits.length} times`} in the last day`,
      detail: `The last exit was at ${last?.at}: ${last?.reason.split('\n')[0]}. ${CRASHES} exits of a known cause, or ${UNKNOWN_DEATHS} of an unknown one, in 10 minutes hold stimd back.`,
      fix: `${daemonNdjsonFile()} has the stimd_predecessor_lost and daemon_exited records.`,
    });
  }
  if (status.mode === 'off') return findings;
  const tickAt = Date.parse(status.lastTickAt ?? '');
  if (status.running && !status.unanswered && ticksLate(status, now)) {
    const last = Number.isFinite(tickAt) ? `${formatLongDuration(now - tickAt)} ago` : 'never written';
    findings.push(
      probed
        ? {
            level: 'cost',
            title: 'The stim-daemon is late with its ticks',
            detail: `stim-daemon pid ${status.running.pid} holds its claim and answered, but its last tick was ${last}, so idle workspaces and dev servers are not stopped until it ticks. A long pass or a busy machine can delay a tick. Its log is ${daemonNdjsonFile()}.`,
            fix: `Read ${daemonNdjsonFile()} for the pass it is in, or run \`stim doctor\` again later.`,
          }
        : {
            level: 'cost',
            title: 'The stim-daemon has stopped ticking',
            detail: `stim-daemon pid ${status.running.pid} holds its claim, but its last tick was ${last}, so idle workspaces and dev servers are not stopped. Its log is ${daemonNdjsonFile()}.`,
            fix: `Stop it with \`kill ${status.running.pid}\`; the next stim start, ios or android starts a new one.`,
          },
    );
  }
  if (!status.running && !status.claim && !status.older) {
    const running = serving();
    if (running.length)
      findings.push({
        level: 'note',
        title: 'No stim-daemon runs while a dev server does',
        detail: `${running.join(', ')} ${running.length === 1 ? 'runs a dev server' : 'run dev servers'} that no stimd supervises, so nothing stops it when idle. ${daemonNdjsonFile()} says why the last daemon exited.`,
        fix: 'Run stim start in one of those workspaces; it starts the daemon.',
      });
  }
  return findings;
}
