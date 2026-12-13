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
