import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { getExecutor, resetExecutor, setExecutor } from '../exec.ts';
import {
  EMBEDDED_PROFILE,
  findSigningIdentities,
  gateAppForDevice,
  gateProfileForDevice,
  readEmbeddedProfile,
  resealBundle,
  sealAppForDevice,
  type ResealFailure,
  type ResealMode,
  type ResealSuccess,
  type SigningGateOptions,
} from '../engine/ios-signing.ts';
import { certificateCommonName, type SigningIdentity, type SigningRefusalCode } from '../engine/ios-profile.ts';

const PHONE = '00008030-001A2B3C4D5E802E';
const STRANGER = '00008101-999999999999999E';
const JANE = 'Apple Development: Jane Fixture (TEAMID5678)';

function fixture(name: string): string {
  return readFileSync(new URL(`./fixtures/ios-signing/${name}`, import.meta.url), 'utf-8');
}

const BEFORE_EXPIRY = Date.parse('2026-09-01T00:00:00Z');

const SCRATCH_INFO_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>com.stimcli.scratch</string>
<key>CFBundleExecutable</key><string>Scratch</string>
<key>CFBundleName</key><string>Scratch</string>
<key>CFBundleVersion</key><string>1</string>
<key>CFBundlePackageType</key><string>APPL</string>
</dict></plist>
`;

const SCRATCH_ENTITLEMENTS = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>get-task-allow</key><true/>
<key>keychain-access-groups</key><array><string>TEAMID5678.*</string></array>
</dict></plist>
`;

const AD_HOC: SigningIdentity = { sha1: '', name: '-' };

