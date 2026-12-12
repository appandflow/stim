import { join } from 'node:path';
import { planHostedArgent } from '../plan.ts';

const iosTarget = {
  platform: 'ios' as const,
  session: '12345678-1234-1234-1234-123456789abc',
  udid: '11111111-2222-3333-4444-555555555555',
  bundleId: 'com.acme.app',
};

const artifactPath = (kind: 'screenshot' | 'recording', ext: string) => join('/host/artifacts', `${kind}-1${ext}`);

describe('planHostedArgent', () => {
  test('validates all --args occurrences and refuses -json host-path flag variants', () => {
    for (const args of [
      // Trailing --args must not mask an earlier forbidden --args key
      ['describe', '--args', '{"output":"/tmp/evil"}', '--args', '{}'],
      ['describe', '--args', '{"path":"/etc/passwd"}', '--args', '{"raw":true}'],
      // All -json flag variants for refused host-path flags
      ['screenshot', '--out-json', '"/tmp/evil.png"'],
      ['screenshot', '--output-json', '"/tmp/evil.png"'],
      ['screenshot', '--outputPath-json', '"/tmp/evil.png"'],
      ['screenshot', '--output-path-json', '"/tmp/evil.png"'],
      ['describe', '--baseline-json', '"/tmp/b.png"'],
      ['describe', '--baselinePath-json', '"/tmp/b.png"'],
      ['describe', '--baseline-path-json', '"/tmp/b.png"'],
      ['describe', '--currentPath-json', '"/tmp/c.png"'],
      ['describe', '--current-path-json', '"/tmp/c.png"'],
      ['describe', '--path-json', '"/etc/passwd"'],
      ['describe', '--file-json', '"/etc/passwd"'],
    ]) {
      const planned = planHostedArgent(iosTarget, args, { artifactPath });
      expect('refusal' in planned, `expected refusal for ${JSON.stringify(args)}`).toBe(true);
    }
  });

  test('does not inject --output on screen-recording-start (Argent v0.38.0 returns the video path on stop)', () => {
    const start = planHostedArgent(iosTarget, ['screen-recording-start'], { artifactPath, artifactExt: '.mp4' });
    if ('refusal' in start) throw new Error(start.refusal.message);
    expect(start.args).toEqual(['run', 'screen-recording-start', '--udid', iosTarget.udid]);
    expect(start.args).not.toContain('--output');
    expect(start.args).not.toContain('--out');
    expect(start.artifactOp).toEqual({ kind: 'record-start', ext: '.mp4' });

    const stop = planHostedArgent(iosTarget, ['screen-recording-stop'], {
      artifactPath,
      activeRecording: { ext: '.mp4' },
    });
    if ('refusal' in stop) throw new Error(stop.refusal.message);
    expect(stop.args).toEqual(['run', 'screen-recording-stop', '--udid', iosTarget.udid]);
    expect(stop.artifactOp).toEqual({ kind: 'record-stop', ext: '.mp4' });
  });
});
