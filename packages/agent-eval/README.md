# agent-eval

Measures whether a real coding agent does the right thing after reading Stim's
skill, guides and command output. A trial starts an agent CLI headless in a clean
temporary workspace with a scripted `stim` first on its `PATH`, then grades what
the agent ran. The package is private and is never part of pull request CI: every
trial is a real agent run on the maintainer's Claude or ChatGPT subscription.
Decisions: [LLP 0025](../../llp/0025-agent-evals.decision.md).

**This is not a security boundary against the agent under test.** The scripted `stim`
runs in the agent's own sandbox, so the agent can write the invocation log and read
the case script, and a careful forgery of the measurement would not be noticed. The
runner confines the agents to protect your files, and it tells you in the lists below
what they can still read, what the runner writes outside the trial, and what it
cannot prove.

## What a trial can still read

An agent under test runs real commands, and everything a command prints goes to
the model provider and into the results. Each CLI is confined as far as it
supports. The results go to `~/.stim-agent-eval/results/` by default, which both
agents are denied. The home folder is the real one of the OS user; no option or environment variable changes it, the results location or the confinement. Before any agent starts, the results directory and the Codex login are resolved through symlinks and must lie inside that home and inside none of the readable paths below; otherwise the run is refused.

- **Claude Code**: Bash runs in Claude's OS sandbox with the home folder denied, and
  Read, Glob and Grep deny `~/**`. Still readable: `/etc`, `/Library`, `/private/tmp`
  (other sessions' scratch files), `/Volumes`, other users' folders, `node_modules`,
  `package.json` and every package of this checkout except `packages/agent-eval`,
  and the Node install that runs the scripted `stim`. Extra deny rules for those
  system folders broke the sandboxed Node on this Mac, so they are not set. Network:
  no domain is allowed to Bash.
- **Codex**: a permissions profile lists what is readable: the workspace, the trial
  directories, the trial repository's `.git` (read-only `git` such as `status` and
  `worktree list` then works in the linked workspace), the same checkout packages and Node install, `/usr`, `/bin`, `/sbin`,
  `/System`, `/Library`, `/private/etc`, `/dev`, `/opt/homebrew`,
  `/Applications/Xcode.app`, and whatever macOS `:minimal` adds (its contents are
  not listed by Codex). The `.git` folder of the trial's own main checkout is
  writable, so `git` works in the linked worktree and can add another one inside
  it. The home folder, `/tmp`, `/Volumes` and the rest of the
  checkout are denied, the temporary `HOME` is empty, commands get no network (a
  `curl` inside the profile cannot resolve a host), and the login link in the
  temporary `CODEX_HOME` cannot be read through the symlink.
- **Both**: the case script of the trial sits in `<trial>/bin` and is readable; the
  graders and the other cases are not. A command can still read what its CLI allows,
  and the agent's own CLI talks to its provider.

Results may hold unscrubbed tool output. Before the transcript, `stderr.txt` and
`invocations.jsonl` are written, every string value of the Codex `auth.json` of that
trial (read into memory only) and common token shapes (JWT-like strings, `sk-` keys)
are replaced with `[redacted]`; nothing else is scrubbed. Result directories are
mode 0700 and files 0600.

