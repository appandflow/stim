import { ApkSimSource } from './apksim.ts';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compiledHelper } from '@stim-cli/core';
import {
  clearClaimChild,
  markClaimChildPending,
  setClaimChild,
  type ClaimHandle,
} from '@stim-cli/core/ownership-claim';
import { captureProcessIdentity, unlessChildExits, appStartTime } from '@stim-cli/core/process-identity';
import { isJsonObject } from '@stim-cli/core/state';
import { defaultAndroidSdkRoot } from '@stim-cli/core/toolchain';
import type { Device, Frame, FrameListener, Posture } from './frames.ts';
import {
  FRAME_EDGE,
  FRAME_FPS,
  type DeviceFrameArtwork,
  type MacosWindow,
  type SimulatorCommand,
  type SimulatorOptions,
} from './protocol.ts';
import { serverDir } from './registry.ts';
import { terminate } from './stim-command.ts';
import { Bitrate, DEFAULT_VIDEO_LIMITS, type AccessUnit } from './video.ts';

/** How a subscriber wants its frames: at most `fps` a second, scaled to fit `maxEdge` pixels and `maxBitrate` bits a second. */
export interface FrameHint {
  fps: number;
  maxEdge: number;
  maxBitrate?: number;
}

export const DEFAULT_FRAME_HINT: FrameHint = { fps: FRAME_FPS.default, maxEdge: FRAME_EDGE.default };

/** What the recording encoder asks of the helper: at most 10 frames a second, 720 pixels and 1 Mbps. */
export const RECORD_HINT: FrameHint = { fps: 10, maxEdge: 720 };
const RECORD_BITRATE = 1_000_000;

const SOURCES_DIR = fileURLToPath(new URL('./stim-frames/', import.meta.url));
/** The scrcpy server jar (Apache-2.0) the helper pushes to an Android adb target; see `dist/scrcpy/NOTICE`. */
const SCRCPY_SERVER = fileURLToPath(new URL('./scrcpy/scrcpy-server', import.meta.url));
const BUILD_TIMEOUT_MS = 180_000;
const VERSION_TIMEOUT_MS = 30_000;
const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
const FRAME_MESSAGE = 1;
const ARTWORK_FRAME_MESSAGE = 5;
const DUO_FRAME_MESSAGE = 6;
const NOTICE_MESSAGE = 2;
const VIDEO_MESSAGE = 3;
const RECORD_MESSAGE = 4;
const VIDEO_HEADER_BYTES = 14;
const KEYFRAME_INTERVAL_MS = 100;
const CLIPBOARD_TIMEOUT_MS = 10_000;

function parseMacosWindow(value: unknown): MacosWindow | null {
  if (!isJsonObject(value) || !isJsonObject(value.frame)) return null;
  const { id, title } = value;
  const { x, y, width, height } = value.frame;
  if (
    typeof id !== 'number' ||
    !Number.isInteger(id) ||
    id < 0 ||
    typeof title !== 'string' ||
    typeof x !== 'number' ||
    typeof y !== 'number' ||
    typeof width !== 'number' ||
    typeof height !== 'number' ||
    ![x, y, width, height].every(Number.isFinite) ||
    width < 0 ||
    height < 0
  )
    return null;
  return { id, title, frame: { x, y, width, height } };
}

export function adbPath(env: NodeJS.ProcessEnv): string {
  const name = process.platform === 'win32' ? 'adb.exe' : 'adb';
  for (const sdk of [env.ANDROID_HOME, env.ANDROID_SDK_ROOT, defaultAndroidSdkRoot(env)]) {
    if (!sdk) continue;
    const path = join(sdk, 'platform-tools', name);
    if (existsSync(path)) return path;
  }
  return 'adb';
}

