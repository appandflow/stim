import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

export const NATIVE_ASSETS = {
  stimHost: ['stim-host.c', 'helper-service.m', 'Info.plist'],
  stimFramesHelper: [
    'WindowsFrames.cs',
    'LinuxFrames.c',
    'main.swift',
    'VideoEncoder.swift',
    'PhoneSource.swift',
    'FrameArtwork.swift',
    'MacosSource.swift',
    'DuoFrameRenderer.swift',
    'DuoHingeMonitor.swift',
    'DuoCaptureSource.swift',
  ],
  desktopSupport: [
    { source: 'Siniulator-LICENSE.txt', dest: 'Siniulator-LICENSE.txt' },
    { source: 'SimFold/main.m', dest: 'sim-fold.m' },
    { source: 'SimFold/entitlements.plist', dest: 'sim-fold.entitlements' },
  ],
  scrcpy: ['scrcpy-server', 'LICENSE', 'NOTICE'],
} as const;

export function copyNativeAssets(serverDir: string, distDir: string): void {
  const viewerDir = join(serverDir, 'share-viewer');
  const viewer = (name: string) => readFileSync(join(viewerDir, name), 'utf8');
  const desktopDir = join(serverDir, '..', '..', 'apps', 'desktop');

  const stimHostDist = join(distDir, 'stim-host');
  rmSync(stimHostDist, { recursive: true, force: true });
  mkdirSync(stimHostDist, { recursive: true });
  for (const name of NATIVE_ASSETS.stimHost) {
    copyFileSync(join(serverDir, 'host', name), join(stimHostDist, name));
  }

  const shareViewerDist = join(distDir, 'share-viewer');
  rmSync(shareViewerDist, { recursive: true, force: true });
  cpSync(viewerDir, shareViewerDist, { recursive: true });
  writeFileSync(
    join(shareViewerDist, 'not-running.html'),
    viewer('not-running.html')
      .replace('{{css}}', () => viewer('viewer.css'))
      .replace('{{logo}}', () => viewer('logo.svg').trim()),
  );

  const stimFramesDist = join(distDir, 'stim-frames');
  rmSync(stimFramesDist, { recursive: true, force: true });
  mkdirSync(stimFramesDist, { recursive: true });
  const desktop = readFileSync(join(serverDir, 'helper', 'desktop-sources.txt'), 'utf8')
    .split(/\s+/)
    .filter(Boolean);
  for (const source of [
    ...NATIVE_ASSETS.stimFramesHelper.map((name) => join(serverDir, 'helper', name)),
    ...desktop.map((path) => join(desktopDir, 'Sources', path)),
  ]) {
    copyFileSync(source, join(stimFramesDist, basename(source)));
  }
  for (const { source, dest } of NATIVE_ASSETS.desktopSupport) {
    copyFileSync(join(desktopDir, 'Support', source), join(stimFramesDist, dest));
  }

  const scrcpyDist = join(distDir, 'scrcpy');
  rmSync(scrcpyDist, { recursive: true, force: true });
  mkdirSync(scrcpyDist, { recursive: true });
  for (const name of NATIVE_ASSETS.scrcpy) {
    copyFileSync(join(serverDir, 'helper', 'scrcpy', name), join(scrcpyDist, name));
  }

  const expected = [
    ...NATIVE_ASSETS.stimHost.map((name) => join('stim-host', name)),
    ...readdirSync(viewerDir).map((name) => join('share-viewer', name)),
    join('share-viewer', 'not-running.html'),
    ...NATIVE_ASSETS.stimFramesHelper.map((name) => join('stim-frames', name)),
    ...desktop.map((path) => join('stim-frames', basename(path))),
    ...NATIVE_ASSETS.desktopSupport.map(({ dest }) => join('stim-frames', dest)),
    ...NATIVE_ASSETS.scrcpy.map((name) => join('scrcpy', name)),
  ];
  for (const rel of expected) {
    const target = join(distDir, rel);
    if (!existsSync(target)) throw new Error(`Missing copied native asset: ${target}`);
  }
}
