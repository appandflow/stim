import type { GuideContext } from './types.ts';

// @ref LLP 0032#the-guide-sends-a-hook-worktree-to-exitworktree -- one ExitWorktree call, no stim worktree remove first
// @ref LLP 0032#the-guide-removes-a-worktree-before-its-merge -- remove before gh pr merge, never --delete-branch
function cleanUpWorktree({ claudeHookWorktree }: GuideContext = {}): string {
  if (claudeHookWorktree)
    return `Claude Code made this worktree with Stim's hook. You must leave it with
ExitWorktree, action "remove" and discard_changes: true once its work is
merged or abandoned. The hook then runs stim worktree remove, which keeps
unsaved work: first commit and push it, or discard only work you were told
to drop, new files too; otherwise leave with "keep" and report the files.
Do not run stim worktree remove first. To merge it yourself, run stim stop
(go on if it finds no app) and leave with "remove", then run gh pr merge
<number> with the repository's merge method from the source checkout. If
someone else merges, run stim stop, leave with "keep" and end your report with
the worktree path and stim worktree remove <path> for them to run before
merging. Where ExitWorktree cannot exit, as in a subagent, run
stim worktree remove from the worktree root instead of leaving with "remove".
Never pass --delete-branch to gh pr merge: it deletes the worktree folder
without Stim. If the folder is already gone, run stim worktree remove <path>
from the source checkout.`;
  return `You must remove each linked worktree you created: run stim worktree remove from
its root once the work is merged or abandoned. It releases the simulator, Metro
and slots; leftover worktrees fill the disk. To merge it yourself, run stim stop
(go on if it finds no app), then stim worktree remove from its root, then
gh pr merge <number> with the repository's merge method from the source
checkout. If you finish before the pull request merges, end your final report
with the worktree path and stim worktree remove <path> so whoever merges can
run it before merging. Never pass --delete-branch to gh pr merge: it deletes
the worktree folder without Stim. Stim's cleanup is the safety net, not the plan.
A harness may lock a worktree it made while its session works there; follow the
remedy remove prints. If a harness or gh removed the folder, run stim worktree
remove <path> from the source checkout to reclaim its simulator, port and record.`;
}

