import { readFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import {
  agentActionPoints,
  archiveDir,
  listSegments,
  recordingDeviceName,
  workspaceRecordingsDir,
  type AgentSnapshotTree,
  type NdjsonRecord,
  type RecordedSegment,
  type RecordingPlatform,
} from '@stim-cli/core/state';
import { VIDEO_FOLDED, VIDEO_KEYFRAME, VIDEO_UNFOLDED, type ReplayMarker, type ReplaySpan } from './protocol.ts';
import type { AccessUnit } from './video.ts';

/** Segments less than this far apart are one span; a longer gap is time nothing was recorded. */
const SPAN_GAP_MS = 1500;
const MAX_ACTION_MARKERS = 400;
const MAX_ERROR_MARKERS = 100;
const MARKER_LABEL_CHARS = 120;

export function recordingDir(
  workspace: string | undefined,
  platform: RecordingPlatform,
  slot: string,
  archive?: string,
): string {
  return join(
    archive ? join(archiveDir(archive), 'recordings') : workspaceRecordingsDir(workspace!),
    recordingDeviceName(platform, slot),
  );
}

function readUnits(file: string): AccessUnit[] {
  let bytes: Buffer;
  try {
    bytes = readFileSync(file);
  } catch {
    return [];
  }
  return readUnitsFrom(bytes);
}

function readUnitsFrom(bytes: Buffer): AccessUnit[] {
  const units: AccessUnit[] = [];
  for (let at = 0; at + 4 <= bytes.length;) {
    const length = bytes.readUInt32BE(at);
    if (length < 13 || at + 4 + length > bytes.length) break;
    const flags = bytes[at + 4]!;
    units.push({
      keyframe: (flags & VIDEO_KEYFRAME) !== 0,
      capturedAt: bytes.readDoubleBE(at + 5),
      width: bytes.readUInt16BE(at + 13),
      height: bytes.readUInt16BE(at + 15),
      data: bytes.subarray(at + 17, at + 4 + length),
      ...(flags & VIDEO_FOLDED ? { posture: 'folded' as const } : {}),
      ...(flags & VIDEO_UNFOLDED ? { posture: 'unfolded' as const } : {}),
    });
    at += 4 + length;
  }
  return units;
}

/**
 * The keyframe that starts the segment `frames.seek` would show `at` from: the first segment that ends at or
 * after `at`, or the newest one. Reads only that segment's first record, since the recorder starts every segment
 * at a keyframe. Null when nothing was recorded or that record is not a whole keyframe yet.
 */
export async function segmentKeyframe(
  dir: string,
  at: number,
  closedOnly = false,
): Promise<{ segment: RecordedSegment; unit: AccessUnit } | null> {
  const segments = listSegments(dir, closedOnly);
  const segment = segments.find((candidate) => candidate.end >= at) ?? segments.at(-1);
  if (!segment) return null;
  let file;
  try {
    file = await open(segment.file, 'r');
  } catch {
    return null;
  }
  try {
    const { size } = await file.stat();
    const prefix = Buffer.alloc(4);
    if ((await file.read(prefix, 0, 4, 0)).bytesRead < 4) return null;
    const length = prefix.readUInt32BE(0);
    if (length < 13 || 4 + length > size) return null;
    const record = Buffer.alloc(4 + length);
    if ((await file.read(record, 0, record.length, 0)).bytesRead < record.length) return null;
    const unit = readUnitsFrom(record)[0];
    return unit?.keyframe ? { segment, unit } : null;
  } catch {
    return null;
  } finally {
    await file.close().catch(() => {});
  }
}

/** The recorded time ranges of one device slot, oldest first, with the gaps where nothing was recorded. */
export function recordedSpans(segments: readonly RecordedSegment[]): ReplaySpan[] {
  const spans: ReplaySpan[] = [];
  for (const segment of segments) {
    const last = spans.at(-1);
    if (last && segment.start - last.end <= SPAN_GAP_MS) last.end = Math.max(last.end, segment.end);
    else spans.push({ start: segment.start, end: segment.end });
  }
  return spans;
}

/**
 * Agent and device records name their slot only outside the default one; other records name none and belong to
 * every slot.
 */
function slotMatches(record: NdjsonRecord, slot: string): boolean {
  if (typeof record.slot === 'string') return record.slot === slot;
  return slot === 'default' || (record.src !== 'agent' && record.src !== 'device');
}

function label(text: unknown): string {
  const line = typeof text === 'string' ? (text.split('\n')[0] ?? '') : '';
  return line.length > MARKER_LABEL_CHARS ? `${line.slice(0, MARKER_LABEL_CHARS - 1)}...` : line;
}

function normalizedPoint(value: unknown): { x: number; y: number } | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const x = 'x' in value ? value.x : undefined;
  const y = 'y' in value ? value.y : undefined;
  if (typeof x !== 'number' || typeof y !== 'number') return null;
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) return null;
  return { x, y };
}

