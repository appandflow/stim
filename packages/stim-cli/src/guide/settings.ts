import { ANDROID_AVD_CONFIG_HELP } from '../workspace/settings.ts';
import { REMOVED_SETTINGS, SETTINGS, SETTINGS_SCHEMA_URL, UPGRADE_GUIDE_URL } from '@stim-cli/core/state';

const DISK_PRESSURE = `DISK PRESSURE THRESHOLDS ARE MACHINE-LEVEL AND ON BY DEFAULT
In ~/.stim/config.json, or the environment, which overrides the file:

  disk.minFreeGb          STIM_DISK_MIN_FREE_GB          default 10% of volume (40-100 GB)
  disk.criticalFreeGb     STIM_DISK_CRITICAL_FREE_GB     default 3% of volume (15-30 GB)
  disk.hardFloorGb        STIM_DISK_HARD_FLOOR_GB        default 5

Disk pressure measures the volumes holding the Stim home, storage directory,
build worker root or Metro cache. It is high below disk.minFreeGb and critical
below disk.criticalFreeGb. If the workspace or Stim home volume stays below
disk.hardFloorGb on recheck, start, ios and android refuse with STIM_LOW_DISK.
When unset,
minFreeGb and criticalFreeGb scale per volume (256 GB: 40/15 GB, 512 GB:
51/15 GB, 926 GB: 93/28 GB, 1 TB+: 100/30 GB). 0 turns a threshold off.
Disk pressure still becomes critical below the hard floor, even with
criticalFreeGb at 0. These settings apply in every Stim home, STIM_HOME
ones included. A value of the wrong shape
refuses start, ios and android with STIM_BAD_ARG. Memory has no threshold to
set: it never refuses, and the ladder's memory level is fixed. At high and
critical, the node_modules or Pods of an idle linked worktree, and last of an
idle main checkout, can go once past the pressure-scaled staleness age when
its private size exceeds disk.criticalDependencyMinGb (1 GiB,
STIM_DISK_CRITICAL_DEPENDENCY_MIN_GB). Setting idle.dormantDays to 0 turns
off rung 10 entirely (every tier, including stim gc --pressure critical);
idle.sourceDormantDays 0 turns off its main checkout tier.
See \`guide lifecycle budget\` for the ladder.`;

const DEVICE_POOL = `THE DEVICE POOL BOUNDS ARE MACHINE-LEVEL
\`pool.iosParkedMax\` caps how many parked simulators \`worktree remove\` may
leave behind for a later workspace to adopt. It is machine-level because the
disk they sit on is the whole machine's. A parked simulator keeps
its apps and data, so it can hold gigabytes until \`stim gc\` at high (oldest first, until the level clears) or critical (all) deletes it.

  {
    "pool": { "iosParkedMax": 3 }
  }

in ~/.stim/config.json, or STIM_POOL_IOS_PARKED_MAX in the environment, which
overrides the file. Absent means 3. \`0\` turns parking and adoption off:
\`worktree remove\` deletes the simulator, \`ios\` never adopts, and a pool
that already exists stays where it is until \`gc\`. A value that is
not a whole number 0 or more is refused by name on \`worktree remove\` and
\`ios\`, and warned about by \`status\`, \`gc\` and \`doctor\`.

\`pool.bootedGraceMinutes\` (or STIM_POOL_BOOTED_GRACE_MINUTES) is how many
minutes \`worktree remove\` keeps a simulator that is booted booted as it
parks it, and \`stop\` keeps the workspace's own owned simulator booted, while
memory pressure is normal and a device slot is free, so the next adoption or
\`ios\` skips the boot. Absent means 15; \`0\` shuts it down at park and at
\`stop\`.
When \`STIM_HOME\` is set it is 0 unless the variable is set. See
\`guide lifecycle pool\`.

Android uses \`pool.androidParkedMax\` or STIM_POOL_ANDROID_PARKED_MAX with
these same defaults and validation rules. \`android\` validates that bound;
\`worktree remove\`, \`status\`, \`gc\` and \`doctor\` check the applicable
platform bounds. Android adoption matches the system image and AVD creation
settings, preserves the APK, and clears app data before launch. See
\`guide lifecycle pool\` for cleanup and the system state that remains.

The host also uses these bounds for hosted iOS and Android parking on stop,
separately from its local pool and across all hosted clients per platform.
It adopts only a compatible device of the same client, clears app data and
removes other apps. Parked devices persist across a clean stim-server restart;
eviction, adoption-time reconciliation and revocation delete them through
owned-device teardown. See guide lifecycle hosted-ios.

When STIM_HOME is set, parking and adoption are OFF unless
the corresponding STIM_POOL_IOS_PARKED_MAX or STIM_POOL_ANDROID_PARKED_MAX
is set too. A redirected home is a scoped config --
test suites and the end-to-end harness use one -- and a scoped config must not
leave simulators on the machine it cannot account for. A redirected home that
wants a pool says so with the variable.`;

const REMOTE_INTRO = `REMOTE MACHINES AND PHONE APP
When the user mentions slow builds, a busy machine, a full disk or device limit, or
wanting updates away from the desk, tell them about Stim Desktop > Settings >
Connections > This machine uses > Add, or \`stim remote add <machine>\` in their terminal (another
machine on the tailnet that builds for this one, or a Mac that also hosts simulators) or Connections > Using this machine > Add > Pair a Phone (the Stim phone
app). Stim Desktop also suggests these itself, at most once a day and never
during a build. Agents only tell the user: they never run \`stim setup\`,
never edit \`remote.*\`, \`server.*\` or \`hosting.*\` for the user, and never
approve requests.
`;

const REMOTE_MACHINES = `${REMOTE_INTRO}
REMOTE MACHINES ARE MACHINE-LEVEL
\`remote.machines\` names the remote machines this machine may build on and host owned
simulator sessions on, by MagicDNS name with an optional serve port (default
7443). Name each node and port once. From any directory:

  stim remote add mini-a
  stim remote list
  stim remote remove mini-a
  stim remote update mini-a [--channel next | --to <version>]
  stim remote update mini-a --name "Office Mini"

\`stim remote add\` appends the machine to the machine-scope list, keeping the
entries already there, asks it for build and device-host approval and prints
the setup command for it. A person on that machine runs that command in its
terminal, or pastes it in Stim Desktop there under Settings > Connections > Using
this machine > Add > Machine to Build or Run Simulators Here (stim guide settings
setup); until then the entry stays pending. A build approval grants full
access to the account stim-server runs as on that machine: project code runs
there unsandboxed. A device-host approval runs this machine's apps there, and a
macOS app runs unsandboxed. Approve only machines you trust. \`stim remote list\` contacts every listed machine
and reports both approvals; it asks nothing new. \`stim remote remove\` drops the
entry and forgets this machine's credentials for it, or keeps both when the
credentials are unreadable; the remote machine keeps
its approval until a person there runs the \`stim pairings revoke\`
command it prints. Each takes --json. \`stim settings set remote.machines\`
replaces the whole list. When remote.machines is not a list, \`stim remote\` and
every device placement on a remote machine refuse, and build placement treats
it as empty; tell the user to run \`stim settings
set remote.machines '["<machine>"]'\` with their machines, and do not change it
yourself: \`stim remote add\` refuses the same way until it is a list. Each machine in \`stim remote list --json\` carries
serverKeyFingerprint (the pinned stim-server key, or null before the first
answer), reachability (reachable, unreachable, key-changed or unknown, from
this run's contact) and revoke, the \`stim pairings revoke <id>\` commands
a person on that machine runs to withdraw its approvals, and name, its
remote.machineNames name or null.

\`stim remote update <machine>\` updates an approved machine to the newest
release on its channel whose peer is at least this caller's. --channel next
includes prereleases for this request without changing the worker's channel.
--to <version> asks for exactly that published release; an unpublished
one, or --to with --channel, is STIM_BAD_ARG. The worker refuses a pin, a
downgrade, or a target at or below its newest build marked bad after a crash
loop. Run \`stim engine update\` on a pinned worker to resume updates. If the
worker's peer is too old, pass --to with this machine's version. The
command prints the version and the worker's staged, switched or refused answer.

\`stim remote update <machine> --name <name>\` only renames: it stores the name
in remote.machineNames here, contacts nothing, and \`stim remote list\`,
Stim Desktop and the phone app show it; an empty name shows the name the
machine reports again. A name is a label: --remote and other selectors still
take the entry. Removing the entry drops its name.

\`stim settings set --remote <machine> <key> <value>\` and \`stim settings unset
--remote <machine> <key>\` change the machine layer of a remote.machines entry.
That machine must approve this one for settings: the first run prints the
\`stim setup --settings\` command a person runs there; then run it again. Only
machine settings that are neither sensitive nor gates are written, so the
remote machine's approvals, network exposure, worker root, plugins, agent driver,
cache and temporary folders, discovery and CAS toolchain change only there;
the rest refuse with STIM_SETTING_NOT_REMOTE. The approval is full trust: it
can change cleanup, retention, recording and disk thresholds there. A machine whose Stim
predates it refuses with the update command to run. Stim Desktop edits the same
settings on a paired machine's page when that pairing has control.

The order of \`remote.machines\` is the priority order: the
simulator, emulator and macOS app each go to the first listed machine that
has approval, a free slot, a 5-minute load per core under that machine's own
\`server.maxLoadPerCore\`, normal memory pressure and a device it can make for
the request, and the next one in order only when it does not; a
machine the build preference names (--remote-build, STIM_REMOTE_BUILD or
remote.build) goes ahead of the list. A
machine at its caps, over its load limit, unreachable or lacking approval is
skipped; load does not rank the machines that qualify, so the first one fills
before the next is used. A build machine must also pass the toolchain, plugin,
CocoaPods and disk checks (stim guide settings build-toolchain). A build goes
first to a machine that holds the exact completed artifact, which skips the
slot, load, toolchain, plugin, CocoaPods and disk checks (a SwiftPM app keeps
the toolchain check). A fresh build ranks the machines that qualify by what
they hold: this checkout in use, then built for the platform, then on disk, then its dependency install
or another checkout's build of the project; the order breaks ties.
One run picks a machine with ios, android or macos --remote <machine> for the
device or app and --remote-build <machine> for the build. A project plugin's
macOS app always builds here, and --remote places the app like any other. Put the fastest machine first and set the order with
one command; \`stim doctor\` prints it as \`placement order\` and gives each
machine a \`priority\` in its JSON:

  stim settings set remote.machines '["fast-mini","slow-mini"]'

A host reports its own load limit in its device offer; a stim-server older than
that does not, and this machine's \`server.maxLoadPerCore\` stands in for it.

A machine on the same local network without Tailscale: stim guide settings remote-lan.

Automatic membership is separate from approval. In Desktop Settings > Remote
Machines, use Builds enabled and Simulators enabled for this machine or a
configured remote. The equivalent machine settings list the excluded members;
both default to []:

  stim settings set remote.buildPoolDisabled '["local"]'
  stim settings set remote.devicePoolDisabled '["mini-a"]'
  stim settings unset remote.buildPoolDisabled

Use local for this machine and exact remote.machines entries for remotes, including
case and port. Names are not trimmed; unmatched entries exclude nothing. Copy the
configured name or use Desktop's switches. Each pool
must retain local or at least one configured remote already approved for that role.
Offline approved members count as configured members, but placement still requires
an available compatible host. A remote that tailscale status reports as running an
OS other than macOS is never a device-pool member or hosting candidate, since it
cannot host; an unknown OS counts as able to host. Settings refuses removing the
last member, including removing it from remote.machines. Disabling does not unpair a machine or stop a run.

These settings apply only to new automatic work requested by this machine. They do not
change which work other requesters send to a host. Named placement and --remote-build
local bypass membership; the default device placement without --remote auto remains
local. Existing local and hosted device sessions keep their owner. Cache hits remain
usable without compiling. If local is excluded, automatic placement cannot fall back
to a local compile or boot; unavailable hosts and unsupported offloads refuse. Excluding
local alone does not trigger billed EAS fallback; an existing explicit EAS opt-in still
requires the physical device cap or queue condition. Restore membership before retrying or choose
an explicit placement. Build and simulator memberships are independent.

A remote machine is used for a capability only after it grants that approval. Build
and device-host approvals are separate: a machine in the list that never granted
one is not an error, it is not used for that capability, and doctor reports
it plainly.

CALLSTACK DEVICEROUTER LIMITS
  remote.deviceRouterMaxMinutes
                        Maximum minutes of each Callstack DeviceRouter session
                        (--remote devicerouter), passed as --max-minutes;
                        positive integer, default 15, machine scope only.
  remote.deviceRouterMaxUsd
                        Maximum USD charge of each Callstack DeviceRouter
                        session, passed as --max-usd; number >= 0.01, default
                        1, machine scope only. Never used by automatic fallback.`;

const REMOTE_LAN = `REMOTE MACHINES ON THE LOCAL NETWORK
A machine on the same local network, without Tailscale, is named
\`local:<host>\`: its private IPv4 address or host name, with an optional
stim-server port (default 7787). On the worker, a person first chooses where
stim-server listens with the machine setting \`server.lanAddresses\`, a list of
network interface names or private IPv4 addresses. It defaults to [], which
listens on no local network address; wildcard, loopback, public and IPv6
addresses are refused, and the running server applies a change within seconds.
An interface name follows the interface onto whatever private network it
joins, so name the address on a machine that moves between networks, and an
interface only on a worker that stays put. Then the person runs the setup
command \`stim remote add\` prints here:

  stim settings set server.lanAddresses '["10.0.0.92"]'     # on the worker
  stim remote add local:10.0.0.92                           # on this machine

Every connection runs Stim's Noise handshake, so plain WebSocket carries it
without TLS, and the address never identifies anyone. Nothing on a local network
vouches for the worker's key, so \`stim setup\` prints the worker's server
key fingerprint and \`stim remote list\`, run by a person in a terminal, shows
the fingerprint the worker answered with and pins the key only after they
confirm it matches. Until then the entry reports key-unconfirmed and is not
used. Agents never answer that question. The printed setup command carries the
ticket, which is a credential: whoever spends it first, after setup stores it,
gets the approval, and on a local network that takes only the ticket and a
route to the worker, not tailnet membership. Agents show it only to the user.
Offloaded builds and hosted Debug and
Release runs work there. Agent control of hosted iOS and Android Debug runs
goes through a loopback port of this workspace's Metro supervisor, which
carries it over its own authenticated connection; Release runs and hosted macOS
apps there report agent control as none.
\`stim pair\` puts \`ws://<address>:<port>\` in the phone pairing code
when Tailscale is not running and \`server.lanAddresses\` is set.`;