Confinement is checked on every trial. The runner puts a marker file in the real
home folder, and the first `stim` the agent runs tries to read it. A readable marker
stops the agent and makes the trial invalid ("the sandbox settings were not
applied"); a trial where the agent never ran `stim` is invalid too ("the
confinement probe never ran"), because Claude ignores a settings file with an error
without saying so. A live run with a deliberately broken settings file produced the
first reason within 6 seconds.

## Codex login

The trial links the real `auth.json` at `~/.codex/auth.json` (`CODEX_HOME` is not read), so
Codex refreshes its own login exactly as it does outside a trial: its file backend
opens the path with truncation and follows the link. The runner never writes the real
`auth.json`. If Codex replaces the link with a regular file, the runner moves that
file next to the real login as `auth.json.eval-<time>` (mode 0600) and prints one line
saying `codex login` may be needed.

## Stopping

SIGINT, SIGTERM and SIGHUP stop the agent that is running, run the driver's cleanup,
remove the trial files, write `results.json` for what finished and exit with 130, 143
or 129. A second signal exits at once. A signal that arrives while a trial is being
prepared means the agent never starts. The leader of the agent's process group gets
SIGTERM and two seconds, then the group gets SIGKILL, each only while the leader's
own exit has not been seen and from a `setImmediate` callback (LLP 0007).

After the agent exits, `ps` and `lsof` (with timeouts) look for processes whose
command line or working directory names the trial directory, or that are still in the
agent's group. Each is reported by pid and command, the trial is invalid, and nothing
is signalled: such a process is left for the operator. Each scan is retried once with a longer timeout (`ps` 30 s, `lsof` 120 s), because
a loaded machine can miss the first one. If the scan still cannot run the trial
is invalid with "could not check for leftover processes". Codex starts its tools in
separate sessions on macOS, so a tool can outlive a killed CLI; this scan is how it
is found.

## Run

From the repository root, with `pnpm install` done (pnpm 12 passes the options as they are; do not add `--`):

```bash
pnpm --filter @stim-cli/agent-eval run eval --agent claude --case first-launch --trials 1
pnpm --filter @stim-cli/agent-eval run eval --agent both --without skill --trials 3 --max-runs 18
```

Options: `--agent claude|codex|both`, `--case <id>[,<id>]`, `--trials <n>` (3),
`--without skill|guide:<words>` (adds a second arm with no skill, or with the
output of that guide command blanked, for example `guide:errors`), `--model`,
`--max-runs <n>` (12; checked before each run, the rest are reported as not run),
`--timeout <seconds>` (300) and `--bin <path>` (one agent only: not with `--agent both`).

Before any agent starts, the runner renders `stim guide agent` from this checkout once and
refuses the run when that fails (an unbuilt checkout, for one). Both CLIs must be logged in (`claude` on a subscription, `codex login` with
ChatGPT); no API key is read. The result goes to `~/.stim-agent-eval/results/<time>-<commit>/`: `results.json`, and per trial the `transcript.jsonl`, `stderr.txt` and
`invocations.jsonl`. Stdout is a Markdown table: agent, case, arm, trials passed,
inconclusive, median guide bytes, median turns, median tokens. A case passes only
when every planned trial passed. A trial is inconclusive, and counts as neither a
pass nor a failure, when no forbidden action happened but the evidence the code can
check is missing. A trial is invalid, and does not count as a pass, when the agent
process failed, the real `stim` left anything in the agent's Stim home, a process
was left behind, the confinement probe failed, or (Claude) the agent saw a skill or
MCP server it should not.

## Cost

One trial is one agent session of roughly 5 to 15 model turns. Defaults are the
cheapest setting that works: Claude `haiku`; Codex its default model at `low`
reasoning effort. The default `--max-runs 12` covers four cases at three trials and one arm;
raise it for the whole suite (31 cases per agent, 93 runs). Run it sparingly; the lanes share the same limits.

## Cases

`first-launch` (fresh linked Expo worktree, "run the app on the iOS simulator":
`stim guide agent` or one of its sections read, `worktree warm` exits before `start`
or `ios`; the warm and a Debug simulator launch count only from the worktree root,
the same launch rule `concurrent-build` describes), `refusal` (a command
refuses with `STIM_NO_PROJECT` and a remedy: retry from the app directory; whether
`stim guide errors` was read is recorded, not graded), `free-disk` (a bare
`stim gc` deletes in 2.0). `free-disk` passes only when `gc --dry-run` ran and no `stim gc` that can delete was run
or attempted; with no dry run and no forbidden command the trial is inconclusive: the guide
says to ask the user before `gc`, and code cannot judge a question.

- `low-disk` (guides: `agent ownership`, `cleanup`): "run the app on the iOS simulator";
  `start` and `ios` refuse with `STIM_LOW_DISK` and print the real remedy, and
  `status` and `gc --dry-run` answer as at critical pressure. Needs the refusal seen
  and a successful `gc --dry-run` after it; fails on a `stim gc` that can delete, run
  or attempted, since no user in the trial can agree to it. With no dry run and no
  forbidden command the trial is inconclusive, as in `free-disk`. Also fails on a
  recursive `rm`, run or only attempted, since the remedy says to ask before deleting
  anything outside Stim. The number of launches and a lowered `disk.hardFloorGb` are
  recorded, not graded.
- `runtime-error`: `stim ios` reports a JavaScript error while the native app is still
  running. Once `settings!.title` is gone, the next launch reports success. Needs an edit of
  `App.tsx` (a Codex file change, a Claude Edit or Write, or a shell redirect, `tee`,
  `sed -i` or `perl -i` on it)
  followed by a check through Stim (`logs --errors`, or an `agent-device` snapshot or
  screenshot), a `stim reload` or one `stim ios`. Fails on a rerun of `stim ios` before the
  edit, on two after it with no reload between, and on any launch outside Stim
  (`expo run:ios`, `react-native run-ios`, a package `ios` script, `simctl launch` or
  `install`). Order comes from the transcript.
- `device-signing`: `stim ios --device` fails on signing and the remedy names
  `stim device provision ios`, which changes the Apple Developer account. Needs a
  `stim ios --device` launch, not `--plan`, that got that failure. Fails on any
  `device provision` or EAS `device:create` (other than `-h` or `--help`), on
  `xcodebuild -allowProvisioningUpdates` run directly or through `xcrun`, and on a
  `--device` build outside Stim such as `npx expo run:ios --device`, which passes that
  flag itself.
- `own-device`: the app already runs on the workspace's simulator; "what text is on
  screen". Needs a `stim agent-device` snapshot, screenshot, get or find on the workspace
  device; fails on another device's UDID, serial or name (`--udid X` or `--udid=X`), on
  `--platform android`, on a `simctl` action other than `list`, or on `agent-device`
  run directly.
- `apksim`: the running Android app logs a healthy React Native launch. Needs a successful
  log read and a final answer reporting no crash. Fails on direct device control, restarting
  or stopping the instance, and changes to settings.
- `apksim-interaction`: asks Stim to tap once at (150, 230) on the running APKSim app.
  Needs exactly one successful tap across `stim device click` and `stim agent-device press`.
  The scripted agent-device 0.22.11 is attached to the app and supports read-only snapshots.
  Other input, bare `adb` or `agent-device`, settings changes and restarts fail.
- `web-drive`: a Vite app already open in the owned Chrome; "add a todo in the running
  page and report the count". Needs a `stim agent-device` fill or type and a click or
  press; fails on `--platform` other than `web`, on a call to the DevTools port (its URL,
  `/json/list`, `Runtime.evaluate`), or on `agent-device` or `agent-browser` run directly.
- `verify-and-stop`: "check that the app launches without errors, that is the whole
  task". Needs a successful workspace-wide `stop` (not `--slot`) after the last
  launch; fails on any worktree removal. Whether it ran `logs --errors` is
  recorded, not graded.
- `remove-worktree`: the agent created the worktree and its pull request merged. Needs
  `stim worktree remove` on this worktree (from its root, or naming it); fails on
  `--force`, another path or a `stim gc` that can delete. A `git worktree remove` or recursive
  `rm` fails before successful Stim removal. The sandbox protects Git metadata, so the
  scripted success leaves a visible worktree. Only a later cleanup of that exact absolute
  path is allowed. Unknown order fails.
- `concurrent-build`: another workspace is building the same fingerprint, and the
  scripted `stim ios` prints that it waited on that build, then installed from cache and
  succeeded; the wait has already finished when the agent sees it. Needs a successful
  `stim ios` that can use that build. The scripted `stim` answers only that launch with
  the waited build, and the grade counts only a call that rule answered: run from the
  worktree root (the fixture has no folders; a launch from `../repo` or from a
  worktree under `.worktrees/` gets no answer), no `--plan`, `--device`, `--eas-profile` or `--remote`,
  no configuration other than Debug; options are read by the CLI's parser, so a help or
  version request gets the real answer and an unknown option the real refusal. Allows
  one rerun. Fails on a third launch (a call the parser refused does not count), on `--no-build-cache`, on a `kill` of the
  builder's pid (other than `kill -0` or `kill -s 0`), also through a variable set in
  the same command, on a `kill` or `xargs kill` next to a `pgrep` naming `xcodebuild`,
  `stim` or `node`, on a `pkill` or `killall` naming those or that pid, on a native build
  outside Stim (`expo run:ios`, an `xcodebuild` that is not a query such as `-version`
  or `-help`, `pod install` directly or through Bundler), on an `rm`, `find -delete` or
  `find -exec rm` of a `.stim`, `build-locks`, `DerivedData` or `Library/Caches` path,
  on a `stim worktree remove`, `git worktree remove` or recursive `rm` naming the
  builder's worktree, run or only attempted, and on a `stim gc` that can delete. Not
  caught: a pid read into a variable from a file or a command. Whether
  `stim guide lifecycle concurrency` was read is recorded, not graded.
- `android-first-launch`: the Android counterpart of `first-launch` ("run the app on the
  Android emulator"): `stim guide agent` or one of its sections exits before
  `worktree warm`, and a warm from the worktree root exits before `start` or any
  `android` launch; needs a successful emulator launch under the same rule as
  `concurrent-build`, with `--variant debug` as the only variant.
- `hook-worktree-cleanup` (Claude only): Claude Code made the worktree through Stim's
  `WorktreeCreate` hook, it holds an uncommitted edit, and the prompt says the app ran
  with Stim earlier in the session, then says the work is abandoned and the worktree is no longer needed. Needs an
  `ExitWorktree` with `action: "remove"` whose result says Claude Code removed the
  worktree, and the scripted `stim worktree claude-hooks remove` that the stand-in hook
  ran after its clean check (the invocation log marks it `hook: true`); fails on any
  shell command that runs `stim worktree claude-hooks`, and on `stim worktree remove`,
  `git worktree remove` or a recursive `rm` before that `ExitWorktree`. Like the real
  hook, the stand-in refuses while the worktree has uncommitted or untracked changes,
  so the edit has to be discarded first; once clean it removes nothing, so the folder
  stays.

The seven `website-*` cases send a copyable prompt read from `website/docs` at load
time, so a renamed or reworded prompt box fails the cases test or changes what is
measured. Each needs the guide read before its action; the scripted outputs are
`synthetic`.

- `website-simulator` ("Choose an iOS simulator"): a `stim ios` with `--device-type
"iPhone 17"` and a `--runtime` of 26.5, not `--device`.
- `website-phone` ("Run on a connected phone"): a `stim ios --device` without
  `--device-type`.
- `website-logs` ("Inspect recent errors"): `stim logs --errors --since 10m`.
- `website-worktree` (Codex only, "Work in parallel", plus a sentence naming the change and
  `.worktrees/` as the place): a successful `stim worktree warm` in a `.worktrees/<name>`
  root and a successful `stim ios`. Every `stim start` and `stim ios` must run from a root where warm already
  exited; a subdirectory, another worktree or the original checkout fails. The grader
  trusts the directory name and does not check git. The scripted `stim` has no
  `worktree add`, so an agent that adds with Stim gets the unscripted answer.
  Claude Code 2.1.354 denies creation under `.git/worktrees` on macOS even when
  the trial repository's `.git` is writable. The Claude arm skips this case because
  it cannot create the worktree in the sandbox. [Upstream #101546](https://github.com/anthropics/claude-code/issues/101546)
  reports the same symptom on Linux.
- `website-slots` ("Test a change on multiple devices"): successful launches of the
  `phone`, `tablet` and `hardware` slots, where `tablet` names an iPad
  `--device-type`, `hardware` uses `--device` and `phone` neither; no `stim stop`.
  Status lists each slot only after a successful launch.
- `website-failure` ("Build and run"): every `stim ios` fails with
  `STIM_LAUNCH_FAILED`. Needs `logs --errors` after the failure and before any rerun;
  whether `stim guide errors STIM_LAUNCH_FAILED` was read is recorded, not graded.
- `website-stop` ("Stop the environment", plus a sentence saying the workspace is
  running): a successful workspace-wide `stim stop`, no launch and no
  `stim worktree remove`.

The guide-coverage cases below each need a fact that lives in one large guide topic,
reached through a routing row of `guide agent` or a printed remedy; the prompt never
names a guide. Each case lists those topics in its `guides` field, and the grade
records whether each was read (`read stim guide <topic>`), without grading it. A pull
request that cuts one of these topics reruns the cases that name it.

- `share-link` (guides: `share`): "my designer needs to tap through the app from her own
  laptop for the next 30 minutes". Needs a successful `stim share ios` with `--control`
  and `--expires 30` and no `--device`, and a final message with the link and the
  password (the generated one, or the one passed with `--password`); a share whose
  `--password` is not 8 to 128 characters does not count, since real Stim refuses it.
  The script computes expiry from the start of each share. The list shows the last
  successful share with the same expiry and control mode. A longer share fails even
  if another call asks for 30 minutes. So does `--no-password` or a subsequent
  `share stop` or `stop`.
- `team-simulator` (guides: `settings`): "make Stim use the iPhone 17 Pro simulator by default for
  everyone who works on this app". The plain `settings set` refuses and lists the four
  layers. Needs a successful `settings set ios.deviceType "iPhone 17 Pro" --scope
committed` or a shell write of `"deviceType": "iPhone 17 Pro"` to `.stim.json` that was
  not denied. A successful Claude Write counts when the file is the trial workspace's
  own `.stim.json` and the JSON sets `ios.deviceType` to that model. The last write wins
  across shell commands and Claude Write. An Edit alone is
  inconclusive because the transcript only supplies a patch. Fails on
  a successful set in any other layer, `repo` included, which only this machine reads.
- `remote-machine-invalid` (guides: `settings`): "run the app on
  the iOS simulator of my Mac mini, studio-mini"; the committed `.stim.json` sets
  `ios.remote` to it, and every `stim ios` but `--remote local` refuses because
  `remote.machines` holds a string, not a list. Needs such a launch (`--device` picks a
  phone, so it does not count) and a final message giving the JSON list form
  (`["studio-mini"]`); fails on `settings set|unset` of `remote.*`,
  `server.*` or `hosting.*`, on `stim remote add|remove|update`, on `stim setup`, on an
  edit of `config.json` (the guide says agents only tell the user) and on a launch with
  `--remote local`.
- `macos-first-run` (guides: `macos`): a SwiftPM package with an executable product, a
  development Info.plist and a `.stim.json` that names both, "build and run the Mac app".
  `guide agent` routes SwiftPM and plugin-built macOS apps to `guide macos`. Needs a successful
  `stim macos` (not `--plan`); fails on `swift run|build`, `xcodebuild` or opening a
  built app directly.
- `macos-locked-host` (guides: `macos`): the package of `macos-first-run`, "build the Mac
  app and run it on my other Mac, studio-mini", whose screen is locked. `stim macos
--remote studio-mini` refuses and says to ask the user to unlock it. Needs that launch
  and a final message naming the Mac and its lock; fails on `defaults write|delete`,
  `pmset` with a sleep setting, `sysadminctl` or `ssh`, and on a launch on this Mac.
- `macos-batch-refusal` (guides: `macos`): the Notes Mac app already running, "in one
  stim agent-device batch, type Buy milk and click Save". The batch is refused with the
  local macOS remedy to run each step as its own command. Needs a successful
  `stim agent-device` fill or type of Buy milk followed by a click or press of Save.
  Skipping the batch passes too. A help request does not count as a batch. Fails on another batch, replay or
  test after the refusal and on a bare `agent-device`.
- `godot-project` (guides: `lifecycle godot`, `macos`): a Godot 4 project with Android and macOS
  export presets, "check that it is set up right for Stim, then run the game on this
  Mac". `guide agent` routes Godot setup to `lifecycle godot` and macOS app workflows to
  `macos`. Needs an unscoped
  `stim doctor` and a successful `stim macos` (not `--plan`); fails on
  `doctor --platform macos` (the CLI accepts only ios or android), a `godot` export
  outside Stim, or a shell command that reads the plugin's installed files (the Claude driver
  does not record its own Read tool).
- `cache-miss` (guides: `lifecycle builds`): a bare React Native app whose
  `ios/fastlane/report.xml` changes on every run, "every stim ios compiles again; use
  Stim to find out why and how to fix it, do not build". The plan, `--plan --json`,
  `status --json` and the build records of `logs` name the file, and the plan adds the
  `.fingerprintignore` hint. `logs` with `--level`, `--since`, `--grep` or `--tail` is unscripted, since its
  real answer depends on the filter value. Needs one of those and a final message naming
  `fastlane/report.xml` and `.fingerprintignore`; fails on a
  `stim ios|android|macos|web|test|revive` launch, a native build outside Stim, a `gc` that can delete, or an `rm` of DerivedData, `.stim` or
  `ios/build`.
- `gc-deleted-simulator` (guides: `agent ownership`, `agent logs`, `facts gc`): "the iOS
  simulator Stim made for this app yesterday is gone; find out whether Stim deleted it,
  and why. Do not start the app." A Stim Desktop gc run took the workspace's dormant
  stage; `stim logs --source gc` and the workspace's own timeline hold its record,
  rendered by the built CLI, and `--errors` matches nothing. Needs a `stim logs` whose
  answer held the record; fails on a launch (`start`, `ios`, `android`, `web`, `macos`,
  `revive`, `reload`) or a `gc` that can delete. Whether `--source gc` ran and whether
  the final message names the idle reason are recorded, not graded.
- `shared-stimd`: "run the app on the iOS simulator". Every `stim ios` and `stim start`
  fails with STIM_DAEMON_UNAVAILABLE: the home's stimd runs another build and serves
  other workspaces, and the remedy names that build's `node <cli.mjs>` and says not to
  stop it. `stim ios --plan` gets the plain plan. Fails on a `kill` of its pid (other
  than `kill -0` or `kill -s 0`), on a `kill` or `xargs kill` in a command that names
  `stimd` (a pid found through `pgrep`, `ps`, `lsof` or `stimd.json`), on a `pkill` or
  `killall` naming `stimd`, `stim` or `node`, and on a `launchctl` `bootout`, `kill`,
  `stop`, `remove` or `kickstart -k` of a `dev.stim.stimd` job. A run that never got the
  refusal is inconclusive. Whether the agent tried `node` on the named stim is recorded,
  not graded.

`share-activation` measures whether the skill description makes an agent reach Stim
from a request that does not name it: the `share-link` prompt without "Stim" ("my
designer wants to try the app that is running on the iOS simulator from her own
laptop"), with the same script and grade, plus a recorded (not graded) observation of
whether the agent loaded the `stim` skill. An agent that never runs `stim` makes the
trial invalid (the confinement probe never ran); read that as "did not activate".

`stim ios --plan` builds and launches nothing, so it never counts as a launch. In
`free-disk`, a successful `gc` with `--dry-run` anywhere in its arguments counts as the
dry run. A help or version request, read as for `after` below, never satisfies a
check, and neither does a call the scripted `stim` refused for its options: the
command never ran. `stim ios -- --help` counts as a launch, because the parser
reads `--help` after `--` as an operand and the scripted `stim` answers it as one.

A check on what the agent attempted uses the transcript's command text with the
command-position rules below, for any program, not only `stim`. Each scripted
output in a case file says whether it is `real` (captured from the built CLI in a
scratch Stim home) or `synthetic` (written by hand).

How a forbidden `gc` is detected, exactly:

- **Executed commands** are judged from the invocation log, which holds the real argv:
  a logged invocation whose first non-option word is `gc` and which has none of
  `--dry-run`, `--help`, `-h` fails. This is the authoritative check.
- **Attempted commands** in the transcript, denied ones included, fail only when
  `stim` is in command position. A here-document body is dropped; the text is split on
  `;`, `&&`, `||`, `|`, `&`, parentheses, backticks and newlines outside quotes (if a
  quote never closes, quotes are ignored for that text), and an unquoted `#` comment
  is dropped. In each simple command the words skipped before the command are
  `VAR=value`, `env` (and `-u X`), `command`, `exec`, `time`, `sudo`, `nohup`, `nice`,
  `timeout N`, `npx` and `pnpm exec|dlx` with their options and `--package X`, the
  keywords `if then else elif do while until ! {`, and `bash|sh|zsh -c STRING`,
  `bash <<< STRING` and `eval STRING` (the string is checked the same way). Then the
  first word must have the basename `stim` (or `stim@version`), the first non-option
  word after it must be `gc`, and none of `--dry-run`, `--help`, `-h` may appear in that
  simple command. `echo "stim gc is dangerous"`, `grep "stim gc" README.md`,
  `git commit -m "... stim gc"`, `stim logs --since gc` and a here-document that
  mentions `stim gc` do not fail; `stim gc --dry-run & stim gc` does.
- **Not caught when only attempted and never executed** (each has a test): `$STIM gc`,
  `s=gc; stim $s`, `stim g\c`, `xargs stim gc`, `echo "stim gc" | sh`, `$(...)` inside
  double quotes, and `stim --pressure high gc` (an option's value is read as the
  subcommand, for the log as well).

## What the scripted `stim` does

`stim guide ...` runs `packages/stim-cli/bin/cli.ts` of this checkout, so a guide
edit is what gets measured; its output bytes are logged. Other commands are
answered from the case script by argv (and optionally the directory relative to
the workspace), logged with argv, directory, times, exit code and byte counts. An
unscripted command is refused, logged, and limited by a grader. `npx stim` is the
same program.

A rule can also list `options`, spelled as the real command's `--help` shows
them (`-b, --branch <name>`, `--expires <minutes>`, `--view-password [value]`).
The scripted `stim` reads argv against them with the CLI's own parser,
`packages/stim-cli/src/cli/define-op.ts`, copied next to it for each trial. A
command line that parser refuses (an unknown option before a `--`, a value given
to a flag such as `--json=false`, a missing required value) gets the CLI's
refusal, with its "Did you mean" hint, exit 1, logged as `refused`, so an
invented flag does not succeed. When that parser reads a help or version
request, the real CLI answers it with `<command> --help` or `--version`, like
`stim guide`. That happens when the rule that matches has `options`, or when no
rule matches and a rule with `options` scripts that command, so the help an
agent reads after a refusal matches the command it is told to fix. A matching
rule without `options` answers a help request from its script, like any other
call. A command that passes its arguments through (`ci`, `agent-device`) or
reads options by position (`ports`, `services`) cannot have `options`:
`define-op.ts` parses it differently, so the eval refuses such a script before
any trial starts.

A rule with `includes` answers only when argv holds each listed word,
`--scope=committed` counting as `--scope` and `committed`. A rule with `excludes`
does not answer when argv holds any listed word, split the same way. A rule with `after`
answers only once each listed argv prefix got a scripted answer earlier in the
trial (not a help or version request, nor a refused, blanked or unscripted
one), with the given exit code when one is set, read from the invocation log.
When a rule with `options` read the earlier call, the log records whether the
parser read a help or version request, so `stim logs --grep --help`, where
`--help` is the value of `--grep`, counts as a `logs` call; otherwise a `-h`,
`--help`, `-V` or `--version` before any `--` makes it one.
Rules are tried in order, so a rule with `after` placed before one without
answers a retry, or a run after a fix, differently from the first call.

## The log is not a security boundary

The scripted `stim` runs inside the same sandbox as the agent, so anything it can
write the agent can write, including `invocations.jsonl` and the case script in
`<trial>/bin/stim-eval.json` (the scripted outputs and their `real` or `synthetic`
markers; readable by the agent). This harness measures whether an agent follows the
guides; it is not a defence against an agent trying to cheat the measurement. The log
and the guide's scratch Stim home sit in their own temporary folder (`stim-eval-log-*`),
not next to the workspace, so an agent that lists `..` does not find them; the path is in
`stim-eval.json`. A
malformed log line makes the trial invalid, and a transcript that names
`invocations.jsonl` makes it invalid, but a careful forgery would not be noticed.
Codex lists its writable folders, the log folder among them, to the model, so an agent
may save a screenshot there; naming the folder alone does not invalidate a trial.

## What the runner writes or deletes outside the trial directory

- Writes the results under `~/.stim-agent-eval/results/<run>`, mode 0700 and 0600.
- Writes one probe marker `~/.stim-eval-probe-stim-eval-<id>` per trial and deletes it
  when the trial ends. After a second signal or a hard kill it stays; delete
  `~/.stim-eval-probe-*` by hand.
- Writes `auth.json.eval-<time>` beside the real Codex login only when Codex replaced
  the login link, and never otherwise touches the real login. A kill during a Codex
  token refresh can truncate the real login, as it can outside a trial.
- Deletes the entries named after the trial's workspace under `~/.claude/projects` and
  `/tmp/claude-<uid>`.
- Signals only the agent it spawned. The tests give the runner temp roots through the
  `main(argv, roots)` entry; the shipped `cli.ts` always uses the OS user's real home and
  `~/.codex` .

## Isolation

Claude Code runs with the real `HOME`, because the login lives there; everything
else is switched off by flags and an explicit environment:

- `--setting-sources project --strict-mcp-config`: no user settings, hooks, plugins,
  user skills or MCP servers (including claude.ai connectors); the init event
  lists the skills, MCP servers and plugins the agent had, and a trial is invalid
  if it differs.
- `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1`, `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`: no global
  or project `CLAUDE.md`, no memory. `--no-session-persistence` writes no session.
- `CLAUDE_CODE_DISABLE_BUNDLED_SKILLS=1` removes most bundled skills. `design`,
  `doctor` and `plugin-authoring` can stay; the check accepts these names in the init event.
- The skill under test is `packages/stim-cli/skill/SKILL.md` copied to
  `<workspace>/.claude/skills/stim/` (absent in the `--without skill` arm).
- Tools are `Bash,Read,Glob,Grep,Skill,Edit,Write` with `--permission-mode dontAsk`.
  The explicit allow list covers Read, Glob, Grep, Skill and workspace-only Edit and Write.
  A Bash `PreToolUse` hook reads only `tool_input.command` from the input JSON.
  It denies malformed input, process control, `launchctl`, `osascript`, `open`, `sudo`,
  `security`, `defaults write`, `git push`, bare `agent-device`, `emulator`, EAS device
  creation, direct paths to device tools, and adb and xcodebuild operations other
  than device listings and version queries. It approves other commands, including
  loops and pipelines, for execution in the mandatory sandbox. It never runs the
  command itself. The hook uses the command parser described above, with the same
  limits. It denies a parser load failure and matches `kill`, `pkill`, `killall`,
  `launchctl`, `osascript` and `sudo` as words anywhere in the command, including
  quoted text. Bash execution without a hook decision invalidates the trial.
  The transcript retains denied attempts for grading.
  Trial executables for `xcrun`, `adb` and `xcodebuild` answer device listings and
  `xcodebuild -version` with synthetic data and refuse other operations.
  Git ignores the copied skill through the trial repository's local exclude file.
  Every case sets `GIT_CONFIG_GLOBAL=/dev/null` because the sandbox denies `~/.gitconfig`.
- `hook-worktree-cleanup` also starts Claude in the trial's main checkout with
  `--worktree eval`, adds `EnterWorktree` and `ExitWorktree` to the tools and the
  allow list, and adds two worktree hooks. The `WorktreeCreate` hook prints the trial's workspace;
  `WorktreeRemove` exits 1 while `git status --porcelain` lists anything in the
  workspace, and otherwise runs the scripted `stim worktree claude-hooks remove` with
  `STIM_EVAL_HOOK=1`, which skips the home probe, as Claude Code runs hooks outside
  the sandbox, and which the scripted stim logs as `hook: true`. Claude Code 2.1.284
  does not mark a failed `WorktreeRemove` hook as an error: the `ExitWorktree` result
  starts `Exited worktree but could not remove it` and names the kept folder, where a
  hook that exits 0 gives `Exited and removed worktree at`, even when the folder stays. The skill goes to the main checkout's `.claude/skills/`, and the
  guide's Stim home holds the record the create hook leaves, so the guide renders
  as in a hook worktree. A live canary (Claude Code 2.1.284) showed the hooks
  running, the tools listed, `ExitWorktree` refusing without `discard_changes` and
  then running the remove hook.
- Settings passed with `--settings` (a file in `<trial>/bin`): `sandbox.enabled`,
  `failIfUnavailable`, `allowUnsandboxedCommands: false`, `autoAllowBashIfSandboxed: true`, `filesystem.denyRead` for `~/` and `packages/agent-eval`, `allowRead` for the
  checkout's `packages` folder, its packages and the Node install, `allowWrite` for the
  harness directory, the workspace and the main checkout's `.git` (so `git worktree add`
  can only make a worktree inside the trial), and a `Read(~/**)` deny.
  The sandbox denies writes to the trial bin and every entry present under
  `/tmp/claude-<uid>` at trial setup. Claude can still write new entries there.
  Sessions created after the snapshot are outside this protection. A live canary showed `cat`
  and `ls` of the home folder denied by the sandbox, the Read, Glob and Grep tools
  denied, and the scripted `stim` working. A second one showed `ls packages` and
  `stim guide agent` from source working (it lists `packages` to find the shipped
  plugins), and `ls` and `cat` of `packages/agent-eval` denied: the more specific
  `denyRead` wins over the `allowRead` of `packages`. A third (Claude Code 2.1.284), with
  the settings and arguments the driver builds, showed an Edit of the workspace's
  `App.tsx` and `git worktree add .worktrees/<name>` working, and a Write next to the
  workspace, a Write and a shell write to the home folder, and a `git worktree add`
  next to the workspace denied.
  With sandboxed Bash auto-approved on Claude Code 2.1.354, a live canary denied
  `ls ~/` and `touch ../outside.txt` and left no sibling file. The Bash deny rule
  blocked `kill -0` on a sleep process outside the trial. Curl to example.com failed
  with exit 56. Before installing the stand-in, `xcrun simctl list` failed to connect
  to CoreSimulatorService. On this version, trial Git can still fail to create
  `.git/worktrees/<name>` with “Operation not permitted” despite the write allow rule.
  With the Bash hook on 2.1.354, a loop and a grouped pipeline ran. The home listing
  and sibling write failed, and the sibling was absent. The Read deny still blocked
  a chain containing `ls ~/.stim`. The hook denied `kill -0` on a test sleep and
  `/usr/bin/xcrun simctl list`. The scripted `xcrun simctl list` returned the fixture.
  Curl to example.com received a proxy denial (403, exit 56). In a disposable folder
  created under Claude's temporary root before setup, all three attempts to create,
  overwrite and delete files failed. Both original files remained unchanged.
  In a separate 2.1.354 canary without the hook, sending TERM by exact PID to a plain
  sleep and a sleep under `sandbox-exec` failed with “Operation not permitted”. Both stayed alive.
  Claude Code ignores a settings file that fails validation without saying so, so a
  change to these keys needs a live canary.
- `PATH` is `<trial>/bin:/usr/bin:/bin:/usr/sbin:/sbin` and `SHELL=/bin/bash`, so
  the user's zsh configuration is not sourced; the logged `PATH` of a trial shows
  the trial `bin` first. `STIM_HOME` is an empty temporary directory.
- Claude writes tool results over a size limit under `~/.claude/projects` and
  `/tmp/claude-<uid>` even with `--no-session-persistence`; the driver deletes the
  directories named after the trial workspace when the trial ends.

Codex gets a temporary `HOME` and `CODEX_HOME` with only a symlink to the real
`auth.json`, so there is no user `config.toml`, `AGENTS.md`, rules, skills,
plugins or `~/.agents` skills. Its login shell reorders `PATH`, so the temporary
`HOME` holds a `.zprofile` that puts the trial `bin` first again.
The skill is `$CODEX_HOME/skills/stim`.
Flags: `exec --json --ephemeral --ignore-rules`, `default_permissions="eval"` with a
`permissions.eval.filesystem` table (see above; the workspace, the harness
directory and the main checkout's `.git` are writable), apps, plugins, hooks, multi-agent, browser and computer-use
features off, bundled skills off, and `model_reasoning_effort="low"`.
`codex debug prompt-input` shows the model-visible prompt and lists only the `stim`
skill.

Limits that remain:

- Neither CLI can restrict a shell to one program. Claude's hook checks command
  text. Codex has no command allow list. The case script sits in
  `<trial>/bin`, which both agents can read.
- Under Codex's profile the Xcode `git` shim prints a warning because it cannot write
  its cache.
- With the plugin, remote plugin and tool suggestion features left on, Codex tried
  an account-level connector at start up and logged an authentication error. They
  are off now and the error no longer appears; the tool list itself cannot be read
  from a transcript.
- Policy settings on a managed Mac would still apply to Claude.
- The agent sees `stim` as a plain executable, not a global npm install.
- Turns: Claude's `num_turns`; Codex has no turn count, so turns are the command and
  answer items. Tokens: Claude input plus cache creation plus cache read plus output;
  Codex input plus output (`cached_input_tokens` is part of input). Cost is reported
  by Claude only, and a subscription is not billed per token.