function helperArgs(device: Device, env: NodeJS.ProcessEnv): string[] {
  if (device.platform === 'android' && device.apksim) return ['apksim'];
  if (device.platform === 'windows' || device.platform === 'linux') {
    const { app, executable } = device.app;
    return [
      device.platform,
      String(app.pid),
      appStartTime(device.platform === 'linux' ? 'linux' : 'win32', app) ?? '',
      executable,
    ];
  }
  if (device.platform === 'macos') return ['macos', JSON.stringify(device.app)];
  if (device.platform === 'web') return ['web', device.endpoint, String(device.pid), device.targetId];
  if (device.platform === 'ios' && device.physical)
    return ['iphone', device.udid, ...(device.name ? [device.name] : [])];
  if (device.platform === 'ios') return ['ios', device.udid];
  return device.physical
    ? ['android-device', device.serial, adbPath(env), SCRCPY_SERVER]
    : ['android', device.serial, ...(device.avdName ? [device.avdName] : [])];
}

/** Runs the compiler in its own process group, so a timeout or `signal` also stops `swift-frontend` and `ld`. */
function run(
  file: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  signal?: AbortSignal,
  holdInput = false,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      env,
      stdio: [holdInput ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    let output = '';
    let stopped: string | null = null;
    const stop = (reason: string) => {
      stopped ??= reason;
      try {
        if (process.platform === 'win32') child.kill('SIGKILL');
        else process.kill(-child.pid!, 'SIGKILL');
      } catch {}
    };
    const timer = setTimeout(() => stop(`${file} ${args[0]} did not finish within ${timeoutMs / 1000} s.`), timeoutMs);
    const abort = () => stop(`${file} ${args[0]} was stopped with the server.`);
    signal?.addEventListener('abort', abort);
    child.stdout!.setEncoding('utf8');
    child.stderr!.setEncoding('utf8');
    child.stdout!.on('data', (chunk: string) => (output = (output + chunk).slice(-4000)));
    child.stderr!.on('data', (chunk: string) => (output = (output + chunk).slice(-4000)));
    child.on('error', (error) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      reject(new Error(`${file} could not start (${error.message}).`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (stopped) reject(new Error(stopped));
      else if (code === 0) resolve(output);
      else reject(new Error(`${file} ${args[0]} exited (code ${code}): ${output.trim()}`));
    });
  });
}