const IOS = `IOS SETTINGS
  ios.deviceType        e.g. "iPhone 17 Pro" -- the simulator model this
                        workspace's owned sim is created as, spelled exactly as
                        \`xcrun simctl list devicetypes\` names it, and one an
                        installed runtime can create. Readable from the
                        machine layer too, so one machine can default every
                        workspace to a model; a project layer still wins. The
                        \`--device-type\` flag overrides this per invocation. A
                        name no installed runtime offers is STIM_BAD_ARG and
                        the creatable names are printed, naming the layer the
                        value came from
  ios.runtime           e.g. "26.2" -- the iOS runtime that sim is created on,
                        as a version ("26.2") or a runtime's full name
                        ("iOS 26.2"); nothing else matches. Readable from the
                        machine layer too, so one machine can default every
                        workspace to a runtime; a project layer still wins.
                        The \`--runtime\` flag overrides this per invocation,
                        and an uninstalled version refuses the same way,
                        naming the layer the value came from
  ios.autoInstallRuntime false (default). With true and an explicit ios.runtime
                        or --runtime version, install a missing iOS runtime
                        with Xcode on the local or named approved Mac before
                        continuing. --install-runtime opts in for one run.
                        Requires 20 GB free for download and unpacking;
                        typically downloads 8-10 GB (actual size varies).
                        Automatic placement, eas/proxy and physical phones
                        do not install runtimes. Shared runtimes are removed
                        manually in Xcode Settings > Components.
  ios.scheme            e.g. "RNTester" -- the shared Xcode scheme to build
                        when the workspace lists several and none matches
                        its name, which otherwise refuses with
                        STIM_NO_SCHEME. The \`--scheme\` flag overrides it
                        per invocation; an \`--eas-profile\` build reads only
                        the flag. Part of the cache key, like the flag, so
                        it also skips the older Expo buildCacheProvider tier,
                        which may key only on the fingerprint. Workspace or
                        committed scope.
  ios.configuration     e.g. "Release" -- the Xcode configuration to build
                        (simulator only). Committing
                        { "ios": { "configuration": "Release" } } makes every
                        \`stim ios\` in the app a release-shaped build:
                        embedded JS, no Metro, cache keyed -release-sim-<arch>, and
                        a JS-bundle swap on cache hits. The \`--configuration\`
                        flag overrides this per invocation. Unset means Debug.
  ios.remote            where the simulator runs, with the same meaning as
                        --remote: "local" here, even when a lower layer says
                        otherwise; "auto" here, and on an approved Mac from
                        remote.machines when this machine is full or busy;
                        "remote" on an approved Mac with room: the one the
                        build preference names (--remote-build,
                        STIM_REMOTE_BUILD or remote.build) first, then
                        remote.machines order, here only when none takes it;
                        "remote-only" the same but never here; a named
                        approved Mac exactly that Mac; "proxy", "eas" or
                        "devicerouter" a remote device backend. Unset runs here. A --device run
                        ignores it. See lifecycle hosted-ios.
  ios.projectPath       directory under the app holding a bare React Native
                        app's Xcode project and Podfile; default "ios". "."
                        is the app directory itself (RNTester's layout).
                        Detection, pod install, xcodebuild, the bundle id,
                        doctor, worktree warm and remove, and remote builds
                        all use it. A subdirectory is fingerprinted the way
                        ios/ is; "." hashes every top-level entry except
                        node_modules, Pods, build, android, .stim.json and
                        anything git ignores, so a JS edit misses the build
                        cache instead of risking a stale build. Workspace or committed scope. ios refuses
                        with STIM_BAD_ARG a path that escapes the app or
                        holds no .xcworkspace or .xcodeproj, and any value
                        on an Expo app, whose prebuild writes ios/.
  ios.simslim           "on" or "off"; default "on", machine or project
                        layers. "on" slims every Stim-owned iOS simulator
                        with the default service categories when no
                        ios.simslimProfile is set; a profile always wins. A
                        workspace, repo or committed "off" opts that app out
                        of a machine "on" and restores stock services. See
                        \`stim guide lifecycle simslim\`.
  ios.simslimProfile    a JSON profile under the app directory, at most
                        64 KiB, that keeps categories or services enabled
                        while slimming. iOS 18.5 or newer only. See
                        \`stim guide lifecycle simslim\`. Each local
                        \`stim ios\` writes the profile's overrides on its
                        Stim-owned simulator while it is shut down; a
                        simulator already matching is left alone. Removing the
                        setting restores the default categories. Absolute paths, root or
                        symlink escapes, and missing files are refused before
                        simulator creation. Remote and unowned simulators are
                        never slimmed.
  ios.signingIdentity   e.g. "Apple Development: Jane (TEAMID5678)" -- the
                        keychain identity to re-seal a \`--device\` build with,
                        overriding the one Stim derives from the artifact's own
                        embedded.mobileprovision. Discovery is zero-config, so
                        this exists only for the case discovery cannot cover.
                        The name must be one \`security find-identity -v -p
                        codesigning\` prints.
  ios.signingIdentitySha1
                        the 40-character hex SHA-1 hash printed beside that
                        name. Set it when two certificates share one common
                        name: Stim is non-interactive, so it refuses an
                        ambiguous identity rather than picking one. It wins
                        over ios.signingIdentity.
  ios.appStoreConnectKeyPath, ios.appStoreConnectKeyId, ios.appStoreConnectIssuerId
                        machine scope only; STIM_ASC_KEY_PATH, STIM_ASC_KEY_ID
                        and STIM_ASC_ISSUER_ID each override their own
                        setting when set and non-empty. The absolute
                        path of an App Store Connect API key (.p8), its key
                        ID and its issuer ID. Only \`stim device provision
                        ios\` reads them, passing them to xcodebuild as
                        -authenticationKeyPath/-authenticationKeyID/
                        -authenticationKeyIssuerID instead of the Xcode
                        account, so provisioning works on a Mac where nobody
                        signs in to Xcode. Set all three or none; Stim never
                        reads the key file or prints its path. Builds never
                        use them.
  ios.lanHost           e.g. "192.168.1.42" -- the address a phone uses to
                        reach this workspace's Metro on an \`ios --device\`
                        Debug run, pinning the interface on a multi-NIC Mac
                        whose en0 is not the one the phone shares. A bare
                        address or hostname ONLY: never a scheme, a port, or a
                        URL, because the channels that carry it to the phone
                        (the dev-client deep link and the bundle's ip.txt)
                        compose the URL themselves. Unset means Stim orders the
                        host's non-internal IPv4 interfaces en0 first, then the
                        remaining en* by index -- react-native-xcode.sh's own
                        heuristic, so Stim and a plain Xcode run pick the same
                        interface.`;

const ANDROID = `ANDROID DEVICE SETTINGS
  android.runtime       emulator (default) or experimental apksim. Project
                        scope. Requires Apple Silicon macOS, Android CLI
                        1.1.17205650+. For agent-device support see
                        stim guide lifecycle options.
  android.systemImage   e.g. "system-images;android-36;google_apis;arm64-v8a"
                        -- the sdkmanager package id the owned AVD is created
                        from. Readable from the machine layer too, so one
                        machine can default every workspace to an image; a
                        project layer still wins. The \`--system-image\` flag
                        overrides this per invocation. An id this SDK has not
                        installed is installed first (android.installImages);
                        with installImages never, or an id for another ABI,
                        it is STIM_BAD_ARG with the installed ids printed,
                        naming the layer the value came from.
  android.installImages auto (default) or never. With auto, when no installed
                        system image matches the request, \`stim android\`
                        installs the one android.systemImage or
                        \`--system-image\` names, else
                        system-images;android-36;google_apis;<host ABI>, with
                        the SDK's own \`sdkmanager --install\` before it
                        creates the owned AVD; a slot whose owned AVD
                        finished a boot keeps it and installs nothing. It
                        installs only images for
                        this machine's ABI, never accepts an SDK license (an
                        unaccepted one refuses and names \`sdkmanager
                        --licenses\`), needs 8 GB free on the SDK volume and
                        cmdline-tools/latest, and runs one install per SDK
                        root and Stim home; a second run waits for it. never
                        refuses with the \`sdkmanager --install\` line instead.
                        For a hosted run the host's machine value decides,
                        and stim-server installs into its own ANDROID_HOME.
                        \`stim gc\` marks the images Stim installed
                        (stimInstalled).
  android.deviceProfile e.g. "pixel_fold" -- the avdmanager hardware profile a
                        new owned AVD is created with, spelled exactly as
                        \`avdmanager list device -c\` prints it. Defaults to
                        pixel_6 (1080x2400, 420 dpi); "pixel_tablet" and
                        "pixel_fold" give a tablet and a foldable, and
                        avdmanager writes the foldable's hinge and posture
                        keys from its profile. Readable from the machine
                        layer too, so one machine can default every workspace
                        to a tablet. A set profile counts as a request: each
                        run then checks it with avdmanager (about 2s), and a
                        workspace that already owns an AVD of another profile
                        refuses until that AVD is reaped. The \`--device-profile\` flag overrides it
                        per invocation, and an id avdmanager does not offer is
                        STIM_BAD_ARG with the offered ids printed; that check
                        runs avdmanager only when a profile is given. A
                        parked AVD is adopted only by a request for its own
                        profile. When this workspace already owns an AVD of
                        another profile, a requested profile refuses rather
                        than booting it; reap the AVD to create the new one.
                        "pixel_fold" and "resizable" need a system image
                        whose advancedFeatures.ini turns on SupportPixelFold
                        (recent images such as API 34 google_apis do); the
                        emulator quits on boot without it, so Stim refuses
                        the pair with
                        STIM_BAD_ARG and names an installed image that has it.
                        Existing AVDs keep their display settings; parked AVDs
                        from the old generic profile are not adopted.
  android.dataPartitionSizeGb
                        whole GiB for a newly created owned AVD's data
                        partition. Defaults to 8; accepts 6 through 16384.
                        Existing AVDs are never resized because Android
                        userdata grows but does not shrink. Recreate the
                        environment to adopt a changed value.
  android.avdConfigFile
                        path under the app directory to a flat native
                        key=value INI fragment,
                        at most 64 KiB. Stim parses it and
                        merges supported values into avdmanager's generated
                        config.ini before first boot; it is never used as a
                        replacement file. Absolute paths, app-directory or
                        symlink escapes, malformed or duplicate lines, and
                        unsupported keys are refused before AVD creation.
  android.avdConfig     flat object of the same native keys. It merges key by
                        key across settings layers and overrides the selected
                        avdConfigFile fragment. Boolean values accept true,
                        false, "yes", or "no"; numbers and enums are checked.
                        Supported keys and values:
${ANDROID_AVD_CONFIG_HELP.map((line) => `                          ${line}`).join('\n')}
                        Identity, architecture, host path, storage, image,
                        kernel, camera, other snapshot and boot-lifecycle, and
                        unknown keys are protected. fastboot.forceColdBoot=yes
                        cold boots the AVD on every start without saving a
                        Quick Boot snapshot, useful for tools such as Maestro
                        that fail on snapshot boots. The emulator may normalize
                        a valid value. These overrides apply only to a newly
                        created AVD; existing and recovered AVDs are never
                        rewritten.
                        Unless these settings set hw.keyboard, every AVD Stim
                        creates gets hw.keyboard=yes, so the emulator takes
                        gRPC key events. The one rewrite: a parked AVD created
                        before that default gets it when a workspace adopts it.
                        On displayless Linux, Stim launches with
                        -gpu swiftshader_indirect -noaudio; those arguments
                        override hw.gpu.enabled, hw.gpu.mode, hw.audioInput,
                        and hw.audioOutput for that headless launch. With
                        androidEmulatorApp "stim-desktop" on macOS, -gpu host
                        overrides hw.gpu.mode the same way.
  android.remote        where the emulator runs, with the same words as
                        ios.remote: "local", "auto", "remote", "remote-only",
                        a named approved Mac in remote.machines, "proxy",
                        "eas" or "devicerouter". Unset runs here. A --device run ignores it. See
                        lifecycle hosted-android.`;

const ANDROID_BUILD = `ANDROID BUILD SETTINGS
  android.gradleRoot    directory holding gradlew and settings.gradle(.kts),
                        relative to the app; default "android". It may sit
                        outside the app but not outside the repository:
                        RNTester in the React Native monorepo uses "../..".
  android.module        the app's Gradle project path; default ":app", e.g.
                        ":packages:rn-tester:android:app". Its directory is
                        Gradle's default mapping from the root and must hold
                        a build.gradle(.kts). With either set, Gradle runs
                        from the root with qualified tasks such as
                        <module>:assembleDebug; both values join the cache
                        key and the remote build job, and the root's
                        settings, build script, gradle.properties and
                        gradle/ are fingerprinted. Native sources Gradle
                        builds from elsewhere in the repository are not:
                        list them in cache.fingerprintInputs.
                        android refuses with STIM_BAD_ARG a root outside the
                        repository or without settings.gradle, a module
                        without a build script, and either value on an Expo
                        app, whose prebuild writes android/. Workspace or
                        committed scope.
  android.variant       e.g. "productionDebug" -- the gradle variant to
                        assemble and install on a project with product
                        flavors. A repo like tlon-mobile with
                        flavorDimensions "profile" and production/preview
                        flavors has NO plain assembleDebug output: commit
                        { "android": { "variant": "productionDebug" } } and
                        \`stim android\` runs assembleProductionDebug,
                        finds the APK in apk/production/debug/ and keys the
                        build cache on the variant. The \`--variant\` flag
                        overrides this per invocation. Unset means plain
                        assembleDebug. A variant whose name ENDS IN Release
                        (\`release\`, \`productionRelease\`) is a release
                        build: embedded JS, no Metro, cache keyed on the
                        variant, and an APK re-pack on cache hits. See
                        \`guide lifecycle release\`.
  android.artifactInputs a native Gradle APK cache declaration:
                        complete: true, ignored: [exact repository-relative files],
                        outputs: [generated repository-relative directories],
                        localFiles: [exact project-relative or absolute files],
                        environment: [variable names]. complete promises all
                        inputs are repeatable and dependencies pinned. Include
                        signing keys and every external or environment input.
                        Missing local files and environment values are hashed
                        as absent. Configured files providers can share the APK
                        and verification receipt. Input values stay local;
                        this is not build-worker transfer authorization.
                        See the native Android guide.
  android.offloadInputs a native Gradle build-worker declaration:
                        {"complete":true,"ignored":[],"outputs":["build","app/build"]}.
                        complete confirms Git-visible source plus the exact
                        repository-relative ignored files suffice for this
                        build. outputs names generated directories reported
                        by AGP; recorded outputs can survive worker sync.
                        Omitted optional inputs can change build results.
                        Worker APK caching also requires artifactInputs. See
                        \`stim guide lifecycle native-android\` for input,
                        privacy and worker requirements.
  android.keystore      the keystore a RE-PACKED release APK is signed with,
                        absolute or relative to the project root. Unset means
                        android/app/debug.keystore, which every RN and Expo
                        android project carries -- the right default, because
                        what this signs is a local emulator install and never
                        anything distributed. Set it only when the release
                        variant must be signed with the repo's own key. A
                        value in the committed .stim.json must resolve
                        inside the repository (symlinks included); an
                        absolute path outside it needs --scope workspace
                        or repo.
  android.keystorePassword
                        the password for it. apksigner's SCHEMED form is
                        passed through unchanged (\`env:MY_KS_PASS\`,
                        \`file:/keys/pw.txt\`, \`stdin\`), which is how a
                        committed .stim.json avoids carrying a secret; a
                        bare string (or \`pass:<password>\`) is the literal
                        password, handed to apksigner through its
                        environment, never its command line. Unset means
                        the debug keystore's fixed "android".`;