function normalizedGesturePoints(
  gesture: unknown,
): { from: { x: number; y: number }; to?: { x: number; y: number } } | null {
  if (!gesture || typeof gesture !== 'object' || Array.isArray(gesture)) return null;
  const from = 'from' in gesture ? gesture.from : undefined;
  const to = 'to' in gesture ? gesture.to : undefined;
  const start = normalizedPoint(from);
  if (!start) return null;
  if (to === undefined) return { from: start };
  const end = normalizedPoint(to);
  return end ? { from: start, to: end } : null;
}

/**
 * Timeline markers for one device slot from workspace log records: agent actions on it (agent-device's, and the
 * owned Chrome page's agent input), and errors. An error that names no platform or slot, like most Metro and
 * client errors, belongs to every device of the workspace. Keeps the newest 400 actions and 100 errors at or after `since`.
 * An action whose agent-device session has a measured screen (`viewport`), or that records normalized `gesture`
 * coordinates, carries where it landed.
 */
export function timelineMarkers(
  records: readonly NdjsonRecord[],
  platform: RecordingPlatform,
  slot: string,
  since: number,
  viewport: (session: string) => AgentSnapshotTree['viewport'] = () => null,
): ReplayMarker[] {
  const markers: ReplayMarker[] = [];
  for (const record of records) {
    const at =
      typeof record.startedAt === 'number' ? record.startedAt : typeof record.ts === 'number' ? record.ts : NaN;
    if (!(at >= since)) continue;
    const platformMatches = record.platform === undefined || record.platform === platform;
    if (!platformMatches || !slotMatches(record, slot)) continue;
    if (record.src === 'agent') {
      if (record.platform !== platform || (record.event !== 'agent_action' && record.event !== 'agent_failed'))
        continue;
      const points =
        (typeof record.session === 'string' ? agentActionPoints(record.details, viewport(record.session)) : null) ??
        normalizedGesturePoints(record.gesture);
      markers.push({
        at,
        kind: 'action',
        ...(typeof record.command === 'string' ? { command: record.command } : {}),
        label: label(record.msg),
        ...(points ? { x: points.from.x, y: points.from.y } : {}),
        ...(points?.to ? { x2: points.to.x, y2: points.to.y } : {}),
      });
    } else if (record.level === 'error' || record.level === 'fatal') {
      markers.push({ at, kind: record.level === 'fatal' ? 'crash' : 'error', label: label(record.msg) });
    }
  }
  const sorted = markers.toSorted((a, b) => a.at - b.at);
  return [
    ...sorted.filter((marker) => marker.kind === 'action').slice(-MAX_ACTION_MARKERS),
    ...sorted.filter((marker) => marker.kind !== 'action').slice(-MAX_ERROR_MARKERS),
  ].toSorted((a, b) => a.at - b.at);
}

export interface PlayerOutput {
  unit: (unit: AccessUnit) => void;
  /** Bytes the client has not read yet; playback waits while it is over `congestedBytes`. */
  bufferedBytes: () => number;
  /** Playback reached the newest recorded unit; `at` is its capture time. */
  ended: (at: number) => void;
}

const CONGESTED_RETRY_MS = 50;

/**
 * Plays one device slot's recorded footage into a subscription. `seek` shows the frame at `at` at once, by sending
 * the units from the keyframe before it through it, and then plays on at `rate` (0 stays paused). Time where
 * nothing was recorded is skipped.
 */
