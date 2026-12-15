export default {
  summary:
    'Linux desktop apps (Cargo / Meson / CMake / custom): owned staged builds, process-group supervisor, and stim stop',
  body: () => `LINUX: OWNED DESKTOP APP WORKFLOW

If Stim is not installed globally, replace stim with npx stim.

stim linux builds, stages, and launches a native Linux desktop app inside an
owned workspace runtime directory with POSIX process-group containment and
structured logs:

  stim linux                         # Debug build, stage, and launch
  stim linux --configuration Release # Release build, stage, and launch
  stim linux --plan --json           # Inspect resolved build & executable without running
  stim stop                          # Stop the workspace's owned Linux app and descendants
  stim logs --source build           # Read build output

REMOTE BUILDS AND HOSTED APPS

  stim linux --remote ubuntu --remote-build ubuntu
  stim linux --remote auto --remote-build auto
  stim status --json
  stim logs --source client
  stim stop

Run stim remote add ubuntu. A person on the Linux worker approves build to
compile, device-host to run the app, or both. Each allows code to run as the
worker user without a sandbox. Only approve clients you trust. The builder and
host can differ. Install the project's tools on the builder and compatible
runtime libraries on the host. On Linux, Stim appends existing ~/.local/bin
and ~/.cargo/bin directories to the worker PATH. Earlier entries win.

Set linux.remoteBuild to override remote.build for this project. STIM_REMOTE_BUILD
overrides both, and --remote-build wins. Set linux.remote to choose a host or
override it with --remote. Both accept local, auto, remote, remote-only or a
machine name. On Linux you can build remotely and run here. On other systems
a remote build flag or linux.remoteBuild also selects automatic hosting unless
you choose a host. Automatic reruns stay on the recorded host. Run stim stop
before changing hosts.

LIVE APP WINDOWS

Open the running app in Stim Desktop. Choose Control to click, scroll, type
or select another window of the same process. A paired Desktop needs control
access. Stim Mobile shows a read-only preview. There is no recording or replay.

Run the app and Stim server on the same X11 DISPLAY with Composite and XRes
1.2. On Wayland run the app through XWayland. On a headless host start a
private Xvfb display as the worker user. For example, with Xvfb running on
:99, run systemctl --user edit dev.stim.server.service and add:

  [Service]
  Environment=DISPLAY=:99

If Xvfb uses a separate authority file, add Environment=XAUTHORITY=/absolute/path
with its actual path. Run systemctl --user restart dev.stim.server.service
when the worker is idle, then relaunch the app. Stim does not start Xvfb.
On Ubuntu install the helper build dependencies on the host:

  sudo apt install build-essential libx11-dev libxcomposite-dev libxres-dev libjpeg-dev libjson-c-dev

Keep the window visible. Launch the GUI executable directly. Windows created
by child processes are excluded. Apps that ignore synthetic X11 events may
show frames without responding to input.

PROJECT DETECTION AND CONFIGURATION

stim linux auto-detects (optionally narrowed with linux.product):
  1. Cargo binary crates (Cargo.toml with src/main.rs or [[bin]]) -> cargo build [--release]
  2. Meson projects (meson.build with executable(...)) -> meson setup [--reconfigure] + meson compile
  3. CMake projects (CMakeLists.txt with add_executable(...)) -> cmake -S/-B + cmake --build

Or configure any custom Linux layout explicitly in .stim.json by setting both
linux.buildCommand and linux.executable together (linux.executable alone is refused):

  {
    "linux": {
      "product": "Anvilpass",
      "buildCommand": "cargo build --manifest-path apps/linux/Cargo.toml",
      "executable": "apps/linux/target/debug/anvilpass-linux",
      "arguments": []
    }
  }

STAGING AND PROCESS CONTAINMENT

Stim copies the built executable and sibling shared libraries or runtime files
(.so, .so.*, .gresource, .pak, .dat, .json, assets/, resources/, share/,
locales/) into the workspace's STIM_HOME runtime directory so running the app
stays isolated from subsequent rebuilds in the project tree.

A per-workspace supervisor (linux-run) spawns the staged executable in its own
POSIX process group (detached: true), streams stdout and stderr to
linux.ndjson, records exit codes, and keeps the workspace's exclusive Linux
runtime claim pending until the entire process group has drained.
`,
};