const METRO = `METRO SETTINGS
  metro.tunnel          selects how a remote device reaches this workspace's
                        Metro after remote intent exists. Plain \`start\` stays
                        local. For Expo and bare React Native, "auto" (default)
                        first tries an authenticated and working ngrok.
                        After an auth refusal,
                        or any failure before ngrok returns a URL, it falls back
                        to cloudflared. "off" asserts the device
                        shares this machine and is the only mode that needs no
                        tunnel. "expo" lets the Expo dev server tunnel itself.
                        "cloudflared" and "ngrok" name a managed provider
                        explicitly. "tailscale" explicitly selects a tailnet-only
                        foreground serve process, never Funnel; "auto" never
                        selects it. The device must share the tailnet. See
                        \`guide metro\`. Any other value is refused as invalid.
  metro.command         argv array that starts this app's dev server, for an
                        app whose Metro only runs through its own command,
                        e.g. ["node", "../react-native/cli.js", "start",
                        "--port", "{port}"]. No shell; it runs from the app
                        directory, and {port} becomes the reserved Metro port,
                        which the command must pass. It replaces the detected
                        mode with command-child (see \`guide metro\`).
                        Workspace or committed scope.
                        Metro must keep running from inside the app, which
                        is how Stim proves it is this app's. Without Stim's
                        Metro reporter, launches stay UNVERIFIED. start
                        refuses with STIM_BAD_ARG a value that is not such an
                        array or has no {port}, --reset-cache (put the
                        command's own reset flag in metro.command instead),
                        and any use on Windows.
  metro.ngrokUrl        the stable managed ngrok URL. It requires metro.tunnel
                        "ngrok" and passes --url to ngrok http. Stim owns
                        this process.
  metro.publicUrl       an existing tunnel's URL. Takes precedence over
                        starting one, whatever metro.tunnel says -- Stim
                        did not create it, so a Metro request through it is
                        still gated through a public bundle probe. Set it
                        before Expo start so the manifest advertises it.
  metro.port            this workspace's Metro port, 1024-65535;
                        STIM_METRO_PORT overrides it. Stim reserves this
                        number instead of picking one from 8082 up, for a
                        workspace whose tools already expect a port. A
                        committed value suits a single checkout; give each
                        worktree its own in the workspace layer or the
                        environment. start refuses with STIM_BAD_ARG when
                        another workspace reserves it or another process
                        holds it. start, ios, android and web refuse a
                        changed pin while this workspace's dev server runs
                        (run stim stop before retrying) or its supervisor
                        cannot be verified (stop it with the tool that
                        started it). A foreign holder is refused before
                        anything starts; this project's Metro on the pin is
                        attached to. --no-metro-check uses the pin, then the
                        recorded port, then 8081, without probing or reserving;
                        an invalid pin still refuses.
  metro.warmupUrl       optional object with per-platform bundle URLs:
  metro.warmupUrl.ios
  metro.warmupUrl.android
                        an HTTP(S) URL or a /path ending in .bundle, with the
                        full query the app uses, including a matching platform.
                        Unset uses the app's most recent bundle request from
                        the workspace's metro log, then Expo's manifest or the
                        bare React Native defaults.
                        Stim preserves the path and query but always requests
                        this workspace's verified local Metro port; a supplied
                        host and port are ignored. No defaults are added to an
                        override. This only configures prefetch, not the app.
                        For example, in .stim.json:
                        { "metro": { "warmupUrl": {
                          "ios": "/src/main.bundle?platform=ios&dev=true&lazy=true"
                        } } }
                        Use the app's complete request for custom options.
                        URLs must encode spaces and omit fragments. doctor
                        validates the shape and platform but cannot discover
                        runtime entry-point or dev-menu overrides or auto-fix
                        them. See \`guide metro\` for warmup behavior.`;

const PROJECT = `MACOS, TEST, SERVICES, WEB, WORKTREE AND CACHE SETTINGS
  macos.product         the explicit Swift Package executable product built in
                        Debug by stim macos
  macos.infoPlist       development Info.plist relative to Package.swift,
                        without shared URL schemes or an update feed
  macos.artifactInputs  complete pinned, repeatable inputs producing a relocatable
                        app for completed build caching. See stim guide macos.
  macos.arguments       string array passed directly to the executable;
                        see stim guide macos for the prototype's limits
  macos.assetCatalog    optional .xcassets directory relative to Package.swift,
                        compiled into Contents/Resources before signing
  macos.resources       map of Contents/Resources destinations to source paths
                        relative to Package.swift; see stim guide macos
  macos.remote          where stim macos launches the app, with the words of
                        ios.remote except "eas" and "proxy": "local" here;
                        "auto" here unless this machine is busy, then an
                        approved Mac in remote.machines; "remote" on an
                        approved Mac with room: the one the build preference
                        names (--remote-build, STIM_REMOTE_BUILD or
                        remote.build) first, then remote.machines order, here
                        only when none takes it; the build itself follows
                        remote.build (stim guide settings builds); "remote-only" the same but never here,
                        which keeps the app from taking focus on this Mac; a
                        named Mac exactly that Mac. The --remote flag
                        overrides it. A recorded hosted app keeps its Mac
                        until stim stop. Unset runs here. See stim guide macos.
  windows.product       display name of the owned Windows desktop app built and
                        staged by stim windows; defaults to the detected project
                        or executable name
  windows.buildCommand  explicit build command string for stim windows when not
                        using auto-detected .NET or Cargo defaults
  windows.executable    path relative to the project root of the built Windows
                        executable staged by stim windows
  windows.arguments     string array passed directly to the Windows executable
  windows.remote        where stim windows launches the app, with the words of
                        macos.remote ("local", "auto", "remote", "remote-only",
                        or a paired machine name; no "eas" or "proxy"). See
                        stim guide windows.
  linux.product         Linux app target. Defaults to the detected target or
                        executable name.
  linux.buildCommand    custom build command in place of Cargo, Meson or CMake
  linux.executable      project-relative executable. Set with linux.buildCommand.
  linux.arguments       string array passed to the Linux app
  linux.remoteBuild     build placement. Overrides remote.build. STIM_REMOTE_BUILD
                        and --remote-build take precedence.
  linux.remote          app host. Both placements accept local, auto, remote,
                        remote-only or a paired machine. See stim guide linux.
  test.remote           where stim test runs a command, with the words of
                        macos.remote: "auto", the default, here unless every
                        concurrency.maxTests slot is taken or the load per
                        core is at or above server.maxLoadPerCore, then a
                        remote.machines entry that approved test runs. The
                        --remote flag overrides it. See stim guide lifecycle.
  test.macos.command    argv stim test macos runs in place of its build and
                        swift test. See stim guide lifecycle.
  services              the workspace services, keyed by name: { "start":
                        command, "stop"?, "teardown"?, "orphanTeardown"?,
                        "ready"?, "ports"?, "idEnv"?, "env"?, "envFile"?,
                        "cwd"?, "dependsOn"? }. Without stop, start is a process Stim
                        supervises. stim services start records each service
                        as resolved and later stops run only that record.
                        See \`guide services\`.
  web.url               the page \`stim web\` opens in the owned Chrome, an
                        http:// or https:// URL. {port:<label>} becomes the
                        workspace's named port (allocated like \`stim ports
                        get <label>\`), and {port:metro} its Metro port.
                        Unset, Expo apps open http://localhost:<metroPort>/
                        and other apps refuse until it is set. Example:
                        http://localhost:{port:web}/apps/groups/.
                        See \`guide web\`.
  web.ignoreCertificateErrors
                        true starts the owned Chrome with
                        --ignore-certificate-errors, for dev servers with
                        self-signed certificates (default false). It applies
                        only to Stim's own profile, never to your browser.
  web.viewport          desktop (default, 1280x800) or phone (390x844 at 3x
                        with touch events) for the owned Chrome page.
  agentDeviceBin        local executable, absolute or relative to the app,
                        e.g. node_modules/.bin/agent-device in .stim.json.
                        STIM_AGENT_DEVICE_BIN > workspace > committed.
                        A broken setting refuses. Hosts use their own copy.
  agentDriver           local launch hint: agent-device, argent or auto
                        (default). Auto picks Argent only if installed on
                        PATH or in the project and agent-device is absent.
                        All scopes; STIM_AGENT_DRIVER wins. status --json
                        shows agentDriver { setting, resolved }. Argent is
                        for local iOS simulators and Android emulators.
                        Hosts and EAS supply their own agent commands.
  updateCheck.disabled  true turns off stim guide's daily check for a newer
                        Stim release and its update line (default false).
                        Commit it in the repository-root .stim.json for a
                        project that pins its stim version. Any nonempty
                        STIM_NO_UPDATE_CHECK also turns it off.
  worktree.exclude      ignored-path skip list for worktree warm. Settings
                        come from the source checkout's repository-root
                        .stim.json. A nonempty .worktreeexclude in the source
                        checkout replaces this setting. Registered nested Git
                        worktrees are always skipped.
  worktree.outputs      repository-relative folders the project's own scripts
                        build into, deleted with an idle checkout's other
                        build outputs. Every worktree uses the list in the
                        main checkout's repository-root .stim.json.
  worktree.defaultBranch
                        the branch the source checkout is expected to sit on,
                        read only by \`worktree warm --refresh\`, which WARNS
                        (and continues) when the source checkout is on another
                        branch, because the copy then carries that branch's
                        dependencies. Unset, the branch
                        \`git symbolic-ref --short refs/remotes/origin/HEAD\`
                        names is used; set it when origin/HEAD is missing or
                        wrong. Neither answering means no warning, not an error.
  cache.provider        one optional SECOND-TIER cache provider: a module
                        path relative to the settings file that names it, or a
                        package name. It implements the stim/plugin
                        contract and can serve Metro transforms, native build
                        artifacts, or both. The local filesystem stays tier
                        one; a provider is read only after a local miss and
                        written after the local write. Failures and timeouts
                        are cache misses, never build or bundle failures.
                        Stim ships no provider and never configures one.
                        This module is EXECUTABLE CODE that every worktree of
                        this app runs; review a committed value the way
                        you review a build script.
                        \`stim plugin list\` and doctor report a value that
                        does not resolve or declares another cache-provider
                        integer; \`stim settings set\` warns and still writes.
                        \`stim ios\` and \`stim android\` use it unless
                        artifact or remote artifact caching is disabled. Metro
                        uses its local filesystem store.
  cache.options         free-form object handed to that module's factory. It
                        merges key by key from the layer that names the
                        provider, higher layers that name none, and lower
                        layers that name the same provider resolved from the
                        same directory. Options in a layer naming another
                        provider, or in a lower layer naming none, are
                        ignored. Keep secrets out of the committed file: read
                        them from the environment or the machine layers.
  cache.fingerprintEnv  array of environment variable names or * globs passed
                        to config evaluation and keyed in the native
                        fingerprint instead of ambient shell variables. Useful
                        when app config enumerates process.env. Non-keyable
                        machine locations, pinned variables, Stim machine
                        vars, and private Stim credentials stay untouched.
                        Workspace, repo or committed scope.
  cache.ignoreEnv       array of environment variable names or * globs omitted
                        from config evaluation and the native fingerprint.
                        Applies before cache.fingerprintEnv (ignore wins).
                        Useful for machine-local or harness session variables.
                        All scopes (machine, workspace, repo, committed).`;

const EAS = `EAS SETTINGS
  remote.easBuildFallback
                        an eas.json development profile name; unset (the
                        default) never falls back. When remote.build is auto,
                        an Expo Debug simulator or emulator build misses every
                        cache, no build slot is free here and no
                        remote.machines entry takes it, Stim builds it on
                        billed EAS Build with this profile instead of waiting:
                        it downloads a finished EAS build of the same
                        fingerprint when one exists, else starts one. Never
                        for release, --device, --scheme, --configuration,
                        --variant, --no-build-cache or --eas-profile runs, or
                        another --remote-build. If eas-cli is missing, logged
                        out or the profile does not fit, the run says why and
                        waits as before. Machine or project scope; a committed
                        value opts in everyone who runs the app. Only the user
                        enables it. See lifecycle eas.
  remote.easFallback    true lets "auto" or "remote" (ios.remote, android.remote
                        or --remote) run the simulator or emulator on a
                        billed EAS Simulator when this machine is at a
                        device cap (concurrency.maxDevices or a per-platform
                        cap, or has runs queued) and no
                        remote.machines entry takes the run, instead of waiting
                        or refusing with STIM_AT_CAPACITY. Default false. A
                        busy machine with a free slot never uses it. Stim checks
                        first that the run could use --remote eas (eas-cli
                        with simulator commands, eas simulator:availability,
                        agent-device, the default slot, a reachable Metro);
                        otherwise it waits or refuses as before. Machine or
                        project scope; a committed value opts in everyone who
                        runs the app. Only the user enables it. See lifecycle
                        hosted-ios.
  remote.easMaxDurationMinutes
                        Minutes after which EAS stops each EAS Simulator session
                        Stim creates (--remote eas or the easFallback), so a
                        session nobody ended stops billing. A positive integer;
                        default 30. Machine scope only. stop and gc
                        still end a session sooner; a run after the cap expires
                        replaces the stopped session. Stim passes it to eas sim
                        as --max-duration-minutes. EAS rejects a value above the
                        account plan's session limit, so raise it only as far
                        as the plan allows. A run reuses a live session without
                        checking its remaining time.`;

const MACHINE = `CONCURRENCY LIMITS ARE MACHINE-LEVEL, NOT A PER-PROJECT SETTING
The concurrency caps are not in the layered settings -- they are not per-project,
because the resource they share (cores, RAM, booted simulators) is the whole
machine's. They live under a top-level \`concurrency\` key in
~/.stim/config.json, set with \`stim settings set\` or by hand:

  {
    "concurrency": { "maxBuilds": 2, "maxDevices": 3 }
  }

The keys are concurrency.maxBuilds and concurrency.maxDevices, plus the
per-platform device caps concurrency.maxIosDevices,
concurrency.maxAndroidDevices and concurrency.maxMacosApps, and
concurrency.maxTests for test commands, with concurrency.testWorkers for the
workers of each. A boot must fit
its platform cap and concurrency.maxDevices; the per-platform caps only
tighten (see \`guide lifecycle concurrency\`).

or via the environment, which overrides the file:

  STIM_MAX_BUILDS=2 STIM_MAX_DEVICES=3 stim ios

  concurrency.maxIosDevices      STIM_MAX_IOS_DEVICES
  concurrency.maxAndroidDevices  STIM_MAX_ANDROID_DEVICES
  concurrency.maxMacosApps       STIM_MAX_MACOS_APPS
  concurrency.maxTests           STIM_MAX_TESTS
  concurrency.testWorkers        STIM_TEST_WORKERS

Unset or 0 means the derived cap: concurrency.maxBuilds max(1, floor(CPU
cores / 6)), concurrency.maxTests max(1, floor(CPU cores / 6)),
concurrency.maxDevices max(2, floor((RAM - 4 GB) / 1.5 GB)). The
per-platform caps stay unlimited at 0, and concurrency.testWorkers at 0 keeps
the per-run worker formula. See \`guide lifecycle concurrency\` for
what each cap does.

PROJECT PLUGINS ARE MACHINE-LEVEL
Top-level \`plugins\` in ~/.stim/config.json turns project plugins on: one
\`stim plugin add <package>\` installed from npm (it writes
<package>@<version>), by package name (@stim-cli/plugin-godot) or short name
(godot, exact), or a plugin directory by absolute path (a leading ~ is the
home folder). Each one's package.json
declares a project type Stim does not bundle; a folder holding its marker
files is then a project root that worktree and status handle; android runs
a build the manifest declares. \`stim guide api\` has the manifest and the rules.

  stim plugin add @stim-cli/plugin-godot

WEB SHARE EXPOSURE
Machine settings for \`stim share\`. See \`guide share proxy\` for proxy setup.
  share.exposure   auto (default), tailscale or proxy. auto uses a Tailscale
                   Funnel route when the tailscale command is installed and
                   logged in, else proxy. proxy never runs tailscale serve or
                   tailscale funnel
  share.publicUrl  the https address your reverse proxy serves, optionally with
                   a path prefix the proxy keeps, such as
                   https://demo.example.com
  share.port       the loopback port proxy mode binds (default 7790), so the
                   proxy can name it
  share.trustForwardedFor  use X-Forwarded-For for per-client login limits in
                          proxy mode (default false). Enable only if the
                          proxy overwrites or appends the header itself

DEVICE RECORDINGS CAN BE TURNED OFF
stim-server records the screens of owned simulators, emulators and the
Stim-owned Chrome page while an automation tool drives them or a paired client
watches them, so the phone app can scrub back through them. It keeps the last
15 minutes of footage per device under $STIM_HOME/workspaces/<id>/recordings/,
on this machine only, and serves it only to paired clients. \`recording.enabled\`
turns it off:

  stim settings set recording.enabled false --scope machine

It is a boolean, true by default, set at machine, repo or workspace scope; the
workspace layer wins, then repo, then machine. STIM_RECORDING (true, false, 1
or 0) overrides every layer; stim-server reads it from its own environment when
it starts. Turning it off takes effect at once: \`stim settings set\` deletes
the recordings of every workspace it turns off, and stim-server stops recording
them within seconds, as soon as \`stim status\` shows recording.enabled false
for them. Turning it back on records from then on. See \`guide cleanup\` for
how recordings are removed otherwise.

HIDE A WORKSPACE IN THE APPS
\`workspace.hidden\` is a boolean, false by default, set only at workspace
scope, so it needs no --scope. Run it from the workspace:

  stim settings set workspace.hidden true
  stim settings unset workspace.hidden

\`stim status --json\` then reports hidden: true on that environment, and
clients that read it list the workspace under Hidden. The next start, ios,
android, web, macos, reload, revive, logs or worktree warm in the workspace clears it, so
a workspace in use is never hidden. \`worktree remove\` drops it with the
workspace.`;

