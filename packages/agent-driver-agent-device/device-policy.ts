export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const CLIENT_SIDE = 'it runs in the agent-device client on your Mac, not on the hosted device.';
const STIM_INSTALLS = 'Stim installs the hosted app; an install reads app files on the hosting Mac.';

export const REFUSED_DEVICE_COMMANDS: Readonly<Record<string, string>> = {
  logs: 'its log files live on the hosting Mac; read the hosted app logs with stim logs.',
  trace: 'trace capture writes files on the hosting Mac.',
  audio: 'it samples the hosting Mac audio, not only the hosted device.',
  doctor: 'it inspects the hosting Mac tools and projects.',
  prepare: 'it builds and installs helpers on the hosting Mac; Stim prepares the hosted device.',
  boot: 'Stim boots the hosted device; boot can start other devices on the hosting Mac.',
  shutdown: 'Stim shuts the hosted device down; use stim stop.',
  install: STIM_INSTALLS,
  install_source: STIM_INSTALLS,
  release_materialized_paths: STIM_INSTALLS,
  runtime: "it sets the Metro address the hosted app loads; Stim's Metro bridge already does.",
  session_save_script: 'it writes a script file on the hosting Mac.',
  human_control: 'a takeover hold on the hosted device would pause the control Stim gives this connection.',
  lease_allocate: 'Stim holds the lease for this connection.',
  lease_heartbeat: 'Stim holds the lease for this connection.',
  lease_release: 'Stim holds the lease for this connection.',
  reinstall: STIM_INSTALLS,
  'install-from-source': STIM_INSTALLS,
  uninstall:
    'Stim records the hosted app as installed and serves its logs and agent access from that record, which an uninstall would leave wrong.',
  replay: 'it reads a script file on the hosting Mac.',
  test: 'it reads script files on the hosting Mac.',
  clipboard:
    'a simulator can sync its pasteboard with the hosting Mac and an emulator shares the host clipboard by default, so it could read or write the hosting Mac clipboard.',
  hover: 'it drives web pages only.',
  viewport: 'it resizes web pages only.',
  'tv-remote': 'it drives TV devices only.',
  auth: CLIENT_SIDE,
  cdp: CLIENT_SIDE,
  connect: CLIENT_SIDE,
  connection: CLIENT_SIDE,
  daemon: CLIENT_SIDE,
  debug: CLIENT_SIDE,
  device: CLIENT_SIDE,
  devices: CLIENT_SIDE,
  disconnect: CLIENT_SIDE,
  mcp: CLIENT_SIDE,
  metro: CLIENT_SIDE,
  plugins: CLIENT_SIDE,
  proxy: CLIENT_SIDE,
  'react-devtools': CLIENT_SIDE,
  session: CLIENT_SIDE,
  takeover: CLIENT_SIDE,
  web: CLIENT_SIDE,
};
