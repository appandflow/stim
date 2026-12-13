import { isJsonObject } from './json-file.ts';
import { hostedMacosAppSlot } from './hosted-macos.ts';

export interface HostedWindowsChoice {
  architecture: 'x64' | 'arm64' | 'ia32';
  /** @pattern ^\d+(\.\d+){1,3}$ */
  windowsVersion: string;
}

export interface HostedWindowsState extends HostedWindowsChoice {
  /**
   * @asType integer
   * @minimum 1
   * @stimMaximum HOSTED_MACOS_APP_SLOTS
   */
  appSlot: number;
}

export function parseHostedWindowsChoice(value: unknown): HostedWindowsChoice | null {
  if (
    !isJsonObject(value) ||
    (value.architecture !== 'x64' && value.architecture !== 'arm64' && value.architecture !== 'ia32') ||
    typeof value.windowsVersion !== 'string' ||
    !/^\d+(\.\d+){1,3}$/.test(value.windowsVersion)
  )
    return null;
  return { architecture: value.architecture, windowsVersion: value.windowsVersion };
}

export function parseHostedWindowsDevice(value: unknown): HostedWindowsState | null {
  if (!isJsonObject(value) || !hostedMacosAppSlot(value.appSlot) || Object.keys(value).length !== 3) return null;
  const choice = parseHostedWindowsChoice(value);
  return choice && { ...choice, appSlot: value.appSlot };
}