const VIEWERS = `THE IOS SIMULATOR APP IS MACHINE-LEVEL
Top-level \`iosSimulatorApp\` in ~/.stim/config.json selects the macOS app that
displays Stim's owned local iOS simulator after boot. It is not a project
setting. Unset, it is \`"stim-desktop"\` while Stim Desktop is installed and
\`"xcode"\` otherwise. \`"xcode"\` opens the selected Xcode's Device Hub on Xcode 27,
or Simulator on older Xcode. On Xcode 27 (confirmed on 27A266a), quitting
Device Hub by default shuts down every booted simulator on the machine,
including ones it never opened a window for and ones other workspaces or
agents are using; never quit it to free memory or clean up. To use an
installed Siniulator instead:

  { "iosSimulatorApp": "siniulator" }

To show the booted simulator in Stim Desktop and open no simulator window:

  { "iosSimulatorApp": "stim-desktop" }

To boot the simulator with no viewer at all, for agents and other headless
runs:

  { "iosSimulatorApp": "none" }

Stim Desktop keeps the current page and shows a launch card. Clicking Show
opens the workspace that owns the simulator and focuses that device.
It only displays the simulator; it never boots or shuts it down.
When Stim Desktop is not running, Stim starts it without the command's
\`STIM_HOME\`, so it reads the same Stim home as when you open it yourself.
It shows only devices from that home: under another \`STIM_HOME\`, pick
\`--simulator-app xcode\` to see the simulator.

Override the preference for one local launch with
\`stim ios --simulator-app siniulator\`, \`stim ios --simulator-app stim-desktop\`,
\`stim ios --simulator-app xcode\`, or \`stim ios --simulator-app none\`.
The flag also opens an already running owned simulator without rebooting it.
It leaves the saved preference unchanged and refuses physical or remote targets.

Stim still creates and boots its owned simulator. An invalid value refuses
before boot. Opening a window remains best-effort, so install Siniulator or
Stim Desktop before selecting it. By default, closing a Siniulator device
window shuts down that simulator. Enable "Leave simulator running after window
is closed" in Siniulator Settings if Stim should keep it running. See \`guide lifecycle simslim\` for
window behavior.

THE ANDROID EMULATOR APP IS MACHINE-LEVEL
Top-level \`androidEmulatorApp\` in ~/.stim/config.json selects how an owned
Android emulator that Stim boots on macOS is displayed. Unset, it is
\`"stim-desktop"\` while Stim Desktop is installed and \`"emulator"\`
otherwise. \`"emulator"\` opens the emulator's own window. To boot it
headlessly and show it in Stim Desktop:

  { "androidEmulatorApp": "stim-desktop" }

Stim then starts the emulator with \`-no-window -gpu host\` and opens
\`stim-desktop://open?serial=<serial>\` in the background. Stim Desktop shows a
launch card and opens the emulator only when Show is clicked. It reads
frames and sends input over the emulator's gRPC endpoint. The setting applies
only when Stim boots the emulator: one that is already running keeps its
current display until it next boots, and physical devices are unaffected.
Like the iOS viewer, it starts Stim Desktop without the command's
\`STIM_HOME\`. An invalid value refuses before boot. On Linux and Windows the
setting has no effect.

Stim finds Stim Desktop by its bundle id, dev.stim.desktop, in Launch Services.
A command Stim Desktop runs skips that lookup: Desktop sets \`STIM_DESKTOP_APP\`
to its app path for every command it starts.
\`stim settings\` shows that default as \`(default: Stim Desktop installed)\`,
\`settings get\` prints it on stderr, and \`--json\` adds
\`"defaultReason": "Stim Desktop installed"\`. A set value always wins; set
\`"xcode"\` or \`"emulator"\` to keep the device windows.`;

const DAEMON = `THE STIM DAEMON IS MACHINE-LEVEL AND ON BY DEFAULT
daemon.mode STIM_DAEMON  default on. One setting governs every pass Stim runs
on its own: the idle and dormant stages, the pressure ladder, the reclaim for a
run waiting to boot, and automatic maintenance.

  on      start, ios, android, web, macos and revive start one stimd per Stim
          home, scoped homes included, on Windows too. It ticks each minute while
          anything runs there or the pressure level is above normal, and
          every 5 minutes otherwise or once its last ladder pass in a quiet
          home freed nothing. Started under disk pressure, it ticks after 10 seconds.
          It exits once the home has been quiet for 15 minutes: no command,
          nothing running, disk pressure normal, no maintenance pass and no
          workspace waiting for its dormant stage, so the stage fires in a
          quiet home. A workspace waits until its idle.dormantDays have passed
          plus one slow tick, and never while maintenance.keep, idle.minutes
          0, idle.dormantDays 0, a hosted placement, an unreadable state or a
          failing device listing keeps it out, nor with no activity recorded
          in its state. A merged or closed worktree that the last worktree
          check kept only for its gc.worktreeGraceMinutes grace period keeps
          it in on, while maintenance.removeFinishedWorktrees is true, until a
          later check removes the worktree or keeps it for another reason.
          Each tick it measures the
          machine once, classifies the pressure level, moves idle workspaces
          into the idle stage (idle.minutes) and dormant ones into the dormant
          stage (idle.dormantDays), runs the pressure ladder above normal,
          and reclaims a device for a run waiting to boot. Automatic
          maintenance and the dormant stage's dependency deletion run beside
          the ticks, one pass at a time, so a slow git fetch, pull request
          lookup or size scan never delays a tick or a waiting run. The same
          lane records the fingerprint of a running workspace whose git HEAD,
          lockfile or install stamp changed (stim guide lifecycle). A command
          from another Stim build than the running stimd does not use it.
          When that build is what stimd's own installation now holds (an
          npm update in place) and stimd was started by a command, not by
          stim serve, Stim Desktop or a service unit, stimd restarts on it
          once no command it admitted remains, no share-only server runs
          and, on Windows, no dev server runs, and the command waits up to
          15 s for it. The new stimd resumes the simulator and emulator log
          streams the old one ran (stim guide logs); an iPhone console keeps
          running under its helper and the new stimd takes it over once
          the old one has exited (waiting up to 10 s, then retrying), since
          starting it again would launch the app again, until stim stop or
          the idle stop in its workspace ends it. On Windows a dev
          server stops with its stimd; on macOS and Linux the new stimd
          takes it over.
          Otherwise stim share, share list and share stop refuse with
          STIM_DAEMON_UNAVAILABLE, naming the running build and what holds
          it, and other commands run without stimd;
          stimd keeps serving until nothing runs in the home, and the next
          command starts its own build's stimd. A stim-daemon from Stim
          1.40 holds the daemon claim exclusively; stimd verifies it and
          stops it with SIGTERM, which leaves its dev servers running. Any
          other holder makes every command that starts stimd exit with
          its PID and the stop command.
  report  the same passes log what they would do and act on nothing.
  off     no pass. stimd still starts when a command needs it, because it
          runs each workspace's Metro and tunnel and collects device logs;
          it stops a dev server and the workspace's devices after
          idle.minutes, exits once nothing runs in the home, and nothing
          times a device with no dev server.

stimd starts as a transient launchd job on macOS, under Stim Host where it is
installed. On Linux it starts as a transient user service, stimd-<home
hash>-<id>.service, when systemd-run is on PATH, XDG_RUNTIME_DIR is set and a
user systemd manager answers. A command runner that adopts and kills everything
a call started (a subreaper) cannot reach a service, so the daemon keeps ticking
between commands. The
service ends with the user manager at the last logout unless lingering is on; the
next command starts the daemon again. Without a manager the daemon is a detached child and such a
runner stops it, and the dev server it runs, when the call ends: its log then
ends with daemon_exited "exiting: SIGTERM" shortly after daemon_started. Run
the command under \`stim ci run --\` there, which holds stimd for the job; see
guide metro, LINUX RUNNERS THAT REAP BACKGROUND PROCESSES.

Every pressure ladder runs on the home's stimd, one at a time with stim gc
and a build's headroom: a command under the hard disk floor asks stimd for a
tick and runs no ladder of its own. The daemon is off in CI unless STIM_DAEMON
is set.
A command starts the daemon in the mode it resolves, STIM_DAEMON included; a
later change to the machine setting can make a running daemon stricter, never
laxer. Until restart, stimd keeps CI and non-sensitive setting overrides
including STIM_AGENT_DEVICE_BIN. If that path is relative or differs between
caller and daemon, status --json reads in the caller. A missing environment
path falls back to fixed folders and PATH. Without the override, stimd
reads agentDeviceBin per workspace. status and doctor show the running
daemon's mode. Its log is
STIM_HOME/daemon/daemon.ndjson and its last tick is
STIM_HOME/daemon/snapshot.json.
  stim settings set daemon.mode report --scope machine

daemon.attachedExitWaitSeconds STIM_DAEMON_ATTACHED_EXIT_WAIT_SECONDS  default
120. When a command cannot start stimd detached (a sandbox that blocks
launchd, systemd-run or detached children), it runs stimd as its own child,
and stim ci run does the same for the whole job. Once that command ends, its
stimd keeps serving the other commands still using it for up to this many
seconds, naming them on stderr, then writes STIM_HOME/run/stimd-journal.json
and exits; 0 exits at once. An attached stimd never exits idle or under
daemon.mode off, which turns off only its passes. It refuses offloaded build
and probe jobs, new Desktop start, run, build and maintenance work, hosted
device setup, runtime installation, app transfers and launches. Existing session inspection, stop and control remain available.
After the command ends, run stim serve outside the agent command to accept
new work on a persistent stimd.

ENGINE UPDATES ARE MACHINE-LEVEL
engine.autoUpdate  default off. Whether stimd moves the machine engine (stim
engine install) to the newest version in its major on its channel by itself:
every engine.updateCheckMinutes, when Stim Desktop connects, when a phone needs
a newer engine, and at most once an hour while a crash-looping build is held. Under off, stim
guide names a newer stim. A new major is never automatic. Exits that a fault of the Stim home caused, such as a config.json that does not parse or a full disk, do not mark the build bad or roll the engine back; stimd stops with the file or disk to fix. A stimd killed with no record has an unknown cause: it never rolls the engine back and holds only after five in 10 minutes. Without a previous engine (an npm or global install) the hold only stops automatic detached restarts; a command falls back to a stimd of its own, an attached stimd is never refused, and stim doctor --fix clears the hold. on turns it on for every
engine; auto for one Stim Desktop installed or a service runs. A person's
stim engine use or rollback pins the engine and stops it until stim engine
update, and it never moves to a build at or below one that crash-looped.
Three abnormal stimd exits of a build within 10 minutes mark the build bad
and point the engine back at its previous build (stim engine status shows
"crash loop in <version>"); the next newer build resumes updates. A staged
build waits for running work to end; stim engine status names each process
that holds it and why.
On and auto also update an installed Stim Host at each stimd start.
  stim settings set engine.autoUpdate on --scope machine
engine.updateCheckMinutes  default 1440 (a day), at least 15. Minutes between
stimd's own update checks; stimd reads it at each tick, so a change needs no
restart. The Desktop, phone and crash-hold checks keep their one-hour floor.
  stim settings set engine.updateCheckMinutes 30 --scope machine

DEBUG LOGS ARE MACHINE-LEVEL AND OFF BY DEFAULT
debug.logs STIM_DEBUG  default false. STIM_DEBUG=1 (or 0) overrides the setting
for one command. While on, the CLI writes debug records to
STIM_HOME/logs/debug/cli.ndjson (run_start, run_end, remote_connect and
remote_request with durations and codes) and cli-recent.ndjson (failed, slow
or long children: program, duration, exit status, never arguments);
stim-server writes server.ndjson there
with request timings; errors still reach the service log. A build worker
also records each offloaded build's start, cancel reason, the process group
running at the cancel, signals, exit with the worker process's last stderr
lines, and claim release in server.ndjson. Each file rotates at about 8 MiB and keeps one previous
generation, and nothing is sent anywhere. Keys named like a secret are redacted.
  stim settings set debug.logs true --scope machine
See \`guide logs\` for reading the files.`;

const MAINTENANCE = `AUTOMATIC MAINTENANCE IS MACHINE-LEVEL
Automatic maintenance runs in daemon.mode: it removes what gc would under the
caps below, measures sizes at most hourly and waits while the one-minute load
is above 4 per core while every volume's disk level is normal (at high or critical load defers
no check), except that the Cargo target cap still measures and
trims hourly at low priority, and a check deferred for 3 hours runs anyway;
stim status and its JSON (maintenance.deferred) say what is deferred and since
when.
maintenance.keep is a project setting: pin a workspace so neither the daemon
nor a pass ever stages it, clears its build outputs or removes its worktree.
maintenance.idleStopHours is only for hosted devices: it takes machine or
project layers and stops a workspace with a device hosted on a remote Mac that
long after its last activity. On a hosting Mac stim-server reads its machine
value to stop a hosted session whose client has been gone that long. Every
other workspace follows idle.minutes and idle.dormantDays.
See \`guide cleanup\` for checks, plans and log paths.

${SETTINGS.filter((setting) => setting.key.startsWith('maintenance.') || /^caches\..*MaxGb$/.test(setting.key))
  .map(
    (
      setting,
    ) => `  ${setting.key}  ${setting.env ?? 'project setting'}  ${setting.default === undefined ? 'unset' : `default ${setting.default}`}
    ${setting.description}`,
  )
  .join('\n')}

Maintenance reads the sysctl pressure level on macOS for status, with no memory
signal when sysctl fails, and os.freemem() on other platforms.

IDLE AND DORMANT SETTINGS
  idle.minutes          minutes without activity before the workspace goes
                        idle (default 60, at most 15 at critical disk;
                        0 never). Activity is a Stim command, a Metro
                        bundle, manifest or HMR request, an
                        agent-device action, an input stim-server forwarded to
                        one of its devices, a stim device lock, or a person
                        using its frontmost Simulator, Device Hub or emulator
                        window; device logs, in-app logs, dev server output
                        and log file times are not. Idle, the stim-daemon
                        stops the dev server with its port kept and shuts the
                        owned simulators and emulators down; its build
                        outputs stay unless disk is short on their volume.
                        \`stim revive\` resumes it. 0 also turns the dormant stage
                        off for the workspace. Machine or project layers.
                        See \`guide lifecycle budget\`.
  idle.dormantDays      days without activity before a workspace goes
                        dormant and is reduced to its minimal size: its
                        regenerable build outputs and owned devices are
                        deleted (the parked pool stays), its logs archived,
                        and for a linked worktree its node_modules and
                        ios/Pods deleted for the next Stim command to restore
                        (default 1; fractions allowed; 0 never). Every level
                        of \`stim gc\` and the stim-daemon apply it.
                        Machine layer. See \`guide lifecycle budget\`.
  idle.sourceDormantDays
                        days without activity before a source (main)
                        checkout's node_modules and ios/Pods are deleted, at
                        any level, after those of linked worktrees (default
                        7; fractions allowed; 0 never). Activity is a Stim
                        command, a source file write, a git write or a commit
                        in the checkout or any workspace in it, a process
                        working in it, an agent session, and a \`stim worktree
                        warm\` copying from it when the warmed app has a Stim
                        workspace in the source. Machine layer. See \`guide
                        cleanup disk\`.`;

