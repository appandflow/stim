import type { ScreenLockSettings } from '@stim-cli/core/protocol';
import { screenLockWarnings } from '@stim-cli/core/state';

export function screenLockReport(settings: ScreenLockSettings): { detail: string; fix: string } | null {
  const warnings = screenLockWarnings(settings);
  if (warnings.length === 0) return null;
  const problems = warnings.map(({ problem }) => problem).join('; ');
  return {
    detail: `Found: ${problems}. While the screen is locked or no display is active, \`stim macos --remote\` skips or refuses that Mac.`,
    fix: `Tell the user, and do not change these yourself: they weaken that Mac's security. If the user accepts an unlocked Mac, they run there: ${warnings.map(({ command }) => `\`${command}\``).join('; ')}`,
  };
}
