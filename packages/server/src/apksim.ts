import { ApkSimRejection, apkSimKey, apkSimRequest } from '@stim-cli/core';
import { getProject, verifiedApkSimSocket } from '@stim-cli/core/state';
import { androidTextParts } from './android-text.ts';
import type { InputCommand } from './control.ts';
import type { Device } from './frames.ts';

type Target = NonNullable<Extract<Device, { platform: 'android' }>['apksim']>;
type Pending = { command: InputCommand; rest?: InputCommand[]; resolve: () => void; reject: (error: Error) => void };

export function supportsApkSim(command: InputCommand): boolean {
  switch (command.input) {
    case 'touch':
      return command.x2 === undefined && !command.mouseButton;
    case 'key':
      return apkSimKey(command.key, command.modifiers) !== null;
    case 'button':
      return command.button === 'back';
    case 'rotate':
    case 'text':
      return true;
    default:
      return false;
  }
}

export class ApkSimSource {
  private fps = 0;
  private next = 0;
  private timer?: NodeJS.Timeout;
  private busy = false;
  private lastWasInput = false;
  private stopped = false;
  private pending: Pending[] = [];
  private width = 0;
  private height = 0;
  private inode?: number;
  private readonly request: (command: string) => Promise<Buffer>;

  private readonly frame: (png: Buffer) => void;
  private readonly failed: () => void;
  constructor(
    target: Target,
    serial: string,
    owner: (path: string) => Promise<number>,
    frame: (png: Buffer) => void,
    failed: () => void,
  ) {
    this.frame = frame;
    this.failed = failed;
    const instance = getProject(target.root)?.apksim;
    this.request = (command) =>
      apkSimRequest(async () => {
        if (
          !instance ||
          instance.engine?.pid !== target.pid ||
          instance.appId !== target.appId ||
          serial !== 'apksim:' + instance.name
        )
          throw new Error('APKSim changed.');
        const socket = await verifiedApkSimSocket(target.root, instance, owner, this.inode);
        if (this.stopped || (this.inode !== undefined && socket.inode !== this.inode))
          throw new Error('APKSim stopped.');
        this.inode = socket.inode;
        return socket.path;
      }, command);
  }

  configure(fps: number): void {
    this.fps = fps;
    this.pump();
  }

  input(command: InputCommand): Promise<void> {
    if (this.stopped || !supportsApkSim(command)) return Promise.reject(new Error('APKSim input unavailable.'));
    return new Promise((resolve, reject) => {
      const last = this.pending.at(-1)?.command;
      if (command.input === 'touch' && command.phase === 'move' && last?.input === 'touch' && last.phase === 'move')
        this.pending.pop()?.resolve();
      const rest =
        command.input === 'text'
          ? androidTextParts(command.text).flatMap<InputCommand>((part) =>
              typeof part === 'string'
                ? { input: 'text', text: part }
                : part.map((key): InputCommand => ({ input: 'key', key, modifiers: [] })),
            )
          : undefined;
      this.pending.push({ command: rest?.shift() ?? command, rest, resolve, reject });
      this.pump();
    });
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    for (const item of this.pending.splice(0)) item.reject(new Error('APKSim stopped.'));
  }

  private pump() {
    clearTimeout(this.timer);
    if (this.busy || this.stopped) return;
    const captureDue = this.fps > 0 && Date.now() >= this.next;
    const item = this.lastWasInput && captureDue ? undefined : this.pending.shift();
    if (!item) {
      if (!this.fps) return;
      const delay = this.next - Date.now();
      if (delay > 0) {
        this.timer = setTimeout(() => this.pump(), delay);
        return;
      }
      this.next = Date.now() + 1000 / this.fps;
    }
    this.lastWasInput = !!item;
    this.busy = true;
    void this.run(item?.command)
      .then(
        () => {
          const next = item?.rest?.shift();
          if (!item || !next) return item?.resolve();
          if (this.stopped) return item.reject(new Error('APKSim stopped.'));
          return this.pending.unshift({ ...item, command: next });
        },
        (error: unknown) => {
          if (item && error instanceof ApkSimRejection) {
            if (item.command.input === 'touch') this.width = 0;
            item.reject(error);
            return;
          }
          item?.reject(new Error('APKSim input failed.'));
          this.stop();
          this.failed();
        },
      )
      .finally(() => {
        this.busy = false;
        this.pump();
      });
  }

  private async run(command?: InputCommand) {
    if (!command) {
      const png = await this.request('screenshot');
      if (this.stopped || !this.fps) return;
      if (png.readUInt32BE(0) !== 0x89504e47) throw new Error('Invalid PNG.');
      this.width = png.readUInt32BE(16);
      this.height = png.readUInt32BE(20);
      this.frame(png);
      return;
    }
    switch (command.input) {
      case 'touch': {
        if (!this.width) {
          const display = JSON.parse((await this.request('display')).toString());
          this.width = display.width;
          this.height = display.height;
        }
        await this.request(
          `input ${command.phase} ${Math.round(command.x * (this.width - 1))} ${Math.round(command.y * (this.height - 1))}`,
        );
        break;
      }
      case 'rotate':
        await this.request('rotate ' + command.direction);
        this.width = 0;
        break;
      case 'text':
        await this.request('input text ' + JSON.stringify(command.text));
        break;
      case 'button':
        await this.request('input key BACK');
        break;
      case 'key': {
        const key = apkSimKey(command.key, command.modifiers);
        if (key) await this.request(key);
      }
    }
  }
}