const STORAGE_DIR = `LARGE DATA ON ANOTHER DISK
storage.dir is an existing absolute directory, usually on another disk. The
Stim home keeps the engine, settings, approvals, claims, logs, workspace
state. A stim-storage folder in the directory holds the shared caches:
build-cache, metro-cache.noindex, compilation-cache.noindex, ccache.noindex
and cache/sccache.noindex. Its workspaces/<id of the home>/<workspace> folders
hold derived-data, xcode-packages, gradle-build, plugin-build, android-cas,
cache-provider, js-swap-tmp and macos/build. Unset, all are in the Stim home.
caches.buildCache, caches.metroCache and their environment variables win for
their own folder. Give each Stim home a directory of its own.

The command also sets server.workerRoot, where this machine builds for others,
to stim-storage/build-worker in the directory, and unsets it with storage.dir.
It leaves a server.workerRoot you chose alone. After you edit config.json by
hand, set server.workerRoot yourself.

Not covered: output in the project itself, such as node_modules or ios/build,
and the staged macOS app, which stays in the Stim home.

  stim settings set storage.dir /Volumes/<disk>

The command checks the directory, creates stim-storage in it and refuses with
STIM_STORAGE_UNAVAILABLE, changing nothing, when that fails. It moves no
data: the caches, a build worker root it changes and each workspace's build
output start empty, so the next build is a full one. Change it while nothing
builds.

What stays behind:
  - Build output already in the Stim home is still measured, and cleaned by
    the usual rules; xcode-packages goes with its workspace.
  - Nothing cleans the stim-storage folder of a directory you change from or
    unset, and no gc trims all the old shared caches or an old build-worker,
    not even when you revoke its client. Delete those by hand once no build
    uses them.
  - An older Stim on the same home ignores storage.dir: it builds in the home
    and does not see or delete output in the directory.

While the directory does not answer, builds and new dev servers refuse, gc
prints that it skipped it and \`stim status\` says why; see
\`stim guide errors STIM_STORAGE_UNAVAILABLE\`. Removing a workspace still
works: Stim says that its build output stays there and records it in
removed-outputs in the Stim home, and a later gc deletes it. gc deletes no
other output there on its own account, so output of a workspace that an older
Stim removed, or whose folder in the home was deleted by hand, stays until a
person deletes it.

MOVE A STIM HOME OFF AN EXTERNAL DISK
\`stim doctor\` and \`stim service status\` report a Stim home on another
volume. Nothing of Stim answers while macOS or the disk holds its reads. There
is no command for the move; a person does it when ~/.stim is a link, with <old>
the real folder and <disk> its volume:

  1. Update Stim. Keep the output of \`stim service status\` and
     \`stim settings\`; \`ls -l ~/.stim\` shows <old>.
  2. Let every build end, also those for other machines. Run \`stim stop\` in
     each workspace, then \`stim service uninstall\`, and quit Stim Desktop.
     Check that nothing of Stim runs:
       pgrep -f 'stimd|[/.]stim/|stim-server|Stim Host|Stim[.]app'
     It must print nothing; \`ps -p <pid>\` names what is left. Run no stim
     command until step 5. A claim, lock or state.json copied while its
     process runs can name a finished run as live, or miss one that started.
  3. Replace the link with a folder:
       rm ~/.stim && mkdir -m 700 ~/.stim
     \`rm\` without -r removes only a link. If it refuses, ~/.stim is a real
     folder and these steps do not apply.
  4. Copy all but the data Stim can rebuild. Run it with -an --stats in place
     of -a first to see the size:
       rsync -a --exclude /run --exclude /trash --exclude /build-cache \\
         --exclude '/metro-cache*' --exclude '/compilation-cache*' \\
         --exclude '/ccache*' --exclude /cache/sccache.noindex \\
         --exclude /build-worker --exclude '/workspaces/*/derived-data' \\
         --exclude '/workspaces/*/xcode-packages' \\
         --exclude '/workspaces/*/gradle-build' \\
         --exclude '/workspaces/*/plugin-build' \\
         --exclude '/workspaces/*/android-cas' \\
         --exclude '/workspaces/*/cache-provider' \\
         --exclude '/workspaces/*/js-swap-tmp' \\
         --exclude '/workspaces/*/macos/build' <old>/ ~/.stim/
     Repeat the check of step 2. If it prints anything, stop that process,
     empty the new ~/.stim and copy again.
  5. If server.workerRoot is in <old>, run
     \`stim settings unset server.workerRoot\`. Then run
     \`stim settings set storage.dir /Volumes/<disk>\`, or a folder there that
     exists and is not in <old>.
  6. Run \`stim service install\` with the options it had. A person answers the
     macOS dialogs, or gives Stim Host Full Disk Access.
  7. Run \`stim doctor\` and \`stim status\`, and build one app. The id of the
     home does not change, since its path is ~/.stim before and after.
  8. Delete <old> by hand after some days without trouble; gc never does. To go
     back before that, repeat step 2, then
     \`mv ~/.stim ~/.stim-internal && ln -s <old> ~/.stim\` and step 6.`;

const STORAGE = `TEMPORARY STORAGE
Large temporary copies for iOS app preparation, release JS/APK
swaps, and the doctor fingerprint checkout select a writable directory on the
relevant filesystem. App/APK preparation uses the artifact volume. Worktree
warm copies directly to the destination and does not use temporary storage.
A system temporary directory on that
volume is preferred, then a writable ancestor of the relevant path outside
the shared build cache. Staging is private and outside Git working trees, so
ignored secrets cannot enter Git status or git add. If no safe location
exists, the operation refuses.

Set STIM_TMPDIR or top-level tempDir in $STIM_HOME/config.json (default
~/.stim/config.json) to override placement. STIM_TMPDIR takes precedence.
The value must be an absolute directory outside Git working trees; missing
directories are created privately. An override is used even on another volume.
Doctor reports cross-volume copy costs and invalid temporary settings; it
creates no directories for this placement check. Unset the override to restore
automatic selection. An example machine setting:

  { "tempDir": "/Volumes/SSD/stim-tmp" }

Small tool-response and entitlement files still use the system temporary
directory. Build-cache storage stages beside its destination independently of
tempDir. Keeping build output and its cache on different volumes still requires
a full copy. iOS build output lives under STIM_HOME/workspaces; Android APKs
live under the project's android/app/build/outputs/apk. Doctor compares these
locations with the cache, using resolved symlinks and filesystem device IDs.
It checks the current layout; arbitrary provider-returned paths and future
mount changes cannot be predicted. Same-volume placement permits cloning when
the filesystem supports it; it does not prove cloning occurred. On macOS,
cp -c can silently fall back to copying and exit successfully.

CACHE LOCATIONS ARE MACHINE-LEVEL
To move all shared caches at once, see \`guide settings storage-dir\`.
The shared build cache and Metro transform cache default to living under
~/.stim. To relocate them (say, to an external disk), set a top-level
\`caches\` key in ~/.stim/config.json (\`stim settings set caches.buildCache
<path>\`, or by hand) -- absolute paths:

  {
    "caches": { "buildCache": "/Volumes/SSD/stim/build-cache",
                "metroCache": "/Volumes/SSD/stim/metro-cache" }
  }

caches.buildCache and caches.metroCache are the keys; STIM_BUILD_CACHE /
STIM_METRO_CACHE in the environment override the file.
The CLI and both cache packages resolve these identically, so every process
finds the same store regardless of shell profile. A relative path in the file
is ignored. A relative STIM_HOME, STIM_BUILD_CACHE or STIM_METRO_CACHE makes
every command refuse with STIM_RELATIVE_PATH; Metro and the Expo build-cache
provider, which must not break the bundler, ignore it with a warning and use
the next source.
The Metro value is a PARENT root. The sanitized package name is appended below
it, so apps remain separately reportable and prunable. Earlier releases used an
overridden Metro root as one flat store. A new registration replaces that legacy
parent entry and marks the named layout. If an older package registers it again,
current gc ignores the exact unmarked legacy parent while a marked child exists.
A marked store that later becomes another override parent remains visible but is
report-only while its marked child exists. Root-level legacy files remain
untouched for manual cleanup.

REGISTER A CACHE WITH GC
There is no 'cache' command. A cache registers itself from code instead, once,
and every 'gc' report shows it from then on, tagged (registered):

  import { register } from 'stim/cache-manifest';
  register({ dir: '<dir>', name: '<what to call it>', entriesDepth: 2 });

entriesDepth is how far below dir one entry sits (default 1, a flat store).
Pass 2 for a root with a layer of grouping above the entries -- a Metro
FileStore shards across 256 directories, a build cache is keyed
<platform>/<key> -- or the age sweep removes a whole shard or
platform instead of one entry. Pass prune: 'atomic' for a cache whose index
references its own data (an LLVM CAS): it is then left alone by age trimming
and emptied whole only by 'gc --pressure critical'.
Registration is idempotent and keyed on the directory.
dir must be absolute (a leading ~ is expanded) and dedicated to the cache.
register throws for a path that is or contains the home directory, the system
temporary directory, the Stim config directory or a filesystem root, and gc
never prunes or empties such a directory.

ARCHIVE SETTINGS
${SETTINGS.filter((setting) => setting.key.startsWith('archive.'))
  .map(
    (setting) =>
      `  ${setting.key}: ${setting.description}; default ${setting.default}; layers ${setting.scopes.join(', ')}; ${setting.env}`,
  )
  .join('\n')}
Sizes use binary GB/MB. Archive ages and caps accept 0 to keep none.
STIM_HOME makes archive.enabled false unless STIM_ARCHIVE_ENABLED is set.
See stim guide cleanup archive for retention and explicit deletion.

THE GC WORKTREE GRACE PERIOD IS MACHINE-LEVEL
\`gc.worktreeGraceMinutes\` is how long \`gc\` waits before it removes
a merged or idle linked worktree. The clock starts at the worktree's latest
activity: a write to its git index, HEAD or HEAD reflog, its Stim workspace
state or logs, the merge of its branch into the default branch, or when its
pull request was merged or closed.

  {
    "gc": { "worktreeGraceMinutes": 120 }
  }

in ~/.stim/config.json, or STIM_GC_WORKTREE_GRACE_MINUTES in the environment,
which overrides the file. Absent means 120. \`0\` removes a finished worktree at
once. A value that is not a whole number 0 or more is warned about by \`gc\`,
which then uses 120. See \`guide cleanup\` for what else keeps a worktree.`;

const OPTIMIZATIONS = `OPTIMIZATION SWITCHES
Put an optimizations object at the TOP LEVEL of $STIM_HOME/config.json
(default ~/.stim/config.json) to set machine defaults. Merge it into the
existing file; preserve the project and device records. No project changes
are required. The same object in .stim.json, or the existing repository/project
settings layers, overrides individual values. Explicit false wins; removing a
key inherits the next layer. Changes apply on the next build or Metro restart.

  {
    "optimizations": {
      "buildCache": true,
      "remoteBuildCache": true,
      "releaseBundleSwap": true,
      "metroSharedCache": true,
      "metroWarmup": true,
      "ios": {
        "compilationCache": true,
        "prefixMapping": true
      },
      "android": {
        "compilerCache": "auto",
        "pch": "auto",
        "gradleBuildCache": true,
        "targetAbiOnly": true
      }
    }
  }

The example shows the defaults. Full setting names and behavior:
  optimizations.buildCache
    false skips native artifact reads AND writes, including remote providers.
    Compiler caches remain independent. The existing --no-build-cache flag
    only bypasses reads and still stores the fresh build.
  optimizations.remoteBuildCache
    false skips both optional remote artifact providers, including loading
    their modules and authentication. Local artifact caching stays enabled.
    Install @stim-cli/cache-s3 and select it through cache.provider for S3-compatible storage,
    including Cloudflare R2, or configure another provider through Expo.
    Stim does not run a hosted cache service; credentials use the AWS SDK chain.
    S3 file uploads retry connection resets up to three PUT attempts, reopening
    the completed file each time. Cancellation also stops the retry delays.
  optimizations.releaseBundleSwap
    false always builds Release from source, including the current JS;
    it never installs an old embedded bundle. Fresh artifacts can still store.
  optimizations.metroSharedCache
    false stops Stim appending its shared Metro store on both dev servers.
    Project-configured stores remain the project's choice.
  optimizations.metroWarmup
    true by default. false skips background development bundle requests during
    ios/android, including any metro.warmupUrl override. Metro verification and
    native builds still run. Applies on the next ios/android command; no Metro
    restart is needed.
  optimizations.ios.compilationCache
    controls Xcode (26+) and macOS SwiftPM (6.5+, --enable-build-caching)
    compilation caching.
  optimizations.ios.swiftCompilationCache
    unset by default: on Xcode, Swift caching turns on with Swift prefix mapping
    when xcrun swift reports Swift 6.4 or newer (Xcode 27), where swift-frontend
    no longer crashes on prefix-mapped batches, and the project's react-native is
    0.87 or newer. Older toolchains leave it off. React Native before 0.87
    sets SWIFT_ENABLE_EXPLICIT_MODULES=NO on every target for its prebuilt
    core, and Xcode refuses Swift caching without explicit modules, so those
    projects stay off too; the cache line names which gate applied.
    true forces it on any toolchain and React Native version, unmapped below
    Swift 6.4, so entries only hit within one checkout. false keeps it off.
    Requires compilationCache=true. A project that still disables explicit
    modules itself sees the excluded target count on the post-build cache
    line. Stim does not override that project setting.
    On macOS SwiftPM 6.5+, caching is flag-gated and on unless disabled here or
    by compilationCache; older SwiftPM uses incremental builds.
  optimizations.ios.prefixMapping
    controls Clang prefix mapping on Xcode and Swift/Clang path mapping
    (--enable-build-cache-prefix-mapping, including #filePath) on SwiftPM 6.5+.
    false clears mappings when the toolchain supports disabling them. macOS
    opt-outs skip possibly mapped apps. Peer receipts need matching build
    compat. Xcode version and project-ccache guards still apply.
  optimizations.android.compilerCache
    auto uses a CAS manifest if supplied, otherwise the normal ccache setup.
    ccache explicitly selects that setup; none stops Stim injecting it and
    disables inherited ccache. Project-defined compiler integrations can still
    override CMake settings. cas asks for the manifest below; with no usable
    manifest the build warns once and uses ccache rather than refusing. A value
    outside auto|ccache|cas|none is still refused by name.
  optimizations.android.casToolchain
    absolute path to the experimental Apple Clang toolchain JSON manifest.
    STIM_ANDROID_CAS_TOOLCHAIN overrides this path. An explicit ccache or none
    selection overrides automatic CAS selection even with that environment
    variable set. Any value that is not an absolute path, whatever its type,
    and a manifest that is missing, unreadable, or does not name an executable
    clang, clangxx, lld, ar and ranlib plus an existing resourceDir, degrade to
    the compiler cache the selection leaves -- ccache, or none when
    compilerCache is none -- in one warning naming this key and the file it came
    from. \`stim doctor\` resolves the same manifest and reports what the build
    would warn about as a note: a path that is not there, from this key or from
    that environment variable, or a manifest that is there and cannot be used.
    For prerequisites, see:
    https://stim.appandflow.com/docs/android-cas
  optimizations.android.pch
    auto keeps library/project policy, with PCH off by default when Stim supplies
    ccache. on/off overrides Gradle CMAKE_DISABLE_PRECOMPILE_HEADERS arguments;
    CMake target-level overrides still win. on does not fix stock ccache's
    cross-worktree PCH limitations. A value outside auto|on|off is refused by
    name.
  optimizations.android.gradleBuildCache
    false passes --no-build-cache to Gradle, overriding org.gradle.caching=true.
  optimizations.android.targetAbiOnly
    false stops narrowing Debug and hosted Android builds to the device ABI.
    Local Release builds are universal; project ABI filters still apply.

Android CAS, explicit PCH modes, and changed iOS compiler options use separate
native artifact keys. Android ccache and none share an artifact key when their
PCH mode matches; disable artifact caching too to force native compilation. Legacy Expo providers
cannot key these compiler profiles, so Stim skips that tier for custom profiles
and Android CAS. Providers implementing the Stim key contract remain usable.
Android compiler/PCH profiles also get separate CMake staging directories under
<module>/.cxx/stim-<profile> (<module>/.cxx/<first 4 profile characters> on
Windows, where every character counts against MAX_PATH), or under the project's
custom staging root. Switching
backends in Stim selects the matching directory without deleting previous builds.
These directories accumulate across profile changes and shim upgrades. Stim
does not prune them; remove an obsolete generated profile only with all native
builds stopped. Worktree removal reclaims profiles with the rest of the tree.
Direct Gradle runs keep their own configuration. These switches control Stim's
build invocations; they do not edit Xcode, Gradle, CMake, or Metro project files.

Reading the timeline for it: on Expo, \`cache_store_requested\` is Stim saying
it asked (it set EXPO_OVERRIDE_METRO_CONFIG on a process it does not run, which
is all this side can know), and \`cache_store_added\` is the adapter reporting
from inside that process that the store is in the config Metro loaded. Only the
second one means transforms are being shared. A bare project writes
\`cache_store_added\` directly, because there Stim adds the store itself.

STIM NEEDS NO PROJECT CHANGES TO RUN
No setting is required to use Stim. The performance caches that used to
be setup steps are supplied by Stim on the command lines it composes itself:

  xcodebuild   COMPILATION_CACHE_ENABLE_CACHING / COMPILATION_CACHE_CAS_PATH /
               SWIFT_ENABLE_COMPILE_CACHE / CLANG_ENABLE_PREFIX_MAPPING /
               CLANG_OTHER_PREFIX_MAPPINGS, plus SWIFT_ENABLE_PREFIX_MAPPING /
               SWIFT_OTHER_PREFIX_MAPPINGS on a Swift 6.4+ toolchain -- so no
               Podfile post_install block (Xcode 26+ only, and skipped when the
               project configured ccache, which defeats it)
               Debug builds for the iOS simulator also get
               DEBUG_INFORMATION_FORMAT=dwarf, which skips the dSYM bundle;
               Release and device builds keep the project's setting
  gradlew      --build-cache -- so no org.gradle.caching=true in a committed
               gradle.properties. Debug builds add
               -PreactNativeArchitectures=<target ABI> when the owned
               emulator system image or physical device proves the ABI;
               unknown targets and local Release builds stay universal. The same run
               carries the ccache launcher and CCACHE_BASEDIR /
               CCACHE_NOHASHDIR when ccache is on PATH -- so no
               externalNativeBuild cmake arguments in a committed
               build.gradle.
  start        a shared Metro FileStore, APPENDED to whatever the project
               configured -- so no metro.config.js. On a bare project Stim
               hosts Metro itself and adds it to the config it loaded; on Expo
               SDK 54+ the child loads Stim's config adapter through
               EXPO_OVERRIDE_METRO_CONFIG. Expo SDK 53 and older run with
               their normal Metro cache.

Each of those prints one dim line saying it happened. There is no setup skill
and no init command; \`stim doctor\` reports the project-side settings as
things you need only if you ALSO build outside Stim.`;