export default {
  summary: 'Choose the coding-agent workflow for this app or task',
  body: (context?: GuideContext) => `AGENT WORKFLOW

WORKSPACE SETUP

Skip this for inspection, cleanup or an app already running.

WORKTREE: Use a linked worktree by default; create one, already warm, with
stim worktree add -b <branch> <path> [<commit-ish>]. The clean source
checkout is infrastructure, not a workspace. ${
    context?.claudeHookWorktree
      ? `Stim's hook made this worktree
with stim worktree add, so it is already warm.`
      : `Unless you created this worktree
with stim worktree add, run stim worktree warm once, even in one a harness made.
Wait for warm to exit successfully (exit code 0) before anything else
there. Concurrent writes to the destination are unsafe.`
  }

SINGLE CHECKOUT: Work in place, without warm, only when the user asks or the
task needs their uncommitted changes.

Run doctor only when STATUS says it is due for the platform you build, or to
diagnose a toolchain problem. A worktree check belongs in the linked worktree.
Warm, start and native builds run project code. If stim on PATH is not the
installation you intend to use, fix PATH.

Read the route for your app or task.

| App or task | Read |
| --- | --- |
| Expo or bare React Native | stim guide agent react-native |
| Native iOS Xcode project or workspace | stim guide lifecycle native-ios |
| Native Android Gradle app | stim guide lifecycle native-android |
| macOS app (SwiftPM or plugin) | stim guide macos |
| Exact iOS app (exact.mjs next to app.json) | stim guide lifecycle exact-ios |
| NitroUI app (nitro-ui-core in package.json) | stim guide lifecycle nitro-ui |
| Godot setup or Android (project.godot) | stim guide lifecycle godot |
| Web app in owned Chrome, or drive its page | stim guide web |
| Drive a mobile app, choose a slot, or resume a session | stim guide agent device |
| Hosted iOS simulator | stim guide lifecycle hosted-ios |
| Hosted Android emulator | stim guide lifecycle hosted-android |
| Physical device | stim guide agent phone |
| EAS development build | stim guide lifecycle eas |
| Inspect runtime errors or device output | stim guide agent logs |
| Verify a fix in the UI | stim guide lifecycle verification |
| App readiness markers | stim guide lifecycle readiness |
| Shell sandbox | stim guide errors sandbox |
| Build cache or unexpected rebuild | stim guide lifecycle builds |
| Queued build, device or test run | stim guide lifecycle concurrency |
| Named ports | stim guide ports |
| Workspace services | stim guide services |
| Runaway Apple services | stim guide cleanup helper |
| Share the running app | stim guide share |
| Clean up, park, or reclaim resources | stim guide agent ownership |
| Report a Stim problem | stim guide agent report |
| Remote machines or approvals | stim guide settings remote |
| Other settings | stim guide settings |

CLEAN UP YOUR WORKTREE

${cleanUpWorktree(context)}

OWNERSHIP

Use only the device or app Stim reports for the workspace. Stop only devices
in workspaces you own. Ask before closing other apps or other workspaces' devices.
Run stim stop when done. Ask before gc, worktree remove --force, or removing a
worktree you did not create. See stim guide agent
ownership for cleanup and consent.
Agents never run stim setup and never approve access requests. Agents never set
STIM_ACCESS_TICKET or edit remote.*, server.* or hosting.* for the user.

TESTS

Run tests through stim test (every test kind), stim test js -- <file>, or
stim test -- <command>. It waits for a test slot (stim guide
lifecycle concurrency). Other builds: stim build -- <command>.

NEXT STEP

On launch, use the printed UI command when interaction is needed. On failure,
follow the printed remedy; if it is missing or falls short, run
stim guide errors <CODE>. Verify the expected UI before claiming the fix.

When a command first prints "Open in Stim: <link>", share that link with the user once.
Run stim guide for the full topic index.`,
  sections: {
    'react-native': {
      summary: 'Expo and bare React Native build, Metro, and verification workflow',
      body: (context?: GuideContext) => `NORMAL WORKFLOW

${
  context?.claudeHookWorktree
    ? `  # Stim's hook made this worktree, so it is already warm.`
    : `  stim worktree warm   # linked worktree: skip only right after stim worktree add; wait for exit 0`
}
  stim start
  stim ios             # or: stim android, or: stim web
  # Model or iOS version: stim ios --device-type "iPhone 17 Pro" --runtime 26.1

If a Linux command runner kills Metro when the call ends, read LINUX RUNNERS
THAT REAP BACKGROUND PROCESSES in stim guide metro.

For EAS development builds, read stim guide lifecycle eas before building: it
covers the profile and the approval a billable build needs. Ask the user before
registering a device with npx eas-cli device:create.

stim ios --plan (or android --plan) tells whether the next build is a cache
hit and how long it should take, without building.

Read stim guide settings remote to pick a remote machine. Keep a requested named
placement when recovering STIM_OFFLOAD_REFUSED: report its reason and remedy.
When the user mentions slow builds, a busy machine or wanting updates away from
the desk, tell them about Stim Desktop > Settings > Connections > This machine
uses > Add (or stim remote add <machine> in their terminal) or Connections >
Using this machine > Add > Pair a Phone.

Read stim guide lifecycle concurrency when a build waits on another workspace.
A native build can outlive a shell timeout: if the tool call timed out, retry
the same command, and follow its printed remedy if waiting times out.

  # Reproduce the affected behavior.
  # A native exit with no report: stim logs --source device (guide agent logs).

  # Edit JavaScript or TypeScript; Fast Refresh applies the change.
  # For UI work, wait for the expected UI and repeat the affected interaction
  # with the printed UI command (in that session if any).
  # Retain proof before cleanup: a screenshot, recording, or relevant runtime output.

${
  context?.claudeHookWorktree
    ? `  stim stop
  # Then leave with ExitWorktree, action "remove" and discard_changes: true;
  # Stim's hook removes the worktree (guide agent, CLEAN UP YOUR WORKTREE).`
    : `  stim stop
  # From the worktree root. From an app folder, it reclaims only that app.
  stim worktree remove
  # Windows: from outside it, stim worktree remove <path>`
}

RULES DURING THE LOOP

- Run Stim from the app directory: the one whose package.json depends on
  react-native or expo. Anywhere else, such as a monorepo root, start, ios and
  android refuse with STIM_NO_PROJECT naming that package.json.
- Put runtime .stim.json beside that app's package.json; monorepo apps do not
  inherit a root runtime file. Repository-wide worktree-copy rules stay at the
  source checkout root.
- A debug ios or android run starts this workspace's dev server when it is not
  running, including after it stopped itself after 60 idle minutes. Running
  start first is optional; it lets Metro warm up meanwhile.
- When the app shows "could not connect", or a red or blank screen after a
  pause, run stim revive. After an idle stop it restarts Metro, boots the owned
  simulator or emulator the app last ran on and relaunches the app cold, so
  in-app state is gone; an app still running on a live Metro is left as is.
  Revive never builds; if it refuses or the app is missing, follow the printed
  remedy.
- Run ios or android again after a native input changes. A JavaScript-only
  change does not need one.
- Never leave a fix in node_modules or ios/Pods: maintenance deletes them in
  idle workspaces without looking for edits, and the build cache counts a
  package by name and version only. Edit there only to try a change, built
  with ios or android --no-build-cache --remote-build local (guide lifecycle
  builds). The fix ships as a committed patch (pnpm patch, yarn patch or
  patch-package), which is hashed.
- For stale Metro transforms or file-map state, use stim start --reset-cache.
  It restarts only this app's owned Metro and keeps devices and other apps'
  caches.
- Reload is not part of the normal workflow. Use stim reload when an error
  screen remains after the fix; it reloads JavaScript through this workspace's
  Metro and never restarts the app. A successful reload means the request was
  sent, not that the screen recovered: verify the expected UI before claiming
  it.
- If launch says FATAL because the app process exited, follow the printed
  remedy; Metro cannot restart the app.
- ios and android install the app, stop a running copy, launch it fresh and
  check readiness, so in-app state does not survive the run. Trust the exact
  device, app, Metro and launch facts in the final summary. Use the full
  reported device ID. Never assume a simulator named booted belongs to this
  workspace.
- With no matching Android system image, android downloads one (about 2 GB)
  unless android.installImages is never. It never accepts SDK licenses: give
  the user the refusal's \`sdkmanager --licenses\` command.
- After each ios or android run, give the user one compact result: exact device,
  app id, launch state, cache result and total duration. Include a remedy only
  when action remains. Do not repeat the phase transcript.
- An OK summary with no launch qualifier proves the launch. "bundle requested,
  still building" means Metro has not finished; wait and query the logs. For
  launch UNVERIFIED, follow the printed remedy before claiming success. JSON
  reports these as true, "bundling", and "unverified" in launched.
  WARNING means the native launch completed with app errors, or an expected
  readiness signal was not confirmed; inspect the output before claiming a
  healthy UI.
- A clean logs --errors check requires exit code 0 AND no matching records:
  zero matches print "No matching log records" on stderr, and nothing with
  --json. STIM_NO_PROJECT means no timeline was captured there; in a monorepo
  it names the app that has one. Do not read the NDJSON files directly.
- Use stim status --current when resuming a workspace or recovering missing
  device, port, server or build facts; each issue it reports names a remedy to
  run from its workspace. Plain stim status lists every workspace. Use stim
  doctor when a build is unexpectedly slow or the environment looks incomplete.
  If status reports a changed Android serial, rerun stim android with the same
  build options to restore forwarding.`,
    },
    logs: {
      summary: 'Query app errors and device output',
      body: () => `QUERY THE LOGS

Run from the workspace that launched the affected app (for React Native or
Expo, the directory whose package.json depends on react-native or expo):

  stim logs --errors                     errors since the last launch
  stim logs --errors --since 10m         the same, within the last 10 minutes
  stim logs --source device --grep <re>  the owned device's output
  stim logs --source gc                  what gc and maintenance deleted, and why

- A clean check needs exit code 0 AND no records. Zero matches print
  "No matching log records" on stderr; with --json, nothing.
- STIM_NO_PROJECT means no timeline was captured here; in a monorepo it names
  the app that has one. Retry from that directory.
- A native crash with no report: add --source device. An empty query does not
  prove a crashed app was healthy.
- Do not read the NDJSON files directly. Capture, record formats and
  symbolication: stim guide logs.`,
    },
    phone: {
      summary: 'Run on a connected iPhone or Android phone',
      body: (context?: GuideContext) => `PHYSICAL DEVICES

${context?.claudeHookWorktree ? '' : '  stim worktree warm   # once in a new worktree\n'}  stim ios --device [udid]                  a connected iPhone or iPad, cable or Wi-Fi
  stim android --device [serial]            a connected Android phone
  stim device lock ios <udid> --for 10m     keep the lease between runs
  stim device unlock                        give it back

- With several phones connected, pass the UDID or serial of the one the user
  names (xcrun devicectl list devices, adb devices).
- A run leases the phone; Stim never boots, shuts down or deletes it. stop
  releases the lease and, on an iPhone, closes the app.
- Refusals for pairing, Developer Mode, trust taps, signing and Wi-Fi timeouts
  print their fix. Ask the user before stim device provision ios or
  npx eas-cli device:create: both change the Apple Developer account.
- Builds, signing and the device cache: stim guide lifecycle devices.`,
    },
    device: {
      summary: 'Mobile UI automation, slots, hosted sessions, and agent-device state',
      body: () => `MULTIPLE DEVICES

Use ios/android --slot <name> to keep several devices in one workspace,
including several of the same model, and reuse the slot name on later runs:

  stim ios --slot phone
  stim ios --slot tablet --device-type "iPad Pro 13-inch (M5)"
  stim ios --slot hardware --device

Drive a slot with the printed UI command (--slot <name>). All slots share
Metro; stop --slot <name> stops one, stop stops all.

HOSTED IOS AND ANDROID

For ios --remote <machine|auto>, read guide lifecycle hosted-ios; for android
--remote <machine|auto>, guide lifecycle hosted-android. Stop before switching
between a local simulator and a hosting Mac, or between hosting Macs. Hosted
Android logcat arrives through stim logs. Hosted Debug requires the local
Metro, run by stimd; restart a missing or older one with stim stop; stim start.
A named Mac never falls back here; auto can use the local device queue when no
host admits. Follow the placement reason and the reported device.

DRIVING THE DEVICE

With experimental android.runtime apksim, attaching agent-device requires
0.22.11 or later. Run stim agent-device open <package> --platform android
after stim android or stim revive. Close leaves the app running. With an
older agent-device, use stim logs and stim device (stim guide lifecycle tools).

Use the UI command Stim prints after launch: stim agent-device (never
agent-device directly), or stim argent (never argent run directly) per WITH
ARGENT below. For other commands,
keep the device selector if the slot also has a leased phone. Otherwise Stim
selects the workspace device from the platform and slot:

  stim agent-device open <bundle id>
  stim agent-device snapshot -i --json
  stim agent-device press @e3
  stim agent-device scroll down --slot tablet --platform android

Stim adds platform, device, AGENT_DEVICE_STATE_DIR and session; hosted sessions
mirror over stim-server RPC (no local install needed), and EAS Simulator uses
its remote config. --platform is needed only with several devices in a slot.
It revives an idle-stopped workspace first, refuses with STIM_BAD_ARG foreign
selectors, boot and shutdown, and passes stdout and exit code through so --json
stays parseable. Take snapshots with --json for viewer outlines. Local use needs
agent-device 0.21.30+. --platform macos drives the isolated macOS app with
AGENT_DEVICE_MACOS_APP_BACKEND=native (guide macos); --platform web drives
stim web (guide web). Use agentDeviceBin in .stim.json for a local copy;
without stim agent-device, set AGENT_DEVICE_STATE_DIR from agentDevice.stateDir
in status --json. Do not set AGENT_DEVICE_IOS_RUNNER_DERIVED_PATH or
AGENT_DEVICE_CLAIMS_DIR.

WITH ARGENT

When agentDriver resolves to argent (status --json agentDriver.resolved,
agentDriver, STIM_AGENT_DRIVER, or auto) or the user chose Argent, run
stim argent <tool> (never argent run directly):

  stim argent describe
  stim argent gesture-tap --x 0.5 --y 0.5
  stim argent screenshot --out ./screen.png --platform android --slot tablet

Stim injects the local owned/leased device (--udid and ARGENT_UDID) or mirrors
hosted iOS/Android over stim-server RPC (no local install needed), revives an
idle-stopped workspace first, passes stdout/exit code through, publishes
presence, and logs agent_action/agent_failed to stim logs --source agent.
Locally it resolves node_modules/.bin/argent then PATH. It refuses with
STIM_BAD_ARG foreign device IDs, remote tool-servers (ARGENT_TOOLS_URL,
argent link), lifecycle/host-wide tools (boot-device,
stop-all-simulator-servers, stop-metro, update-argent, list-devices), and
non-device tools (Metro, debugger, profiler, network, flow). For EAS, macOS
(guide macos), or web (guide web), use stim agent-device. For Argent MCP on
iOS, pass ios.udid from stim status --json on every call.`,
    },
    ownership: {
      summary: 'Workspace ownership, cleanup, device leases, and actions requiring consent',
      body: (context?: GuideContext) => `DISPOSABLE STATE

node_modules, ios/Pods, DerivedData and the build directories are disposable:
Stim deletes them in idle workspaces, without looking for edits, and the next
start, ios or android restores them. Never fix a dependency by editing inside
them: commit a patch (patch-package, pnpm patch, yarn patch or a Podfile
post_install hook). A finished worktree goes with its git-ignored files, .env
included: keep what matters in the main checkout or outside the repository.

OWNERSHIP AND DELETION

Stim creates, boots, and deletes only devices it created. Owned simulators use
the stim-<label> (<model> <runtime>) name. Never point Stim at a user-created
emulator or simulator.

Owned iOS simulators run slim, with background services off (guide lifecycle
simslim). When a system feature misbehaves there, this names it:
  stim logs --source device --level warn --grep "slimming turned off"

worktree remove parks the workspace's simulator or emulator for reuse.
A parked device is Stim-owned: never delete or erase one by hand.

A physical device (--device) is leased for the run, never owned: Stim never
boots, shuts down or deletes it. Never delete another workspace's lease file
under ~/.stim/device-locks; gc removes expired ones. Never run stim device
provision ios, or pass it --yes, without the user's explicit go-ahead: it
changes the team's Apple Developer account.

A build or boot past the machine's caps waits in a queue; do not start
replacement runs while one is queued (guide lifecycle concurrency). After
idle.minutes (default 60) unused, Stim stops the workspace's Metro and devices
(stim status shows it); run stim revive before driving the app again.

Treat a refusal as an ownership or state mismatch: read its code and remedy.
Never reach for --force first.
Stim leaves Metro servers it did not start alone; stop them with their own
tool: neither the port nor --force grants ownership.
Named ports are separate: ports stop kills TCP listeners on the workspace's
reserved named ports, even outside the workspace. Read guide ports before use.

Ask the user before these actions:

- worktree remove of a worktree you did not create, because it deletes the
  worktree and gives up its owned device.
- worktree remove --force, because it also discards uncommitted and untracked
  files.
- gc, because it deletes: it runs one maintenance pass at the measured
  pressure level and removes orphaned resources, linked worktrees that a
  stim command has run in or discovery finds (a scoped STIM_HOME keeps any
  other as not-registered) whose branch or pull request is merged (or whose pull request was closed).
  Uncommitted work does not protect them: it is archived first, except that one no
  stim command ran in stays unless its pull request merged. It also removes
  unused iOS simulator runtimes, and everything a workspace idle for
  idle.dormantDays (1) holds that regenerates: build outputs, owned devices,
  and in a linked worktree node_modules and ios/Pods (worktree warm restores
  them). Above normal it runs the pressure ladder: at high every workspace
  idle 2 minutes or more goes idle under memory pressure (stim revive
  resumes it), parked devices
  are deleted, shared caches are trimmed, and workspaces idle 10 minutes or
  more go dormant, losing their owned devices. At critical
  it also empties every shared cache and, when
  stim gc --pressure critical names the level or a measured critical still
  leaves the disk under the critical level after the earlier rungs, cleans
  other tools' caches (npm, Yarn, pnpm, CocoaPods, Gradle, SwiftPM, Xcode's compilation cache). That includes the workspace
  you run it from: an app you are not driving right now stops. It never
  touches a workspace that is building, driven, leased, shared with stim
  share, hosted or pinned by maintenance.keep. Run stim gc --dry-run first
  (--json for sections: guide facts gc; --refresh to measure again) and show
  the user what it would delete; stim gc deletes, and --pressure
  <normal|high|critical> picks the level. Only Stim Desktop picks one cache or
  item. What gc or maintenance deleted, and why: stim logs --source gc, and a
  dormant workspace's own stim logs.
- settings set daemon.mode on in a home where it is off or report, because
  it lets Stim itself stop idle workspaces and delete their outputs, devices
  and finished worktrees later, with no command from you.
- stop when the workspace owns an EAS or DeviceRouter session, because it irreversibly ends
  that remote session. For a local device, stop shuts it down but does not
  delete it. An explicit stop shuts down a Stim-owned simulator even when
  another process uses it, after the pool.bootedGraceMinutes grace period
  when memory permits (guide lifecycle pool). It never shuts down an unowned simulator. It also cancels an ios or android run still building for the device it stops.

LEAVE THE MACHINE CLEAN

${
  context?.claudeHookWorktree
    ? `Run stim stop when you pause or finish a task, and leave this hook-made
worktree with ExitWorktree (guide agent) once its work is merged or
abandoned, or before you merge it yourself; never run stim worktree remove first`
    : `Run stim stop when you pause or finish a task, and stim worktree remove on
the worktree you created once its work is merged or abandoned, or before you
merge it yourself`
}. Keep scratch
files, test output and downloads outside the worktree: a stray untracked file
blocks that removal. Never create a simulator or emulator by hand;
every device comes from Stim. Before starting a new workspace, check stim
status for an idle workspace to reuse. Never quit Device Hub or Simulator.app:
on Xcode 27 that shuts down every booted simulator on the machine, including
other workspaces' and agents'. Use stim stop on workspaces you own instead.`,
    },
    report: {
      summary: 'Capture evidence and report a Stim problem',
      body: () => `REPORT STIM PROBLEMS

When Stim misbehaves, refuses for a reason its guide does not explain, documents
something that proves wrong, or needs an awkward workaround, offer to report it
to appandflow/stim on GitHub. Finish the user's task first.

1. Search first: gh issue list --repo appandflow/stim --state all --search
   "<code or symptom>". On a match, offer a comment with your new evidence
   (gh issue comment <number> --repo appandflow/stim --body-file <file>)
   instead of filing a duplicate.
2. Draft the issue under the headings of the report template:
   Problem (what happened and what you expected, with the STIM_* code), Evidence
   (the exact command, the relevant output, stim --version, the OS, the Xcode
   or Android tool versions, and the stim doctor findings), Cause (unknown is
   an honest answer) and Fix idea (optional, including the workaround you used).
3. Remove secrets, tokens, passwords, private paths, project names and project
   code, unless the user agrees to include them.
4. Show the user the draft. File the issue or comment only after their OK, since
   it is public and publishes on their behalf: gh issue create --repo
   appandflow/stim --title "<title>" --body-file <file>. Without gh, give them
   the draft and https://github.com/appandflow/stim/issues/new?template=report.md.`,
    },
  },
};
