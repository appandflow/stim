export default {
  summary: 'stim web: an owned headless Chrome per workspace, its logs, launched, and teardown',
  body: () => `WEB: AN OWNED CHROME PER WORKSPACE

If Stim is not installed globally, replace stim with npx stim.

stim web opens this workspace's page in a Chrome that Stim owns, captures the
page's console, uncaught errors and failed requests in stim logs, and reports
whether the page loaded. It uses the installed Google Chrome (or Chromium)
with a profile Stim creates under STIM_HOME. Stim never installs a browser;
stim doctor reports a missing Chrome.

stim web never starts a web server, for any framework. It opens, reuses or
reloads the owned Chrome at the page URL. Every web project follows the same
steps: warm a new worktree, start your dev server, then run stim web.

  stim worktree warm       # once in a new worktree
  stim web                 # headless, the default
  stim web --headed        # show the Chrome window
  stim web --json          # one payload on stdout; progress on stderr
  stim reload web          # Page.reload on the owned page
  stim stop                # closes Chrome with the rest; the profile stays

WHICH PAGE AND WHICH DEV SERVER

Expo web runs on the workspace's Metro. With web.url unset, an Expo app
opens http://localhost:<metroPort>/. Its dev server is stim start:

  stim worktree warm   # once in a new worktree
  npx expo install react-dom react-native-web @expo/metro-runtime   # once
  stim start
  stim web

Any other web server (Vite, Next, webpack) starts with its own command.
Reserve its port with stim ports get, start it with strict-port behavior, and
point web.url at it. {port:<label>} in web.url becomes that named port,
{port:metro} the Metro port:

  stim worktree warm   # once in a new worktree
  pnpm exec vite --port "$(stim ports get web)" --strictPort
  stim settings set web.url 'http://localhost:{port:web}/' --scope workspace
  stim web

When nothing serves the page, stim web still opens Chrome, reports launched
"unverified", and prints the remedy for this workspace: stim start for an
Expo web app, the stim ports get web recipe for any other server. A Metro
port held by another process is also "unverified", and the page it serves
still reaches stim logs; stim start then reserves a free port for this
workspace. When this workspace's supervisor is still recorded, run stim stop
first.

In a monorepo whose web app is its own package (apps/web beside apps/mobile),
stim ports, web, settings, logs, reload, stop and status run from the web
package resolve to the one Stim app registered in the same Git worktree; each
names the app on stderr, and status stars it. The port, the browser, web.url
and the logs all belong to that app's workspace, so every command can run from
the web package. Register the app first, from its directory. See stim guide
ports for the exact rule.

HTTPS dev servers with a self-signed certificate, such as Vite with
@vitejs/plugin-basic-ssl, fail with net::ERR_CERT_AUTHORITY_INVALID until
web.ignoreCertificateErrors is true, which accepts the certificate in the
owned profile only:
  stim settings set web.url 'https://localhost:{port:web}/' --scope workspace
  stim settings set web.ignoreCertificateErrors true --scope workspace
An https:// URL on a plain HTTP server fails with ERR_SSL_PROTOCOL_ERROR, and
an http:// URL on an HTTPS server with ERR_EMPTY_RESPONSE; the remedy line
prints the settings command that switches the scheme. web.viewport phone
gives the page a 390x844 touch screen at 3x instead of the 1280x800 desktop
page. See stim guide settings.

MONOREPO RECIPE: A VITE PACKAGE WITH A BASE PATH AND HTTPS

apps/web runs Vite through its dev script, serves the app under /apps/groups/,
and uses @vitejs/plugin-basic-ssl; apps/mobile is the Stim app. The flow is
the same as for any web project.

  cd apps/mobile
  stim worktree warm                       # once in a new worktree
  stim ports get web                       # registers the app; no Metro
  cd ../web
  stim settings set web.url 'https://localhost:{port:web}/apps/groups/' --scope repo
  stim settings set web.ignoreCertificateErrors true --scope repo
  pnpm dev --port "$(stim ports get web)" --strictPort   # keep it running
  stim web
  stim reload web
  stim stop               # closes Chrome; stim ports stop web stops Vite
  stim worktree remove    # in a linked worktree: Chrome and profile, not Vite

The repo layer is shared by every worktree of the repository, so a new
worktree skips the two settings lines; the certificate and scheme remedies
print --scope workspace, which overrides it for one worktree only. Run ports
get from the app directory before any ports or web command in the web
package: a reservation made there first keeps the web package as its own
workspace until you release it and stop. Pass --port and --strictPort
through the dev script: Vite otherwise binds its config default and moves to
the next free port when that one is taken. Put the base path in web.url: a
path outside it can reach the dev server's proxy instead of the app. API
calls the dev server proxies to a backend that is not running fail as device
errors in stim logs --errors; the page still loads.

LAUNCHED

The web payload's launched keeps its native meaning, from evidence in the
owned page rather than a shared port:
  true           the page's document answered and its load event fired; on
                 Metro, the page also fetched a web bundle
  "bundling"     Metro was still building the web bundle when the check ended
  "unverified"   the document failed (for example ERR_CONNECTION_REFUSED:
                 the dev server is not running, or ERR_CERT_AUTHORITY_INVALID: a
                 self-signed certificate), loaded without a Metro bundle, or
                 did not finish: 20 seconds with no answer, 60 once a server
                 other than Metro answered. The remedy line names the fix
false is never produced. A page that loads and then throws is still launched
true; read stim logs --errors.

A second stim web with the same options reuses the running Chrome and
navigates it again. Changing --headed, web.viewport or the certificate
setting restarts it.

LOGS

Records go to web.ndjson in the workspace log directory, all with
platform "web":
  src client   console calls at their level (console.error is error) and
               uncaught errors and rejections, with stack frames
  src device   failed requests, which stim logs --errors includes: a failed
               page document is error whatever its
               status; another request's network failure or HTTP 5xx is
               error, a 4xx warn, a canceled request debug; browser messages such
               as CSP violations; the browser's own lifecycle; in-app
               route changes (history API or fragment) as web_route with
               url, at most four a second
  src agent    input a DevTools client other than Stim's sent to the page
               while connected, such as stim agent-device, as agent_action
               with driver (the tool, agent-device for stim agent-device),
               command click, type, press or scroll, msg (e.g. 'Clicked
               button "Save"', "Typed 12 characters into input#email"),
               deviceId (web.targetId) and details. Typed text is never
               recorded, only its length. Clicks, key presses, text input
               and wheel scrolls in the top frame are observed; pointer
               moves and iframes are not, and a typing, key or scroll burst
               is one record. Input from Stim Desktop's or the phone's Take
               over is not recorded, nor is other input within 3 seconds of
               it, nor input while no other client is connected. A person
               clicking a headed window while a tool is connected counts as
               that tool, and a script that disconnects within a few hundred
               milliseconds of its first input goes unrecorded
Expo also prints web console calls on Metro ("Web LOG"), so they can appear
twice: once from the page (client), once from Metro (metro, level info).
Each load of the page's top-level document is a page-load marker: stim web,
stim reload, and a reload or navigation the page makes itself. A reload's
marker carries reload: true. logs --errors
and the status error count report the page's records (platform web) from the
latest load only, the way Chrome DevTools clears its console when the page
navigates. A page load does not hide the native app's errors, and an ios or
android launch does not hide the page's.

DRIVING THE PAGE

Drive the owned page with stim agent-device, not the DevTools port. Web
setup and page control need agent-device 0.21.47 or later; stim web itself
does not need agent-device:

  stim web
  stim agent-device web setup         # once per workspace
  stim agent-device snapshot -i
  stim agent-device fill 'label="New todo"' "Buy milk"
  stim agent-device click 'label="Add"' --settle
  stim agent-device get text 'text="1 remaining"'

Pass --platform web when the workspace also has an iOS or Android device;
with neither, the page is the target. Stim attaches agent-device's web
support to the owned Chrome's verified browser endpoint, in a state dir of
its own (agent-device.noindex/web), so agent-device never starts a browser.
Refs go stale after an action: act by label or text, or snapshot again.
open <url> navigates the owned page; close ends the agent-device session and
leaves Chrome running. A closed Chrome refuses with STIM_NO_DEVICE: run stim
web. web setup installs agent-device's browser backend (about 500 MB) and
needs Node 24 or later; on an older Node, Stim refuses and prints the command
to run with Node 24.

AGENTS AND OTHER TOOLS ON THE SAME BROWSER

stim status --json shows environments[].web.cdpEndpoint, a reserved loopback
DevTools endpoint on 127.0.0.1. Point other browser tools at it instead of
letting them start their own browser:
  Playwright MCP    --cdp-endpoint http://127.0.0.1:<port>
  agent-browser     --cdp <port>
The port reaches only the Stim profile: Chrome refuses remote debugging on
your default profile, and Stim never attaches to a browser it did not start.
The port is managed like metro: stim ports lists it as web-cdp (managed),
and ports get, stop and release refuse it. While a tool is connected,
status reports it as the browser's driver (web.activity, "driven by
playwright"), the way it names agent-device on a simulator, and its clicks,
typing and scrolls are agent actions: stim logs --source agent lists them,
web.activity.recent["agent-action"] dates the newest, and Stim Desktop and
the phone show them in the Web device's agent feed. web.targetId is the
owned page; a tab another tool opens is not captured.

stim status also reports the document the page loaded last and how that
load went: web.page { url, state: loading | loaded | failed, error?, route? }.
route is the URL the page shows after an in-app route change since that
load, and is absent when none moved it. A failed
load (the dev server is down, a certificate error, a crash) shows on status's
web line.

OWNERSHIP AND CLEANUP

Chrome holds an ownership claim of its own for its lifetime, and stimd holds
the DevTools session that records the page's logs, attaching again after a
stimd restart. Stim signals Chrome only after verifying the process identity
it recorded.
  stim stop               closes Chrome and keeps the profile, so cookies and
                          storage survive the next stim web
  stim stop --slot web    closes only Chrome, keeping the profile, Metro and
                          every device
  stim worktree remove    closes Chrome and deletes the profile
  stim gc        does the same for a workspace whose path is gone,
                          and forgets ledger entries of deleted profiles
The profile is deleted only when the created-devices ledger lists it. After
Chrome is gone, Stim removes the SingletonLock files a killed Chrome leaves,
which would otherwise block the next launch. status reports
browser-unverified when an identity cannot be proven; follow stim guide
errors teardown.
Before removing workspace output, Stim waits for the browser observer to close
and record buffered events. If that drain fails, cleanup is refused.
If the log worker exits unexpectedly while observing output, Stim cannot
verify its final buffered records and refuses cleanup while that daemon runs.
Inspect the retained workspace and its owned processes before manually
reconciling it.

STIM DESKTOP

Stim Desktop shows the owned Chrome as a Web tile next to the simulators,
with live frames of the page read from its DevTools endpoint, the page's URL,
a "Page failed to load" pill and "Driven by" when a tool is attached. Take
over sends clicks, scrolls and keys to the page. The tile's buttons open the
URL in your own browser (never the Stim profile), run stim reload web, and
close the browser with stim stop --slot web.

THE PHONE APP

The phone app shows the page as a Web tile in the devices grid and the
workspace screen, and opens it in the device viewer as H.264 video through
stim-server. With Control on, taps click, drags scroll and the keyboard types;
Back goes back in the page's history. Reload in the workspace menu runs stim
reload web. While stim-server recorded the page (\`guide settings\`, device
recordings), the viewer can scrub back through it, with the agent's actions
as markers.

LIMITS

Chrome and Chromium only. The owned page is one tab: a page the app opens in
a new window is not captured.`,
};