const SETUP = `SETUP TICKETS
A remote machine approves this one when a person there runs
\`stim setup\` with this machine's setup ticket (32 random bytes, 43
base64url characters) in STIM_SETUP_TICKET. Stim Desktop's Add wizard makes the
ticket and sets STIM_ACCESS_TICKET for one \`doctor --fix\` run; without it,
\`stim remote add <machine>\` or \`doctor --fix\` makes one and prints the setup
command to run on the worker. On a worker Mac with Stim Desktop, the person can
instead paste that command in Settings > Connections > Using this machine >
Add > Machine to Build or Run Simulators Here and answer each grant there; the
same setup runs with the same rules and installs nothing. Only the Desktop that
started the worker's server gets this; the terminal command still approves too.
Agents never set STIM_ACCESS_TICKET, never run \`stim setup\`, never edit
\`remote.*\`, \`server.*\` or \`hosting.*\` for the user, and never approve requests.
Until setup approves, the worker answers unknown-secret and the entry stays
pending; every \`stim remote list\` or doctor run tries again. The first connection after approval pins
the worker's stim-server key in build-machines.json or device-host-machines.json,
and every later connection must prove that key; the tailnet node and address
never decide who the worker is. With --fix, a pending entry is replaced when
STIM_ACCESS_TICKET names another ticket.
Approved doctor entries under remoteMachines and deviceHosts include host
{ name, screenRecording, accessibility } when the worker reports it.
A remote machine doctor cannot use carries a diagnosis { layer, code, title,
message, remedy } naming the first layer that failed: Tailscale on this machine,
the peer, the serve route, stim-server, or compatibility. Tell the user its
message and remedy; the remedies run on the remote machine or in Tailscale, so
agents do not run them. \`stim guide facts payloads\` lists the codes.

DEVICE HOSTING
Only \`stim remote add\` and \`doctor --fix\` ask for device-host access: they
make a setup ticket and print the command. A person approves by running \`stim setup\` on the
worker with that ticket: one ticket, one expiry, one record per capability for
the key that holds the ticket, with a per-grant Y/n question (Enter approves) in a
terminal or \`--yes\` otherwise, or in Stim Desktop on the worker (see SETUP
TICKETS). Agents never run \`stim setup\` or approve requests. Setup never changes TCC or enables Funnel; an SSH-driven
run is not offered. Without a terminal or --yes, setup refuses before installing
unless every chosen capability already has a matching approval. Desktop reuse
requires an existing tailnet route. Ctrl-C or SIGTERM completes the journal,
releases the setup claim and exits 1; a typed N also exits 1. Hosting grants
include no read, control or build capability.

TEST ACCESS
\`stim setup --test\` records a separate test approval for the machine holding
the ticket. Its Y/n question describes the authority of worker test runs,
which stim test --remote uses. The record lives in test-clients.json and never
comes with read, control, build or device-host, and \`stim pairings grant\`
never grants it. Approval is terminal-only: Stim Desktop's in-app approval
refuses --test. Linux and Windows workers may approve it.
Setup refuses --test against a running server whose /health has no
busy.tests, which predates it, and names the update. Agents never run
\`stim setup\` or approve requests. Test clients can request managed worker
engine updates and run stim test there (stim guide lifecycle).
On a remote Mac that hosts, Stim Desktop > Settings > Connections > Using this
machine > Running here lists the simulators, emulators and apps approved machines
run there, below the machines using it. Stop asks for confirmation, ends the session and deletes
or parks its device on that Mac. Parked sessions remain listed without Stop. The list
refreshes every five seconds and stays hidden when the local server does not
support it.
$STIM_HOME/device-host-machines.json stores a private token and pinned tailnet
node. Doctor never prints the token; it reports each machine under deviceHosts
in JSON. Desktop uses placement set by config or agents, such as
stim settings set ios.remote auto --scope machine (or android.remote; workspace,
repo and committed scopes override the machine default),
or per run stim ios --remote auto / stim ios --remote <machine>.
New Desktop runs pass no --remote flag; recorded hosted sessions keep their
machine until stim stop. Only devices outside this machine show "on <machine>"
on tiles, workspace pages, viewer toolbars and sidebar rows, with the reason
as hover text.
Stim sends tokens only to the pinned node's own tailnet address,
with its MagicDNS name for TLS and Host routing. A changed node refuses
access, and uncertain replies or unreadable credentials preserve the pin.
An invalid remote.machines setting reports an error and preserves every saved credential.
\`stim remote remove\` forgets the credentials of the machine it removes, and
\`doctor --fix\` forgets those of entries removed from remote.machines otherwise.
Build cache entries a machine built stay hits only while an approved
credential pins its key; after removal or a key change the next build replaces them.
If the hosting credentials are unreadable, \`stim remote remove\` keeps the
entry and credentials. Use a compatible Stim version, restore read access, or
restore the file from a trusted backup, then retry.
For a replaced machine, run \`stim remote remove <machine>\`, then
\`stim remote add <machine>\` to request a new approval. A definite revoked or
lapsed request can be requested again with \`stim remote add\` or --fix.
An in-progress approval inspection reports busy rather than replacing its
pending token. \`stim macos --remote <placement>\` or \`macos.remote\` runs a macOS
app on an approved remote Mac (stim guide macos), and \`ios.remote\` and
\`android.remote\` place simulators and emulators on them. To view or control a hosted macOS app, a person
on that Mac approves Screen & System Audio Recording and Device Control and Data
Access (Accessibility on macOS 26 and earlier) for Stim Host, the app
\`stim service install\` runs the server under.

On a remote Mac that hosts, \`hosting.agentDriver\` controls which drivers clients
may invoke over \`device-host.agent.exec\` RPC for hosted macOS apps, iOS simulators,
and Android emulators. The default, \`none\`, disables hosted agent control. \`auto\`
allows any installed built-in driver (\`agent-device\` or \`argent\`); an explicit
driver allows only that driver. Hosted \`argent\` supports iOS and Android only
(macOS uses \`agent-device\`). STIM_AGENT_DEVICE_BIN / STIM_ARGENT_BIN in
stim-server's environment override the fixed install folders (~/.local/bin,
/opt/homebrew/bin, /usr/local/bin). The client needs no local driver binary or
remote-config file. See guide lifecycle hosted-ios. \`doctor\` on the hosting Mac
notes an installed hosted app running while the setting is \`none\`.`;

const BUILDS = `REMOTE BUILDS
The \`remote.machines\` list (stim guide settings remote) also names the machines that may build for this one:

  {
    "remote": { "machines": ["mini-a"] }
  }

\`stim remote add <machine>\`, run in any directory, makes a setup ticket for
that machine and prints the \`stim setup\` command a person runs on that
machine to approve this one, under the approval rule in stim guide settings remote; \`doctor --fix\`,
run in an app directory, does the same for every named machine. The next
\`stim remote list\` or doctor run pins the worker's stim-server key in $STIM_HOME/build-machines.json. A build grant is full access
to the account stim-server runs as: project code runs there unsandboxed, so it
can grant itself read and control. Revoking it does not undo what that code
already did. Grant it only to machines you trust.
Stim connects to a named machine only while its name still belongs to the pinned
node and never sends the token to another node. \`doctor\` reports each
remote machine's build pairing state and, for an approved one, asks it for one build
offer and lists every reason it would not take this app's iOS build: no
answer, an incompatible Stim build, CPU, Xcode, simulator SDK or CocoaPods, no
Bundler for an app whose Gemfile.lock pins CocoaPods, no installed simulator
runtime that \`stim ios\` builds for here, low disk, or busy. With Package.swift
and no platform selection on a Mac, it also checks the macOS Xcode and SDK.
On Linux or Windows, stim ios refuses a simulator here and --remote-build
local; auto and remote build only on an enabled paired Mac.
A client with no Xcode and no simulator SDK, such as Linux or Windows, has no
Xcode to match: the Mac's own Xcode, simulator SDK and CocoaPods are the
build's toolchain, the client leaves pod install to it, and \`stim ios --remote
<mac> --remote-build <mac>\` runs the app on that Mac's hosted simulator. When
that pod install, or a file it generates there, changes only fingerprint
sources in the iOS project, the Mac builds and stores the app under its own
fingerprint after pod install, and the client stores it under that key. The
client's own fingerprint does not compute that key, so each run offloads and
runs pod install on the Mac again; with cache reads on, the Mac then reuses the
app it built under that key instead of compiling. A stale Podfile.lock is worth
regenerating on a Mac and committing.
Any other difference, such as the app config, fails with fingerprint-mismatch.
A client with an Xcode still needs the same one, and there a worker pod install
that changes the fingerprint fails with fingerprint-mismatch.
The worker runs this machine's exact Stim build for the job, so the two can run
different releases: it installs a published release from npm the first time,
and takes a build from a checkout or stim engine use <path> only while its
server.acceptClientBuilds is true. A worker on an older peer is refused with
peer-too-old, whose message names the update.

\`remote.build\` (machine scope, default auto) selects placement for
\`ios\`, \`android\`, \`macos\`, \`windows\` and \`linux\`. \`--remote-build <local|auto|remote|remote-only|name>\`
overrides STIM_REMOTE_BUILD, which overrides the setting. A blank environment
value is unset. \`doctor\` flags an invalid value in the machine config or in
STIM_REMOTE_BUILD before a build refuses on it. Trimmed placement words are case-insensitive. Machine names match
configured names case-insensitively, with port 7443 when omitted; reports use
the configured entry.

  local        builds only on this machine for this invocation
  auto         (default) here while this machine has capacity, a remote
               machine from remote.machines when it does not; only enabled
               automatic pool members count
  remote       on a remote machine that accepts the build, warm ones first,
               here only when none does
  remote-only  the same, never here: when no remote machine accepts the build
               it refuses with STIM_OFFLOAD_REFUSED; when all that accept
               it are busy, it waits up to 90 minutes for a slot on one
  name         requires a matching entry in remote.machines, already paired and
               approved for builds; ignores this machine's load/slot gating
               and waits for a slot there the same way

A name never prompts for pairing, tries another remote machine or falls back here.
remote-only refuses instead of building here for a build that cannot leave this
machine (device, an unknown simulator runtime, the build cache off), and when no
pairing or approval exists.
Refusals report STIM_OFFLOAD_REFUSED with the remote machine and reason.
A plugin's failed JavaScript install reports STIM_DEPS_FAILED.
Device, --remote, Android CAS compiler builds, builds with the build cache off, and an unknown simulator runtime cannot build there
and refuse on a cache miss, with a remedy to rerun with --remote-build local or
auto. An iOS simulator Release or other non-Debug build can: the remote machine
bundles the JS of the synced checkout into the app.
An Android release variant can too. A release build type signed with
debug.keystore, as the React Native and Expo templates are, is signed there. Any
other signing config builds as an unsigned APK, which this machine zipaligns and signs
with android.keystore, or android/app/debug.keystore when that is unset; it needs the
Android SDK build-tools and refuses without them. Gradle scripts that read a missing
key or password while configuring fail there. The remote machine's stim-server must have this release's
Android release support, and it always rebundles the JS of the synced checkout. Any of
these falls back to a local build unless a machine was named.
An APK built on a remote machine has no asset list, so its JS cannot be swapped: a
later run with the same fingerprint builds again there.
Invalid values, unlisted names and unpaired names refuse
at setup before consulting the cache; they create no build record or failed-run
stats. A listed paired name with a cache hit compiles nothing, contacts no worker
and records buildMachine with builtOn absent. Build failures retain the selected
value; builtOn is here or the configured machine entry when compilation ran.
Prebuild and pod install still run on this machine before a named offload; stim ios
and stim android check the machine's toolchain first. A refusal
starts no local xcodebuild, Gradle or SwiftPM compile.
A React Native offload sends the tracked and untracked files, and the gitignored
files the native fingerprint hashes or the Expo config reads, such as .env.local
and other Expo .env files, keystores, *.p8, *.p12 and provisioning profiles,
secrets included. It also sends the values of the
environment variables the build reads from this shell, and every variable when
project code enumerates process.env, secrets included; only Stim's own secrets,
toolchain and home paths, Stim settings overrides, and shell-session names stay
here. Nothing under node_modules and no build output the fingerprint ignores is
sent. Each machine evaluates the fingerprint with the project's pinned Node, or
else the one running Stim; another Node refuses only if the fingerprints
differ. A fingerprint-mismatch refusal names the sources that differ, the files
pod install or prebuild rewrote there, and differing Nodes, the likely
cause when only evaluated config differs.
Run stim remote add <machine> to ask for build access if not approved. A person
on the worker approves it by running the stim setup command it printed, with
its ticket and expiry. Check stim settings get remote.machines,
or rerun with --remote-build auto or --remote-build local. Ctrl-C cancels
the remote build without a local xcodebuild, Gradle or SwiftPM compile.

Copyable agent prompt:
  Run stim ios --remote-build mini-a. If it refuses, report the
  STIM_OFFLOAD_REFUSED reason and remedy; do not retry with another placement.`;

