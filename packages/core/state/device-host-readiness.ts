import type { DeviceHostReadiness, HelloHost, ScreenLockSettings } from '../protocol.ts';
import { isJsonObject } from './json-file.ts';

export type HostScreen = Required<Pick<HelloHost, 'screenLocked' | 'hasDisplay'>>;

const booleanOrNull = (value: unknown): boolean | null => (typeof value === 'boolean' ? value : null);
const countOrNull = (value: unknown): number | null =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
const text = (value: unknown): string | null => (typeof value === 'string' ? value.slice(0, 1000) : null);

/** The live screen state in a server's `hello.host`; null for what an older server, or macOS, did not say. */
export function parseHostScreen(host: unknown): HostScreen {
  const from = isJsonObject(host) ? host : {};
  return { screenLocked: booleanOrNull(from.screenLocked), hasDisplay: booleanOrNull(from.hasDisplay) };
}

/** What `hello.host.deviceHost` or `/health`'s `deviceHost` reports, without the parts this Stim cannot read. */
export function parseDeviceHostReadiness(value: unknown): DeviceHostReadiness {
  if (!isJsonObject(value)) return {};
  const { screenLock, staleService, agentDevice } = value;
  const label = isJsonObject(staleService) ? text(staleService.label) : null;
  const reason = isJsonObject(staleService) ? text(staleService.reason) : null;
  const problem = isJsonObject(agentDevice) ? agentDevice.problem : null;
  const required = isJsonObject(agentDevice) ? text(agentDevice.required) : null;
  return {
    ...(isJsonObject(screenLock)
      ? {
          screenLock: {
            disableScreenLock: booleanOrNull(screenLock.disableScreenLock),
            askForPassword: booleanOrNull(screenLock.askForPassword),
            idleTimeSeconds: countOrNull(screenLock.idleTimeSeconds),
            displaySleepMinutes: countOrNull(screenLock.displaySleepMinutes),
          },
        }
      : {}),
    ...(label && reason ? { staleService: { label, reason } } : {}),
    ...(isJsonObject(agentDevice) &&
    required &&
    (problem === 'missing' || problem === 'no-node' || problem === 'outdated')
      ? { agentDevice: { problem, version: text(agentDevice.version), required } }
      : {}),
  };
}

/** What lets a hosting Mac lock its screen or sleep its display, each with the command that turns it off. */
// @ref LLP 0010#a-locked-mac-takes-no-macos-app -- Stim prints these commands and never runs them
export function screenLockWarnings(settings: ScreenLockSettings): { problem: string; command: string }[] {
  const { disableScreenLock, askForPassword, idleTimeSeconds, displaySleepMinutes } = settings;
  return [
    ...(disableScreenLock === true
      ? []
      : [
          {
            problem: 'macOS can lock the screen (DisableScreenLock is not set)',
            command: 'defaults write com.apple.loginwindow DisableScreenLock -bool true',
          },
          ...(idleTimeSeconds
            ? [
                {
                  problem: `the screen saver starts after ${idleTimeSeconds} idle seconds`,
                  command: 'defaults -currentHost write com.apple.screensaver idleTime -int 0',
                },
              ]
            : []),
          ...(askForPassword === true
            ? [
                {
                  problem: 'the screen saver asks for a password',
                  command: 'defaults write com.apple.screensaver askForPassword -int 0',
                },
              ]
            : []),
        ]),
    ...(displaySleepMinutes
      ? [
          {
            problem: `the display sleeps after ${displaySleepMinutes} idle minutes`,
            command: 'sudo pmset -a displaysleep 0',
          },
        ]
      : []),
  ];
}
