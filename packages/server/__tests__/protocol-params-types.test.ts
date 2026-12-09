import Ajv2020 from 'ajv/dist/2020.js';
import { protocolJsonSchema, type BuildGradleArtifactQuery, type Methods } from '../src/protocol.ts';

const validator = new Ajv2020({ strict: false, validateFormats: false });
validator.addSchema(protocolJsonSchema(), 'protocol');
const acceptsRequest = validator.compile({ $ref: 'protocol#/$defs/ClientRequest' });

const sha = 'a'.repeat(64);
const uuid = '123e4567-E89B-42d3-a456-426614174000';

const androidBuild = {
  variant: 'debug',
  abi: null,
  compilerCache: 'none' as const,
  gradleBuildCache: true,
  pch: 'auto' as const,
};

const gradleInputs: BuildGradleArtifactQuery['inputs'] = { complete: true, ignored: [], outputs: ['build'] };

const artifact = { fingerprint: 'b'.repeat(64), cacheKey: 'worker-key' };

test('protocol params types agree with the wire schema across all 13 cross-field methods', () => {
  const accepted: Array<{ method: keyof Methods; params: unknown }> = [];
  const rejected: Array<{ method: keyof Methods; params: unknown }> = [];

  const accept = <M extends keyof Methods>(method: M, params: Methods[M]['params']) => {
    accepted.push({ method, params });
  };

  accept('device-host.offer', { platform: 'ios', deviceType: 'iPhone 17', runtime: '27.1' });
  accept('device-host.offer', {
    platform: 'android',
    systemImage: 'system-images;android-30;google_apis;arm64-v8a',
    deviceProfile: 'pixel_6',
  });
  accept('device-host.offer', { platform: 'macos' });
  // @ts-expect-error android forbids iOS runtime selector
  const badOfferAndroid: Methods['device-host.offer']['params'] = { platform: 'android', runtime: '27' };
  // @ts-expect-error macOS forbids all device selectors
  const badOfferMacos: Methods['device-host.offer']['params'] = { platform: 'macos', deviceType: 'invalid' };
  rejected.push({ method: 'device-host.offer', params: badOfferAndroid });
  rejected.push({ method: 'device-host.offer', params: badOfferMacos });

  accept('device-host.reserve', {
    workspace: '/client/app',
    slot: 'default',
    platform: 'ios',
    attempt: 'a1',
    deviceType: 'iPhone 17',
  });
  accept('device-host.reserve', { workspace: '/client/app', slot: 'default', platform: 'macos', attempt: 'a1' });
  // @ts-expect-error macOS reserve forbids all device selectors
  const badReserveMacos: Methods['device-host.reserve']['params'] = {
    workspace: '/client/app',
    slot: 'default',
    platform: 'macos',
    attempt: 'a1',
    deviceType: 'invalid',
  };
  // @ts-expect-error android reserve forbids iOS selectors
  const badReserveAndroid: Methods['device-host.reserve']['params'] = {
    workspace: '/client/app',
    slot: 'default',
    platform: 'android',
    attempt: 'a1',
    runtime: '27',
  };
  rejected.push({ method: 'device-host.reserve', params: badReserveMacos });
  rejected.push({ method: 'device-host.reserve', params: badReserveAndroid });

  accept('logs.query', { workspace: '/app' });
  accept('logs.query', { archive: 'app--123', sources: ['client'], level: 'error', tail: 2 });
  // @ts-expect-error logs.query requires workspace or archive
  const badLogsQueryEmpty: Methods['logs.query']['params'] = {};
  // @ts-expect-error logs.query forbids workspace and archive together
  const badLogsQueryBoth: Methods['logs.query']['params'] = { workspace: '/app', archive: 'app--123' };
  rejected.push({ method: 'logs.query', params: badLogsQueryEmpty });
  rejected.push({ method: 'logs.query', params: badLogsQueryBoth });

  accept('logs.subscribe', { workspace: '/app' });
  accept('logs.subscribe', { archive: 'app--123' });
  // @ts-expect-error logs.subscribe requires workspace or archive
  const badLogsSubEmpty: Methods['logs.subscribe']['params'] = {};
  // @ts-expect-error logs.subscribe forbids workspace and archive together
  const badLogsSubBoth: Methods['logs.subscribe']['params'] = { workspace: '/app', archive: 'app--123' };
  rejected.push({ method: 'logs.subscribe', params: badLogsSubEmpty });
  rejected.push({ method: 'logs.subscribe', params: badLogsSubBoth });

  accept('frames.subscribe', { workspace: '/app', platform: 'ios', at: 1000, video: ['h264'] });
  accept('frames.subscribe', { archive: 'app--123', platform: 'ios', at: 1000, video: ['h264'] });
  // @ts-expect-error frames.subscribe forbids workspace and archive together
  const badFramesBoth: Methods['frames.subscribe']['params'] = {
    workspace: '/app',
    archive: 'app--123',
    platform: 'ios',
  };
  // @ts-expect-error archived frames.subscribe requires at
  const badFramesArchiveNoAt: Methods['frames.subscribe']['params'] = { archive: 'app--123', platform: 'ios' };
  // @ts-expect-error archived frames.subscribe cannot be physical
  const badFramesArchivePhysical: Methods['frames.subscribe']['params'] = {
    archive: 'app--123',
    platform: 'ios',
    at: 1000,
    physical: true,
  };
  rejected.push({ method: 'frames.subscribe', params: badFramesBoth });
  rejected.push({ method: 'frames.subscribe', params: badFramesArchiveNoAt });
  rejected.push({ method: 'frames.subscribe', params: badFramesArchivePhysical });

  accept('replay.range', { workspace: '/app', platform: 'ios' });
  accept('replay.range', { archive: 'app--123', platform: 'ios' });
  // @ts-expect-error replay.range forbids workspace and archive together
  const badReplayRangeBoth: Methods['replay.range']['params'] = {
    workspace: '/app',
    archive: 'app--123',
    platform: 'ios',
  };
  // @ts-expect-error replay.range rejects macos platform
  const badReplayRangeMacos: Methods['replay.range']['params'] = { workspace: '/app', platform: 'macos' };
  rejected.push({ method: 'replay.range', params: badReplayRangeBoth });
  rejected.push({ method: 'replay.range', params: badReplayRangeMacos });

  accept('replay.keyframe', { workspace: '/app', platform: 'ios', at: 1000 });
  accept('replay.keyframe', { archive: 'app--123', platform: 'ios', at: 1000 });
  // @ts-expect-error replay.keyframe requires workspace or archive
  const badReplayKeyframeNone: Methods['replay.keyframe']['params'] = { platform: 'ios', at: 1000 };
  // @ts-expect-error replay.keyframe forbids workspace and archive together
  const badReplayKeyframeBoth: Methods['replay.keyframe']['params'] = {
    workspace: '/app',
    archive: 'app--123',
    platform: 'ios',
    at: 1000,
  };
  rejected.push({ method: 'replay.keyframe', params: badReplayKeyframeNone });
  rejected.push({ method: 'replay.keyframe', params: badReplayKeyframeBoth });

  accept('input.touch', { session: 'control-session', phase: 'down', x: 0.25, y: 0.75, duoRevision: uuid });
  accept('input.touch', {
    session: 'control-session',
    phase: 'down',
    x: 0.25,
    y: 0.75,
    x2: 0.75,
    y2: 0.25,
    display: 0,
  });
  // @ts-expect-error duoRevision is mutually exclusive with display
  const badTouchDisplay: Methods['input.touch']['params'] = {
    session: 'control-session',
    phase: 'down',
    x: 0.25,
    y: 0.75,
    duoRevision: uuid,
    display: 0,
  };
  // @ts-expect-error duoRevision is mutually exclusive with x2
  const badTouchSecondFinger: Methods['input.touch']['params'] = {
    session: 'control-session',
    phase: 'down',
    x: 0.25,
    y: 0.75,
    duoRevision: uuid,
    x2: 0.75,
  };
  rejected.push({ method: 'input.touch', params: badTouchDisplay });
  rejected.push({ method: 'input.touch', params: badTouchSecondFinger });

  accept('device-host.input.touch', {
    session: 'control-session',
    phase: 'down',
    x: 0.25,
    y: 0.75,
    duoRevision: uuid,
  });
  // @ts-expect-error duoRevision is mutually exclusive with display
  const badHostedTouchDisplay: Methods['device-host.input.touch']['params'] = {
    session: 'control-session',
    phase: 'down',
    x: 0.25,
    y: 0.75,
    duoRevision: uuid,
    display: 0,
  };
  // @ts-expect-error duoRevision is mutually exclusive with y2
  const badHostedTouchY2: Methods['device-host.input.touch']['params'] = {
    session: 'control-session',
    phase: 'down',
    x: 0.25,
    y: 0.75,
    duoRevision: uuid,
    y2: 0.25,
  };
  rejected.push({ method: 'device-host.input.touch', params: badHostedTouchDisplay });
  rejected.push({ method: 'device-host.input.touch', params: badHostedTouchY2 });

  accept('build.offer', {
    repo: 'app-1',
    reactNativeArtifact: {
      project: '',
      fingerprint: 'native-inputs',
      platform: 'android',
      isExpo: false,
      toolchain: { stimBuild: 'b1', jdk: '17' },
      android: androidBuild,
    },
  });
  accept('build.offer', {
    repo: 'app-1',
    native: 'gradle',
    gradleArtifact: { project: '', sourceDigest: sha, inputs: gradleInputs, android: androidBuild },
  });
  const badOfferMissingJdk: Methods['build.offer']['params'] = {
    repo: 'app-1',
    reactNativeArtifact: {
      project: '',
      fingerprint: 'native-inputs',
      platform: 'android',
      isExpo: false,
      // @ts-expect-error android React Native artifact query requires jdk in toolchain
      toolchain: { stimBuild: 'b1' },
      android: androidBuild,
    },
  };
  const badOfferBothIdentities: Methods['build.offer']['params'] = {
    repo: 'app-1',
    reactNativeArtifact: {
      project: '',
      fingerprint: 'native-inputs',
      platform: 'android',
      isExpo: false,
      // @ts-expect-error toolchain requires exactly one of stimBuild or compat
      toolchain: { stimBuild: 'b1', compat: 1, jdk: '17' },
      android: androidBuild,
    },
  };
  const badOfferMixedOptions: Methods['build.offer']['params'] = {
    repo: 'app-1',
    reactNativeArtifact: {
      project: '',
      fingerprint: 'native-inputs',
      platform: 'android',
      isExpo: false,
      toolchain: { stimBuild: 'b1', jdk: '17' },
      android: androidBuild,
      // @ts-expect-error the other platform's options block is refused
      ios: {
        runtime: '27.0',
        configuration: 'Debug',
        scheme: null,
        projectPath: 'a.xcodeproj',
        optimizations: { compilationCache: true, swiftCompilationCache: null, prefixMapping: true },
      },
    },
  };
  rejected.push({ method: 'build.offer', params: badOfferMixedOptions });
  rejected.push({ method: 'build.offer', params: badOfferMissingJdk });
  rejected.push({ method: 'build.offer', params: badOfferBothIdentities });

  accept('build.start', {
    repo: 'example-app',
    project: 'apps/mobile',
    platform: 'macos',
    fingerprint: 'abc123',
    stimBuild: 'build-1',
    macos: { product: 'App', infoPlist: 'Info.plist', bundleId: 'dev.example.app' },
  });
  accept('build.start', {
    repo: 'app-1',
    project: '',
    platform: 'android',
    fingerprint: null,
    stimBuild: 'b1',
    compat: 3,
    configuration: null,
    scheme: null,
    runtime: null,
    packageName: null,
    isExpo: false,
    optimizations: null,
    android: { variant: 'freeRelease', abi: null, gradleBuildCache: true, pch: 'auto', compilerCache: 'none' },
    native: { provider: 'gradle', sourceDigest: sha, inputs: { complete: true, ignored: [], outputs: ['app/build'] } },
  });
  // @ts-expect-error null fingerprint is only valid with native gradle provider
  const badBuildStartNullWithoutGradle: Methods['build.start']['params'] = {
    repo: 'app-1',
    project: '',
    platform: 'android',
    fingerprint: null,
    stimBuild: 'b1',
    configuration: null,
    scheme: null,
    runtime: null,
    packageName: null,
    isExpo: false,
    optimizations: null,
  };
  const badBuildStartGradleStringFp: Methods['build.start']['params'] = {
    repo: 'app-1',
    project: '',
    platform: 'android',
    fingerprint: 'fake-reusable-identity',
    stimBuild: 'b1',
    configuration: null,
    scheme: null,
    runtime: null,
    packageName: null,
    isExpo: false,
    optimizations: null,
    native: {
      provider: 'gradle',
      sourceDigest: sha,
      // @ts-expect-error native gradle provider requires null fingerprint
      inputs: { complete: true as const, ignored: [], outputs: ['app/build'] },
    },
  };
  // @ts-expect-error macOS build.start requires macos options
  const badBuildStartMacosMissingOptions: Methods['build.start']['params'] = {
    repo: 'example-app',
    project: 'apps/mobile',
    platform: 'macos',
    fingerprint: 'abc123',
    stimBuild: 'build-1',
  };
  rejected.push({ method: 'build.start', params: badBuildStartNullWithoutGradle });
  rejected.push({ method: 'build.start', params: badBuildStartGradleStringFp });
  rejected.push({ method: 'build.start', params: badBuildStartMacosMissingOptions });

  accept('build.cached-artifact', {
    repo: 'app-1',
    artifact,
    reactNativeArtifact: {
      project: '',
      fingerprint: 'native-inputs',
      platform: 'android',
      isExpo: false,
      toolchain: { stimBuild: 'b1', jdk: '17' },
      android: androidBuild,
    },
  });
  const badCachedMissingJdk: Methods['build.cached-artifact']['params'] = {
    repo: 'app-1',
    artifact,
    reactNativeArtifact: {
      project: '',
      fingerprint: 'native-inputs',
      platform: 'android',
      isExpo: false,
      // @ts-expect-error android React Native artifact query requires jdk in toolchain
      toolchain: { stimBuild: 'b1' },
      android: androidBuild,
    },
  };
  const badCachedNullVariant: Methods['build.cached-artifact']['params'] = {
    repo: 'app-1',
    artifact,
    gradleArtifact: {
      project: '',
      sourceDigest: sha,
      inputs: gradleInputs,
      // @ts-expect-error gradleArtifact requires a non-null resolved variant
      android: { ...androidBuild, variant: null },
    },
  };
  rejected.push({ method: 'build.cached-artifact', params: badCachedMissingJdk });
  rejected.push({ method: 'build.cached-artifact', params: badCachedNullVariant });

  accept('share.start', { workspace: '/app', platform: 'ios', control: true });
  // @ts-expect-error share.start accepts only ios or android
  const badSharePlatform: Methods['share.start']['params'] = { workspace: '/app', platform: 'macos' };
  // @ts-expect-error share.start requires workspace
  const badShareMissingWorkspace: Methods['share.start']['params'] = { platform: 'ios' };
  rejected.push({ method: 'share.start', params: badSharePlatform });
  rejected.push({ method: 'share.start', params: badShareMissingWorkspace });

  for (const { method, params } of accepted) {
    expect(acceptsRequest({ id: 1, method, params }), `expected schema to accept ${method}`).toBe(true);
  }
  for (const { method, params } of rejected) {
    expect(acceptsRequest({ id: 1, method, params }), `expected schema to reject ${method}`).toBe(false);
  }
});
