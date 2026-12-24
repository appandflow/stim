import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { LOG_ROTATE_BYTES } from '@stim-cli/core';
import { daemonNdjsonFile } from '@stim-cli/core/state';
import { compareVersions } from '../../bin/route.mjs';
import { createNdjsonWriter } from '../ndjson.ts';
import type { Promotion, PromotionResult } from './promote.ts';
import { readManifest, type Current } from './store.ts';

function packageVersion(entry: string): string | null {
  try {
    return String(JSON.parse(readFileSync(join(dirname(dirname(entry)), 'package.json'), 'utf8')).version);
  } catch {
    return null;
  }
}

function bundleVersion(app: string): string | null {
  try {
    const plist = readFileSync(join(app, 'Contents', 'Info.plist'), 'utf8');
    return /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]*)<\/string>/.exec(plist)?.[1] ?? null;
  } catch {
    return null;
  }
}

/** The copy of stim that asked: the script this process runs, its package version, and the Stim Desktop that ran it. */
function requester(env: NodeJS.ProcessEnv): Record<string, unknown> {
  let path = process.argv[1] ?? process.execPath;
  try {
    path = realpathSync(path);
  } catch {}
  const app = env.STIM_DESKTOP_APP;
  return {
    path,
    version: packageVersion(path),
    ppid: process.ppid,
    ...(app ? { desktopApp: app, desktopVersion: bundleVersion(app) } : {}),
  };
}

/**
 * Logs one engine request to `daemon.ndjson`: who asked (`setBy` and the requesting copy), from which build to which,
 * and the outcome. A move to an older version is a warn record. Never throws.
 */
export function recordEngineRequest(promotion: Promotion, from: Current | null, result: PromotionResult): void {
  try {
    const build = 'flipped' in result ? result.flipped : 'staged' in result ? result.staged : null;
    const to = build ? (readManifest(join(promotion.root, build))?.version ?? null) : null;
    const downgrade = Boolean(from && to && (compareVersions(to, from.version) ?? 0) < 0);
    const outcome =
      'flipped' in result
        ? `switched to ${to}`
        : 'staged' in result
          ? `staged ${to}`
          : 'refused' in result
            ? `refused: ${result.refused}`
            : 'busy';
    const log = createNdjsonWriter(daemonNdjsonFile(), { maxBytes: LOG_ROTATE_BYTES });
    log.write({
      src: 'engine',
      level: downgrade ? 'warn' : 'info',
      event: 'engine_switch_requested',
      msg: `${promotion.setBy} asked to move the engine from ${from?.version ?? 'none'}: ${outcome}${downgrade ? '; a downgrade' : ''}`,
      setBy: promotion.setBy,
      request: promotion.source,
      from: from ? { version: from.version, build: from.build } : null,
      to: to && build ? { version: to, build } : null,
      outcome: Object.keys(result)[0],
      downgrade,
      requester: requester(promotion.ctx.env),
      ...(promotion.pinReason ? { pinReason: promotion.pinReason } : {}),
    });
    log.close();
  } catch {}
}
