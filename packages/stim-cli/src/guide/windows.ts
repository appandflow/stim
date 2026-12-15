export default {
  summary: 'Windows desktop apps (.NET / Cargo / custom): owned staged builds, Job Object supervisor, and stim stop',
  body: () => `WINDOWS: OWNED DESKTOP APP WORKFLOW

If Stim is not installed globally, replace stim with npx stim.

stim windows builds, stages, and launches a native Windows desktop app inside
an owned workspace runtime directory with Job Object process containment and
structured logs:

  stim windows                         # Debug build, stage, and launch
  stim windows --configuration Release # Release build, stage, and launch
  stim windows --plan --json           # Inspect resolved build & executable without running
  stim stop                            # Stop the workspace's owned Windows app and descendants
  stim logs --source build             # Read build output

REMOTE BUILDS AND HOSTED APPS

  stim windows --remote win --remote-build win
  stim windows --remote auto --remote-build auto
  stim status --json
  stim logs
  stim stop

Run stim remote add win and follow the setup instructions. The Windows build
worker needs build approval and the project's toolchain on PATH. The Windows
app host needs device-host approval. It runs the executable as the host user
without a sandbox. These approvals are independent and the workers can differ.

On Windows, use --remote-build win to build there and run here. On macOS and
Linux, a remote build also needs a Windows host. With --remote-build alone,
Stim selects a host automatically unless windows.remote sets one. Use --remote
to override windows.remote. Stop the session before changing hosts.

VIEWING AND CONTROL

From the app directory, run stim device screenshot --platform windows.
Use the JPEG's pixel coordinates with stim device click 120 80 --platform
windows. See stim guide lifecycle tools for type, key and scroll.

Open the running app's card in Stim Desktop. Control lets you click, drag,
scroll, type and choose a window of the launched process. A paired Desktop
needs control access. Stim Mobile shows a read-only live preview.
Restore minimized windows on the Windows host. The scheduled task installed
by stim setup runs without an interactive desktop. For capture, sign in as
the worker user. In Task Scheduler, set the Stim task to "Run only when user
is logged on", then restart it and relaunch the app in that session. A task
running as SYSTEM in Session 0 cannot use the signed-in user's desktop.
Apps that need an active display or raw input may not render or respond
in a headless or disconnected Remote Desktop session.

PROJECT DETECTION AND CONFIGURATION

stim windows auto-detects:
  1. .NET desktop apps (.csproj with OutputType WinExe or Exe) -> dotnet build -c <Debug|Release>
  2. Cargo binary crates (Cargo.toml with src/main.rs or [[bin]]) -> cargo build [--release]

Or configure any Windows build explicitly in .stim.json:

  {
    "windows": {
      "product": "Anvilpass",
      "buildCommand": "dotnet build apps/windows/Anvilpass.App/Anvilpass.App.csproj -c Debug",
      "executable": "apps/windows/Anvilpass.App/bin/Debug/net9.0-windows10.0.26100.0/Anvilpass.App.exe",
      "arguments": []
    }
  }

STAGING AND PROCESS CONTAINMENT

Stim copies the built executable and sibling runtime files (.dll, .json, .pri,
Assets/, runtimes/) into the workspace's STIM_HOME runtime directory so running
the app does not lock the project's build output directory on Windows.

A per-workspace supervisor (windows-run) launches the staged executable inside
a Windows Job Object (JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE), streams stdout and
stderr to windows.ndjson, records exit codes, and holds the workspace's
exclusive Windows runtime claim until every process in the job has drained.
`,
};
