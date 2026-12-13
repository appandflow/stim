import { isJsonObject } from './json-file.ts';
import { hostedMacosAppSlot } from './hosted-macos.ts';

export interface HostedLinuxChoice {
  architecture: 'x64' | 'arm64' | 'arm';
  /** @pattern ^[a-zA-Z0-9._+-]{1,128}$ */
  linuxRelease: string;
}

export interface HostedLinuxState extends HostedLinuxChoice {
  /**
   * @asType integer
   * @minimum 1
   * @stimMaximum HOSTED_MACOS_APP_SLOTS
   */
  appSlot: number;
}

export function parseHostedLinuxChoice(value: unknown): HostedLinuxChoice | null {
  if (
    !isJsonObject(value) ||
    (value.architecture !== 'x64' && value.architecture !== 'arm64' && value.architecture !== 'arm') ||
    typeof value.linuxRelease !== 'string' ||
    !/^[a-zA-Z0-9._+-]{1,128}$/.test(value.linuxRelease)
  )
    return null;
  return { architecture: value.architecture, linuxRelease: value.linuxRelease };
}

export function parseHostedLinuxDevice(value: unknown): HostedLinuxState | null {
  if (!isJsonObject(value) || !hostedMacosAppSlot(value.appSlot) || Object.keys(value).length !== 3) return null;
  const choice = parseHostedLinuxChoice(value);
  return choice && { ...choice, appSlot: value.appSlot };
}