const BUILD_RANKING = `REMOTE BUILD RANKING AND NODE
A build that leaves this machine goes to a remote machine that accepts it,
meaning it has a free slot (\`concurrency.maxBuilds\`), enough disk, a matching
toolchain, and a load per core under its own \`server.maxLoadPerCore\`. A machine
past its limit is skipped like a full one. A machine that holds the exact
completed artifact goes first and skips the capacity, toolchain, plugin and
CocoaPods checks (a SwiftPM app keeps the toolchain check), since
that needs no build. A fresh build prefers this checkout in use, then built for the platform,
then on disk, then a worker with this checkout's dependency install
or another checkout of the project built; \`remote.machines\` order breaks ties.
With \`auto\` the
build leaves this machine only when it is busy:

  auto   (default) here while this machine has capacity: a free
         \`concurrency.maxBuilds\` slot (always, with no build limit) and a
         load per core under \`server.maxLoadPerCore\`. Otherwise on the
         best-ranked remote machine that accepts the build. A machine too old to
         report its load counts only while every slot here is busy.
  remote on the best-ranked remote machine that accepts the build, whatever
         load this machine is under; here only when none does
  remote-only  as remote, but when none does the build refuses

A reusable dependency installation saves the install on the machine that gets
the build. The worker checks the requested project, lockfile, install arguments
and the major of the Node the app pins, and verifies that its modules and install
marker remain present. When the package.json and .patch files under the install
folder differ from those of its last completed install, or it has no record of
them, the worker removes node_modules there and next to each package.json before
it installs.

The worker installs dependencies with the lockfile nearest the app: the first
pnpm-lock.yaml, yarn.lock or package-lock.json in its directory or above it in
the checkout, in the directory that holds it. An app with its own lockfile
inside a larger repository installs its own dependencies there. In a pnpm
workspace the worker installs every workspace package, as \`pnpm install\` does
locally, because a native build can run a script of a package the app does not
depend on.

The worker runs the dependency install, prebuild, pods and xcodebuild with the
Node the app pins, in its directory or the nearest one above it in the
checkout, first on PATH, chosen as for Metro (see \`stim guide metro\`). On
every offloaded iOS build, pinned or not, it writes the first node on its PATH
(the pinned Node when it put one first) as NODE_BINARY in the iOS project's
.xcode.env.local, replacing any export NODE_BINARY= line already there. Offloaded
React Native and Expo Android builds keep a separate Gradle home for each
selected Node executable and version, so a warm daemon cannot use a previous
Node. Each Node choice starts with cold Gradle dependencies and can retain
another warm daemon; switching back reuses its cache. The caches go with their
repository area. Native Gradle projects keep their existing home.
When no installed Node fits the pin, the steps run on the worker's node
and a deps-failed or prebuild-failed reason names the pin and that Node's
version. A change of the pinned Node's major reinstalls the dependencies.
A React Native or Expo build keeps the Node on this shell's PATH for its local
steps. When an installed Node matches the app's pin, found the same way, and
the PATH Node does not, it prints a build warning naming that Node before
preparing or compiling here, and continues.

Load per core is the 5-minute load average divided by the CPU count; a machine's
native builds are its Stim runs in prebuild, pods or compile on that machine, not
the ones it offloaded.
\`server.maxLoadPerCore\` (default 2) is also the busy threshold for
automatic iOS, Android and macOS placement. It is the load per core at which a
machine counts as saturated: each machine applies its own value, and a remote
machine past it is skipped like a full one. \`stim status\` shows this machine's
load per core against it, as \`capacity.load\` in JSON.`;

const BUILD_TOOLCHAIN = `REMOTE BUILD TOOLCHAINS AND FALLBACK
Device builds,
\`--remote eas|proxy\` builds, Android builds with the Apple Clang CAS compiler cache,
and iOS/Android runs with the build cache off, always build here. Hosted iOS
builds can use a separate --remote-build, targeting the hosting Mac's
architecture and runtime.
macOS uses matching Xcode and macOS SDK (not when --remote-build and --remote name the
same Mac; see stim guide macos), with a per-client SwiftPM dependency
cache on the worker. It skips JavaScript dependencies, prebuild and pods; see
stim guide macos. Completed caching requires macos.artifactInputs and a locally
verified compile; remote output is not published under an unverified client key.
An offloaded iOS/Android build first runs prebuild (and \`pod install\` for iOS) here,
then asks every paired machine what it can build. It takes one whose Stim
build matches this Mac and, for iOS and macOS, CPU matches the target simulator, with enough disk, that does not decline,
preferring one using this checkout, then one that built it for the platform,
then one holding it, then the project, then
remote.machines order, and moves to the next one when a machine that offered
fails the sync or refuses to start the build.
After a local and configured-provider miss, native Xcode simulator builds can
reuse an exact completed archive from an enabled paired worker. Its full key
includes source, Xcode, SDK, architecture and target options. A hit skips sync
and compilation even while the worker is busy or this machine has room. Missing or
corrupt archives follow normal placement. Off mode and an explicit local build
do not query peer caches. Older workers continue normal placement. This peer
lookup also covers declared native Gradle worker APKs when the worker supports
native-gradle-peer-cache. It rechecks current private inputs against the saved
receipt at offer and fetch for the requested source, resolved variant, ABI and
build options. With a known local JDK, lookup also requires native-gradle-peer-jdk
and rechecks on that exact JDK major; older workers use normal build placement.
Caller fingerprints stay null; worker keys stay worker-scoped.
React Native and Expo development builds also query enabled paired workers
with react-native-peer-cache after local and configured-provider misses. Their
post-mutation fingerprint, native build choices and compatible toolchain must
match. Completed archives survive worker checkout changes or removal; hits
need no source upload or build slot. Disabled remote artifact reads skip this
lookup. Release and physical-device builds keep their existing paths.
SwiftPM, compiler and dependency caches use their existing paths.
For iOS the machine's Xcode and simulator SDK must match. Its offer reports the
developerDir xcode-select prints and the Xcode apps in /Applications (version,
build, and license and first-launch checks while no Xcode works), so doctor's
fix for no usable Xcode is the exact command to run there: sudo xcode-select -s
<the Xcode with this machine's build, else the newest>/Contents/Developer when
the Command Line Tools or another Xcode is selected, sudo xcodebuild -license
accept and sudo xcodebuild -runFirstLaunch for the checks that fail, or xcodes
install <version> with no Xcode app. A runtime the machine lacks gets
xcodebuild -downloadPlatform iOS -buildVersion <version>, or a pointer to the
Xcode problem when xcode-select is the cause. A stim-server that reports no
developerDir keeps the prose fix. A runtime with no iPhone simulator gets one
per build. A missing or different global CocoaPods
keeps auto, remote and remote-only placement from choosing the machine for a project that does not
pin it, unless the machine already holds the exact artifact; the placement line
says why and doctor shows the install command. A named --remote-build still
sends the build, and a pod install that fails there reports "pod install failed"
with the fix on that machine. When the app's Gemfile.lock, in ios/ or the project
root, pins CocoaPods, both machines run that version through
bundler, so the machine needs Bundler on its stim-server PATH and
installs the pinned gems itself on the first build. This Mac's side of the
comparison runs \`pod --version\` in the directory pod install runs in. The comparison selects
the app's .ruby-version when installed, otherwise rvm's or rbenv's default Ruby, and only when neither exists the GEM_HOME, GEM_PATH and Ruby-related PATH entries of the machine's login shell (read once with $SHELL -lic), unless the caller already sets GEM_HOME, with pod install's UTF-8 locale defaults. pod install, including the Bundler run, uses the same environment.
For Android its CPU may differ, since the APK's ABIs come from the NDK, so an
x86_64 Linux or Windows machine running stim-server can build for an Apple silicon Mac. Its JDK major
version must match this machine's, which can be an installed JDK that is not the
worker's default: its offer lists \`jdks\`, and a build sent with the build-jdk
feature runs with JAVA_HOME at the one of that major. A major no installed JDK
has gets the install command for the worker's OS as doctor's fix. A nearby major
never counts (Gradle, AGP and Kotlin support and the shared build cache assume
one JDK). A client with no JDK sends no major, so the worker's default JDK is
the build's JDK and doctor notes it; with no Android SDK either, \`stim android
--remote <machine> --remote-build <machine>\` runs the app on that machine's
hosted emulator. Also, its Android SDK must hold the NDK, build-tools and
compile platform that the project's React Native version names in
gradle/libs.versions.toml; Gradle and AGP come from the synced project. A
package the SDK lacks is a note, not a blocker, when its offer reports the SDK
licenses accepted (\`licenses/android-sdk-license\`) and the app's
Gradle root's gradle.properties does not set android.builder.sdkDownload=false:
Gradle downloads the package on the first build there (the NDK is about 1-2 GB).
Otherwise it blocks, and doctor's fix is the sdkmanager commands to run on that
machine; a stim-server that does not report its licenses keeps that rule. When
no machine takes the build in auto placement, the run prints one line with each machine's
reason, such as \`mini-a: busy (load at or above 2/core; load
8.2/core, 2 builds) -> building here\`, and compiles here. It sends the files
\`git ls-files -co --exclude-standard\` lists (the machine keeps only files it
lacks, so an unignored secret such as \`.env\` is sent too), builds with
Stim's own code there, refuses unless the fingerprint there equals this one,
and brings the \`.app\` or APK back. An Android build there uses this machine's
variant, target ABI, Gradle build cache, PCH and compiler cache choices, so
the APK matches the ABI-narrowed cache key. Stim checks the archive's sha256
and fingerprints this checkout again before it stores the app under the
post-mutation key and installs it the usual way, so an APK is still compared
with the installed one before an install is skipped.
While a machine builds, Stim pings it every 15 seconds and treats a minute of
silence as a dropped connection while it waits for the build. When the
connection drops without a close, Stim reconnects to the same pinned machine
for up to 3 minutes and takes the running build back; the machine keeps it
running for 5 minutes without a connection, then cancels it. When that machine's
stim-server restarted in between and no longer holds the build, or the connection drops while the source syncs and no other
machine can take the build, Stim waits for the machine to answer (up to 3 minutes) and starts the same build again
there, up to twice, before the run falls back or refuses. With auto, a drop while the
app is fetched still builds here. Interrupting the run with Ctrl-C closes the
connection, which cancels the build there; a run killed another way, or
interrupted while it reconnects, leaves it until those 5 minutes pass. With auto, a failure after a machine took the build prints \`offload failed: <reason>
-> building here\` and compiles here. The run's lastBuilds entry and
\`--json\` facts record the reason as offloadFallback. Offloading holds no
local build slot; that fallback takes one. \`stim stats\` keeps where each
compiling build ran and why (\`guide facts stats\`).
An offloaded app lands only in this machine's build cache, not in a remote cache
provider. A project whose xcodebuild changes its own fingerprinted inputs
fails the offload fingerprint check: auto builds here; a named placement refuses.`;

const WORKER = `BUILD WORKERS
On a remote machine that builds for others, stim-server keeps each client's checkouts, dependencies,
DerivedData, compilation cache, ccache and Gradle home under
\`server.workerRoot\` (absolute; default $STIM_HOME/build-worker; setting
\`storage.dir\` points it there), one area
and Stim home per client key and checkout. Builds and tests share that area.
A job for a busy checkout waits there in arrival order before taking a slot.
Ctrl-C cancels the wait. After a test, the next build restores changed
sources and reuses valid installs and ignored output. The worker
runs as many offloaded builds at once as \`server.maxOffloadedBuilds\` allows
(default 0, no limit of its own). Offloaded builds share the worker's build
cap with its own native builds: \`concurrency.maxBuilds\` on the worker, derived
as max(1, floor(CPU cores / 6)) when 0, so a worker with fewer than 12 cores
runs one build at a time; set \`concurrency.maxBuilds\` there to allow more. It
declines a build while that volume has less than 10 GB free, while that many
offloaded builds run, while its own native builds and the offloaded ones fill
that cap, or while its load per core is at or above its
\`server.maxLoadPerCore\`, and reports the reason in its offer. It boots and
installs nothing. While an offloaded build runs there, it holds one of that
machine's \`concurrency.maxBuilds\` slots, so a local Stim build there waits for it
and counts it as busy; the slot is freed when the build ends, is cancelled or
its process is gone. Android builds there run on the JDK in stim-server's
JAVA_HOME (else the macOS default JDK) with the SDK in its ANDROID_HOME (else
~/Library/Android/sdk, or ~/Android/Sdk on Linux). The client's Gradle daemon follows
Gradle's idle policy (normally 3 hours; Gradle can expire it sooner) and never
holds a build slot. Each Android build clears only Stim's old generated timeout
line in the selected owned Gradle home, preserving other properties and inactive
homes. Existing daemons keep their startup timeout until they exit.
While none of the client's builds runs, stim-server stops it sooner
when a build is cancelled or the client is revoked. The low-memory sweep waits
until no offloaded build is running and the machine has less than 2 GB of
memory available. Deleting the client's directory under the worker root stops it too.
The worker removes repository areas of approved clients by itself: any area with
no build, test or cached artifact fetch for \`server.workerAreaMaxAgeDays\` (default 7,
0 turns this off) and, while its volume has less than 50 GB free, the least
recently used until it has that much, sparing areas used in the last 3 hours
unless the volume is under its 10 GB floor. It keeps each client's most recently used
area and retains an area with a running or unfetched build, a bundle a hosted
session can take, an open connection sending it a manifest, a running Gradle
daemon, or a held or unresolved claim; its log names each removal and why an
area stays. When a client removes a checkout (\`guide cleanup\`), each worker
drops the shared area at once, even the newest, unless in use or
protected as above. Older or unreachable workers still apply the age limit.
After the last build or test approval is revoked, areas go at the next pass unless the
worker cannot read its approvals.
The next build of a removed area starts cold.
\`stim service status\` prints a \`worker root:\` line with the root's size
as last measured, about every 6 hours (not measured on Windows).
\`stim service install [--serve]\` on a remote machine keeps stim-server
running as a login LaunchAgent on macOS, a systemd user service on Linux
(\`sudo loginctl enable-linger <user>\` keeps it running after logout; install
prints that command and never runs it), or a logon scheduled task on Windows; \`--path-prepend <dir>\` and \`--env KEY=VALUE\`
pin a PATH entry or variable, such as a private CocoaPods, that stim-server's
toolchain discovery does not find.
A macOS or Linux service installed while the Stim engine is installed runs the
engine's \`bin/stimd\`, so it follows the engine (a Windows task runs the build
it was installed with, #5602). A service installed before the engine keeps
running the build it names until \`stim service install\` (or \`stim setup\`)
runs once; once the engine is installed, \`stim doctor\` and \`stim service
status\` report it as stale with that command.
The engine switch then works: \`stim engine update\` there moves it
to the newest release on the engine's channel and \`stim engine rollback\`
back to the previous build, each switching once running builds and hosted
native steps have drained; a shim service's job restarts stimd on the new
build (systemd after 30 s). A client machine approved for builds or device
hosting there can ask for an update over its tailnet connection
(\`stim remote update <mac>\`): an npm release always, and its own packed
build only while \`server.acceptClientBuilds\` is true on that machine
(default false). That update is refused while a person's \`stim engine
rollback\` or \`use\` pins the engine, for a version at or below a build that
crash-looped, and for a service that does not run the engine.
Install waits up to 45 seconds for the port, and first stops the
service's stimd an engine switch left serving it outside the job. If stopping the old job
or starting the new one fails, install restores the previous plist or unit and attempts
to restart a previously running service; if it cannot, it prints the
launchctl bootout/bootstrap or systemctl --user daemon-reload/restart remedy. A running service does not prove readiness; check \`stim service status\`
and its reported log. The server listens before it touches the Stim home; a
read-only child process reads the Stim home, server and recording directories,
and until it returns \`/health\` answers 503 with \`startup.state\` pending.
A read that does not return within 10 seconds, plus up to one second to stop
the child, leaves the server listening and degraded, with the reason in
\`/health\` and \`stim service status\`, and no status followers,
watchers, native helpers or recorder; it reads again every 30 seconds and
serves once a read returns. It preserves claims and recordings; it does not
restore an inaccessible volume or grant filesystem access.

PAUSE INCOMING WORK
On the worker machine, an operator can temporarily refuse new incoming builds or
hosted sessions without revoking any clients:

  stim settings set server.buildsPaused true
  stim settings set server.devicesPaused true

Both machine settings default to false. The running server reads changes without
restarting and rechecks admission after an earlier offer. Running builds and
existing iOS, Android and macOS hosted sessions continue; attach, cached artifact
retrieval and stop remain available. Local CLI builds and devices are unaffected.
These settings apply to every requesting machine, including explicit placement.
Desktop's pool switches instead affect only that requester's automatic placement.
Set either setting to false to resume that capability. A pause does not make the
machine idle: wait for existing work to finish or stop the relevant sessions before
benchmarking. Agents change these settings only when the user asks them to.

KEEP A WORKER AWAKE
A worker that sleeps stops answering the machines that build or host simulators on it,
paired phones and share links. On the worker machine:

  stim settings set server.keepAwake true

It defaults to false. On macOS the running server then prevents idle system sleep
(caffeinate -s, so only on AC power; the display may still sleep) while it accepts
connections from other machines: its Tailscale or server.lanAddresses listener is up and
it is not a --loopback-only server. It lets go when the setting turns false, when those
listeners go away, and when it stops, and it reads the setting without a restart.
\`stim service status\` prints a keep awake line, and /health carries keepAwake
with held and, when not held, a reason (off, unsupported, loopback-only, not-listening,
failed). A failed caffeinate is not restarted by itself: restart stim serve to retry. Turning
the setting off and on also works, but the server polls the setting every 5 seconds, so
wait more than 5 seconds between the two and confirm with \`stim service status\`. On Linux and Windows the setting has no effect and the status says so. Agents
change this setting only when the user asks them to.`;