/** Reads or changes guest simulator controls through the same native helper as screen input. */
export async function simulatorOptions(
  helper: string,
  udid: string,
  command: SimulatorCommand,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<SimulatorOptions> {
  signal?.throwIfAborted();
  const args = ['simulator-options', udid, command.action];
  if (command.action === 'slow-animations') args.push(command.enabled ? 'on' : 'off');
  const result: unknown = JSON.parse(await run(helper, args, env, 8000, signal, true));
  if (
    !isJsonObject(result) ||
    typeof result.canShake !== 'boolean' ||
    (result.slowAnimations !== null && typeof result.slowAnimations !== 'boolean')
  )
    throw new Error('The simulator helper did not return its development controls.');
  return { canShake: result.canShake, slowAnimations: result.slowAnimations };
}

/**
 * Compiles the `stim-frames` helper from the native sources shipped in `dist/stim-frames/` into
 * `$STIM_HOME/server/helpers/`, named by a hash of the sources and the compiler version. Resolves to the
 * helper's path, or rejects with the reason it cannot be built.
 */
export async function buildFrameHelper(
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
  sourcesDir: string = SOURCES_DIR,
): Promise<string> {
  if (process.platform === 'win32') {
    const source = join(sourcesDir, 'WindowsFrames.cs');
    const compiler = join(env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
    return compiledHelper({
      dir: join(serverDir(), 'helpers'),
      name: 'stim-frames',
      extension: '.exe',
      inputs: [source],
      version: compiler,
      prune: false,
      compile: async (output) => {
        await run(
          compiler,
          [
            '/nologo',
            '/target:exe',
            '/optimize+',
            '/reference:System.Drawing.dll',
            '/reference:System.Web.Extensions.dll',
            `/out:${output}`,
            source,
          ],
          env,
          BUILD_TIMEOUT_MS,
          signal,
        );
      },
    });
  }
  if (process.platform === 'linux') {
    const source = join(sourcesDir, 'LinuxFrames.c');
    const version = await run('cc', ['--version'], env, VERSION_TIMEOUT_MS, signal);
    return compiledHelper({
      dir: join(serverDir(), 'helpers'),
      name: 'stim-frames',
      inputs: [source],
      version,
      compile: async (output) => {
        await run(
          'cc',
          ['-std=c11', '-O2', '-o', output, source, '-lX11', '-lXcomposite', '-lXRes', '-ljpeg', '-ljson-c'],
          env,
          BUILD_TIMEOUT_MS,
          signal,
        );
      },
    });
  }
  if (process.platform !== 'darwin') throw new Error('stim-frames requires macOS, Windows or Linux.');
  const sources = readdirSync(sourcesDir)
    .filter((name) => name.endsWith('.swift'))
    .toSorted()
    .map((name) => join(sourcesDir, name));
  if (!sources.length) throw new Error(`${sourcesDir} has no Swift sources.`);
  const version = await run('xcrun', ['swiftc', '--version'], env, VERSION_TIMEOUT_MS, signal);
  return compiledHelper({
    dir: join(serverDir(), 'helpers'),
    name: 'stim-frames',
    inputs: sources,
    version,
    compile: async (output) => {
      await run(
        'xcrun',
        ['swiftc', '-O', '-swift-version', '5', '-module-name', 'StimFrames', '-o', output, ...sources],
        env,
        BUILD_TIMEOUT_MS,
        signal,
      );
    },
  });
}

/**
 * Compiles `sim-fold`, which folds an iPhone Duo or observes its angle inside the simulator, from the Stim Desktop
 * sources shipped in `dist/stim-frames/`, the way Stim Desktop's bundle script builds it.
 */
export async function buildFoldHelper(
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
  sourcesDir: string = SOURCES_DIR,
): Promise<string> {
  if (process.platform !== 'darwin') throw new Error('sim-fold runs only on macOS.');
  const source = join(sourcesDir, 'sim-fold.m');
  const entitlements = join(sourcesDir, 'sim-fold.entitlements');
  const clang = ['-sdk', 'iphonesimulator', 'clang'];
  const version = await run('xcrun', [...clang, '--version'], env, VERSION_TIMEOUT_MS, signal);
  return compiledHelper({
    dir: join(serverDir(), 'helpers'),
    name: 'sim-fold',
    inputs: [source, entitlements],
    version,
    compile: async (output) => {
      await run(
        'xcrun',
        [
          ...clang,
          '-fobjc-arc',
          '-arch',
          'arm64',
          '-arch',
          'x86_64',
          '-mios-simulator-version-min=18.0',
          '-framework',
          'Foundation',
          source,
          '-o',
          output,
          `-Wl,-sectcreate,__TEXT,__entitlements,${entitlements}`,
        ],
        env,
        BUILD_TIMEOUT_MS,
        signal,
      );
      await run('codesign', ['--force', '--sign', '-', output], env, VERSION_TIMEOUT_MS, signal);
    },
  });
}

/**
 * One `stim-frames` process per device, shared by its subscribers and stopped `lingerMs` after the last of them
 * leaves, paused meanwhile (fps 0, no encoders), so a subscriber that comes back within that time gets a frame without
 * a helper start. It runs
 * at the highest fps and the largest edge any subscriber asked for; each subscriber paces its own frames. The
 * helper exits when its stdin closes, so it cannot outlive the server. `lit` turns the display the helper
 * reports it streams into a posture, which the frames and access units after it carry.
 */
export class HelperSource {
  readonly apk?: ApkSimSource;
  private readonly listeners = new Map<FrameListener, FrameHint | null>();
  private readonly child: ChildProcess;
  private last: Frame | null = null;
  private lastDuo: Frame | null = null;
  private duoAvailable = false;
  private artwork: DeviceFrameArtwork | null | undefined;
  private windows: { current: MacosWindow | null; windows: MacosWindow[]; pinned: boolean } | undefined;
  private config = '';
  private maxEdge: number = FRAME_EDGE.min;
  private stopped = false;
  private notice: string | null = null;
  keyboard: boolean | null = null;
  private stalled: string | null = null;
  private stderr = '';
  private readonly ended: (stopped: Promise<void>) => void;
  private readonly bitrate = new Bitrate(DEFAULT_VIDEO_LIMITS, Date.now());
  private keyframeAt = -Infinity;
  private keyframeTimer: NodeJS.Timeout | null = null;
  private readonly lit: ((display: number) => Posture | undefined) | undefined;
  private posture: Posture | undefined;
  private readonly lingerMs: number;
  private lingerTimer: NodeJS.Timeout | null = null;
  private readonly claim: ClaimHandle | undefined;
  private readonly foldHelper: (() => Promise<string>) | undefined;
  private hingeHelper: string | undefined;
  private hingeHelperRequested = false;
  private requestId = 0;
  private readonly pendingRequests = new Map<
    number,
    {
      resolve: (text: string | null) => void;
      reject: (error: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();

  constructor(
    helper: string,
    device: Device,
    env: NodeJS.ProcessEnv,
    ended: (stopped: Promise<void>) => void,
    lingerMs: number,
    lit?: (display: number) => Posture | undefined,
    claim?: ClaimHandle,
    foldHelper?: () => Promise<string>,
  ) {
    this.ended = ended;
    this.lingerMs = lingerMs;
    this.lit = lit;
    this.claim = claim;
    this.foldHelper = foldHelper;
    if (claim) markClaimChildPending(claim);
    this.child = spawn(helper, helperArgs(device, env), { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child.stdin!.on('error', () => {});
    if (device.platform === 'android' && device.apksim) {
      this.apk = new ApkSimSource(
        device.apksim,
        device.serial,
        async (path) => Number(await run('/usr/sbin/lsof', ['-nP', '-t', path], env, 5000)),
        (png) => {
          const input = this.child.stdin;
          if (input && !input.writableNeedDrain) input.write('png ' + png.toString('base64') + '\n');
        },
        () => this.fail('APKSim stopped or changed. Run stim android and reconnect.'),
      );
    }
    this.child.stderr!.setEncoding('utf8');
    this.child.stderr!.on('data', (chunk: string) => {
      this.stderr = (this.stderr + chunk).slice(-1000);
    });
    this.readMessages();
    this.child.on('error', (error) => this.fail(`stim-frames could not start (${error.message}).`));
    this.child.on('close', (code, signal) => {
      const detail = this.notice ?? this.stderr.trim();
      this.fail(`stim-frames exited (${signal ?? `code ${code}`})${detail ? `: ${detail}` : ''}`);
    });
    if (claim) {
      try {
        const identity = this.child.pid ? captureProcessIdentity(this.child.pid) : null;
        if (identity?.ok) setClaimChild(claim, { pid: this.child.pid!, processToken: identity.token });
        else {
          const unavailable = new Error('Hosted capture child identity could not be established.');
          if (identity?.code !== 'NOT_FOUND') throw unavailable;
          unlessChildExits(this.child, () => this.fail(unavailable.message));
        }
      } catch (error) {
        queueMicrotask(() => this.fail((error as Error).message));
      }
    }
  }

  /** A null `hint` keeps the helper running for input without asking for frames. */
  add(listener: FrameListener, hint: FrameHint | null): () => void {
    if (this.stopped) {
      queueMicrotask(() => listener.failed('The capture helper is stopping; reconnect and retry.'));
      return () => {};
    }
    if (this.lingerTimer) clearTimeout(this.lingerTimer);
    this.lingerTimer = null;
    if (this.listeners.size === 0) this.last = null;
    this.listeners.set(listener, hint);
    this.configure();
    if (this.artwork !== undefined) listener.artwork?.(this.artwork);
    if (this.windows !== undefined) listener.windows?.(this.windows);
    if (listener.video) this.keyframe();
    else if (listener.duo && this.lastDuo && this.duoAvailable) listener.duo(this.lastDuo);
    else if (this.last && !listener.record) listener.frame(this.last);
    if (this.stalled) listener.delayed(true, this.stalled);
    return () => {
      if (!this.listeners.delete(listener)) return;
      this.configure();
      if (this.listeners.size === 0) this.lingerTimer = setTimeout(() => void this.stop(), this.lingerMs);
    };
  }

  get active(): boolean {
    return !this.stopped;
  }

  stop(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.stopped = true;
    if (this.keyframeTimer) clearTimeout(this.keyframeTimer);
    if (this.lingerTimer) clearTimeout(this.lingerTimer);
    this.listeners.clear();
    this.settleRequests(new Error('The capture helper stopped.'));
    this.apk?.stop();
    this.child.stdin!.end();
    const stopped = terminate(this.child).then(() => {
      return this.claim ? clearClaimChild(this.claim) : undefined;
    });
    this.ended(stopped);
    return stopped;
  }

  /** Asks for at most one keyframe per {@link KEYFRAME_INTERVAL_MS}; a request inside the interval is sent at its end. */
  keyframe(): void {
    if (this.stopped || this.keyframeTimer) return;
    const wait = this.keyframeAt + KEYFRAME_INTERVAL_MS - Date.now();
    if (wait > 0) {
      this.keyframeTimer = setTimeout(() => {
        this.keyframeTimer = null;
        this.keyframe();
      }, wait);
      return;
    }
    this.keyframeAt = Date.now();
    this.child.stdin!.write('{"keyframe":true}\n');
  }

  /** Makes the recording encoder's next frame a keyframe, leaving live video alone. */
  recordKeyframe(): void {
    if (!this.stopped) this.child.stdin!.write('{"recordKeyframe":true}\n');
  }

  congested(): void {
    if (this.bitrate.congested(Date.now()) !== null) this.configure();
  }

  send(command: Record<string, unknown>): void {
    if (!this.stopped) this.child.stdin!.write(`${JSON.stringify(command)}\n`);
  }

  clipboard(request: { text: string; paste: boolean } | null): Promise<string | null> {
    return this.request(
      request ? { clipboard: 'set', text: request.text, paste: request.paste } : { clipboard: 'get' },
    );
  }

  request(command: Record<string, unknown>): Promise<string | null> {
    if (this.stopped) return Promise.reject(new Error('The capture helper stopped.'));
    const id = ++this.requestId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(
          new Error(
            `The device did not answer ${command.clipboard ? 'the clipboard request' : 'input'} within ${CLIPBOARD_TIMEOUT_MS / 1000} s.`,
          ),
        );
      }, CLIPBOARD_TIMEOUT_MS);
      this.pendingRequests.set(id, { resolve, reject, timer });
      this.send({ ...command, id });
    });
  }

  private settleRequests(error: Error): void {
    for (const pending of this.pendingRequests.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pendingRequests.clear();
  }

  private configure(): void {
    const watching = [...this.listeners].flatMap(([listener, hint]) => (hint ? [{ listener, hint }] : []));
    const hints = watching.map(({ hint }) => hint);
    const viewers = watching.filter(({ listener }) => !listener.record);
    const raw = viewers.filter(({ listener }) => !listener.duo || !this.duoAvailable);
    const duo = viewers.filter(({ listener }) => listener.duo);
    if (duo.length && this.foldHelper && !this.hingeHelperRequested) {
      this.hingeHelperRequested = true;
      void this.foldHelper().then(
        (helper) => {
          if (this.stopped) return undefined;
          this.hingeHelper = helper;
          this.configure();
          return undefined;
        },
        () => undefined,
      );
    }
    const jpegFps = raw.flatMap(({ listener, hint }) => (listener.video ? [] : [hint.fps]));
    const recording = viewers.length < watching.length;
    this.bitrate.limit(Math.min(DEFAULT_VIDEO_LIMITS.maxBitrate, ...hints.map((hint) => hint.maxBitrate ?? Infinity)));
    if (hints.length) this.maxEdge = Math.max(FRAME_EDGE.min, ...hints.map((hint) => hint.maxEdge));
    const fps = Math.max(0, ...hints.map((hint) => hint.fps));
    const config = JSON.stringify({
      fps,
      maxEdge: this.maxEdge,
      jpeg: jpegFps.length > 0,
      ...(viewers.some(({ listener }) => listener.artwork !== undefined) ? { deviceFrame: true } : {}),
      ...(duo.length && this.hingeHelper
        ? {
            duoFrame: {
              fps: Math.max(...duo.map(({ hint }) => hint.fps)),
              maxEdge: Math.max(...duo.map(({ hint }) => hint.maxEdge)),
              hingeHelper: this.hingeHelper,
            },
          }
        : {}),
      ...(jpegFps.length ? { jpegFps: Math.max(...jpegFps) } : {}),
      video: raw.some(({ listener }) => listener.video !== undefined),
      bitrate: this.bitrate.current,
      ...(recording ? { record: { maxEdge: RECORD_HINT.maxEdge, fps: RECORD_HINT.fps, bitrate: RECORD_BITRATE } } : {}),
    });
    if (!jpegFps.length && this.listeners.size > 0) this.last = null;
    if (config === this.config || this.stopped) return;
    this.config = config;
    this.apk?.configure(fps);
    this.child.stdin!.write(`${config}\n`);
  }

  private fail(message: string): void {
    if (this.stopped) return;
    const listeners = [...this.listeners.keys()];
    void this.stop();
    for (const listener of listeners) listener.failed(message);
  }

  private readMessages(): void {
    let buffer: Buffer = Buffer.alloc(0);
    this.child.stdout!.on('data', (chunk: Buffer) => {
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
      while (buffer.length >= 4) {
        const length = buffer.readUInt32BE(0);
        if (length < 1 || length > MAX_MESSAGE_BYTES) {
          this.child.stdout!.removeAllListeners('data');
          return this.fail('stim-frames wrote a malformed message.');
        }
        if (buffer.length < 4 + length) break;
        const body = buffer.subarray(4, 4 + length);
        buffer = buffer.subarray(4 + length);
        if ((body[0] === FRAME_MESSAGE && body.length > 5) || (body[0] === ARTWORK_FRAME_MESSAGE && body.length > 6))
          this.frame(body);
        else if (body[0] === VIDEO_MESSAGE && body.length > VIDEO_HEADER_BYTES) this.video(body);
        else if (body[0] === RECORD_MESSAGE && body.length > VIDEO_HEADER_BYTES) this.record(body);
        else if (body[0] === NOTICE_MESSAGE) this.readNotice(body.subarray(1).toString('utf8'));
        else if (body[0] === DUO_FRAME_MESSAGE) this.duoFrame(body);
      }
    });
  }

  private frame(body: Buffer): void {
    if (this.stopped) return;
    this.last = {
      width: body.readUInt16BE(1),
      height: body.readUInt16BE(3),
      capturedAt: new Date().toISOString(),
      data: body.subarray(body[0] === ARTWORK_FRAME_MESSAGE ? 6 : 5).toString('base64'),
      ...(body[0] === ARTWORK_FRAME_MESSAGE ? { artworkTurns: body[5]! } : {}),
      ...(this.posture ? { posture: this.posture } : {}),
    };
    for (const listener of this.listeners.keys())
      if (!listener.video && !(listener.duo && this.duoAvailable)) listener.frame(this.last);
  }

  private duoFrame(body: Buffer): void {
    if (this.stopped || body.length < 4) return;
    const size = body.readUInt16BE(1);
    if (size === 0 || body.length <= size + 3) return;
    try {
      const metadata: unknown = JSON.parse(body.subarray(3, size + 3).toString('utf8'));
      if (!isJsonObject(metadata)) return;
      const { width, height, revision, screenID, angle, orientation } = metadata;
      if (
        !Number.isInteger(width) ||
        (width as number) < 1 ||
        (width as number) > FRAME_EDGE.max ||
        !Number.isInteger(height) ||
        (height as number) < 1 ||
        (height as number) > FRAME_EDGE.max ||
        typeof revision !== 'string' ||
        !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(revision) ||
        !Number.isInteger(screenID) ||
        (screenID as number) < 0 ||
        (screenID as number) > 0xffffffff ||
        typeof angle !== 'number' ||
        !Number.isFinite(angle) ||
        angle < 0 ||
        angle > 180 ||
        !Number.isInteger(orientation) ||
        (orientation as number) < 1 ||
        (orientation as number) > 4
      )
        return;
      this.lastDuo = {
        width: width as number,
        height: height as number,
        capturedAt: new Date().toISOString(),
        data: body.subarray(size + 3).toString('base64'),
        duo: { revision, screenID: screenID as number, angle, orientation: orientation as number },
        ...(this.posture ? { posture: this.posture } : {}),
      };
      this.duoAvailable = true;
      this.configure();
      for (const listener of this.listeners.keys()) listener.duo?.(this.lastDuo);
    } catch {}
  }

  private unit(body: Buffer): AccessUnit {
    return {
      keyframe: (body[1]! & 1) !== 0,
      ...(body[1]! & 32 ? { artworkTurns: (body[1]! >> 3) & 3 } : {}),
      capturedAt: body.readDoubleBE(2),
      width: body.readUInt16BE(10),
      height: body.readUInt16BE(12),
      data: body.subarray(VIDEO_HEADER_BYTES),
      ...(this.posture ? { posture: this.posture } : {}),
    };
  }

  private video(body: Buffer): void {
    if (this.stopped) return;
    const unit = this.unit(body);
    if (this.bitrate.tick(Date.now()) !== null) this.configure();
    for (const listener of this.listeners.keys()) listener.video?.(unit);
  }

  private record(body: Buffer): void {
    if (this.stopped) return;
    const unit = this.unit(body);
    for (const listener of this.listeners.keys()) listener.record?.(unit);
  }

  private stall(reason: string | null): void {
    if (this.stopped || reason === this.stalled) return;
    this.stalled = reason;
    for (const listener of this.listeners.keys()) {
      if (reason) listener.delayed(true, reason);
      else listener.delayed(false);
    }
  }

  private readNotice(text: string): void {
    try {
      const notice: unknown = JSON.parse(text);
      if (isJsonObject(notice) && isJsonObject(notice.macosWindows)) {
        const value = notice.macosWindows;
        if (Array.isArray(value.windows) && (value.pinned === undefined || typeof value.pinned === 'boolean')) {
          const windows = value.windows.map(parseMacosWindow);
          const current = value.current === null ? null : parseMacosWindow(value.current);
          if ((value.current === null || current !== null) && windows.every((window) => window !== null)) {
            this.windows = { current, windows, pinned: value.pinned ?? false };
            for (const listener of this.listeners.keys()) listener.windows?.(this.windows);
          }
        }
      }
      if (isJsonObject(notice) && typeof notice.duoAvailable === 'boolean') {
        this.duoAvailable = notice.duoAvailable;
        if (!this.duoAvailable) this.lastDuo = null;
        this.configure();
      }
      if (notice && typeof notice === 'object' && 'deviceFrame' in notice) {
        this.artwork = (notice as { deviceFrame: DeviceFrameArtwork | null }).deviceFrame;
        for (const listener of this.listeners.keys()) listener.artwork?.(this.artwork);
      }
      const error = (notice as { error?: unknown } | null)?.error;
      if (typeof error === 'string') this.notice = error;
      const keyboard = (notice as { keyboard?: unknown } | null)?.keyboard;
      if (keyboard === 'yes' || keyboard === 'no') this.keyboard = keyboard === 'yes';
      const reply = isJsonObject(notice) ? (notice.clipboard ?? notice.inputReply) : undefined;
      if (isJsonObject(reply) && typeof reply.id === 'number') {
        const pending = this.pendingRequests.get(reply.id);
        this.pendingRequests.delete(reply.id);
        if (pending) {
          clearTimeout(pending.timer);
          if (typeof reply.error === 'string') pending.reject(new Error(reply.error));
          else pending.resolve(typeof reply.text === 'string' ? reply.text : null);
        }
      }
      const inputError = (notice as { inputError?: unknown } | null)?.inputError;
      if (typeof inputError === 'string') {
        console.error(`stim-server: stim-frames: ${inputError}`);
        const session = (notice as { controlSession?: unknown } | null)?.controlSession;
        for (const listener of this.listeners.keys())
          listener.inputFailed?.(inputError, typeof session === 'string' ? session : undefined);
      }
      const controlActivated = (notice as { controlActivated?: unknown } | null)?.controlActivated;
      if (typeof controlActivated === 'string') console.error(`stim-server: stim-frames: ${controlActivated}`);
      const stalled = (notice as { stalled?: unknown } | null)?.stalled;
      if (stalled === null || typeof stalled === 'string') this.stall(stalled);
      const display = (notice as { display?: unknown } | null)?.display;
      if (this.lit && typeof display === 'number') this.posture = this.lit(display);
    } catch {}
  }
}