export class Player {
  private readonly dir: string;
  private readonly output: PlayerOutput;
  private readonly congestedBytes: number;
  private readonly closedOnly: boolean;
  private timer: NodeJS.Timeout | null = null;
  private generation = 0;
  private position = 0;
  private rate = 0;
  stopped = false;

  constructor(dir: string, output: PlayerOutput, congestedBytes: number, closedOnly = false) {
    this.dir = dir;
    this.output = output;
    this.congestedBytes = congestedBytes;
    this.closedOnly = closedOnly;
  }

  /** Returns the capture time of the frame shown, the newest one past the end, or null when nothing was recorded. */
  seek(at: number, rate: number): number | null {
    this.cancel();
    const generation = ++this.generation;
    this.rate = rate;
    const segments = listSegments(this.dir, this.closedOnly);
    if (!segments.length) return null;
    const found = segments.findIndex((segment) => segment.end >= at);
    const index = found === -1 ? segments.length - 1 : found;
    const units = readUnits(segments[index]!.file);
    const target = Math.max(at, segments[index]!.start);
    let first = -1;
    for (let i = 0; i < units.length && units[i]!.capturedAt <= target; i++) if (units[i]!.keyframe) first = i;
    if (first === -1) first = units.findIndex((unit) => unit.keyframe);
    if (first === -1) return null;
    let next = first;
    while (next < units.length && (next === first || units[next]!.capturedAt <= target)) next++;
    const shown = units[next - 1]!.capturedAt;
    const burst = () => {
      if (generation !== this.generation || this.stopped) return;
      if (this.output.bufferedBytes() > this.congestedBytes) {
        this.timer = setTimeout(burst, CONGESTED_RETRY_MS);
        return;
      }
      for (const unit of units.slice(first, next)) this.output.unit(unit);
      this.position = shown;
      if (rate > 0) this.play(generation, segments, index, units, next, Date.now(), shown);
    };
    this.position = shown;
    burst();
    return shown;
  }

  /** Sends the frame at the current position again, from its keyframe, for a client whose decoder lost its state. */
  resend(): void {
    if (this.position) this.seek(this.position, this.rate);
  }

  stop(): void {
    this.stopped = true;
    this.cancel();
  }

  private cancel(): void {
    this.generation++;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private play(
    generation: number,
    segments: RecordedSegment[],
    index: number,
    units: AccessUnit[],
    next: number,
    wallStart: number,
    mediaStart: number,
  ): void {
    if (generation !== this.generation || this.stopped) return;
    let segmentIndex = index;
    let list = units;
    let at = next;
    while (at >= list.length) {
      const fresh = listSegments(this.dir, this.closedOnly);
      const current = fresh.findIndex((segment) => segment.start === segments[segmentIndex]?.start);
      const reread = current === -1 ? [] : readUnits(fresh[current]!.file);
      if (reread.length > list.length) {
        segments = fresh;
        segmentIndex = current;
        list = reread;
        break;
      }
      const following = fresh.findIndex((segment) => segment.start > (segments[segmentIndex]?.start ?? Infinity));
      if (following === -1) {
        this.output.ended(this.position);
        return;
      }
      segments = fresh;
      segmentIndex = following;
      list = readUnits(fresh[following]!.file);
      at = 0;
      if (list[0] && list[0].capturedAt - this.position > SPAN_GAP_MS) {
        wallStart = Date.now();
        mediaStart = list[0].capturedAt;
      }
    }
    const unit = list[at]!;
    const send = () => {
      if (generation !== this.generation || this.stopped) return;
      if (this.output.bufferedBytes() > this.congestedBytes) {
        stalled = true;
        this.timer = setTimeout(send, CONGESTED_RETRY_MS);
        return;
      }
      this.output.unit(unit);
      this.position = unit.capturedAt;
      if (stalled) this.play(generation, segments, segmentIndex, list, at + 1, Date.now(), unit.capturedAt);
      else this.play(generation, segments, segmentIndex, list, at + 1, wallStart, mediaStart);
    };
    let stalled = false;
    this.timer = setTimeout(send, Math.max(0, wallStart + (unit.capturedAt - mediaStart) / this.rate - Date.now()));
  }
}
