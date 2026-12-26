import { RECENT_LAUNCH_MS } from '../status.ts';
import type { GuideTopic } from './types.ts';

const facts: GuideTopic = {
  summary:
    'The --json payloads: `start`, `ios`, `android`, `web`, `ios|android --plan`, `reload`, `revive`, `stop`, `status`, `doctor`, `device lock`/`unlock`, `device location|permission|push|network`, `gc`, and the error contract',
  preamble: () => `SLOTS
Named ios/android runs add slot to their JSON facts. Default-run fields remain
compatible. status adds a slots array per environment with each named slot's
ios/android device facts; top-level ios/android still describe default.
Named collector, lease-holder, and launch keys use platform:slot internally.

FACTS CONTRACT

\`start\`, \`ios\`, \`android\`, \`web\`, \`reload\`, \`revive\`, \`stop\`, \`status\`, \`stats\`, \`doctor\`,
\`gc\`, \`device lock\`/\`device unlock\`, and \`device location|permission|push|network\` each print exactly ONE line of JSON on
stdout for \`--json\`. Every other line goes to stderr, so it is always safe
to pipe. \`logs --json\` is the one exception: it is NDJSON, one record per
line by design (see \`guide logs\`), not this single-payload contract.
Progress goes there too, in JSON mode as well: one line per phase, a label then
the step, as native builds print it. An acting \`gc\` prints the phases of the
stimd pass it runs and a summary line; joining a pass already under way, it
prints the rest of that pass's lines, or only the actions when the pass is
stimd's own.

status adds archived (newest first, bounded by archive.maxCount) and
archivedUsage { count, bytes, byKind: { logs, recordings, agentActions, record } }.
Each archive carries id, projectRoot, project, workspace, worktree facts,
removedAt, removedBy, lastUsedAt, builds, agents, bytes, expires and version.
When the worktree folder was already gone, as when gc prunes a dead project,
the worktree facts come from the pull request cache of that gone worktree
when Stim cached one: branch, head and pullRequest, with merged true only when
that pull request merged and null otherwise; repository and subject are null.
Without a cached entry every worktree fact is null.
Archive builds is a summary { count, last, lastErrorCount }. With read access,
server archive.detail { archive: id } returns live-shaped builds and recordings
{ platform, slot, spans } for each retained recording slot with footage.
replacedBy is the live environment path when its canonical root matches.
Older producers may omit both fields.
Plain status prints Archived: <count> workspace(s), <size> when count is positive;
status --watch reuses archive reads until archive changes and emits no duplicates.

status's unprovisionedWorktrees lists the linked worktrees with no Stim
environment in every repository with a registered environment, plus the
repository status runs from. A worktree counts as having an
environment when one is registered at it or inside it. Each entry is
{ path, branch, repository, git }; repository is the main checkout, or the git
directory of a bare repository. status lists worktrees from git's own worktree
records, and on macOS runs no git in a worktree with no environment under a
protected folder such as ~/Documents, so listing it raises no privacy prompt.
\`worktree warm\` registers the app it prepares, before it copies: the
nearest React Native or Expo app above where it runs when that is below the
worktree root; else the one app the source checkout has registered, at the
same path in this worktree; else the worktree root when it is the app. A warm
that finds none registers nothing and says so on stderr, and \`start\`, \`ios\`,
\`android\` and \`doctor\` register the app later. An environment's worktree is the linked worktree it is
registered at or inside.

Each worktree entry, in unprovisionedWorktrees and in an environment's
worktree, carries git:

  git          { changed, untracked, upstream, ahead, behind, mergedInto }, or
               null when git fails or does not answer within 3 s, or the
               worktree has no environment and sits in ~/Desktop, ~/Documents,
               ~/Downloads, iCloud Drive, ~/Library/CloudStorage or /Volumes,
               which status does not open on macOS; one-shot status also
               leaves it null for a worktree with no live environment and
               for every unprovisioned worktree
  changed      tracked paths with staged or unstaged changes, conflicts included
  untracked    untracked entries as git status lists them; a new directory
               counts once
  upstream     the branch's upstream, such as "origin/feat/x", or null
  ahead        commits on HEAD and not on upstream; null with no upstream, or
  behind       when the upstream branch no longer exists
  mergedInto   "origin/<default>" when gc would call the branch merged, judged
               from local refs without fetching, else null

status runs \`git status --porcelain=v2 --branch\` in the worktrees it reads,
six git calls at a time, and caches the merge verdict by HEAD and default-branch commit
under $STIM_HOME/git-merge. One call starts no new merge check 250 ms after
its first; later calls judge the rest, and until then a verdict for the same
HEAD at an older default-branch commit stands in; a check that timed out
is retried after 5 minutes. \`status --watch\` reuses a worktree's git read
until its index, HEAD, reflog or the branch, upstream or default-branch refs
change, and for at most 60 s, or up to 5 minutes in a worktree that has been clean
at the same HEAD for that long. A file edit, creation or deletion that is not staged
shows once that time is over. One-shot status reads git only
for live environments; \`status --watch\` reads every worktree. Plain status prints "git: 2 changed, 1 untracked, ahead 3" under
each environment it read, and the same after each worktree with no environment under \`--watch\`.

The paired phone's Work sheet can open changed and untracked files. File lists and selected patches load on
demand, not through status. The read-only preview is capped at 200 files per
list and 256 KiB per patch response; binary and unavailable files are labeled. Active Git clean/process filters
(including Git LFS) refuse without running those commands.

A worktree entry also carries pullRequest, the GitHub pull request of its
branch and HEAD, once \`status --watch\` has looked it up:

  pullRequest     { number, url, title, state, checks, reviewDecision,
                  checkedAt }, null when GitHub has none for the branch and
                  HEAD, absent when never looked up: gh missing or signed
                  out, no GitHub remote, or status could not read the
                  worktree's git. A later gh failure keeps the last answer.
  state           "open", "draft", "merged" or "closed"
  checks          { passing, failing, pending } counts of the head commit's
                  check runs and commit statuses, or null when it has none
  reviewDecision  "approved", "changes-requested", "review-required" or null
  checkedAt       when Stim last asked GitHub

A worktree entry with git also carries gitChip, the git chip Stim Desktop and
the phone app show for it:

  gitChip   { parts, ci }
  parts     in order: { kind: "arrows", ahead, behind } when either is above
            0; { kind: "changed", count } of changed plus untracked entries;
            { kind: "merged", into } when mergedInto is set and the pull
            request is not merged; { kind: "no-upstream" } when the branch is
            not merged and upstream is null
  ci        "failing" when a check fails, else "pending" when one is pending,
            else "passing" when one passes; null without a pull request or
            checks

\`status --watch\` asks GitHub off its refresh path, through the same gh api
graphql lookup gc uses, one call per repository, for a worktree whose lookup
is over 5 minutes old or whose branch or HEAD moved. It runs git in the
repository, never in the worktree. It caches each answer
under $STIM_HOME/pull-requests, which one-shot status only reads, and never
warns when gh is unavailable. That cache is the one every pull request lookup
shares: stim-server's finished-worktree notifications read it while it is under
5 minutes old and ask GitHub only for the rest, and gc and \`worktree remove\`
write their answers to it.

status's remoteDevices lists each environment's recorded billable remote
session (EAS Simulator or DeviceRouter). The session is billable while it runs,
and it makes the environment live. EAS stops its session after
remote.easMaxDurationMinutes (default 30); DeviceRouter caps each booking with
remote.deviceRouterMaxMinutes (default 15) and remote.deviceRouterMaxUsd
(default 1). status reads only local records; it does not query the remote
backend, so a session the provider already stopped stays listed until the next
run replaces it or stop clears it. A session records an expiry (ready time plus
cap plus 5 minutes for EAS, or the broker deadline for DeviceRouter). Once it
has passed, status stops listing the session; EAS cleanup clears expired records
without eas-cli, while DeviceRouter teardown still runs \`agent-device
disconnect --shutdown\` to clear local connection state. A record with no expiry
stays listed.

  remoteDevices   [{ platform, backend, sessionId, state, startedAt,
                  webPreviewUrl }], empty when the workspace has none
  backend         "eas" or "devicerouter"
  state           "claimed"    Stim owns this session (EAS ledger claim or
                               confirmed DeviceRouter booking)
                  "unclaimed"  the EAS ledger has no claim for this workspace;
                               \`stop\` still ends the recorded session
                  "unknown"    the EAS ledger could not be read, or a
                               DeviceRouter booking is still pending confirmation
  webPreviewUrl   the browser page showing the remote screen, recorded when
                  Stim created the session, or null

Plain status prints one "remote <platform>: <EAS|DeviceRouter> session <id>
billable" line per session, with the preview URL when present.

status's physicalDevices lists each physical phone or tablet the environment
holds an unexpired lease on, from \`ios --device\`, \`android --device\` or
\`device lock\`, in every slot. A run lease ends with its run, so a phone
stays listed after the run only while \`device lock\` holds it. A
simulator or emulator lease is not listed. The field is absent when the
workspace leases no physical device.

  physicalDevices  [{ platform, slot, id, name, model, owned, physical,
                   connection, lease }]
  id               the UDID or adb serial
  name             the device's own name, else the name the lease recorded
  model            devicectl's marketing name ("iPhone 12 Pro"), null when
                   unread, or the Android model the lease recorded
  owned            always false: Stim uses a physical device, never owns it
  physical         always true
  connection       "connected"     devicectl can reach the phone, or adb lists
                                   the serial as device
                   "disconnected"  the tool answered without it
                   "unknown"       the tool could not be read in time
                   status reuses one devicectl or adb listing for 30 s
                   under \`status --watch\`
  lease            { holder, kind, grantedAt, expiresAt }: holder is the
                   workspace path, kind "declared" (device lock) or "run"

Plain status prints "ios: Old iPhone (physical, iPhone 12 Pro) connected --
leased until <time>" for each one.`,
  sections: {
    payloads: {
      summary:
        'every field of the start, ios, android, macos, web, reload, revive and worktree list payloads, the error contract, the device rules',
      body: () => `  worktree list --json is a separate payload:
    { scope: "repository" | "machine", daemonMode: "on" | "report" | "off",
      repositories: [{ repository, checkedAt, oldestCheckedAt,
      worktrees: [{ path, branch, idleDays, realBytes, apparentBytes, partial?,
        measuredAt, stale?, measuring?, willRemove, reason, detail, checkedAt, old, large }],
      summary: Summary }], total: Summary }
    Summary = { count, realBytes, realPartial?, unmeasured, stale,
      oldestStaleMeasuredAt, unchecked, removeBytes, removePartial?, keptBytes,
      keptPartial?, kept: [{ reason, count, realBytes, partial? }] }
    Paths are absolute. Unknown values are null; reason is the kept gc code or removal-off.
    Repository checkedAt/oldestCheckedAt are the newest/oldest observation times
    (--all), or now (current check); null when never checked. --all uses saved
    observations; unchecked worktrees have willRemove null.
    Real size sums node_modules, Pods and the rest's private bytes, or one whole walk's (APFS, ext4, btrfs or XFS),
    unknown when unavailable; apparent size is allocated bytes. partial and the
    *Partial fields mark lower bounds. Neither includes Stim workspace data outside the checkout.
    measuredAt is when its oldest measured part was walked; stale: a saved size past
    its freshness rule, still in the totals; measuring: being measured after this call.

  stim start --json

  port            the Metro port RESERVED for this workspace
  supervisorPid   the pid of the dev server stimd runs, or NULL when a dev
                  server was already answering that Stim did not start
  mode            "bare-inproc" | "expo-child" | "repack-child" |
                  "command-child" | null
                  (see \`guide metro\`)
  logsDir         where the NDJSON timeline is written
  agentDevice     { stateDir }: absolute workspace agent-device state path;
                  set AGENT_DEVICE_STATE_DIR to it (see guide logs)
  alreadyRunning  true when nothing needed starting
  links           { desktop }: an HTTPS link containing this Stim home and
                  workspace IDs, opened by Desktop here or an already-paired phone. Absent when
                  no app on this machine opens stim-desktop links. Plain output
                  prints it on stderr as "Open in Stim: <link>"; so
                  does worktree warm, which has no JSON payload

  stim macos --json

  platform        "macos"
  product, launchId, build, host?  the launch record (see guide macos)
  agentDevice     { stateDir }: absolute workspace agent-device state path
                  for local or hosted launches with a local workspace

  stim ios --json

  platform        "ios"
  udid            the owned simulator this workspace installed onto, or the
                  phone's UDID on \`--device\`. A physical device gets no
                  owned-device registry entry; its ID is stored in a temporary
                  lease. \`stop\` releases workspace leases and \`gc\`
                  removes expired lease files
  deviceName      its name, or null
  deviceType      the owned simulator's MODEL, as
                  \`xcrun simctl list devicetypes\` names it ("iPad Pro 13-inch
                  (M5)"). Read from the simulator itself, so a run driven by
                  the ios.deviceType setting reports it too, not only a
                  \`--device-type\` run. Null on \`--device\` and on a
                  simulator Stim does not own
  runtime         that simulator's iOS runtime version ("26.5"), from the same
                  record. Null on the same paths as deviceType
  fingerprint     Stim's native-input fingerprint, AS STORED.
                  A run that had to \`expo prebuild\` or \`pod install\`
                  rewrote fingerprinted files while it worked (the generated
                  native directory, package.json's scripts, the app config,
                  Podfile.lock), so the hash it looked up is not the hash the
                  tree has afterwards. The artifact is stored under the hash
                  computed AFTER those steps -- the one the next run in this
                  tree computes -- and this field reports that one. The shift
                  is printed on stderr as one dim line naming both short
                  hashes. A prebuild shift is RE-LOOKED-UP before anything
                  compiles (\`cache
                  hit 6564e2.. (post-prebuild key)\`), so a cold tree -- a
                  fresh worktree or clone of a CNG app -- installs an entry
                  another workspace already built instead of compiling
                  beside it. Both platforms fingerprint again after the
                  compile because Gradle plugins can rewrite native inputs
                  while they build; a change under node_modules/ or the
                  native directory stores the artifact only under that
                  post-build hash. A stable fingerprint prints no shift line.
                  If any other input changed while the build ran (the app
                  config or a config plugin since the first lookup, other
                  than the bundle id or package prebuild adds, or any
                  other source during the compile), or a fingerprint after
                  prebuild, pod install or the compile cannot be computed,
                  the build is installed but not cached, and fingerprint and
                  cacheKey are null
  configuration   the Xcode configuration that was built ("Release" from
                  --configuration or the ios.configuration setting); null for
                  the default Debug
  scheme          the explicit shared Xcode scheme selected by --scheme or
                  the ios.scheme setting; absent for automatic selection;
                  not the app URL scheme
  cacheKey        the shared-build-cache key derived from it (the
                  configuration is part of it: -release-sim-arm64 vs
                  -debug-sim-arm64). A single-architecture simulator build
                  ends in its architecture (-arm64 or -x86-64): a local build
                  compiles this machine's in every configuration, a --remote
                  build the remote host's (a React Native Release build
                  offloaded to a worker may also contain other
                  architectures). A build of every architecture the project
                  lists (stim ci build --arch all) has no suffix
  With --eas-profile, fingerprint is computed by EAS CLI using the selected
  profile/environment, and cacheKey identifies the EAS project and build ID
  separately from local native builds. cacheHit is "remote" for the EAS
  source, including when EAS CLI reuses its own downloaded artifact cache.

  cacheHit        WHICH LEVEL answered, not a boolean:
                    "local"   this machine's shared cache (free, instant)
                    "remote"  the project's own Expo buildCacheProvider (a
                              download; it is copied into the local cache on
                              the way past, so the next workspace is "local")
                    false     nothing answered, so it was compiled
  webPreviewUrl   only on a remote device that has one (an EAS Simulator
                  session): a browser URL showing that device's screen. Absent
                  on a local device. Hand it to the human -- it is the only way
                  to see a device that is not on this machine. Never open it ON
                  the device; it is a page, not a deep link.
  agent           only on an EAS Simulator run: { driver, remoteConfig,
                  command }. command is stim agent-device <command>; the
                  remoteConfig file holds no token, so use the command
  cacheSkipped    true only when --no-build-cache was passed: "nothing was
                  looked up", which is a different fact from "nothing was found"
  buildMachine    selected auto, local or machine name, including cache hits
  builtOn         here or machine name when a build ran; absent otherwise
  offloadedTo     only on an app a remote machine compiled: its
                  remote.machines entry (see \`guide settings remote\`), or
                  "eas" for EAS Build (remote.easBuildFallback). cacheHit is
                  false for it. The Android payload carries it too
  offloadReason   with offloadedTo: why that machine took the build
  offloadFallback only on an app compiled here after the run considered
                  offloading it: why it built here -- one reason per
                  machine when none took the build, or why the offload
                  stopped. The Android payload carries it too
  compilationCache
                  Xcode compilation-cache activity for a compiled iOS app:
                    { status: "reported", hits, cacheableTasks, hitRatePercent }
                  status is "not-run" when the artifact cache supplied the app.
                  status is "unavailable" when Xcode did not print reliable
                  statistics. This field is separate from cacheHit
  waitedForBuild  { pid, ms } when ANOTHER workspace was already compiling this
                  exact fingerprint and this run waited for its artifact instead
                  of compiling a second copy
                  (see \`guide lifecycle concurrency\`); null when nothing was
                  waited for.
                  cacheHit is "local" either way -- the artifact did come from
                  the local cache -- so this is what separates "it was already
                  there" (free) from "it was there twelve minutes later" (still
                  cheaper than a second build). Both commands carry it
  appPath         the .app that was installed
  bundleId        the iOS bundle id that was launched
  installSkipped  true when the artifact was ALREADY on the device byte for
                  byte, so nothing was installed and the run went straight to
                  launch (see \`guide lifecycle builds\`). false means an
                  install ran.
                  Always false on \`--device\`: proving a phone already holds
                  the bundle would cost more than installing it
  launched        true, "bundling", or "unverified". THE THREE ARE DIFFERENT
                  FACTS and only the last one is a problem.
                    true         Metro finished the bundle response, or an app
                                 without Metro (a release build, or a native
                                 Xcode or Gradle app) has a live process; then
                                 the app stayed alive for three seconds after
                                 its JavaScript reported \`Running "<name>"\`,
                                 or after the bundle response when it did not.
                                 The command checks process liveness when the
                                 platform exposes it. Errors from that window
                                 are printed even when the app stays alive,
                                 EXCEPT the device log's, which is COUNTED into
                                 one \`launch\` line instead (see
                                 \`guide logs\`). The agent decides whether a
                                 nonfatal error matters.
                                 IT IS NOT A PAINTED SCREEN. Stim observes the
                                 bundle and the process, never a frame, and a
                                 cold app can keep rendering for a minute or
                                 more after this, which is why the stderr line
                                 reads \`bundle loaded, process alive, app
                                 JavaScript running -- the first screen may
                                 still be rendering\` (\`stable for 3s\` when
                                 no \`Running\` log arrived). Poll the UI
                                 before you trust a screenshot. Recommended
                                 app-declared readiness adds a separate
                                 stderr readiness phase; it does not change
                                 this field. See
                                 \`guide lifecycle readiness\`
                    "bundling"   the request DID arrive and Metro was still
                                 building or delivering when the bundle timeout closed.
                                 The wiring is proven; the JS has simply not
                                 run yet (a cold bundle of ~10k modules takes
                                 longer than the window). Nothing to do --
                                 no remedy list is printed for it -- and
                                 \`logs --source metro\` shows the build
                                 finishing
                    "unverified" nothing was observed at all: usually a
                                 dev-client server picker awaiting a tap
                  The wait for the app's bundle request is 20 seconds. On
                  Expo, the dev client's manifest request (recorded in the
                  metro log as manifest_request_started, _finished or _failed)
                  counts as progress: the wait stays open while one is in
                  flight and for 15 seconds after one was served, up to 60
                  seconds after the launch, on any target (a new or adopted
                  emulator already waits 60). A manifest is never launch
                  evidence, so a launch that makes no bundle request is still
                  "unverified". Bare React Native makes no manifest request.
                  Neither "bundling" nor "unverified" is reported for an app
                  whose process is gone when the bundle timeout closes: the
                  run fails as FATAL, "the app process exited", with the
                  device log's errors, or "ANR" with its reason when Android
                  killed it. An iOS crash report can land a minute after the
                  crash, so \`logs --errors\` may show the native stack only
                  later
                  See \`guide facts devmenu\` for the dev menu and its button.
  metroPort       the port the app was wired to; NULL on a non-Debug
                  configuration, whose JS is embedded and which is launched
                  with no dev server at all. There, \`launched\` is verified
                  by the app process staying alive after launch (a bad
                  embedded bundle crashes within seconds), not by a bundle
                  request. A process that exits fails the command. An iOS
                  launch with no process id is "unverified", and
                  \`stim logs --errors\` has the device log that says why
  logs            { dir }
  agentDevice     { stateDir }: absolute workspace agent-device state path
  durationMs      wall time for the whole run

  stim android --json

  platform        "android"
  serial          the owned emulator (always "emulator-<consolePort>")
  avdName         the AVD's NAME (stim-<label>). The serial is a slot --
                  emulator-5554 is whatever booted into that console port
                  first -- so this is what addresses the emulator in
                  \`emulator -avd\`, avdmanager, or a device tool. The console
                  port is CHOSEN AND RECORDED under the global config lock
                  BEFORE the emulator starts, then passed to it as \`-port\`,
                  so two workspaces booting at the same moment cannot land on
                  one serial. A boot that fails releases the port again and
                  keeps the AVD recorded for \`gc\`
  deviceName      the same name, matching the iOS payload's field
  systemImage     the sdkmanager package id the owned AVD was created from
                  ("system-images;android-36;google_apis;arm64-v8a"), read from
                  the AVD's own config.ini, so a run driven by the
                  android.systemImage setting reports it too, not only a
                  \`--system-image\` run. Null on \`--device\` and on an
                  emulator Stim does not own
  deviceProfile   the avdmanager hardware profile of the owned AVD
                  ("pixel_6", "pixel_fold"), read from its config.ini
                  hw.device.name. Null where systemImage is null, and on an
                  AVD of the old generic profile, which has no hw.device.name
  fingerprint / cacheKey / cacheHit / cacheSkipped / waitedForBuild /
  appPath / installSkipped / launched / buildMachine / builtOn /
  offloadedTo / offloadFallback
                  as above -- cacheKey keys on the VARIANT here
                  (<fingerprint>-productionrelease-sim). A Debug artifact for
                  a proven target ABI also ends in that ABI
                  (<fingerprint>-debug-sim-arm64-v8a)
  variant         the gradle variant that was built ("productionDebug" from
                  --variant or the android.variant setting); null for the
                  default assembleDebug. A variant whose name ENDS IN Release
                  is a release build: its JS is embedded and no dev server is
                  used
  metroPort       the port the app was wired to; NULL on a release-shaped
                  variant, exactly as on a non-Debug iOS configuration.
                  There, \`launched\` is verified by the app PROCESS being
                  alive on the device a moment after launch (\`pidof\`, then
                  \`ps -A\`), not by a bundle request -- "unverified" means
                  no process was found fails the command, and
                  \`stim logs --errors\` has the device log that says why
  bundleId        the ANDROID PACKAGE NAME the launch, the port wiring and
                  the remedies all target -- read from the BUILT APK's
                  manifest, which on a flavored project is the flavor's
                  applicationId, not what the project files say
  debugHttpHost   "127.0.0.1:<port>" on an emulator, "localhost:<port>" on a
                  physical device, when the app's SharedPreferences were
                  pointed at this workspace's Metro; null when they were not.
                  A healthy run reverses only <port> -> <port>, which is what
                  that host resolves to. Only when the write fails does Stim
                  also reverse 8081 -> <port>, so the app's compiled-in
                  default still finds this workspace's Metro
  debugHttpHostNote
                  why the write did not land, when it did not. A launch
                  survives it -- this is the difference between the two
  devClientUrl    the expo-dev-client deep link that was opened, or null for
                  a plain launcher start. This is the command that puts the
                  app back on THIS workspace's bundle
  ccache          the Android C++ compilation cache, the counterpart of the
                  iOS compilationCache field:
                    { status: "reported", hits, misses, hitRatePercent }
                  status is "not-run" when the artifact cache supplied the
                  APK. status is "unavailable" when no C++ compile went
                  through ccache -- ccache absent from PATH, a project that
                  sets its own CMake compiler launcher, or a Gradle run whose
                  native work was all up to date. None of the three is an
                  error, and this field is separate from cacheHit. On an
                  offloaded APK it is the remote machine's ccache
  logs            the workspace log directory
  agent           only on an EAS Simulator run, as for ios
  agentDevice     { stateDir }: absolute workspace agent-device state path
  durationMs      wall time for the whole run
  devServer       present only when this run started the workspace's dev
                  server because none was running (\`ios\` and \`android\`):
                    { started: true, reason }
                  reason is "not running" or "stopped (idle)" when it was
                  stopped after idle.minutes without activity
  links           as in start, with &platform= and, for a named slot, &slot=,
                  so Stim Desktop can focus that device

  stim reload [ios|android|web] --json

  Exit 0 and this payload confirm that the reload request was sent. They do
  not prove that new JavaScript loaded or that the screen recovered. The
  command does not observe completion. Verify the expected UI on deviceId
  before claiming recovery.

  platform        "ios" | "android" | "web"
  deviceId        the exact owned simulator UDID or emulator serial targeted;
                  for web, the owned Chrome's DevTools endpoint; metro:<port>
                  when the apps were reached through Metro alone
  deviceName      the owned simulator or AVD name; for web, the Chrome version;
                  "EAS Simulator session <id>" or "devices connected to
                  Metro" when reached through Metro alone
  appId           the live bundle id or Android package; for web, the URL the
                  owned page was on when Stim sent the reload; null when no
                  launch is recorded (a physical device or EAS Simulator
                  session) and Stim reloaded the apps connected to Metro
  metroPort       the workspace's verified Metro port; for web, the reserved
                  Metro port or null
  strategy        how the reload was addressed.
                  "metro-websocket" -- Metro named its clients and Stim
                  addressed every peer matching this platform. A workspace
                  Metro serves one app, so those peers are this app on however
                  many devices are attached to that port.
                  "metro-broadcast" -- this Metro cannot name its clients, so
                  the reload went to all of them and Stim cannot confirm appId
                  was among them. Verify the UI on deviceId; if it did not
                  change, reload from the app's own error screen or dev menu
                  "cdp" -- web: Page.reload on the owned Chrome page, sent
                  over a DevTools connection verified to reach that Chrome
  targets         how many devices the reload was addressed to, or null when
                  broadcast: the peers Metro listed for this platform, capped
                  at the devices Stim recorded for this app on that Metro. Metro
                  lists one device once per socket it opened and never closed,
                  and iOS peers carry no device identity, so extra sockets are
                  not extra devices; a device Stim did not launch is not
                  counted. Greater than 1 means several of this workspace's
                  devices are running this app and the request addressed all
                  of them, not only deviceId. For apps Stim did not launch
                  (appId null) it is the number of Metro clients addressed.
                  Completion is not observed
  reverseRestored the Android serials whose adb reverse for metroPort was
                  missing and that Stim re-applied before reloading; [] when
                  none was, and always [] for iOS and web

  stim revive --json

  { revived: { metro, devices, services } }. Human lines on stderr say the same.
  metro           { port, stoppedAt, reason, restarted }. restarted is true
                  when revive started the dev server an idle stop had
                  stopped; stoppedAt and reason ("idle") describe that stop,
                  and are null when Metro was already running. port is
                  null when revive uses only installed apps with no Metro
  devices         one entry per restored launch on a local owned
                  simulator or emulator. Run as
                  agent-device's boot hook, only the launch on the device
                  agent-device asked for: { platform, slot, deviceId, deviceName,
                  rebooted, app: { bundleId, relaunched, launched } }.
                  rebooted is true when revive booted the device;
                  relaunched is true when it relaunched the app from cold,
                  so in-app state is gone. launched is the relaunch's launch
                  state as in ios and android, or null when the app was
                  left running
  services        the services the idle pass had stopped that revive
                  started again (guide services); [] when none. One that
                  does not start refuses with STIM_SERVICE_FAILED

  stim service status --json
  Adds helper: registered | requires approval | not registered |
  unavailable on this OS | Stim Host missing | Stim Host too old |
  status timed out | status error. See stim guide cleanup helper.
  stim status --json adds appleServices on macOS: { helper, heartbeat?:
  { at, ok, error? }, warnings:
  [{ name, pid, cpu, rss, commands }], restarts:
  [{ at, name, pid, cpu, rss, footprint?, seconds }] }. at is epoch
  milliseconds, rss and footprint are bytes, cpu is percent of one core.
  Restarts cover the last hour.

  stim services --json

  { services: [{ name, kind, running, ports, stoppedBy, pid?, log?,
  teardownFailure? }] }; teardownFailure says why removal kept it and what
  to run by hand
  kind            "process" (Stim supervises start) or "commands"
  ports           label to number; null until the first start
  stoppedBy       "idle", "command" or null
  start, stop --json print { services: [{ name, outcome, detail }] }, outcome
  one of started, running, stopped, not-running, failed; env --json prints
  { services: { <name>: { VAR: value } } }

  stim web --json

  platform        "web"
  browser         "chrome"
  version         the Chrome product, such as "Chrome/153.0.8010.49", or null
  running         true: the owned Chrome answered and holds the page
  pid             the owned Chrome's browser process; null when not running
  supervisorPid   the Stim process holding its DevTools session, or null
  url             the page opened, web.url with its ports filled in
  headless        false only with --headed
  viewport        "desktop" | "phone" (web.viewport)
  profile         the Stim-owned Chrome user data directory
  cdpEndpoint     http://127.0.0.1:<port>, the reserved DevTools endpoint, or
                  null when not running
  targetId        the DevTools target id of the owned page, or null when not
                  running
  reused          true when the running Chrome navigated again instead of
                  starting: same --headed, viewport and certificate options
  launched        true | "bundling" | "unverified" (see \`guide web\`)
  metroPort       the Metro port the page loads from, or null for a web.url
                  that does not use {port:metro}
  logs            { dir }: web.ndjson holds the page records
  durationMs      wall time of the run
  links           as in start, with &platform=web

  stim doctor --json

  project         the resolved app root
  platform        "ios" | "android" | null
  stim            { runningVersion, runningPath, resolved, installations,
                    versions, highestVersion, resolvedIsOlder }
                  resolved is the first executable named stim on PATH;
                  installations contains every distinct real executable on
                  PATH and the version each reports. resolvedIsOlder is true
                  only when that first executable is below the highest version
                  available from this invocation or PATH
  pressure        { level, disk, memory, reasons, memoryWarningSince }
                  measured now, or null when a disk threshold setting is
                  invalid. level is the higher of disk and memory, each
                  "normal", "high" or "critical"; reasons names each
                  condition above normal (\`guide lifecycle budget\`)
  discovery       unmanaged checkouts the home scan found (internal): { scan,
                  census, censusAt, censusCurrent, complete (false: figures read
                  "at least"), rootsChangedSinceCensus, groups: [{ folder, kind
                  scan | dot-folder | untracked | unchecked, checkouts, bytes,
                  measured, partial, failed, notMeasuredYet, command,
                  commandProblem, oldestMeasuredAt, members }] }
  deviceHosts     one { machine, name?, state, dnsName?, fingerprint?, deviceId?, requestedAt?,
                  expiresAt?, host? } per remote.machines entry. state is "approved",
                  "pending", "not-asked", "revoked", "lapsed", "key-changed",
                  "key-unconfirmed", "outdated",
                  "not-on-tailnet", "tailscale-off", "unreachable", "invalid",
                  "credentials-unavailable" or "busy". Setup tickets stay private.
                  Only --fix asks for access or forgets removed names. A
                  peer that Tailscale reports as running an OS other than
                  macOS is never asked or contacted and reports
                  "not-asked" with no finding, even with a saved approval,
                  since it can never host.
                  Device hosting approval does not imply build approval;
                  see \`guide settings remote\`.
                  host is { name, screenRecording, accessibility }, present
                  only for approved machines whose worker reports it.
                  expiresAt is when a pending request's setup ticket
                  expires, absent for a Stim Desktop ticket; "lapsed" is a
                  pending request whose expiry passed. --fix asks again.
                  "key-changed" means the worker did not prove the
                  stim-server key pinned at approval. "key-unconfirmed" is a
                  local: machine that approved this one but whose key no
                  person confirmed, so nothing pinned it; fingerprint is the
                  key's fingerprint to compare with the one stim setup
                  printed there, and only stim remote add or doctor --fix in a terminal asks.
                  A local: entry has no dnsName. "outdated": its
                  stim-server is older; the finding names the fix.
                  name is its remote.machineNames label, absent when unset.
  toolchain       { entries, projectNode } on macOS, else null. entries is one { name, value,
                  source, from? } for node, ANDROID_HOME, JAVA_HOME, stim,
                  brew and adb: source "environment" when this process's
                  environment provides it, "discovered" when stim-server's
                  toolchain discovery would find it (from says where), or
                  "missing". projectNode is { pin, spec, bin, version, match } when
                  .nvmrc, .node-version, .tool-versions or package.json volta
                  pins Node (bin, version and match are null when no install
                  fits the pin; match is "exact", or "major" for the newest
                  install of the pinned major not older than the pin), else null
  remoteMachines  one { machine, name?, state, diagnosis?, dnsName?, fingerprint?, deviceId?,
                  requestedAt?, tailnet?, expiresAt?, offloadable?, reasons?, problems?, capacity?, host? } per
                  remote.machines entry, for its build approval; state is "approved", "pending", "not-asked",
                  "revoked" (revoked or denied), "lapsed" (the request lapsed
                  before approval), "key-changed", "key-unconfirmed" (as in
                  deviceHosts), "outdated",
                  "not-on-tailnet", "tailscale-off", "unreachable" or
                  "invalid". diagnosis is { layer, code, title, message, remedy }
                  for the first layer that stopped this machine, present for
                  "tailscale-off", "not-on-tailnet", "outdated" and "unreachable"
                  (deviceHosts carries it too); the codes are
                  tailscale-stopped, tailscale-logged-out, tailscale-unavailable
                  (this machine's Tailscale), peer-not-found, peer-ambiguous,
                  peer-wrong-tailnet (no peer is named so, and this machine is
                  signed in to another tailnet than the one it was on when it
                  asked the machine for access; both are named; tailnet is
                  { name, suffix?, id? }),
                  peer-offline (with last seen), peer-no-answer (the connection
                  got no reply and tailscale ping fails), route-missing (nothing accepts
                  connections on the serve port), route-tls, route-http-error
                  (any HTTP status but 502 and 503), server-not-running (502:
                  nothing behind the route), server-not-ready (503, or a
                  home-unavailable refusal: running but not serving; its
                  message gives the cause the server reports),
                  server-no-answer (silent route while tailscale ping reaches the Mac), server-outdated and connect-failed (none of the above).
                  A local: machine never reads Tailscale and reports
                  lan-not-listening (nothing accepts connections on its
                  stim-server port), lan-no-answer (no reply: the network, or
                  the macOS firewall on that machine), server-not-ready or
                  connect-failed.
                  Tailscale's own "offline" flag lags a reachable peer, so an
                  answer from the machine outranks it. host has the same shape and presence rule as in
                  deviceHosts, as do expiresAt (a pending request's lapse
                  time) and "lapsed" (--fix asks again). An approved machine also carries offloadable,
                  true when it would take this app's builds now (iOS
                  simulator unless --platform android, Android emulator when
                  --platform android or the app has android/ or uses Expo,
                  plus macOS SwiftPM when Package.swift exists and no platform
                  is selected on a Mac, and an Exact app's simulator build with
                  its pins unless it builds only here; a platform the machine cannot build at
                  all, such as iOS on Linux, is left out while it can build
                  another), and reasons, each reason it would not,
                  prefixed "iOS: ", "Android: " or "macOS: " when only one platform
                  has it, with a finding
                  per reason (code build-machine-<reason>: unreachable,
                  checkout, arch, xcode, simulator-sdk, macos-sdk,
                  cocoapods, bundler, runtime, jdk, android-sdk, ndk,
                  build-tools, compile-sdk, disk, busy, platform or plugin, a project plugin's
                  toolchain). problems lists the same
                  reasons as { code, reason } with that code; an ndk, build-tools,
                  compile-sdk, jdk, xcode, runtime or plugin problem can also carry commands and a
                  lead, the lines to run on that machine (sdkmanager, the JDK install,
                  xcode-select, xcodebuild or xcodes) and what they do, or followsFrom, the
                  code of the problem whose fix also clears it. notes lists what a build there does without stopping:
                  { code, reason, commands, lead } for an ndk, build-tools or compile-sdk package its
                  Android SDK lacks and Gradle downloads on the first build (licenses
                  accepted there, no android.builder.sdkDownload=false in the app), with the sdkmanager
                  command that installs it ahead of time; each
                  also a build-machine-<code> finding at level note. capacity
                  is the machine's offer: { running, max, diskFreeBytes,
                  minDiskFreeBytes, cpus?, loadPerCore?, builds?, maxBuilds?,
                  maxLoadPerCore?, memoryUsedBytes?, memoryTotalBytes?, declined? }
  findings        the diagnostic findings; a lower resolved Stim is a
                  costs-time finding with a PATH or installation remedy
                  memory-culprit is a costs-time finding naming a process
                  with an abnormally large footprint and, when it is safe to
                  restart, the command
                  offload-candidate is a note after 3+ successful local cold builds in 7 days average over 3 min, with no remote.machines and an online tailnet Mac; open Stim Desktop Settings > Connections > This machine uses > Add
                  exact-tools is a costs-time finding in an Exact app on a Mac for each piece of Exact's toolchain ./exact.mjs ios lacks here (Bun, exact2 or its setup, rustup, the Rust simulator target), with the command that installs it; see stim guide lifecycle exact-ios
                  godot-binary, godot-templates, godot-preset and godot-frame-pacing are costs-time findings of the Godot plugin; see stim guide api
                  readiness-markers-missing is a note when no JS or TS source under the app directory contains [stim:readiness]; the scan skips node_modules, native and build output directories and dot-directories, and reports nothing past 5000 source files; see stim guide lifecycle readiness

ON FAILURE
  \`start\`, \`ios\`, \`android\` and \`web\` all print the error contract instead,
  still one line on stdout, and exit 1:

    { "code": "STIM_METRO_TIMEOUT", "message": "...", "remedy": "..." }

  If a native build returned before the failure, this payload also carries
  \`ccache\` (Android) or \`compilationCache\` (iOS), with the status and
  counters described above. This includes failed builds and later install
  or launch failures. The field is absent when no native build returned.

  An \`ios\` or \`android\` run that \`stim stop\` or Ctrl-C interrupted
  reports STIM_CANCELLED and exits 130. A
  run that exits on the interrupt at once (a second Ctrl-C, or Ctrl-C with no
  build tool, launch readiness wait or hosted app delivery to stop)
  exits 130 with no payload.

  \`stop --json\` prints { root, ok, supervisor, collectors, metro, device,
  port, metroTunnel, releasedLeases, macos? }. device.ios is { status:
  "kept-booted", label, until } when the owned simulator stays booted until
  the ISO time \`until\` (guide lifecycle pool); ok stays true. macos is { status: stopped | failed,
  reason? } when a macOS app is recorded. When it cannot end the \`ios\` or
  \`android\` run holding the workspace, it prints the error contract with
  root and ok: false instead, plus device.remote when it ended a recorded EAS
  session first, and exits 1:

    { "root": "...", "ok": false, "code": "STIM_STOP_BLOCKED", "message": "...", "remedy": "..." }

  device.web is present when the workspace had an owned Chrome:
  { status, label: "Chrome", kind?, reason?, remedy? }; kind is null when no
  kind applies. status is "shut-down"
  when Chrome closed (its profile is kept), else "skipped" (its identity could
  not be verified) or "failed", and ok is then false.

  Branch on \`code\`, never on the message text.

RULES
  - Never hardcode or guess a udid/serial/port. Read them from the payload.
  - Pass them EXPLICITLY to every device tool you drive yourself
    (agent-device, xcrun simctl, adb -s, idb).
  - Never assume "booted" is your simulator. Other agents have theirs booted
    too.
  - Every device Stim creates or boots is one Stim created, named
    stim-<label> (<model> <runtime>) on iOS. New local device labels combine
    the git worktree directory and app directory names, e.g.
    pr6460-tlon-mobile. Equal names collapse to one; outside git, the app
    directory name is used. An iOS name collision adds the workspace ID
    after the model and runtime, preserving it when the label is truncated.
    Existing owned iOS simulators are renamed on reuse. Android keeps
    existing and adopted AVD names. The exceptions are
    \`android --device\` and
    \`ios --device\`, which use a connected physical device Stim never
    creates, boots, or deletes.`,
    },
    devmenu: {
      summary: 'why the Expo dev menu or Tools button is or is not over the app, per platform and device kind',
      body: () => `  EVERY DEV-CLIENT DEEP LINK CARRIES disableOnboarding=1
  INSIDE ITS PROJECT URL
  (\`...?url=http%3A%2F%2Fhost%3Aport%2F%3FdisableOnboarding%3D1&disableFab=1\`),
  and expo-dev-launcher finishes its own dev-menu ONBOARDING
  when it reads it. That is all the flag does: it sets
  EXDevMenuIsOnboardingFinished. ON iOS it has to sit on the
  PROJECT url -- the value of the \`url\` parameter -- because
  that is the URL the launcher hands to the check; on the
  outer deep link it does nothing there. Android reads it on
  either.
  ON AN OWNED SIMULATOR, Stim preapproves CoreSimulatorBridge
  for the installed bundle id and every URL scheme its Info.plist
  declares, except system and third-party SDK schemes, also for
  apps without expo-dev-client. The "Open in <App>?" alert can
  still appear for an unapproved scheme, on a physical device or
  user-created simulator, or from another opener such as Safari.
  After \`simctl openurl\` or \`agent-device open <url>\`, expect
  it for such schemes; take a snapshot and tap Open.
  Approvals persist until erasure; Stim records them and writes
  only missing ones. Parking drops the record, so adoption
  rewrites them once.
  THE DEV MENU AND ITS BUTTON stay off a simulator two ways,
  which the onboarding flag does NOT cover. Stim's own
  \`simctl launch --initialUrl\` ends in
  \`-EXDevMenuShowsAtLaunch 0 -EXDevMenuShowFloatingActionButton 0\`
  as trailing argv, the same mechanism the phone launch uses:
  NSUserDefaults reads the argument domain ahead of the
  persisted one, so Stim's own launch comes up on the app, not
  the menu, without writing to the simulator. Stim also writes
  EXDevMenuShowsAtLaunch=false and
  EXDevMenuShowFloatingActionButton=false to the app's
  persisted defaults, but only on a real install -- one that
  is not skipped as byte-identical -- or when its own launch
  falls back to \`simctl openurl\` (no console capture in flight),
  which carries no launch arguments at all and so writes them
  itself before opening the URL. Adoption clears the app's
  data by replacing its defaults with those two keys (one
  \`defaults import\`), so an install that adoption then skips
  as byte-identical keeps them too. Those persisted values
  cover launches Stim did not make: a home-screen tap, an
  agent relaunch, or a crash restart. The \`__expo_\` deep-link
  params below last one process and do not persist.
  When the project's installed expo-dev-launcher (found
  through expo-dev-client, no network) is 58.0.0 or later
  (expo/expo#49651), Stim's own deep link also carries
  \`disableFab=1&disableAutoLaunch=1\` on the outer link and
  on the project url, plus
  \`__expo_disable_fab=1&__expo_disable_auto_launch=1\` on the
  project url, which is the only url \`simctl launch
  --initialUrl\` hands the launcher and the one 58.0.7 reads
  the \`__expo_\` spellings from, for that launch only. So
  device automation opens on the app.
  The \`install     dev client prepared (...)\` line appears
  only when one of those simulator writes ran. The
  unverified warning therefore leads with the picker, then
  prints the openurl
  retry. ON LOCAL ANDROID the same deep link also carries the
  \`EXDevMenuDisableAutoLaunch\` boolean intent extra, which
  the launcher reads to set EXDevMenuShowsAtLaunch=false and
  EXDevMenuIsOnboardingFinished=true. It stops the menu
  opening automatically, but does NOT set expo-dev-menu's
  showFab preference, so its floating Tools button can remain.
  Remote Android opens only the URL, so that intent-extra
  suppression does not apply there.
  Every Stim deep link also carries an outer \`disableFab=1\`
  query parameter. Versions with expo/expo#49651 read it and
  hide the button; earlier versions ignore it. Stim does
  not rewrite expo-dev-menu's private SharedPreferences XML:
  that internal file is not a supported API, and changing it
  would persist over the user's own Tools-button setting. The
  list leads with the supported launch command (\`am start -a
  android.intent.action.VIEW -d '<devClientUrl>'
  --ez EXDevMenuDisableAutoLaunch true\`).
  ON A PHONE NONE OF THAT PREAPPROVAL APPLIES. The
  preapproval and that write both go
  through \`simctl spawn defaults write\`, and devicectl has
  no defaults command; the one file route,
  \`devicectl device copy to --domain-type appDataContainer\`
  onto Library/Preferences/<bundleId>.plist with the app
  terminated, copies successfully and then loses the seeded
  keys, because cfprefsd serves its cached domain and rewrites
  the file. THE FLAG ALONE DOES NOT COVER A PHONE:
  EXDevMenuShowsAtLaunch defaults to TRUE on iOS
  (DevMenuPreferences.setup), and DevMenuManager arms its
  auto-launch observer when \`showsAtLaunch ||
  shouldShowOnboarding()\`, so finishing onboarding clears
  only the second half. THE LAUNCH ARGUMENTS COVER THE REST.
  The device launch ends in
  \`<bundleId> -- -EXDevMenuShowsAtLaunch 0
  -EXDevMenuShowFloatingActionButton 0\`: devicectl passes
  everything after \`--\` to the app, and NSUserDefaults reads
  the argument domain AHEAD of the persisted one, so the menu
  and its floating button are off for that launch and nothing
  is written to the phone. So a fresh install comes up on the
  app, not on the menu, and with no floating button.
  THE FAB IS REAL ON A PHONE, and a screenshot is the only
  way to see it: about four seconds after launch a blue gear
  labelled Tools appears top-right over the app, the label
  fades after roughly ten seconds, and the gear stays as a
  translucent grey circle for the life of the app. It carries
  no accessibility label after the fade, so
  \`agent-device snapshot -i\` stops listing it. Measured
  with the argument on: the corner is clean at 4s and at 12s.
  Stim's own launch is the only one that
  carries these: an app started ANOTHER way -- a home-screen
  tap, a relaunch without the arguments -- still gets the
  stored value, and on a fresh install that is the menu
  (runtime version, Close, Reload, Go home) and the button.
  \`agent-device press 'label="Close"'\` dismisses it -- or
  \`snapshot -i\` and the ref. The onboarding key the flag
  writes and the Local Network grant both survive an
  UPGRADE install. Android's intent extra prevents the menu's
  automatic launch; versions with expo/expo#49651 also honor
  the outer FAB flag in Stim's deep link.
  The phone's unverified remedy is also ROUTED, not a fixed
  list. When this launch's device records carry the Local
  Network path reason, the remedy leads with that evidence and
  with \`agent-device alert get\`, \`alert accept\`, then
  \`snapshot -i\` and \`press 'label="Reload"'\` -- the grant
  alone does not reload the dev client. Otherwise the network
  list stays. Routing changes no record's level, so nothing new
  reaches \`logs --errors\`. The OTHER first-launch tap,
  developer trust, has no API at all and is always the user's.
  \`guide errors unverified\` has the signature and the
  full commands.`,
    },
    gc: {
      summary:
        'the gc payload: mode, level, pressure, actions, blocked, failures, results, the dry-run sections and inventory, and the gc refusals',
      body: () => `  stim gc [--dry-run] [--pressure <normal|high|critical>] --json

  The run the text prints, as one payload (\`stim gc --help\` for the run
  itself). Show the user a dry run before you run \`gc\`. \`results\` lists
  each entry the run acted on, \`failures\` counts the actions that failed,
  and a nonzero count exits 1. Run \`stim gc --dry-run --json\` again to see
  what is left. What earlier runs deleted, and why, is not here: \`stim logs
  --source gc\`.

  mode            "dry-run" | "delete"
  level           the level the run used: pressure.level unless --pressure
                  chose one
  pressure        what the machine measures (\`guide lifecycle budget\`)
  actionable      true when the same run takes at least one action: "would"
                  on a dry run, "done" otherwise
  failures        null on a dry run; otherwise the actions that failed
  actions         one { rung, kind, target, workspace?, outcome, bytes,
                  partial?, reason, detail, restore? } per entry the run
                  looked at.
                  rung is null for the automatic maintenance plan, which
                  every level runs, and the ladder rung otherwise. outcome
                  is "would" (a dry run), "done", "kept" (left alone; reason
                  says why) or "failed" (reason says why and what to retry).
                  bytes is what it frees or freed, where gc could measure
                  it; partial: true when a size walk timed out, so bytes is
                  a lower bound. kind is the action: idle-stage, delete-build-outputs,
                  delete-parked-device, trim-cache, empty-cache,
                  dormant-stage, delete-dependencies, stop-gradle-daemons,
                  stop-watchman, delete-gradle-version,
                  delete-temp-leftovers, delete-temp-folders,
                  delete-derived-data (Xcode DerivedData),
                  delete-test-clones (Xcode test clones),
                  delete-trash, remove-worktree,
                  delete-runtime (an unused iOS simulator runtime),
                  delete-unavailable-sim (an owned simulator whose runtime
                  is gone), clean-tool-cache (rung 9: another tool's cache,
                  through its own command, an unused system image or an
                  unused toolchain), wipe-device-data (rung 4: an idle
                  owned AVD's user data), report-tool-cache (rung 9: a
                  cache Stim only reports, with its command in detail) and
                  the maintenance plan's own kinds. restore says how to
                  rebuild what a delete removed, where that applies
  blocked         one string per thing the run could not decide or reach,
                  each for a person to look at; empty when nothing blocks
  results         what the run did, one { kind, status, label,
                  id, bytes, partial?, detail } per action that ran;
                  empty on a dry run. status is "done", "kept" (left
                  alone, detail says why) or "failed" (detail says why
                  and what to retry).
                  kind: device, parkedDevice, parkedHostedDevice,
                  devServer, deviceRecord, gradleDaemon,
                  workspaceOutputs, worktreeDependencies, recording,
                  workspaceDirectory, project,
                  buildLock, buildSlot, deviceLease, easSession, worktree,
                  cache, gradleVersion, tempLeftover, tempFolder, trash,
                  archive,
                  runtime, toolCache, watchman, workspaceLogs, ledgerEntry, statusCache and
                  homeEntry.
                  label is a device, path or cache name; id is the UDID,
                  AVD name or path behind it, or null
  joined          { startedAt, trigger, level } of the pass it joined,
                  whose actions it lists
  freeDisk        acting runs: { volume, device, freeBeforeBytes,
                  freeAfterBytes, freeDeltaBytes } per volume
  measured        on a dry run, { from, at, parts }: from is cache
                  (the cached report) or scan (this process); at is
                  when the reading started; parts gives plan, sections
                  and inventory times for a shared report
  inventory       present on a dry run only. Report only, except the
                  unused simulator runtimes and system images gc deletes.
                  { devices, runtimes, systemImages, notices }
    devices       { kind, id, name, model, runtime, state, lastUsedAt, bytes,
                    directory, owner, project, slot }  every available iOS
                    simulator and registered AVD. runtime is the simctl
                    runtime identifier or the AVD's system image package.
                    lastUsedAt is simctl's last use, or when the emulator
                    last wrote the AVD's hardware-qemu.ini. bytes is the
                    simulator's data size from simctl, or the AVD
                    directory's size; null when unmeasured.
                    owner is workspace (project and slot say which),
                    parked, orphaned (this Stim home created it and no
                    workspace holds it), otherStimHome (a stim-* device this
                    home has no record of creating, even when a workspace
                    names it) or user. Off macOS no simulator is listed
    runtimes      { identifier, runtimeIdentifier, version, build, bytes,
                    lastUsedAt, deviceCount, command }  iOS simulator
                    runtimes from \`xcrun simctl runtime list -j\`, then
                    any other \`simctl list runtimes\` shows, with bytes
                    and command null. deviceCount is the simulators on
                    it; command is the \`xcrun simctl runtime delete\`
                    line for a deletable runtime, else null. gc runs it
                    only for a runtime no simulator uses
    systemImages  { package, directory, avdCount, stimInstalled,
                    command }  installed Android system images; avdCount
                    is the AVDs whose image.sysdir.1 names it;
                    stimInstalled is true when this Stim home installed it
                    (android.installImages); command is the
                    \`sdkmanager --uninstall\` line. gc runs it at critical
                    for an image no AVD uses
    notices       why a listing is missing or partial, such as simctl
                    timing out or an AVD or system image folder Stim
                    cannot read. A macOS privacy denial (EPERM) names the
                    Privacy & Security setting to grant
  sections        on a dry run only: one array per report section, in the text order. Every key
                  is present, empty when there is nothing to report:
    deadProjects            { path }
    invalidProjects         { path }  the registry key is not absolute
    orphanedPorts           { project, label, port }
    orphanedWorkspaces      { dir, projectRoot, bytes }  a run removes the
                              whole workspace directory; projectRoot is null
                              for an empty directory with no workspace.json
    linkedWorktrees         { path, idleDays, mergedInto, pullRequest,
                              pullRequestUnknown, willRemove, reason,
                              detail, eligibleAt, buildState }  mergedInto is the
                              default branch HEAD is merged into
                              ("origin/main"), or null. pullRequest is the
                              branch's pull request { number, state:
                              "open" | "merged" | "closed", url,
                              containsHead }, or null; pullRequestUnknown
                              says why gh could not answer, else null.
                              detail says why it is removed ("merged into
                              origin/main", "PR #12 closed", "idle 9d") or
                              kept. eligibleAt is the ISO time a
                              recent-activity worktree becomes removable,
                              else null. buildState is { bytes, dirs:
                              { path, bytes, privateBytes, reportOnly? } } for the in-tree build and
                              dependency directories automatic maintenance
                              clears (android/app/build, android/build,
                              android/.gradle, .build, android/.cxx,
                              android/<module>/.cxx, a Gradle module's
                              build/ and .cxx, a .dd laid out as
                              DerivedData, DerivedData in an Xcode
                              project's build/, a Next.js .next, an Exact
                              app's target/, node_modules,
                              ios/Pods, at the root, a
                              project root, or apps/* and packages/* for
                              build directories) and a root .pnpm-store,
                              paths relative to the worktree, largest
                              first; reportOnly is true on xcodebuild
                              output under another name (a DerivedData
                              layout directory such as build-device), which
                              is listed and never deleted; du counts APFS
                              clones in full.
                              privateBytes is what deleting node_modules,
                              ios/Pods, .dd, android/.cxx or xcodebuild
                              output would free on APFS, ext4, tmpfs,
                              btrfs or XFS: blocks no clone or hard link
                              outside it shares; null for
                              other directories and volumes. A bytes is
                              null when it could not be measured within 10
                              seconds; sizes are cached
                              for up to an hour while no entry of the
                              directory was added or removed (node_modules
                              and Pods: while the install is unchanged,
                              after 6h only if another checkout's copy
                              changed, up to a day). null
                              for a root outside git. The source checkout and roots
                              outside git are left out
    unlistedWorktreeDirectories
                            { path, repository, bytes, remedy }  a
                              directory directly under a repository's
                              .worktrees/ that \`git worktree list\` does
                              not show and that has no .git, or a .git file
                              whose gitdir is gone; a worktree of another
                              repository is left out. bytes is null when du
                              fails. Report-only, never deleted: it may
                              hold work. remedy is the rm -rf command to
                              run after checking it
    parkedSimulators        { udid, name, model, runtime, parkedAt, app,
                              bytes, listed }  app is the bundle id recorded
                              at park, else null
    parkedEmulators         { name, systemImage, deviceProfile, parkedAt, app,
                              bytes, listed }  app is the package name;
                              likewise
    parkedHostedDevices     { session, client, platform, id, name, parkedAt,
                              listed }  parked iOS/Android sessions
                              on this host; client is its registry id, id is
                              the UDID or AVD name, name is the device label.
                              listed means its private home ledger lists the
                              device; false means already removed and is not
                              actionable; null means unreadable
    otherHomes              { path, state: "present" | "gone" | "unverified",
                              createdAt, lastSeenAt, bytes, privateBytes,
                              workspaces, devices: [{ kind, id, name,
                              present, command }], teardown, forgettable }
                              Stim homes of the machine list
                              (~/.stim/machine/homes/homes.json) other than
                              this one, from a gc dry run only; empty
                              under STIM_HOME. Report-only: devices are
                              the other home's, never this home's. teardown
                              is the ordered commands that tear a present
                              home down; present is whether the device is on
                              this machine (null when the listing failed);
                              command deletes a present device of a gone
                              home by hand. forgettable (gone, nothing left)
                              makes a run drop the list entry only
    orphanedDevices         { kind, id, name, bytes, directory }
    unverifiedDevices       { kind, id, name, command }  stim-* devices this
                              Stim home has no record of creating; never
                              deleted, run command yourself (rm -rf <dir>
                              for AVD data with no registration)
    simulatorLaunchdFolders { udid, path, bytes, command }  launchd folders
                              under /private/var/tmp whose UDID has no
                              simulator in Xcode's device set; never deleted,
                              bytes null when du did not answer
    staleDevices            { kind, id, name, project, slot, idleDays,
                              bytes }  always empty
    finishedDevices         { kind, id, name, project, slot, bytes, reason }
                              owned devices of a workspace whose linked
                              worktree gc keeps although its branch is
                              merged or its pull request ended; a run
                              deletes them unless the workspace is in use,
                              leased, driven, locked, shared with a live
                              stim share, pinned by maintenance.keep or used
                              within gc.worktreeGraceMinutes; the listing
                              does not read shares, so a shared workspace's
                              devices can be listed and still kept
    ownedDeviceDisk         { kind, count, bytes, unmeasured }  disk of the
                              owned simulators and emulators of registered
                              workspaces, per platform; unmeasured counts the
                              ones whose size could not be read; parked
                              devices are under parkedSimulators and
                              parkedEmulators
    staleDeviceRecords      { kind, id, project, slot }  a run clears
                              the record only
    staleLedgerEntries      { kind: "ios" | "android" | "web", id }
                              simulators this Stim home created that a
                              complete simctl listing no longer shows, AVD
                              names with no registration or data in any AVD
                              root, and browser profile paths whose
                              directory is gone; a run forgets the
                              ledger entry only
    staleEasLedgerEntries   { id, workspaceRoot }  entries of the machine
                              EAS session ledger whose id is not a UUID and
                              whose absolute workspace root is missing on a
                              mounted volume; a run forgets the entry
                              only and contacts no EAS session
    staleStatusCaches       { kind: "disk-usage" | "pull-request" | "git-merge",
                              path, file, bytes }  entries of
                              $STIM_HOME/disk-usage, pull-requests and
                              git-merge whose path is gone from a
                              mounted volume; a run removes the file
    orphanedEasSessions     { id, name, platform, status, projectScope };
                            always empty: gc no longer lists EAS sessions
    staleBuildLocks         { path, platform, key, pid, projectRoot }
    staleBuildSlots         { path, index, pid, projectRoot }
    unresolvedBuildClaims   { kind: "lock" | "slot", path }  never touched
    buildsInProgress        { path, platform, key, pid, projectRoot }
                              never touched
    expiredDeviceLeases     { path, platform, id, deviceName, holder,
                              expiresAt }
    keptDeviceLeases        { name, path, detail }  never deleted
    deviceSweepNotices      { message }
    easSessionSweepNotices  { message }
    skipped                 { path, detail }  not classified as dead
    workspaceLogs           { dir, projectRoot, bytes, trimBytes, willTrim,
                              reason, detail }  logs/ of each workspace;
                              trimBytes is what a run would drop from
                              Metro, client and device logs over twice the
                              8 MiB cap; willTrim marks the ones it would
                              trim
    recordings              { dir, projectRoot, bytes, deleteBytes,
                              willDelete, withWorkspace, reason, detail }
                              recordings/ of each workspace; deleteBytes is
                              what a run would remove; withWorkspace
                              marks those of a gone workspace, removed with
                              its workspace directory
    workspaceBuildOutputs   { dir, projectRoot, inTreeDirs, bytes, idleDays,
                              willClear, reason, detail }  derived-data,
                              gradle-build, android-cas, cache-provider,
                              js-swap-tmp, macos/build, macos/<Product>.app and
                              macos/staging-* of each workspace; inTreeDirs
                              lists the project's android/app/build,
                              android/build,
                              android/.gradle, .build, android/.cxx,
                              android/<module>/.cxx, a Gradle module's
                              build/ and .cxx, .dd, DerivedData in an Xcode
                              project's build/, a Next.js .next and an Exact
                              app's target/ that a run
                              clears with them, every file in them
                              ignored by git and none tracked, and
                              bytes includes them; willClear marks the ones
                              a run would lighten; an idle workspace's
                              outputs go at every level, a running one's
                              never
    agentDevice             <AgentDeviceUsage|null>  report-only; workspace state
                              goes only with its workspace
    swiftpmCache            <SwiftpmCacheUsage|null> reported; only rung 9
                              removes it, at critical
    gradleVersions          { home, olderThanDays, blocked, gradleRunning,
                              gradleRunningPids, versions: [{ version, dirs,
                              bytes, lastModifiedAt, willDelete, reason,
                              detail }], leftovers } | null. blocked is null or
                              { reason, detail } with machine-global,
                              no-registry, unsafe-layout, listing-failed,
                              unreadable-project, gradle-running or
                              processes-unknown; gradleRunning is the
                              gradle-running detail or null and
                              gradleRunningPids the pids behind it; a
                              version's reason is null, one of those,
                              not-a-directory, walk-failed, too-many-entries
                              or recently-modified. leftovers lists
                              .stim-delete-* directories a run finishes
                              removing
    machineCaches           { measuredAt, complete, notices, gradle, simRuntimes,
                              deviceSupport, orphanedDerivedData, runnerBuilds }
                              | null. A report of these locations; gc removes
                              some of them by its own rules: unused Gradle
                              versions (rung 6), Gradle's modules cache (rung 9,
                              critical) and unused simulator runtimes (every
                              level). gradle: { home, unusedVersions:
                              [{ version, bytes, dirs, transforms, remedy }]
                              (transforms is null or { dir, bytes,
                              privateBytes, remedy } for caches/<version>/
                              transforms),
                              usedVersions: [{ version, projects }],
                              unreadableProjects, modules }. simRuntimes:
                              { checked, runtimes: [{ identifier,
                              runtimeIdentifier, version, build, bytes,
                              deletable, lastUsedAt, devices, remedy }] }.
                              deviceSupport: { entries: [{ dir, bytes }],
                              remedy }. orphanedDerivedData: [{ dir, bytes,
                              privateBytes, workspacePath, remedy }]
                              (DerivedData whose recorded workspace is
                              gone). runnerBuilds: { agentDeviceVersion,
                              xcodeBuildVersion, groups: [{ packageVersion,
                              xcodeBuildVersion, current, entries, inUse,
                              bytes, oldestUseAt }], remedy }. Sizes and
                              versions come from
                              $STIM_HOME/machine-cache-usage.json, at most
                              10 minutes old
    tempLeftovers           { root, groups: [{ kind, count, bytes,
                              deleteCount, deleteBytes, kept: [{ reason,
                              count }], remedy }] } | null  recognized
                              entries directly in TMPDIR (root, resolved).
                              kind is stim (stim-claim-*, stim-host-*,
                              stim-fakehome-*, stim-hosted-macos-*,
                              stim-server-*, stim-ws-*, stim-parity-* directories), xctrace
                              (instruments*.ktrace), swiftpm
                              (TemporaryDirectory.* directories and
                              scratch paths SwiftPM's CACHEDIR.TAG marks),
                              metro (metro-cache). A
                              stim-server-agent-device-* directory that holds
                              hosted launches counts each launch, plus itself
                              for 2.0.0-rc.3 daemon state. deleteCount
                              is what a run removes. null with STIM_HOME
                              set
    tempFolders             { roots, olderThanDays, count, deleteCount,
                              deleteBytes, kept: [{ reason, count }] } |
                              null  your top-level TMPDIR and /tmp
                              entries untouched for olderThanDays
                              (maintenance.olderThanDays); deleteBytes is
                              what deleting them frees. null with
                              STIM_HOME set, on Windows, or at 0 days
    trash                   { root, entries: [{ path, worktree, removedAt,
                              bytes, willDelete, kept }] } | null  ignored
                              directories worktree remove moved out of a
                              worktree into $STIM_HOME/trash before git
                              removed it, and paths worktree warm moved out
                              of a copy. bytes is null while a removal is
                              deleting the entry. kept names the live or
                              unresolved ownership claim, the missing or
                              invalid trash.json, or the worktree that
                              still exists (not for a warm entry), that
                              keeps a directory;
                              a run deletes the rest, only remove-*
                              entries with a valid trash.json. null when the
                              trash is empty
    caches                  { name, dir, source, bytes, note, willEmpty,
                              emptySkipped, scopedEmpty }  alive, not
                              garbage; willEmpty marks the ones a run
                              would empty. Caches that share a name
                              carry their directory's last component, as
                              "Metro transform cache: <store>"
    memory                  { kind: "watchman" | "gradleDaemon" |
                              "kotlinDaemon", cacheKind: "watchman" |
                              "gradle-daemons", pid, startedAt, bytes,
                              measure: "footprint" | "rss", version,
                              gradleHome, offloadClient, state: "idle" |
                              "busy" | "unknown", reclaimable, reason,
                              detail }  reclaimable marks the ones a run
                              would stop (\`guide cleanup memory\`)
    watchmanRoots           { path, stale: "missing" | "pruned-worktree" |
                              null, subscriptions, triggers, removable,
                              detail }  removable marks the stale roots
                              a run would watch-del
    memoryNotices           { message }  why the memory sweep was skipped
  bytes is null when the size is unknown: not measured, or the measurement
  failed. idleDays is null when the last use is unknown. listed is false for
  a parked device that is no longer on this machine, and null when its
  listing was unavailable.

  reason is null for an entry a run acts on, and otherwise a stable code
  to branch on; detail is the text line, for the user. Never parse detail.
  A linked worktree's detail is never null.
    workspaceBuildOutputs   unresolved | locked | lock-unknown | in-use |
                            last-use-unknown | recently-used
    workspaceLogs           unresolved | in-use | collector
    recordings              unresolved | retained | recently-recorded
    memory                  in-use | busy | unknown | build-running |
                            stim-server
    linkedWorktrees         not-a-worktree | bare-repository |
                            source-checkout-unknown | source-checkout |
                            not-registered | locked | pinned |
                            nested-worktree |
                            in-use |
                            status-unreadable | dirty |
                            unpushed-unchecked | unpushed | submodules |
                            not-merged | merge-unknown | last-use-unknown |
                            recently-used | activity-unknown |
                            recent-activity

  These print the error contract instead and exit 1:

    { "code": "STIM_BAD_ARG", "message": "...", "remedy": "..." }

  - an unknown option
  - a --pressure value other than normal, high or critical`,
    },
    status: {
      summary:
        "the status payload's lifecycle phase and stage, issues and their codes, build and device activity fields: a running build, its estimate, each platform's last build, who drives each device, whether the app runs on it, and what uses CPU and memory now",
      body: () => `  stim status --json

  ageMs       age in ms if stimd served a snapshot. --fresh reads first.
              If STIM_AGENT_DEVICE_BIN differs, the caller reads instead.
  current     true on the environment status ran in (marked * in the
              human view). --current keeps only it, leaves out archived and
              empties unprovisionedWorktrees; outside a registered workspace
              it refuses with STIM_NO_PROJECT.
  logs        { dir, errorsSinceMarker }, or null without a log directory
  agentDevice { stateDir, installed }: absolute workspace agent-device state
              path on every environment, shared by its slots, and whether
              agent-device is installed. Reporting it creates
              no directory; agent-device creates it when used.
  argent      { installed }: whether argent is on PATH, not project-local
  agentDriver { setting, resolved }: the agentDriver setting and the local
              driver it names; auto is argent only when argent is installed
              and agent-device is not. resolved checks stim agent-device's
              resolver (no PATH fallback) and project-local Argent, whereas
              agentDevice.installed and argent.installed check PATH.

  Each environment carries phase, where the workspace is in its lifecycle:

  phase       "warming"  stim worktree warm runs in it now
              "ready"    its last warm succeeded and nothing has run there
                         since: no start, ios, android, web or reload, for
                         at most 2 hours
              "live"     the workspace is active (live is true): Metro, a
                         device, Chrome or a remote session of it runs
              "idle"     none of these
  phaseSince  when the warm started ("warming") or finished ("ready"); null
              for "live" and "idle"
  warmStep    "refresh" or "copy", the step a warming workspace is in;
              absent in other phases
  platforms   ordered supported app platforms: ios, android, macos, web;
              always present, [] when none are detected. Expo uses its
              explicit platforms list, otherwise ios and android plus web
              with react-native-web. Bare apps use ios/*.xcodeproj or
              *.xcworkspace and android/ Gradle project files. web.url adds
              web to any app and overrides an Expo list; a bare app has no
              other route to web. macOS needs Package.swift, macos.product
              and macos.infoPlist. Detection reads config literals and
              files, never runs project scripts.
  tutorial    { version }: present only when app.json sets
              expo.extra.stimTutorial to a positive integer, the marker
              of the Stim tutorial app (stim guide tutorial). Status
              reports whatever version it finds; Desktop decides which
              versions it supports. Static app.json only.
  doctorRuns  { ios?: { at }, android?: { at } }: when stim doctor last
              ran in the workspace or its main checkout, per platform,
              as ISO timestamps; absent until it has run.
  recording   { enabled }: whether stim-server may record the workspace's
              device screens for replay, from recording.enabled
  hidden      true when workspace.hidden is set; absent otherwise. The next
              command that uses the workspace clears it.
  pathMissing true when the workspace folder no longer exists on a mounted
              volume, such as after git worktree remove or rm -rf; absent
              otherwise, and for a folder on a volume that is not mounted.
              phase is then never warming or ready. status only reports it:
              the entry stays registered until stim gc or
              stim worktree remove <path> removes it. Until then, the idle
              stop or Desktop's Stop ends its dev server and devices; stim
              stop needs the folder.

  Each environment also carries stage, where the workspace is as Stim
  Desktop and the phone app show it: { kind, since, platform, closedApps }.
  The first kind that applies wins:

  kind        "building"      a build runs; platform names it
              "warming"       phase is "warming" and nothing is active
              "ready"         phase is "ready" and nothing is active
              "build-failed"  the newest run of either platform failed;
                              platform names it
              "running"       live is true or a remote session runs
              "stopped"       none of these
  since       when it began: the build's start, phaseSince, the failed
              run's finishedAt (else startedAt), the supervisor's start or
              metro.lastStop.at; null when unknown
  platform    "ios" or "android" for "building" and "build-failed", else null
  closedApps  for "running", [{ platform, slot }] of the devices whose
              appPresence is "closed", the default slot first, then each
              slot in order, iOS before Android; empty otherwise

  A warm records warming under its own ownership claim, so a warm that was
  killed or failed reads as idle, never as warming. Plain \`stim status\`
  marks the workspace [warming: <step>] or [ready], and its stage line says
  whether it is running, idle, dormant or stopped.

  Each environment carries issues, the things in that workspace that need
  the user, and warnings, its error and warning issues as text ("<slot>: "
  when not the default slot, then "<message>; run \`<remedy>\`"):

  issues   [{ code, severity, message, remedy, workspace, slot? }]

  severity   "error"    Stim cannot verify or safely act on something; a
                        person resolves it (stim guide errors teardown)
             "warning"  something is broken now and needs someone to act:
                        an app cannot reach Metro, a port is held, an
                        expected device vanished
             "info"     a fact the next normal stim command handles by
                        itself, so it needs no action
             The apps show error and warning and hide info; plain stim
             status prints info as a dim note with no remedy; warnings
             excludes info. The info codes: sim-missing, sim-without-metro,
             avd-missing, and port-not-ours while no supervisor runs.

  code       port-not-ours          another process answers Metro on this
                                    workspace's reserved port. "info" with
                                    remedy stim start when no supervisor
                                    runs: start reserves a free port.
                                    "warning" when this workspace's
                                    supervisor runs and cannot serve there
                                    (remedy stim stop), or its supervisor is
                                    unverified. The message names the holder:
                                    "Metro for workspace <name>" when it runs
                                    inside another workspace, else "a dev
                                    server in <last dirs>"; metro.heldBy
                                    carries its pid and cwd
             sim-missing            the recorded simulator no longer exists;
                                    always "info", stim ios creates a new one
             sim-without-metro      the simulator is booted and no Metro
                                    serves the workspace; always "info"
             avd-serial-changed     the owned emulator came back on another
                                    serial, so Metro forwarding is lost
             avd-missing            the recorded AVD no longer exists; always
                                    "info", stim android creates a new one
             android-reverse-missing the owned emulator runs this
                                    workspace's debug app against its live
                                    Metro, but the adb reverse for that Metro
                                    port is gone, so the app cannot reach
                                    Metro; the remedy stim reload android
                                    restores it. It also fires for a port
                                    reversed with stim ports reverse that the
                                    emulator lost; the remedy is then
                                    stim ports reverse <port>
             avd-not-detected       adb does not see the owned emulator while
                                    the workspace expects it: it holds an
                                    unexpired lease on its serial, or it
                                    launched onto it and has not stopped
                                    that slot since, and its dev server runs
                                    or the launch was in the last
                                    ${RECENT_LAUNCH_MS / 60_000} minutes. An idle workspace's
                                    shut-down emulator is android.state
                                    "not-detected" with no issue.
             avd-unchecked          the emulator listing could not be read
             supervisor-unverified  a supervisor record whose process status
                                    cannot prove gone or ours; stop refuses to
                                    signal it
             browser-unverified     the owned Chrome's supervisor or Chrome
                                    process cannot be proven gone or ours;
                                    stop and stim web refuse to signal it
             browser-orphaned       the owned Chrome runs but its supervisor
                                    exited, so page logs are not captured;
                                    stim stop closes it
  severity   the rule above; "error" is also what makes stop or start
             refuse until it is resolved
  remedy     a command to run from workspace, such as "stim android --slot
             fold"
  slot       absent for the default slot

  A supervisor record whose pid is gone or reused is not an issue: status
  reports supervisor null, and the next stop or start clears the record.
  \`stop --slot <name>\` forgets that slot's launch, so a device stopped on
  purpose is not reported while the shared dev server keeps running.

  An environment where \`stim web\` ran carries web, its Stim-owned Chrome:

  web  { browser, version, running, pid, supervisorPid, url, headless,
         viewport, profile, cdpEndpoint, targetId, page?, activity? }

  running        Chrome is verified live (supervisorPid is Chrome's own pid,
                 or a browser supervisor's in a browser an older Stim
                 started);
                 pid, supervisorPid, cdpEndpoint and targetId are null when
                 false, and page and activity are absent
  url            the page stim web opened; page.url is the document the page
                 loaded last, and page.route the URL an in-app route change
                 (history API or fragment) moved it to since
  cdpEndpoint    http://127.0.0.1:<port>, the reserved loopback DevTools
                 endpoint of that Chrome. Attach Playwright MCP
                 (--cdp-endpoint) or agent-browser (--cdp <port>) to it; it
                 reaches only the Stim profile, never your own browser
  targetId       the DevTools target id of the owned page, the one Stim
                 Desktop and the phone stream; other tabs are not the page
  profile        the Stim-owned user data directory under STIM_HOME
  page           { url, state, error?, route? }: the page's latest load, from
                 the newest page-load marker in web.ndjson; null before the
                 first. route is absent until an in-app route change after
                 that load
                 "loading"  the document was requested; no load event yet
                 "loaded"   the load event fired
                 "failed"   the document failed (connection refused, HTTP
                            error, certificate) or the page crashed; error
                            is the log message
  activity       like a device's activity below. driver.tool names a
                 DevTools client connected to cdpEndpoint (agent-browser,
                 agent-device, argent, playwright, puppeteer,
                 chrome-devtools-mcp, or the executable's name); Stim's own
                 connections (stimd, stim-server, Stim
                 Desktop, the stim CLI) are not drivers. basis: cdp-client
                 (one lsof of the DevTools port); agent-action (the newest
                 agent input stimd recorded in web.ndjson)
                 and page-log (the newest other
                 web.ndjson record) for recency

  Each booted simulator and detected emulator in environments (and in
  slots) carries activity; a shut-down or physical device has none:

  activity  { state, driver?, lastActivityAt?, recent?, basis, unknown? }

  state            "driven"   a live claim or driver holds the device now
                   "active"   no driver, but activity in the last 10 minutes
                   "idle"     no driver and no activity for 10 minutes or more
                   "unknown"  a claim or driver check could not be read;
                              never treated as idle
  driver           { tool, pid, since } for "driven": agent-device, stim device
                   lock, argent, xcodebuild, idb, maestro, appium, simctl,
                   uiautomator or instrumentation; pid and since are null when
                   the claim does not record them. Argent's helpers end with
                   its tool-server, which a connected Argent MCP client keeps
                   up (its 30 s health check counts); without one it exits
                   30 minutes after the last request when Argent started it,
                   never for argent server start without --idle-timeout
  lastActivityAt   the newest of this platform's Metro bundle requests, the
                   workspace's last Stim run, while agent-device drives it
                   the agent's last recorded action, and the last input a
                   stim-server client sent it, rounded down to the minute;
                   absent when none is recorded. Device and app logs never
                   count
  recent           the newest time of each kind of evidence: agent-action,
                   device-log, metro-bundle, workspace-use, supervisor-start,
                   page-log or viewer, each rounded down to the minute.
                   device-log is shown but is not activity. viewer is the
                   last input from stim-server or an active APKSim viewer
  unknown          for "driven" only: the checks that could not be read, in
                   basis's vocabulary, plus agent-device-undated for a live
                   agent-device claim, lease or runner whose last command
                   cannot be dated; absent when every check was read
  basis            the evidence behind state, strongest first:
                   agent-device-claim, agent-device-lease  agent-device state,
                     read only; live only when every recorded process is alive
                     with its recorded start time, so a reused pid is dead;
                     a readable one whose start time cannot be checked
                     counts as live when its last command is dated. A runner
                     lease that declares agent-device's device claims is
                     never a driver: without a claim, the runner
                     is one agent-device kept warm after close or handed
                     off when its daemon exited
                   device-lock          an unexpired \`stim device lock\` lease
                   agent-device-runner  an agent-device runner process
                                        naming the UDID or serial, other than
                                        such a runner; agent-action dates it
                                        from its lease's session
                   driver-process       a host process naming the UDID or
                                        serial, other than those
                   instrumentation      an on-device uiautomator, androidx.test or
                                        argent helper process (one adb shell ps
                                        per emulator)
                   device-log, metro-bundle, workspace-use, agent-action,
                   viewer               recency

  Plain \`stim status\` appends it to each device line: "driven by
  agent-device for 12m", "active", "idle 3h", or "activity unknown (...)".

  An owned device that is not booted after supervisor idle shutdown or queue
  reclaim carries idleShutdown, and plain \`status\`
  appends "shut down after 60m idle at <at>" to its line; the next \`ios\` or
  \`android\` run for that slot clears it (\`guide lifecycle budget\`):

  idleShutdown  { at, idleMinutes, reason?: "idle" | "reclaimed for a waiting run"
                  | "Metro's idle stop" }
  Absent reason or "idle" means a supervisor's own idle shutdown; reclaim
  adds "reclaimed for a waiting run" to plain status, and the idle stage,
  which stops Metro and devices together, adds "with Metro's idle stop".

  A workspace the stim-daemon moved into the idle stage, with no Stim command
  since, carries idleStage, and plain status prints a stage line:

  idleStage     { at, idleMinutes, freedBytes }
  freedBytes: build output the stage deleted under disk pressure; stim revive
  resumes the workspace. A workspace the daemon moved into the dormant stage,
  with no Stim command since, carries dormantStage and a plain stage line:

  dormantStage  { at, dormantDays, deletedDevices, archived }
  services      declared services, then other recorded ones [{ name,
                running, ports, stoppedBy, dependsOn?, undeclared?,
                teardownFailure? }], ports {} until started; stoppedBy
                idle, command or null; undeclared true once the settings
                drop it; absent if none
  A source (main) checkout whose node_modules or ios/Pods maintenance or gc
  deleted carries sourceDependenciesCleared { at, dirs } and a plain "source
  checkout" line while any of those directories is still missing; worktree
  warm has nothing to copy until they are installed there.
  deletedDevices names the owned devices it deleted; archived says its logs
  moved to the archive. When it deleted a device, the next stim ios or stim
  android creates one; with none deleted, stim revive resumes the workspace
  while its dev server's idle stop or a native-process launch survives.

  An owned booted simulator or detected emulator also carries app, whether
  the workspace's app process is alive on it now:

  app  { id, state }

  id     the bundle identifier or package checked: the one launched on this
         device, else the project's
  state  "running"  a process of that app runs on the device
         "stopped"  no such process: it crashed, was killed or never launched
         "unknown"  the process listing or the app's Info.plist could not be
                    read; never "stopped"

  app is absent when the device is not owned or no app id is known: the
  process was not checked. A hosted iOS record carries the app its session
  launched, always "unknown".

  Each ios and android device record, in every slot, also carries
  appPresence, whether the device lacks the app:

  appPresence  "none"    the device runs, its platform's latest run failed
                         and builds carries the platform with no
                         succeeded run
               "closed"  the device runs and app.state is "stopped"
               null      otherwise, including a device that is not running
                         and a physical device

  This is current process state, read from one host ps (simulator apps are
  host processes) and the same adb shell ps as activity, so a status --watch
  refresh notices an exit within its 30-second fallback. It is not launch
  evidence: launched in an ios or android result keeps its own meaning. For
  "stopped", run \`stim ios\` or \`stim android\` to launch it again. Plain
  status appends "<id> running", "<id> not running" or "<id> process
  unknown" to the device line.

  An environment's metro carries tunnel { provider, url } for a recorded
  managed tunnel on its reserved port: ngrok, cloudflared or tailscale.
  Plain status prints the provider and URL, with "tailnet-only" for tailscale.
  This describes the record, not a reachability check (\`guide metro\`).

  An environment's metro carries idleStop { reason: "idle", at, idleMinutes }
  when its supervisor stopped the dev server for idleness and nothing serves
  the port since; plain \`status\` prints "stopped (idle)" (\`guide metro\`).
  Whenever nothing serves the port, metro also carries lastStop when the cause
  is known, one of:
    { reason: "idle", at, idleMinutes }
    { reason: "requested", at, by, byPid, byWorkspace? }  a Stim command
    { reason: "signal", at, signal }        a signal no Stim command sent
    { reason: "server-exited", at, mode, code, signal }
    { reason: "vanished", pid, startedAt }   the recorded supervisor is gone
                                             and recorded no cause
  (\`guide metro\`, WHY IT STOPPED).
  When another process answers Metro on the port, metro carries
  heldBy { pid, cwd }, cwd null when its directory could not be read.

  metro also carries bundle, from the bundle requests Stim's middleware
  records in the workspace's metro log: an app's, and Stim's own prefetch
  before a launch. It is absent when the log's tail holds none.

  bundle     { bundling, platform?, startedAt?, percent?, last? }
  bundling   true while a request is in flight: Metro runs, and the request
             started under the current dev server less than 10 minutes ago
  platform   with bundling, the in-flight request's "ios" or "android";
  startedAt  when it started
  percent    0-100, only when Metro reported progress for that request,
             which it does for clients that accept multipart responses
  last       { platform, status, durationMs, finishedAt }: the newest
             finished request, status "ok" or "failed", durationMs from the
             request to the end of the response

  Each entry of environments also carries build: null, or the ios, android or
  macos run that holds this workspace's native-run.lock:

  build   { platform, slot, state, phase, startedAt, phaseStartedAt,
            outcome, outcomeKnown, cacheLookupOutcome?, expectedMs, expectedPhaseMs,
            completedPhaseMs?, basis,
            plannedPhases, missReason?, missProvisional?, detail?, activity?,
            placement, waitingOn?, waitingFor? }

  state            "running" while the run's own native-run claim is live;
                   "stale" when that claim was released or its process is
                   gone -- the run was killed, and the next run replaces the
                   record; "unknown" when the claim set cannot be resolved.
                   Never treat a stale record as a build in progress.
  phase            prepare | cleanup | cache-lookup | wait | prebuild | pods |
                   compile | device | install | launch. prepare covers
                   settings and Metro; cleanup covers the pressure ladder a
                   run waits for under the disk hard floor, and
                   restores the interrupted phase on success. Cleanup has
                   no learned duration; elapsed time and history retain it,
                   while estimates/progress comparisons exclude it and
                   pause during cleanup. wait is waiting on another
                   workspace's build of the same fingerprint. Creating,
                   adopting or booting the owned simulator or emulator
                   before the cache lookup is prepare time, except a new
                   simulator that waits to boot: the run builds while it
                   waits. device starts
                   once the app is ready and covers waiting for the
                   device: its boot, adoption cleanup, a new simulator's
                   creation after the build, or a physical device's lease
                   and connection check. A boot that finishes during the
                   build adds no device time. For a
                   device hosted on another machine, device covers reserving
                   and preparing it there, install covers delivering the
                   app, and launch starts when the host launches it. An
                   --eas-profile run has no cache lookup, so its outcome
                   stays the project's most recent one until install.
                   A stim macos run enters only prepare, compile (SwiftPM,
                   with detail), install (staging the bundle, or fetching
                   it from a build machine) and launch. It has no cache
                   lookup: outcome is null, plannedPhases is null, and
                   builds.macos holds its finished runs, their phases and
                   compileSteps.
  startedAt        when the run started; phaseStartedAt when its phase did
  outcome          "cold" after the local/provider lookups resolve a miss;
                   "hit" after a cached artifact is ready to reuse, including
                   a shared-build hit or a recheck after prebuild or pods.
                   A later recheck can replace the first lookup's outcome.
                   Before resolution, the outcome of this project's most
                   recent run.
  outcomeKnown     true once outcome is this run's own, false while it is
                   the project's most recent one
  cacheLookupOutcome  "hit" or "miss" once an actual cache lookup resolves;
                   absent before resolution and on runs that skip lookup,
                   such as --eas-profile or --no-build-cache
  expectedMs       the median duration of this project's last successful
                   runs with that outcome on that platform, or null with
                   no history. The run estimates twice: when it starts,
                   from every run with the project's most recent outcome,
                   and once when outcomeKnown turns true. From then on only
                   runs that created, adopted or cold-booted their device
                   the way this run did count; a run that reuses a booted
                   device also counts runs recorded before Stim tagged them
                   until 3 tagged ones exist. An Exact app's iOS build
                   says whether its target/ already held simulator output
                   for its configuration; its estimate then counts only
                   runs of the same kind, so a first build is not
                   estimated from incremental ones. Runs that finish meanwhile do not change the
                   estimate.
  expectedPhaseMs  the median duration of this phase in those runs, or null
                   when none of them entered it
  completedPhaseMs  milliseconds spent in each phase the run already left,
                   summing repeated visits. The current visit is excluded;
                   its phase appears only if visited earlier. Absent before
                   any phase completes and on older Stim versions
  basis            how many runs the expectedMs median comes from (at most
                   10 per kind: device-setup runs, and first and
                   incremental uncached builds, keep their own 10)
  plannedPhases    [{ phase, expectedMs }] in phase order: the phases at
                   least half of those runs entered, each with its median
                   in them; null with no such run. The current phase can be
                   one it does not list, such as wait. Draw a progress bar
                   from it rather than from builds, which holds only this
                   workspace's runs and includes offloaded ones
  missReason       once the run knows its cache lookup missed, why, in the
                   shape of lastBuilds missReason below
  missProvisional  true while missReason is the first lookup's miss and the
                   run will prebuild or install pods and look the key up
                   again, because those can change the fingerprint. A hit on
                   that second lookup removes missReason and sets outcome to
                   hit; otherwise missReason is replaced with the final one,
                   whose rekeyedBy lists what changed the key, and
                   missProvisional goes away before compile
  detail           during compile, once the build tool printed a line Stim
                   reads: { step, unit, done, total, line, updatedAt }
    step           the tool's step: configure, compile, link, resources,
                   script, dex, package or sign; null before one is known
    unit           "targets" for xcodebuild, "tasks" for Gradle, "steps" for
                   SwiftPM (stim macos)
    done           xcodebuild: targets it finished (a target counts once
                   xcodebuild touches or signs its product, so an
                   incremental build can end below total); Gradle: tasks
                   it reported so far; SwiftPM: the done of its latest
                   [done / total] line
    total          xcodebuild: targets in its dependency graph; Gradle: null,
                   since its plain output gives no total; SwiftPM: the
                   total of its latest [done / total] line, which can grow
                   as SwiftPM plans more of the build
    line           the latest compile, link or task line, paths shortened
                   to file names, at most 160 characters
    updatedAt      when the build last wrote it; the run writes it at most
                   every 2 seconds
  activity         during device or launch, once Stim observed what the run
                   waits on: { name, startedAt, percent? }. name is
                   "booting" while device waits for the owned simulator or
                   emulator the run is booting; during launch, "bundling"
                   from the app's bundle request to this workspace's Metro
                   until Metro delivered it, or "waiting-ready" while the
                   app reports its readiness pending; absent in between.
                   startedAt is the evidence's time. percent is Metro's own
                   progress for that request, present only once Metro
                   reported one. Activity never changes launched.
  placement        where the build runs: "local", or while it is offloaded
                   { host, phase, startedAt, phaseStartedAt }. host is the
                   remote.machines entry; phase is the step there: sync,
                   deps, prebuild, pods, build (xcodebuild or Gradle) or fetch;
                   startedAt is when the offload started and phaseStartedAt
                   when that step did. Meanwhile phase above follows it as
                   prebuild, pods or compile.
  waitingFor       optional { kind: "build-slot" | "device-slot", inUse, max,
                   since, position, resource } for a slot wait, independently
                   of phase. since is ISO; position is the run's 1-based place
                   in its queue; resource names what it waits for, such as
                   "build slots", "booted devices", "boots in flight",
                   "memory" or "device count". Overlapping waits show the
                   first, then the remaining one.
  waitingOn        while phase is "wait" and the holder is known: { path },
                   the workspace whose build of the same artifact this run
                   waits for; absent otherwise. The lock is machine-wide, so
                   path is usually an entry of environments but can name a
                   workspace that is not listed.

  Plain \`stim status\` prints the same as one line per workspace:

    build: ios compile, 1m10s elapsed -- about 3 min left (median of 4 cold runs)
    build: ios compile on mini-a (build, 2m10s), 3m05s elapsed
    build: ios launch (bundling JS 45%, 12s), 58s elapsed

  The machine keeps every native build run, not only the latest, in
  $STIM_HOME/builds/builds.ndjson (newest 500), read with
  \`stim logs --source builds --json\` (\`guide logs\`, BUILD LEDGER).

  An environment with a recorded run also carries lastBuilds, each
  platform's most recent ios or android run, finished or failed:

  lastBuilds   { ios?, android? }, each { platform, status, cacheHit,
               cacheSkipped, durationMs, fingerprint, startedAt, finishedAt,
               errorCode?, missReason?, buildMachine?, builtOn?, offloadedTo?, offloadFallback?,
               offloadReason?, diagnostics?, devicePlacement? }

  status       "ok" or "failed"
  cacheHit     "local" or "remote" for an app from that cache tier; false
               for an ok run that compiled, or a failed run that had none
  durationMs   the run's wall time; finishedAt is startedAt plus it. Both
               are null when the record carries no duration.
  fingerprint  the key's fingerprint after any prebuild or pod install
  missReason   only on a run that did not install a cached app (it
               compiled, or failed before finding one): { kind, summary, changes,
               changeCount, baseline, rekeyedBy }. kind is "changed",
               "no-baseline", "same-sources", "cache-skipped" or
               "fingerprint-error"; summary names the cause, such as
               "native dependency added: expo-clipboard". changes holds up to
               20 { source, change, category } of changeCount changed sources;
               baseline is { fingerprint, from: "workspace" | "project" }, the
               cached build compared with; rekeyedBy lists "prebuild" or
               "pod install" when those steps moved the key.
  diagnostics  only on a failed run whose compiler reported errors: up to
               5 { file, line, column, message }, null where the compiler
               gave no position.
  cause        only on a failed run: { key, file, line }, the first
               diagnostic with a file and a line, keyed "<file>:<line>",
               else the errorCode (or "failed") with null file and line.
               Failed runs in a row with the same key failed the same way.
  Invalid, unlisted or unpaired selections refuse during setup, before cache
  lookup, and create no lastBuild record or failed-run stats.
  buildMachine selected auto, local or configured machine entry; always on new build records
  builtOn      here or machine name; absent when no build ran (cache/refusal)
  offloadedTo  only on a run a remote machine compiled: its name, or "eas"
  offloadReason
               with offloadedTo: why that machine, what it held warm, its load
  offloadFallback
               only on a run that considered offloading and built here: one
               reason per machine when none took the build, or why the
               offload stopped

  Plain status prints "last build: ios local cache in 12s, android compiled
  in 7m02s". To predict the next run instead, see \`guide facts plan\`.

  Swift Package development carries macos, separate from simulator devices:
    product, bundle, bundleId, executable, launchId, arguments
    app?, supervisor?   { pid, processToken, startedAtMicros }
    state               running | orphaned | stopped | unverified
    build               { state: running | ok | failed, startedAt,
                          finishedAt?, durationMs?, error?,
                          buildMachine?, builtOn?, errorCode?, offloadedTo?, offloadFallback?,
                          offloadReason? }
    host?               { machine, session, appSlot, appAttempt, bundleId,
                          agent } when stim macos --remote placed the app on
                          another Mac; it then has no local app or supervisor
    hostLaunched?       true when that host reported a live app, false when
                          stopped, "unverified" when it could not confirm one
  A live app without its supervisor is orphaned. An identity the system cannot
  verify is unverified. For hosted placements only, status asks the host for
  the session state with about a 3 s timeout per connection and request and
  a 10 s cache. It reports stopped when the host says the session stopped,
  for example after a stim-server restart there, and unverified when the
  host is unreachable or cannot confirm. The placement stays recorded.
  See stim guide macos for local capture, hosting and cleanup.

  An environment with a recorded run also carries builds, each platform's
  last 10 runs, newest first. Its newest entry that is not "interrupted" is
  the run lastBuilds reports, once a run has recorded builds.

  builds         { ios?, android?, macos? }, each a list of lastBuilds entries
                 with { result, slot, configuration, cacheKey, phases }
  result         "succeeded", "failed", "cancelled" (Stim stopped the run
                 after an interrupt or \`stim stop\`) or "interrupted": its
                 process ended without recording a result, such as a kill or a
                 second interrupt, so the next run recorded it with
                 null durationMs and finishedAt, no cache facts, and 0 for the
                 phase it stopped in
  slot           the device slot, "default" without --slot
  configuration  the iOS configuration or Android variant the run built,
                 "Debug" or "debug" by default; null when the run ended
                 before resolving it
  cacheKey       the cache key the run looked up or stored under
  phases         milliseconds spent in each phase the run entered, among
                 prepare, cache-lookup, wait, prebuild, pods, compile,
                 device, install and launch; runs recorded before device
                 existed count their device time in prepare and install

  Only runs that record a last build are listed: a run that stops before
  looking up a build, such as a bad flag, is not. A run that builds or reuses
  an app and then fails at the device, install or launch step is listed as
  failed with its error code. Estimates (expectedMs) come from run statistics, not builds.

  done and total are counts, not a completion fraction: a target or task
  can take a second or ten minutes, and cached work finishes instantly.

  Each environment also carries disk, and each owned simulator and owned
  emulator in ios, android and slots carries disk, once \`status --watch\` has
  measured them:

  disk (environment)  { worktreeBytes, nodeModulesBytes,
                      nodeModulesPrivateBytes, buildBytes, measuredAt }
    worktreeBytes     the linked worktree, or else the checkout holding the
                      workspace, node_modules included; the linked
                      worktrees nested inside a checkout are not counted
    nodeModulesBytes  node_modules at that root and at the workspace path;
                      part of worktreeBytes; du counts APFS clones in full;
                      null until measured, and again after a reinstall or
                      a fresh clone until the next measurement
    nodeModulesPrivateBytes
                      what deleting that node_modules would free:
                      blocks no copy-on-write clone (worktree warm clones
                      it) or hard link outside it shares; null off APFS
                      and Linux ext2/3/4, tmpfs, btrfs and XFS, or like
                      nodeModulesBytes until measured. gc's node_modules
                      privateBytes and the daemon's cleanup read the same
                      measurement
    buildBytes        Stim's folder for the workspace: Xcode derived data,
                      Gradle outputs and logs
    measuredAt        the oldest of the three measurements; a figure not
                      measured yet is null
  disk (device)       { bytes, measuredAt }: the simulator's data folder
                      under CoreSimulator/Devices, or the AVD's .avd folder

  \`status --watch\` runs one disk walk at a time machine-wide, at low
  priority, off its refresh path. A folder is due 5 minutes after its last
  walk ended (an hour when its environment is idle), or 20 walk durations if
  longer; all watchers' walks are 4 durations apart. Checkout walks skip
  node_modules and ios/Pods at the root and each environment; worktreeBytes
  adds their trusted sizes. Trees are walked on reinstall, after 6h if a
  clone changed, and daily. A failed walk retries at that interval.
  One-shot status reads $STIM_HOME/disk-usage; fields appear after a walk.

  An environment carries agents when coding-agent sessions work in it, most
  recently active first:

  agents        [{ tool, sessionId, title?, cwd, startedAt?, lastActiveAt?,
                pid?, openUrl?, webUrl? }]
    tool        claude-code | codex | t3-code | antigravity
    title       the short name the tool keeps for the session; never a
                prompt or any conversation content
    cwd         the session's working directory, canonical
    lastActiveAt the tool's last update of the session, or the last Stim
                command the session ran here when that is newer
    openUrl     opens the session in the Claude desktop app
                (claude://code/continue), the Codex app
                (codex://threads/<id>), or T3 Code
                (t3code://threads/<environmentId>/<id>) when that app is
                installed on the Mac; absent for a Claude Code session
                started in a terminal
    webUrl      https://claude.ai/code/<id> for a Claude Code session with
                Remote Control connected; it opens the session in a browser
                or the Claude mobile app

  A session works in an environment when its cwd is the environment's
  path or inside it (the deepest environment wins), or is the environment's
  git worktree root. \`status --watch\` looks for sessions at most every 15
  seconds: Claude Code sessions in ~/.claude/sessions whose process runs,
  Codex threads in $CODEX_HOME (~/.codex) updated in the last 30 minutes,
  T3 Code threads in ~/.t3/userdata updated in the last 30 minutes
  except completed delegated tasks, and
  Antigravity conversations in ~/.gemini/antigravity running or updated in
  the last 30 minutes. Sessions hosted by a T3 Code thread attribute to
  t3-code rather than the underlying provider. It caches them in
  $STIM_HOME/agent-sessions.json, which one-shot status reads and ignores
  once it is 2 minutes old. All sources are other tools' internal files; a
  missing or changed one only drops its sessions.
  \`start\`, \`ios\`, \`android\`, \`web\`, \`reload\`, \`logs\` and
  \`worktree warm\` also record T3CODE_THREAD_ID, CLAUDE_CODE_SESSION_ID,
  CODEX_THREAD_ID, or ANTIGRAVITY_CONVERSATION_ID from the shell that ran
  them, so that session is listed for 30 minutes after the command even
  when status cannot see it, and for as long as it runs.

  When a watcher stops finding a session it found on its previous look, it
  records the session in each environment it worked in, under
  $STIM_HOME/workspaces/<id>/ended-agents.json, for 3 days:

  endedAgents   [{ tool, sessionId, title?, cwd, startedAt?, lastActiveAt?,
                openUrl?, webUrl?, endedAt }], most recently ended first
    endedAt     the last time a watcher found the session running; a Codex,
                T3 Code, or idle Antigravity session ends 30 minutes after
                its last update, or earlier when a T3 delegated task ends

  The other fields are as the watcher last found them. A session that runs
  again is listed in agents only.

  memorySource says how a memory figure was obtained:

  footprint  physical footprint, the figure Activity Monitor's Memory
             column shows, read by a small helper Stim compiles with the
             Xcode command line tools into $STIM_HOME/helpers on first use
  rss        summed resident set size, for machine owners when the helper
             cannot be built (no Xcode command line tools, Linux). It
             overstates a simulator many times over.
  estimate   a fixed amount per booted simulator, detected emulator,
             running Metro and running Chrome

  An environment's memoryMb is what its own processes use now, the sum of
  memoryMb over the machine owners whose workspace is that environment,
  builds included, when machine.memorySource is footprint. Otherwise it is
  the estimate, with memorySource estimate.

  capacity.committedMb sums memoryMb; in a \`status --watch --json\` line each
  figure, including an environment's memoryMb, is held on its own (see
  \`guide lifecycle\`), so the sums can differ from what they sum.

  capacity.load, capacity.builds and capacity.devices are always present:
  builds and devices carry the derived caps when concurrency.maxBuilds and
  concurrency.maxDevices are 0. capacity.tests, shaped like builds, appears
  while stim test holds a slot. capacity.platformDevices lists only the platforms whose cap is set (see \`guide lifecycle concurrency\`):

  load     { cpus, loadPerCore, busyAt, limit, state }. loadPerCore is the
           5-minute load average divided by cpus, to one decimal. busyAt is
           server.maxLoadPerCore (\`guide settings remote\`). state is free under
           busyAt, busy at or over it, where automatic placement prefers
           another machine, or holding at or over limit. limit is null:
           no setting sets it yet, so state is never holding.

  builds   { max, inUse, holders: [{ slot, workspace, client, since,
           unresolved?, claim? }] }. inUse counts the slots below max that a
           new build cannot take. workspace is the root of the local build in
           the slot; client is the device id of the client whose offloaded
           build this machine runs in it. An unresolved slot has a claim
           whose holder Stim cannot identify; both are null, and the slot
           stays in use until that claim is removed. claim is { unresolved,
           removeCommand }: the claim, its owner pid, claim time and
           liveness, an offloaded build's job and other claims, and one
           command removing them and its fingerprint-work/<job>; gc and
           maintenance list it in blocked. Run it once nothing of that
           build runs.
  devices  { max, inUse, unknown?, holders: [{ platform, label, workspace,
           slot, booting? }] }, the owned devices the cap counts: booted or
           booting stim simulators, owned emulators adb lists, and boots in
           progress. label is the label of the workspace that records the
           device, with its device slot; for a device no workspace records,
           label is its name and workspace and slot are null. inUse is null
           and unknown says why when the devices could not be listed.
  platformDevices  { ios?: { max, inUse, unknown? }, android?: { max, inUse,
           unknown? } }, the booted owned simulators and emulators counted
           against concurrency.maxIosDevices and concurrency.maxAndroidDevices.
           Each key is present only while its cap is set, whether or not
           concurrency.maxDevices is.

  What is using CPU and memory now is the top-level machine section:

  daemon { mode, setting?, running: { pid, since } | null, older?: { pid, stop, verified }, lastTickAt, intervalMs,
           claim?, pressure?, waiting?, recent?, diskPacer? }
    mode is on, report or off: the running daemon's mode, which it keeps from
    the command that started it, else daemon.mode as resolved here. setting is that resolved daemon.mode when it differs from the
    running daemon's. running comes from a live claim at
    $STIM_HOME/daemon/claim. older is a stim-daemon from before Stim 2.0 that
    holds that claim exclusively, with its pid and the command that stops it;
    verified is true when its claim has the record that daemon writes; stimd
    stops it. It is not the running daemon, so running is
    null and the old daemon's tick and pressure are not reported. lastTickAt and
    intervalMs come from $STIM_HOME/daemon/snapshot.json, which also holds
    the tick's measurement and each running workspace's decision; null
    before a first tick. A last tick older than three intervals while it runs
    means its ticks are late (\`stim doctor\`). claim is an unresolved claim's
    path and reason with removeCommand. pressure is the last tick's
    { level, disk, memory, reasons, memoryWarningSince } (\`guide lifecycle
    budget\`), absent until a tick measured it; the snapshot also lists the
    ladder's actions. diskPacer lists each measured volume and device with
    freeMb and the effective highMb and criticalMb limits in MiB. Defaults
    scale per volume. criticalMb is the higher of the critical limit and
    the hard floor. A zero result omits the corresponding field.
    waiting lists the runs queued for a build slot or a
    device boot now, { resource: "build" | "boot", position, workspace,
    label, platform?, since }, absent when none waits. recent is the last 20
    actions any daemon of this home took, oldest first, each a ladder action
    with the tick's time { rung, kind, target, workspace?, outcome, bytes,
    partial?, detail, restore?, at }, partial when bytes is a lower bound; the idle stage at idle.minutes is rung 1 there
    too. unverified lists the children whose cleanup the running daemon could
    not verify and stays up for, { since, child, message, remedy }, absent when none;
    status prints a line for each; doctor adds its remedy. crashHold is { build, count, until, remedy }, present while stimd
    refuses to start after three abnormal exits of one build within 10 minutes;
    abnormalExits lists the last day's abnormal exits, { at, build, pid,
    reason, home? }, oldest first, home naming what to fix when the Stim home
    caused it. Status prints both; doctor reports the hold. unanswered { pid,
    waitedMs, socketMissing? } means no probe reply in waitedMs (3 s). With a tick over three intervals old, status and doctor say to re-run status, then end the pid if it still does not answer. A stimd that died with no clean exit (killed, out of memory,
    crashed) is logged by the next stimd as stimd_predecessor_lost in
    daemon.ndjson and counts, unless it died in an earlier system boot; a handover
    whose successor never started is logged as successor_missing and the next
    command starts a stimd at once. Status prints the newest action as "Last daemon action" and every
    workspace's stage line: running with its last activity, idle or dormant
    with the time in it, or stopped.

  maintenance { mode, lastChecks: { pressure, size, worktree, sweep }, pressure, sizes,
                lastPass, running, queued?, deferred?, recent, plan, invalid?, history?, diskPacer? }
    mode is off, report or on. Plan actions start with would-; the records
    of actions taken drop the prefix (clear-outputs, trim-cache, empty-cache,
    remove-worktree, remove-orphan, unregister-cache). held: why an acting
    pass kept that action.
    deferred lists the checks host load is holding back, each with the epoch
    milliseconds it was first deferred; it is absent when none is.
    diskPacer: fillMbPerSecond, firstFreeMs (null if unknown), predictive target/times.
    history is the last daemon tick's filesystem-change source: fsevents or
    fallback, with a reason for fallback. It does not prove the daemon is live.
    lastChecks are epoch milliseconds or null. running is the disk owner's
    active cleanup turn, with startedAt and trigger; queued counts waiting
    units. Both come from the worker through the live owning daemon, never
    from a check stamp or a completed tick.
    lastPass carries startedAt, durationMs, trigger, mode, freedBytes
    (0 in report mode), actions, stopped (0), blocked. recent holds the last 20 action, failure
    and blocked records written to the cleanup log and a workspace's maintenance log.
    What each run cleared, kept or failed is in $STIM_HOME/gc/gc.ndjson,
    read with \`stim logs --source gc --json\` (\`guide logs\`, GC LOG).
    invalid names invalid settings; invalid cache caps use their defaults,
    while invalid maintenance settings disable passes.

  machine   null, or { memorySource, owners: [{ kind, name, workspace,
            slot?, id, owned, cpuPercent, residentMb, memoryMb,
            processes }] }

  kind         macos      the owned Swift Package app and supervisor
               windows    the owned Windows desktop app and supervisor
               linux      the owned Linux desktop app and supervisor
               simulator  a booted simulator's launchd_sim tree
               emulator   an emulator's launcher and qemu tree, by its -avd
               metro      a workspace's supervisor and Metro trees
               build      a running ios or android run's process tree,
                          xcodebuild, Gradle and compilers included
               browser    the Chrome of \`stim web\` and its supervisor
               server     stim-server
               shared     machine-wide processes no workspace owns:
                          CoreSimulator services, adb server, Gradle and
                          Kotlin daemons, Watchman, the emulator's netsimd
  workspace    the workspace that records the device or runs the process;
               null for a device no workspace records and for server and
               shared
  id           the simulator's UDID, the AVD name, Metro's port or the
               build's platform; null otherwise
  owned        true for what Stim started and stops: a workspace's owned
               device (\`stim stop --slot <slot>\`), its Metro (\`stim
               stop\`), build or Chrome. Never act on an owner with false.
  cpuPercent   ps %CPU summed over the owner's processes; 100 is one core
  residentMb   summed resident set size. Pages shared between processes
               count once per process, so a simulator reports well above
               its physical footprint.
  memoryMb     summed physical footprint when machine.memorySource is
               footprint; a process the helper cannot read, another user's
               or one that just exited, counts its resident size. Equals
               residentMb when memorySource is rss.

  Each process counts in exactly one owner, the one whose root process is
  its nearest ancestor, so the supervisor a build started counts as Metro,
  not as the build, and a Gradle or Kotlin daemon counts in the build that
  started it until that build exits, then as shared. Processes with no owner
  are left out. machine comes from one host ps, the one status reads for
  device activity, and one run of the footprint helper. It is null when no
  simulator is booted, no workspace is active and no build runs: status then
  runs neither. \`status --watch --json\` rereads both every 15 seconds while
  machine is not null, with no other subprocess.`,
    },
    plan: {
      summary: 'the ios and android --plan payload: fingerprint, cacheHit, prebuild, missReason, expectedMs and basis',
      body: () => `  stim ios --plan --json            # or: stim android --plan --json

  { platform, slot?, fingerprint, cacheKey, cacheHit, provider,
    cacheSkipped, prebuild, outcome, expectedMs, basis, missReason?,
    placement?, buildPlacement?, bundleId?, refusal? }

  fingerprint   the fingerprint the run would look up first; with
                --eas-profile, the one EAS CLI computes; null for an
                integration with no build cache (Exact), whose next build
                always compiles
  cacheKey      the key under that fingerprint; null for an EAS miss
  cacheHit      "local", "remote", or false for a miss
  provider      the remote tier that answered, "eas" with --eas-profile,
                otherwise null
  cacheSkipped  true when cache reads are off (--no-build-cache or config)
  prebuild      on a miss, the run's decision for the native dir: "none",
                "generate", "regenerate" or "refuse"; null on a hit
  outcome       "hit" or "cold"; null when the run would refuse
  expectedMs    the median wall time of this project's last successful runs
                with that outcome on that platform, or null with none
  basis         how many runs expectedMs comes from (at most 20: runs that
                set up their device and runs that did not are not told apart
                before the run)
  missReason    on a predicted cold build with cache reads on, why the
                cache has no app, in the shape of lastBuilds.<platform>
                .missReason (\`guide facts status\`), compared with the same
                baseline the run would use. kind is "changed",
                "no-baseline", "same-sources", "cache-skipped" (an
                integration with no build cache) or "prebuild-pending": a
                baseline exists and the run would prebuild first, which the
                plan does not, so changes compare the fingerprint before that
                prebuild; changeCount 0 then means those inputs match the
                baseline. rekeyedBy is empty.
  placement     with ios.remote or android.remote set to auto, remote,
                remote-only or a Mac, where the plan assumes the device runs:
                "on <machine>" or "this machine; <word> may use <machines>";
                absent otherwise
  buildPlacement  { preference, reason }: the resolved --remote-build
                preference and what it means for this build
  bundleId      the app's bundle id when the integration reads it before
                building (Exact's app.json app.id)
  refusal       { code, message, remedy } when the run would refuse:
                STIM_PREBUILD_FAILED for a tracked native dir the fingerprint
                leaves out, STIM_EAS_BUILD_MISSING for an EAS miss

  A plan that would refuse still exits 0: the payload is the answer. A plan
  that cannot be computed prints the error contract and exits 1, for example
  STIM_NO_FINGERPRINT, STIM_EAS_UNAVAILABLE, or STIM_BAD_ARG for a flag that
  picks a device. When and why a plan and the run can differ: \`guide
  lifecycle builds\`.`,
    },
    stats: {
      summary: 'the stats payload, what counts as a run, hit, miss and failed, timeSavedMs, the heartbeat estimate',
      body: () => `  stim stats --json

  { "version": 1,
    "project": { "key": "<path>", "ios": <bucket|null>,
                 "android": <bucket|null> } | null,
    "machine": { "ios": <bucket|null>, "android": <bucket|null> },
    "offload": { "today": { "here", "offloaded", "fellBack" },
                 "machines": { "<machine>": { "today": <day>,
                                              "total": <totals> } },
                 "placements": [<placement>, ...] },
    "capacityRefusals": [<capacityRefusal>, ...],
    "capacityWaits": [<capacityWait>, ...],
    "agentDevice": <AgentDeviceUsage|null>,
    "swiftpmCache": <SwiftpmCacheUsage|null> }

  \`project\` is null outside a project; a platform with no run yet is null.
  A bucket carries runs, failed, hits, misses, coldRuns, coldRunMs, hitRuns,
  hitRunMs, timeSavedMs, firstRunAt and lastRunAt, plus lastColdBuildMs and
  lastPodsMs once the project has compiled or installed pods, and
  offloadedRuns, offloadedRunMs and lastOffloadHost once a remote machine
  compiled one. An offloaded run is a miss but not a cold run, so the cold
  average, time saved and build estimates stay local. Milliseconds are
  integers. Optional coldCleanupMs, hitCleanupMs and offloadedCleanupMs
  carry the cleanup within those raw totals; comparison averages and cache
  credit subtract it.

BY DAY
  stim stats --since 7d|30d|YYYY-MM-DD [--json]

  { "version": 1, "since": "<first day>", "earliest": "<day>" | null,
    "days": { "<YYYY-MM-DD>": { "<platform>": <day bucket> } },
    "platforms": { "<platform>": <day bucket> + timeSavedMs } }

  Native builds of every platform from that local day on (7d is today and
  the six days before). Days come from $STIM_HOME/builds/daily.json, a year
  of buckets folded from build-ledger lines as the ledger evicts them, plus
  the live ledger; a build is in one or the other. A day bucket carries
  builds, failed, hits, remoteHits, misses, bypassed (cache results of
  succeeded builds), hitRunMs, coldRuns, coldRunMs (succeeded local misses),
  local, fellBack, offloaded { "<machine>": n }, and compilerCache
  { xcode|ccache: { hits, total } } and gradleTasks when recorded.
  timeSavedMs is hits times the mean cold run over every kept day, less
  hitRunMs, pooled across projects. earliest is the first day on record.

CAPACITY REFUSALS
  capacityRefusals?: [{ at, kind: "device", platform: "ios" | "android",
                       max, workspace }]
  Only device refusals with STIM_AT_CAPACITY are recorded; build caps wait.
  at is the ISO timestamp, max is the cap of the limit that was full
  (concurrency.maxDevices, or the platform's concurrency.maxIosDevices or
  concurrency.maxAndroidDevices), and workspace is
  the workspace id used by status and Desktop. The list is newest first:
  the last 50 from the last 7 days, omitted when empty. Desktop uses events
  within 6 hours for its device-limit suggestion, including terminal runs.
  Recording is best effort and does not change the refusal. Plain stats
  output is unchanged.
  capacityWaits?: [{ at, kind: "device-wait", platform: "ios" | "android",
                    ms, max, workspace }]
  Each owned-device slot wait records its whole elapsed milliseconds,
  including waits that time out or fail. It has the same 50-event, 7-day
  retention, newest-first order, workspace id and best-effort recording.
  It is omitted when empty.

AGENT-DEVICE DISK USAGE
  agentDevice: { version: 1, measuredAt, bytes, complete, stateDir,
                 runnerBuilds, workspaces, hosted }
  bytes sums known state, separate runner builds, workspace and hosted bytes;
  complete is false when a measurement fails. Individual unknown byte fields
  are null. Absent directories have zero bytes and present: false.
  stateDir defaults to ~/.agent-device. AGENT_DEVICE_STATE_DIR overrides it
  only when it does not overlap a workspace agent-device dir or the hosted dir.
  stateDir: { dir, present, bytes, sessions: { dir, bytes, count },
              logs: { dir, bytes }, other: { bytes, largest: [{ name, bytes }] } }
  runnerBuilds: { dir, present, bytes, sharedBytes, platforms: [
    { platform, dir, bytes, entries: [{ name, dir, bytes, lastUsedAt,
      packageVersion, xcodeBuildVersion, inUse, inUseReason }] }] }
  inUseReason is lease, lock, unreadable or null. Lease means a live owner or
  runner matched by start time; lock means a live or unknown lock owner.
  Unreadable lock owners and unreadable or unknown leases use unreadable.
  Dead lock owners and leases do not mark entries in use.
  workspaces: [{ dir, projectRoot, bytes }]; hosted: { dir, bytes, sessions } | null.
  $STIM_HOME/agent-device-usage.json caches the measurement and resolved roots
  for 10 minutes. stats and gc measure; no other command measures this
  state. Server stats.get reads only the cached value.
  Stim never trims or deletes the shared runner builds, sessions, logs and other
  state or the hosted driver dir; a workspace's own agent-device dir goes only with its workspace.

SWIFTPM CACHE DISK USAGE
  swiftpmCache: { version: 1, measuredAt, dir, present, bytes, complete } | null.
  The user-level cache is ~/Library/Caches/org.swift.swiftpm on macOS and
  org.swift.swiftpm under XDG_CACHE_HOME (default ~/.cache) elsewhere.
  It is shared by every SwiftPM build on the machine; only gc's rung 9
  removes it, at critical (\`guide cleanup gc\`).
  bytes is null and complete is false if du fails; absent directories have
  present: false, bytes: 0 and complete: true. Plain output omits absent caches.
  $STIM_HOME/swiftpm-cache-usage.json caches the measurement for 10 minutes,
  keyed on the resolved dir. stats and gc alone run du -sk with a
  20-second timeout. Server stats.get reads only the cached value. status,
  start, ios, android and the pressure ladder never measure it. gc reports it as
  sections.swiftpmCache, never in caches or actionable; only rung 9 at
  critical removes it.

HOW A RUN IS COUNTED (\`stats\`)
  Every \`ios\` or \`android\` invocation that got as far as computing a
  cache key is one run, in this project's bucket and in the machine-wide one.
  The project key is the app's path IN THE SOURCE CHECKOUT, so every
  worktree of a repository pools into one bucket and two apps in a monorepo
  do not. A run that ends through an error or an uncaught exception counts
  only as \`failed\`; \`launched: "unverified"\` or \`"bundling"\` is a
  success. Otherwise the run's own \`cacheHit\` decides: "local" or "remote"
  is a HIT, false is a MISS -- including a release run on a phone and a swap
  that fell back to a full build. A miss adds its \`durationMs\` to the cold
  runs; a hit adds it to the hit runs and credits \`timeSavedMs\` with this
  project's mean cold run BEFORE it, minus its own duration, floored at zero.
  A hit that WAITED for another workspace's build (\`waitedForBuild\`) counts
  as a hit and is credited nothing: the compile it skipped was paid for in the
  wait, and with no cold run recorded for this project and platform there is
  nothing to compare against, so it credits nothing either. The saved figure
  is therefore an ESTIMATE and is printed as one. The file is
  $STIM_HOME/stats.json (see \`guide lifecycle builds\`). Beside the
  aggregates it keeps the last 10 successful runs per project, platform and
  outcome (hit or cold), plus the last 10 that created, adopted or cold-booted
  their device, that did not wait for another workspace's build: each
  one's duration and per-phase durations. An iOS run whose build skips the
  artifact cache (an Exact app's, or one the cache cannot key) keeps only
  that sample, as a cold one (an Exact app's tagged first or incremental),
  and counts in none of the aggregates above; such an Android run is not
  recorded. \`stim status\` estimates a running
  build from them (see \`guide facts status\`); \`stats --json\` does not
  print them.

  A run also keeps the duration of its own two long phases in that bucket:
  the build phase of a miss that compiled (lastColdBuildMs) and the last
  \`pod install\` (lastPodsMs). The last value only, not a series. THAT IS
  WHERE THE HEARTBEAT ESTIMATE COMES FROM. A later run reads this project's
  bucket before it compiles, and prints:

    build       still compiling (1m00s of ~3m10s)
    pods        still installing (1m30s of ~1m40s)

  The \`~\` value is THIS PROJECT'S LAST COLD BUILD, or its last
  \`pod install\`, and never a mean: a project's build time drifts with its
  size, so the most recent run is the best single guess. Past the estimate
  the line reads \`(4m00s, usually ~3m10s)\`, because a slower machine is not
  a hang. A project with no record yet gets \`(1m00s)\`, the elapsed alone,
  and a warm run has no long phase to size. That read takes no lock and
  ignores what it cannot read, so nothing about statistics can change a
  run's outcome.

DEVICE PLACEMENT (\`ios|android --remote auto\`)
  Auto runs include devicePlacement: { decision, reason, machine? } in the run
  facts, lastBuilds and build history. decision is "local", "hosted",
  "waited-locally" (the local run actually waited for a device slot) or "eas"
  (remote.easFallback put it on an EAS Simulator, reported like --remote eas). The same
  optional devicePlacement appears on the status device entry for each slot.
  Hosted host facts include selected: "auto" or the named machine, and reason
  for automatic placement. Plain status prints (auto: <reason>) after the host.
  Old hosted records without selected still read as the machine name.

BUILD PLACEMENT (\`offload\`)
  Every run that compiles records where it built and why, in a placement: { at, project, platform,
  decision, reason, machine?, buildMs?, slotWaitMs?, deviceSlotWaitMs?, localEstimateMs?, failed? }.
  slotWaitMs and deviceSlotWaitMs are whole milliseconds waiting for build
  and owned-device slots respectively, present only when positive.
  decision is "here", "offloaded", or "fell-back" (it tried a remote machine
  and built here). reason is why: the run's \`placement:\` reason, such as
  "load 0.6/core, 1 of 3 build slots busy here" (auto keeps the build here
  while this machine has room) or "--remote-build local" (which prints no line),
  or for a fallback the cause, prefixed by the machine it concerns, such as
  "mini: saturated: load 2.4/core there, at or above 2/core". buildMs is the compile here, or the offloaded build's
  total (offer, sync, build and fetch); localEstimateMs is this project's
  last cold build here before the run. A run that hits the cache or waits
  for another workspace's build compiles nothing and records none.
  placements lists them newest first: the last 100 from the last 7 days.
  Per machine, \`total\` keeps { offloaded, offloadedMs, savedMs, fallbacks,
  lastOffloadAt?, lastFallbackAt? } for good and \`today\` counts { offloaded,
  offloadedMs, savedMs, fallbacks } from the placements on this machine's local
  calendar day. savedMs sums localEstimateMs minus buildMs over offloaded
  builds that had an estimate, so it is an ESTIMATE and is negative when the
  machine was slower. \`offload.today\` counts the day's placements by
  decision. A fallback counts against a machine only when the run knows
  which one: the machine that failed, or the only one paired.`,
    },
  },
};

export default facts;