const SERVER_CHECKS = `STIM-SERVER SETUP CHECKS (stim doctor)
\`stim doctor\` reads this machine's stim setup in any app directory and
reports problems as findings with the exact command or step; it never stops,
starts, updates or reconfigures a server. It reads the installed service (the
LaunchAgent on macOS, the systemd user unit on Linux), the process list, each
server's \`/health\` on 127.0.0.1 (1.5 seconds at most) and the net thread
through stimd's socket, and does nothing beyond the process list when no
service, server process or stimd socket exists. Findings carry a code that starts with \`server-\`;
a \`cost\` finding is shown as a problem and reaches Stim Desktop's needs-attention
list, a \`note\` finding only the doctor report:
  server-multiple        cost: several servers serve one Stim home (the service,
                         Stim Desktop's bundled server, a server started by hand);
                         it names the one to keep (the service, else the one inside
                         stimd) and how to stop each other
  server-service-crash   cost: the service is installed but not running, or keeps
                         exiting (run count and last exit code, the log path and
                         \`stim engine rollback\` when the engine has a
                         previous build), or is stuck before its server starts
                         (the engine shim never reached node: its pid, and for
                         a shim on an external volume the Full Disk Access
                         step); note: it restarted but runs now
  server-service-override   note: a systemd drop-in sets ExecStart=, so the unit
                         does not run the engine, or KillMode=, so stimd
                         keeps the successor handover; it names the drop-in
  server-service-stale   note: launchd runs an outdated LaunchAgent definition, or
                         a systemd unit lacks KillMode=process or names node
                         while the engine store has the shim; run
                         \`stim service install\` once
  server-desktop-authority  cost: the server stimd's socket reaches (not Desktop's own)
                         sends no desktopApi or a lower one than this stim's, so
                         Desktop cannot run actions through it; update it
  server-version         note: a server's stim differs from this one; update an
                         engine service with \`stim engine update\`, others with
                         \`stim service install\`, or \`stim remote update <mac>\`
  server-home            note: a server serves another Stim home than this stim's
  server-leftover        note: servers started by hand, with pid, home and port
  server-keep-awake      note: this Mac serves approved build or device-host clients
                         with server.keepAwake off
  server-screen-lock     note: this Mac hosts devices for other machines and macOS may lock
                         its screen or sleep its display, which stops hosted macOS apps;
                         it prints the defaults and pmset commands, which only the user
                         runs. For an approved hosting Mac, doctor reports the same from
                         here, with a screen locked now, a stale LaunchAgent and an
                         agent-device that is missing or too old
  server-tailscale       cost: Tailscale is off or signed out while a service has a tailnet
                         route or approved clients depend on the tailnet
  server-tailscale-route cost/note: no tailscale serve route reaches the server, or the
                         route install recorded points at another port; it prints the
                         exact tailscale serve --bg --https=<port> command
  server-funnel          cost: a public Tailscale Funnel route reaches stim-server, or one is
                         open while a share has no password (tailscale funnel --https=<port> off)
  server-share-proxy     note: share.exposure resolves to proxy with share.publicUrl unset
  server-tcp-lowat       note: on a Linux share host net.ipv4.tcp_notsent_lowat is unlimited;
                         advice to set 16384, never changed by doctor
  server-service-paths   cost/note: the service file names a launcher, node, server script or
                         directory that no longer exists
  server-socket-permissions  cost: stimd's socket (run/stimd.sock) is not mode 600 or its
                         directory is not mode 700 and owned by this user (it answers
                         without pairing or a key)
  server-macos-permission  cost/note: the server's host app lacks Screen Recording or device
                         control, or macOS blocks the Android SDK or AVDs on an external
                         volume (Files & Folders > Removable Volumes); read from /health,
                         a read of the volume and the service log, never a TCC change
  server-linger          cost/note: a systemd user service stops at logout; run
                         sudo loginctl enable-linger <user>
The doctor toolchain section also lists, for each installed service, where it finds each
tool the way the server does at start: tool discovery over launchd's default PATH with the
service's own node, with its --env entries and --path-prepend directories. The tailscale checks read \`tailscale
status --json\` and \`tailscale serve status --json\` (3 seconds each) only when a service,
server process or socket exists. A build machine in build-machines.json that no longer proves
its pinned stim-server key is the existing build-machine finding with state key-changed, and one
that left the tailnet is not-on-tailnet; doctor adds nothing for them.`;

const REMOVED = `REMOVED SETTINGS
The keys and environment variables below are no longer read. Get and set refuse
them as unknown settings; unset removes them from every layer, or just --scope.
start, ios, android, web, macos, revive and gc refuse an old environment
variable marked "refused" and a leftover maintenance.mode off or report. doctor
reports every leftover, including old config values that turned a mechanism
off, naming the set and unset commands that preserve that behavior. Any other
removed name is an unknown one: Stim ignores it and does not name a replacement.
${UPGRADE_GUIDE_URL} lists how to migrate each one.
maintenance.idleStopHours remains read for hosted sessions; doctor reports 0 until idle.dormantDays is set.

${[...REMOVED_SETTINGS]
  .filter(([, entry]) => !entry.kept)
  .map(
    ([key, removed]) =>
      `  \`${key}\`${removed.env ? ` (${removed.env}${removed.refuses ? ', refused' : ''})` : ''}\n    ${removed.key ? `replaced by ${removed.replacement}` : removed.replacement}; stim settings unset ${key} --scope <layer>`,
  )
  .join('\n')}`;

export default {
  summary: 'Settings Stim reads, and where they can live',
  preamble: () => `SETTINGS

Settings are JSON: machine layers in ~/.stim/config.json and a committed
.stim.json. Command-line selectors override their matching settings.

  stim settings --json            every setting: effective value, origin
                                  (workspace, repo, committed, machine, env,
                                  default), and each layer's value
  stim settings get <key> [--scope <layer>] [--json]
  stim settings set <key> <value> --scope <layer> [--json]
  stim settings unset <key> --scope <layer> [--json]

<layer> is machine, workspace (this project's entry), repo (this repository's
git common dir), or committed (.stim.json). Each key accepts only the layers
Stim reads it from; --scope may be omitted when a key has one layer. Strings
and choices are passed as-is; booleans, numbers, arrays, and objects as JSON
(\`'["node_modules"]'\`). A value of the wrong shape, a layer the key is not
read from, or an unknown key refuses with STIM_BAD_ARG naming the expected
shape, before anything is written. Writes to the machine file take its lock
and replace it atomically; a committed write keeps the file's other keys and
indentation. Run \`stim settings\` from the app directory: workspace and
committed resolve from the nearest package.json or Package.swift, repo from its Git
repository. From a monorepo web package that resolves to its worktree's app
(see stim guide ports), workspace and committed are that app's entry and
.stim.json. worktree.exclude and worktree.defaultBranch are read only from
the repo layer and the repository root's .stim.json, and worktree.outputs
only from the latter.

android.keystorePassword is sensitive: its value prints as ******** in every
output, and a committed .stim.json takes only an \`env:\` or \`file:\`
reference, never the password itself.

The JSON Schema for .stim.json ships in the stim package as
dist/settings.schema.json. Point an editor at it with a top-level
"$schema": "${SETTINGS_SCHEMA_URL}"; Stim ignores
that key. $defs.machine describes the machine settings, and every setting
carries its dotted key, layers, and environment override under "x-stim".

Resolution order, first match wins:
  1. workspace       ~/.stim/config.json, under this project's entry
  2. repo            ~/.stim/config.json, under this repo's git common dir
  3. committed       .stim.json beside the app's package.json or Package.swift
  4. machine         ~/.stim/config.json, top-level optimizations,
                     ios.deviceType, ios.runtime, android.systemImage,
                     android.deviceProfile, idle.minutes and
                     archive.enabled; idle.dormantDays and idle.sourceDormantDays are machine-only
  5. Stim default
An environment override, where a setting has one, wins over every layer.

The committed file is plain JSON and travels with the app. Each monorepo app
reads its own file, never an ancestor's runtime settings. A single-app repository
still uses its root file. Existing machine project/repository overrides keep
their precedence. Move root runtime settings into each relevant app when
upgrading; relative profile/config/provider paths resolve from the app directory.

Worktree copying is repository-wide: worktree warm reads worktree.exclude and
worktree.defaultBranch from the source checkout's root .stim.json, not from
individual apps. Keep those rules at the repository root; runtime files and
worktree-copy policy are separate scopes.

An app's .stim.json can contain:

  {
    "ios": {
      "deviceType": "iPhone 17 Pro",
      "runtime": "26.2",
      "simslimProfile": ".simslim/dev.json"
    },
    "android": { "variant": "productionDebug" }
  }

Each setting takes its documented type: string, array of strings, number,
boolean, or object. ios.remote, android.remote, macos.remote and remote.build
accept placement words (local, auto, remote, remote-only) or tailnet machine
names, and ios.remote and android.remote also the backend names. metro.tunnel, web.viewport,
optimizations.android.compilerCache and optimizations.android.pch take only
their listed choices. A value of the wrong
type or outside those choices is refused by name on every command that resolves
settings, \`stim ios\` included, so a wrong shape never falls back to a default
silently. \`stim doctor\` reports it as a finding
instead of refusing. The exception is \`optimizations.android.casToolchain\`:
an invalid value warns and falls back to ccache, or no compiler cache when
\`compilerCache\` is \`none\`. \`doctor\` also reports the invalid setting.

Anything else is IGNORED, and Stim warns about it by name on every run that
resolves settings. If you see such a warning, the key was either renamed or
removed -- check stim guide settings removed rather than assuming it still applies.

\`stim doctor\` checks the settings themselves on every run, whatever
--platform says, because a rotted machine setting is not a native-platform
problem. It reports, as notes naming the key, the file it came from, and the
line that clears it: a setting whose path no longer exists, a setting that needs
a companion the config does not supply, a key Stim no longer reads, and a
config file that is not a valid JSON object. It skips the \`projects\`
registry, where an entry for a deleted checkout is normal and \`gc\` owns the
cleanup.

${REMOTE_INTRO.trimEnd()} Agents never set STIM_ACCESS_TICKET; see stim guide settings setup.`,
  sections: {
    ios: {
      summary:
        'ios.* keys: simulator model and runtime, scheme, configuration, project path, slimming, signing, lanHost',
      body: (): string => IOS,
    },
    android: {
      summary: 'android.* device keys: system image, device profile, data partition, AVD config, android.remote',
      body: (): string => ANDROID,
    },
    'android-build': {
      summary: 'android.* build keys: Gradle root and module, variant, artifact and offload inputs, keystore',
      body: (): string => ANDROID_BUILD,
    },
    metro: {
      summary: 'metro.* keys: tunnel, command, ngrok and public URLs, port, warmup URLs',
      body: (): string => METRO,
    },
    project: {
      summary: 'macos.*, services, web.*, agentDeviceBin, agentDriver, worktree.* and cache.* keys',
      body: (): string => PROJECT,
    },
    eas: {
      summary: 'remote.easBuildFallback, easFallback and easMaxDurationMinutes: billed EAS',
      body: (): string => EAS,
    },
    machine: {
      summary: 'concurrency.* caps, project plugins, share.*, recording.enabled, workspace.hidden',
      body: (): string => MACHINE,
    },
    viewers: {
      summary: 'iosSimulatorApp and androidEmulatorApp: which app shows owned devices',
      body: (): string => VIEWERS,
    },
    pool: {
      summary: 'Parked simulator and emulator bounds and the booted grace period',
      body: (): string => DEVICE_POOL,
    },
    disk: {
      summary: 'Free-space thresholds for disk pressure and the hard floor',
      body: (): string => DISK_PRESSURE,
    },
    daemon: {
      summary: 'daemon.* modes, engine.autoUpdate, debug.logs',
      body: (): string => DAEMON,
    },
    maintenance: {
      summary: 'automatic maintenance, maintenance.* and caches.* caps, idle.* stages',
      body: (): string => MAINTENANCE,
    },
    storage: {
      summary: 'tempDir, cache locations, registering a cache with gc, archive.*, gc.worktreeGraceMinutes',
      body: (): string => STORAGE,
    },
    'storage-dir': {
      summary: 'storage.dir: caches and build output on another disk, moving a Stim home',
      body: (): string => STORAGE_DIR,
    },
    optimizations: {
      summary: 'optimizations.* switches, and the caches Stim supplies with no project change',
      body: (): string => OPTIMIZATIONS,
    },
    remote: {
      summary: 'Add, order and approve remote machines, and pool membership',
      body: (): string => REMOTE_MACHINES,
    },
    'remote-lan': {
      summary: 'A remote machine on the local network without Tailscale: server.lanAddresses and key confirmation',
      body: (): string => REMOTE_LAN,
    },
    setup: {
      summary: 'setup tickets, device-host and test approvals, hosting.agentDriver',
      body: (): string => SETUP,
    },
    builds: {
      summary: 'remote.build placement words, what an offload sends, and what cannot leave this machine',
      body: (): string => BUILDS,
    },
    'build-ranking': {
      summary: 'which remote machine takes a build, dependency installs, Node, load per core',
      body: (): string => BUILD_RANKING,
    },
    'build-toolchain': {
      summary: 'Xcode, CocoaPods, JDK and SDK matching, peer caches, reconnects and fallback',
      body: (): string => BUILD_TOOLCHAIN,
    },
    worker: {
      summary: 'server.* on a build worker: worker root, service install, pause, keep awake',
      body: (): string => WORKER,
    },
    'server-checks': {
      summary: "the server- findings stim doctor reports about this machine's stim-server",
      body: (): string => SERVER_CHECKS,
    },
    removed: {
      summary: 'keys and environment variables Stim no longer reads, and how to clear them',
      body: (): string => REMOVED,
    },
  },
};