describe('the re-seal primitive against the real codesign and security', { timeout: 60_000 }, () => {
  beforeAll(() => {
    if (process.platform !== 'darwin')
      throw new Error('Compatibility requires macOS with codesign, security, clang and openssl.');
    for (const tool of ['codesign', 'security', 'clang', 'openssl']) {
      if (!getExecutor().findExecutable(tool)) throw new Error(`Missing required tool: ${tool}`);
    }
  });

  let dir: string;
  let appPath: string;

  function writeScratchApp(): void {
    appPath = join(dir, 'Scratch.app');
    mkdirSync(appPath, { recursive: true });
    writeFileSync(join(dir, 'main.c'), 'int main(void) { return 0; }\n');
    writeFileSync(join(appPath, 'Info.plist'), SCRATCH_INFO_PLIST);
    writeFileSync(join(dir, 'entitlements.plist'), SCRATCH_ENTITLEMENTS);
    writeFileSync(join(appPath, 'ip.txt'), '10.0.0.132:8081');
    const exec = getExecutor();
    exec.runFile('clang', ['-o', join(appPath, 'Scratch'), join(dir, 'main.c')], { timeoutMs: 60_000 });
    exec.runFile(
      'codesign',
      ['--force', '--sign', '-', '--entitlements', join(dir, 'entitlements.plist'), '--timestamp=none', appPath],
      { timeoutMs: 60_000 },
    );
  }

  function sealIsValid(): boolean {
    return getExecutor().runFileQuiet('codesign', ['--verify', '--strict', appPath], { timeoutMs: 60_000 }) !== null;
  }

  function entitlementsOf(): string {
    return getExecutor().runFile('codesign', ['-d', '--entitlements', '-', '--xml', appPath], { timeoutMs: 60_000 });
  }

  beforeEach(() => {
    resetExecutor();
    dir = mkdtempSync(join(tmpdir(), 'stim-reseal-'));
    writeScratchApp();
  });

  afterEach(() => {
    resetExecutor();
    rmSync(dir, { recursive: true, force: true });
  });

  test('rewriting a sealed resource really does break the seal, which is why the re-seal exists', () => {
    expect(sealIsValid()).toBe(true);
    writeFileSync(join(appPath, 'ip.txt'), '192.168.1.42:8085');
    expect(sealIsValid()).toBe(false);
  });

  test('the preferred form re-seals a mutated bundle and carries its entitlements over verbatim', async () => {
    const before = entitlementsOf();
    writeFileSync(join(appPath, 'ip.txt'), '192.168.1.42:8085');
    expect(sealIsValid()).toBe(false);

    const result = await resealBundle({ appPath, identity: AD_HOC });
    expect(result).toEqual({ ok: true, identity: AD_HOC, mode: 'preserve-metadata' });
    expect(sealIsValid()).toBe(true);
    expect(entitlementsOf()).toBe(before);
    expect(readFileSync(join(appPath, 'ip.txt'), 'utf-8')).toBe('192.168.1.42:8085');
    expect(entitlementsOf()).toContain('keychain-access-groups');
  });

  test('the entitlements fallback re-seals for real when --preserve-metadata is rejected', async () => {
    const real = getExecutor();
    const before = entitlementsOf();
    writeFileSync(join(appPath, 'ip.txt'), '192.168.1.42:8085');
    setExecutor({
      async runFileAsync(file: string, args: string[], opts?: unknown) {
        if (file === 'codesign' && args.some((a) => a.startsWith('--preserve-metadata='))) {
          throw Object.assign(new Error('codesign: unknown option --preserve-metadata'), {
            stderr: 'codesign: unknown option --preserve-metadata',
          });
        }
        return real.runFileAsync(file, args, opts as never);
      },
    });

    const result = await resealBundle({ appPath, identity: AD_HOC });
    resetExecutor();
    expect(result).toEqual({ ok: true, identity: AD_HOC, mode: 'entitlements' });
    expect(sealIsValid()).toBe(true);
    expect(entitlementsOf()).toBe(before);
  });

  test('a bundle codesign will not sign reports STIM_CODESIGN_FAILED with the real stderr', async () => {
    const result = await resealBundle({ appPath: join(dir, 'Missing.app'), identity: AD_HOC });
    expect(result.ok).toBe(false);
    expect(result).toMatchObject({ code: 'STIM_CODESIGN_FAILED' });
    expect('lastLines' in result && result.lastLines.join(' ')).toMatch(/Missing\.app/);
  });

  test('readEmbeddedProfile decodes a real CMS-wrapped profile without importing its signer into the keychain', async () => {
    const exec = getExecutor();
    const key = join(dir, 'signer.key');
    const pem = join(dir, 'signer.pem');
    exec.runFile(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-keyout',
        key,
        '-out',
        pem,
        '-days',
        '30',
        '-nodes',
        '-subj',
        `/CN=${JANE}/OU=TEAMID5678/O=Fixture Inc/C=US`,
      ],
      { timeoutMs: 60_000 },
    );
    const plist = join(dir, 'profile.plist');
    writeFileSync(plist, fixture('development-profile.plist'));
    exec.runFile(
      'openssl',
      [
        'smime',
        '-sign',
        '-nodetach',
        '-binary',
        '-in',
        plist,
        '-signer',
        pem,
        '-inkey',
        key,
        '-outform',
        'DER',
        '-out',
        join(appPath, EMBEDDED_PROFILE),
      ],
      { timeoutMs: 60_000 },
    );

    const read = await readEmbeddedProfile(appPath);
    expect(read.present).toBe(true);
    expect(read.profile?.provisionedDevices).toContain(PHONE);
    expect(read.profile?.expirationDate?.toISOString()).toBe('2027-06-01T12:00:00.000Z');
    expect(certificateCommonName(read.profile?.certificates[0])).toBe(JANE);
    const sha1 = exec
      .runFile('openssl', ['x509', '-noout', '-fingerprint', '-sha1', '-in', pem], { timeoutMs: 60_000 })
      .replace(/^.*=/, '')
      .replace(/:/g, '')
      .trim();
    expect(exec.runFile('security', ['find-certificate', '-a', '-Z'], { timeoutMs: 60_000 })).not.toContain(sha1);
  }, 60_000);

  test('an app with no embedded.mobileprovision reads as absent rather than throwing', async () => {
    expect(await readEmbeddedProfile(appPath)).toEqual({ present: false, profile: null });
  });

  test('a profile that is not CMS at all reads as present but undecodable', async () => {
    writeFileSync(join(appPath, EMBEDDED_PROFILE), 'not a CMS blob');
    expect(await readEmbeddedProfile(appPath)).toEqual({ present: true, profile: null });
  });

  test('gateAppForDevice refuses a bundle with no profile, without reaching codesign', async () => {
    const options: SigningGateOptions = { appPath, udid: PHONE, configuration: 'Release' };
    const gated = await gateAppForDevice(options);
    expect(gated).toMatchObject({ ok: false, code: 'STIM_NO_PROFILE' });
    expect(sealIsValid()).toBe(true);
  });

  test('sealAppForDevice returns the gate refusal with no lines, so a caller can print one shape', async () => {
    const failure = (await sealAppForDevice({ appPath, udid: PHONE })) as ResealFailure;
    expect(failure.ok).toBe(false);
    const codes: SigningRefusalCode[] = [
      'STIM_NO_PROFILE',
      'STIM_PROFILE_MISMATCH',
      'STIM_NO_SIGNING_IDENTITY',
      'STIM_CODESIGN_FAILED',
    ];
    expect(codes).toContain(failure.code);
    expect(failure.lastLines).toEqual([]);
  });

  test('sealAppForDevice refuses a real profile that does not name the target phone', async () => {
    const exec = getExecutor();
    const key = join(dir, 'signer.key');
    const pem = join(dir, 'signer.pem');
    exec.runFile(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-keyout',
        key,
        '-out',
        pem,
        '-days',
        '30',
        '-nodes',
        '-subj',
        `/CN=${JANE}/OU=TEAMID5678/O=Fixture Inc/C=US`,
      ],
      { timeoutMs: 60_000 },
    );
    const plist = join(dir, 'profile.plist');
    writeFileSync(plist, fixture('development-profile.plist'));
    exec.runFile(
      'openssl',
      [
        'smime',
        '-sign',
        '-nodetach',
        '-binary',
        '-in',
        plist,
        '-signer',
        pem,
        '-inkey',
        key,
        '-outform',
        'DER',
        '-out',
        join(appPath, EMBEDDED_PROFILE),
      ],
      { timeoutMs: 60_000 },
    );

    const refused = await sealAppForDevice({ appPath, udid: STRANGER, now: BEFORE_EXPIRY });
    expect(refused).toMatchObject({ ok: false, code: 'STIM_PROFILE_MISMATCH' });
    expect('reason' in refused && refused.reason).toContain(STRANGER);
  }, 60_000);

  test('a successful re-seal reports which of the two forms sealed it', async () => {
    writeFileSync(join(appPath, 'ip.txt'), '192.168.1.42:8085');
    const sealed = (await resealBundle({ appPath, identity: AD_HOC })) as ResealSuccess;
    const modes: ResealMode[] = ['preserve-metadata', 'entitlements', 'no-entitlements'];
    expect(modes).toContain(sealed.mode);
    expect(sealed.identity).toEqual(AD_HOC);
  });

  test('gateProfileForDevice decodes the real profile and never asks the keychain', async () => {
    const exec = getExecutor();
    const key = join(dir, 'gate.key');
    const pem = join(dir, 'gate.pem');
    exec.runFile(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-keyout',
        key,
        '-out',
        pem,
        '-days',
        '30',
        '-nodes',
        '-subj',
        `/CN=${JANE}/OU=TEAMID5678/O=Fixture Inc/C=US`,
      ],
      { timeoutMs: 60_000 },
    );
    const plist = join(dir, 'gate-profile.plist');
    writeFileSync(plist, fixture('development-profile.plist'));
    exec.runFile(
      'openssl',
      [
        'smime',
        '-sign',
        '-nodetach',
        '-binary',
        '-in',
        plist,
        '-signer',
        pem,
        '-inkey',
        key,
        '-outform',
        'DER',
        '-out',
        join(appPath, EMBEDDED_PROFILE),
      ],
      { timeoutMs: 60_000 },
    );

    const calls: string[][] = [];
    const real = getExecutor();
    setExecutor({
      async runFileAsync(file: string, args: string[], opts?: Record<string, unknown>) {
        calls.push([file, ...args]);
        return real.runFileAsync(file, args, opts as never);
      },
    });
    let gated;
    try {
      gated = await gateProfileForDevice({ appPath, udid: PHONE, now: BEFORE_EXPIRY });
    } finally {
      resetExecutor();
    }
    expect(gated).toMatchObject({ ok: true });
    expect(calls.some((c) => c.includes('smime'))).toBe(true);
    expect(calls.some((c) => c.includes('find-identity'))).toBe(false);
    expect(sealIsValid()).toBe(false);
  }, 60_000);

  test('findSigningIdentities parses whatever this machine really has in its keychain', async () => {
    for (const identity of await findSigningIdentities()) {
      expect(identity.sha1).toMatch(/^[0-9A-F]{40}$/);
      expect(identity.name.length).toBeGreaterThan(0);
    }
  });
});
