import agent from './agent.ts';
import api from './api.ts';
import facts from './facts.ts';
import metro from './metro.ts';
import ports from './ports.ts';
import services from './services.ts';
import logs from './logs.ts';
import errors from './errors.ts';
import lifecycle from './lifecycle.ts';
import cleanup from './cleanup.ts';
import settings from './settings.ts';
import web from './web.ts';
import share from './share.ts';
import macos from './macos.ts';
import windows from './windows.ts';
import linux from './linux.ts';
import tutorial from './tutorial.ts';

import type { GuideTopic } from './types.ts';

const TOPICS: Record<string, GuideTopic> = {
  agent,
  api,
  facts,
  metro,
  ports,
  services,
  logs,
  errors,
  lifecycle,
  cleanup,
  settings,
  web,
  share,
  macos,
  windows,
  linux,
  tutorial,
};

export default TOPICS;
