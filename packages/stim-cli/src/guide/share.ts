export default {
  summary: 'stim share: a public web link to a running app, password-protected by default, watch only or with control',
  preamble: () => `SHARE: A PUBLIC WEB LINK TO A RUNNING APP

The link is public: share only when the user asks for it. Viewers open, in any
browser, the app already running on this workspace's Stim-owned simulator or
emulator, a local APKSim app or the physical device it leases. APKSim
accepts one pointer, Back, text, keys and rotation, without clipboard,
Home, Recents or Power. With no running target it refuses
with STIM_SHARE_REFUSED; stim ios or stim android boots one.

  stim share ios        # or stim share android

prints the share, its link, a generated password and how to stop it:

  Shared ios of demo: view only, 0 viewers, expires 2026-12-03T16:00:00.000Z.
  URL:      https://<machine>.<tailnet>.ts.net/s/<token>/
  Password: <generated>
  Anyone with both can open it from the internet until it expires. The password is shown now and saved for --reuse.
  Stop it with: stim share stop (add --forget to make the link unusable)

Give the user the URL and the password. --json prints one payload with url,
auth (generated, set or none), password (only when generated), expiresAt,
control, and the platform, slot and physical of the shared device.

Choosing the share (stim share --help lists every flag):
- Watch only by default. --control lets viewers tap, type and press the
  hardware buttons. A physical iPhone is view only: ios --device --control is
  refused.
- --expires <minutes>: 1 to 480, default 60. Every share expires.
  Because the link is public, pass exactly the minutes the user asked for.
- --device shares the leased physical phone, --slot <name> another slot's
  device.
- Prefer the generated password. --password <value> sets one; --no-password
  drops it, so the link alone opens the share: use it only when the user asks.
  --view-password adds a watch-only password to a --control share, and --slug
  makes a readable link (stim guide share passwords).

  stim share list               # this Stim home's shares: target, mode, viewers, expiry
  stim share stop               # ends this workspace's shares now, keeps their links
  stim share ios --reuse        # starts the stopped share again: same link, password and expiry
  stim share stop --forget      # stop, and delete the saved links

Leave a share running until the user wants it ended:
- It survives stim ios, stim android and rebuilds. Never run stim share stop to
  "restart" one. When its device goes away the share is stopped for now and
  comes back by itself (stim guide share away).
- It keeps its workspace and device up until it ends or expires (stim guide
  share workspace). stim share stop, stim stop and stim worktree remove end it.
- Its link token and passwords are saved in clear, owner-only, for --reuse.
  Tell the user; when they want a link revoked for good, run
  stim share stop --forget (stim guide share reuse).
- Viewers see where each other taps, a PIN pad included. Say so when you share
  a device that shows secrets.

A refusal prints its remedy. STIM_SHARE_REFUSED and STIM_SERVER_NOT_RUNNING
name a missing requirement: macOS or Linux, a stim-server, and Tailscale Funnel
or your own reverse proxy (stim guide share needs). STIM_DAEMON_UNAVAILABLE
means a stimd of another build or command holds this Stim home. Without
Tailscale, use share.exposure proxy and share.publicUrl. The proxy forwards to
127.0.0.1:7790 (share.port). See stim guide share proxy before enabling
share.trustForwardedFor.`,
  sections: {
    passwords: {
      summary: 'the generated password, --password, --view-password, --no-password and --slug readable links',
      body: () => `PASSWORDS AND READABLE LINKS

By default stim share generates a password. stim saves the link and password
for --reuse (stim guide share reuse), so --reuse prints a lost generated
password again. A password you set with --password is 8 to 128 characters and
is never printed back. A value passed on the command line can land in your
shell history and in ps output while stim share runs; prefer the generated
one.

--view-password is for --control shares: --password (or the generated one)
stays the control password and --view-password adds a password that only
watches. A value is 8 to 128 characters; without one a password is generated.
It refuses with STIM_BAD_ARG without --control, with --no-password, and when it
equals --password. Put it last, or write --view-password=<value>, so a
following word is not read as its value. The output then lists both
passwords, and --json adds viewAuth (generated, set or null) and viewPassword,
present only when it was generated.

With --no-password, anyone with the link can watch, or control with
--control; stim share warns about it on stderr, and share list shows such a
share as "no password". The 256-bit link is then the only secret. Use it only
when the user asks for it.

--slug <name> makes the link <public url>/s/<name>/ instead of a random
256-bit token, for a demo link someone can type or read aloud. A slug is 3 to
32 lowercase letters, digits and hyphens, starting and ending with a letter or
digit; assets is reserved. Anyone can guess a slug, so the password is the
share's only secret: --slug refuses with STIM_BAD_ARG with --no-password.
Anyone with the link can reach the login page. Ten wrong passwords in ten
minutes lock new logins from that client address for the rest of the window.
Signed-in viewers stay. Viewers behind one proxy share that budget unless
share.trustForwardedFor is enabled. It gives each viewer address its own
budget, but enable it only if your proxy overwrites or appends
X-Forwarded-For itself (stim guide share proxy). Keep the generated password,
or set a long one. A slug a live share uses is refused with STIM_SHARE_REFUSED,
naming that share; stim share stop in its workspace, or its expiry, frees it. Nothing
reserves a slug after its share ends. share list and --json show slug. A
stim-server older than this stim refuses --slug; update it.`,
    },
    reuse: {
      summary: 'saved links and --reuse, stop as a pause, --forget, and the shares a stim-server restart starts again',
      body: () => `SHARE AGAIN AFTER A STOP

stim share stop and stim stop end a share and its link stops working; a
stim-server restart ends it only until the server starts again (below).

A share started by stim share ios|android or by Stim Desktop is saved:
stim-server writes the link's 256-bit URL token and its passwords, in clear,
in share-links.json in the workspace's directory under $STIM_HOME/workspaces
(mode 0600; written when a share starts, whichever client started it; deleted
with the workspace, by stim share stop --forget, and when stim share,
starting, reusing or stopping in the workspace, finds it expired).

stim share ios|android --reuse starts that target's saved link again (a share
started with --slug is saved and started again by its slug, with its password;
--device and --slot pick the target) until it expires: the same URL token,
passwords and setup, the same expiry. The control, view-only and password
setup comes from the saved share, so --reuse with --control, --password,
--no-password, --view-password or --slug fails with STIM_BAD_ARG when a saved
share exists. --expires <minutes> replaces the expiry with that many minutes
from now (1 to 480, so it can extend or shorten) and the saved expiry follows;
an expired link is never extended. Nothing saved (no share started for that
target, expired or about to, forgotten) starts a new share instead and warns
on stderr that nothing was reused; the flags given then apply to the new
share, its link is new and saved, and --json has reused: false and a
reuseWarning. A link that is live now, or stopped for now because its device
is away, is refused with STIM_SHARE_REFUSED ("That link is live now"). --json
adds reused: true and, for generated passwords, password and viewPassword; a
password you set is never printed back. The address in the link is the one the
listener has now; stim says so when it differs from the saved one.

stim share stop keeps the saved links and lists them (platform, slot, expiry;
reusable in --json, never a secret): stop is a pause, not a revocation, until
the expiry. stim share stop --forget also deletes them, with or without a
running stim-server.

AFTER A STIM-SERVER RESTART

The share lives inside stim-server, so a restart or an engine switch ends every
share until the next stimd starts. Each saved link records whether its share
should be running (live) or was stopped (stopped), on purpose or because its
device could not stream; stim share, stim stop, share.stop (also Stim
Desktop's Stop) and that give-up change it, so a stim-server restart or crash
leaves it live. When a full stim-server starts (not the --share one) it starts
every live, unexpired saved share again by itself, with the same link,
passwords and expiry; one whose device is not there yet is stopped for now,
like any share whose device is away. A share started from Stim Desktop is
saved the same way, so it comes back too and --reuse finds it.

A restore never changes how a share is exposed: one whose exposure now is not
the kind and address it was shared under (a proxy link while Funnel is chosen,
or the reverse) is not restored, with one log line; a share-only stimd marks
it stopped until stim share --reuse starts it under today's exposure. A Funnel
link whose port is taken is not restored either, but its entry stays saved and
every later stimd tries again until it expires. stim share --reuse of a
restored link replaces it.`,
    },
    away: {
      summary: 'a share whose device goes away is stopped for now and comes back; viewer reconnects; what ends a share',
      body: () => `A SHARE WHOSE DEVICE IS AWAY IS STOPPED FOR NOW

A share follows the workspace's device in its slot, so running stim ios or
stim android again, or rebuilding, does not end it. When the device goes away
on its own (the frame stream fails, as it does when an app install closes a
hosted session's capture; the simulator or emulator shuts down or is replaced;
the hosted session stops or is replaced) the share is stopped for now:
viewers stay connected and signed in, see the dimmed last frame, "Stopped" in
the bar and "This share is stopped.", and the link, passwords, sessions and
expiry stay. Control is released. When the slot's device is back (booted,
running, or a ready hosted session) the share comes back by itself on the same
page with no reload and no new password; control starts again for the viewers
that can control. If the slot now runs another simulator or emulator, the
share comes back on that one. After a failed stream it retries every few
seconds, up to 30 seconds apart. share list and --json show such a share like
any other, with no separate state. A stopped-for-now share still expires at
its expiry, still keeps its workspace up and its stim-server running.

A device that is present and ready but fails to stream for 5 minutes in a row,
with no frame in between, will not stream: the share then ends (the count runs
only while a viewer is attached and starts over for a replacement device) and
it is marked stopped in the saved links, so a stim-server restart does not
start it again; its viewers see "This share has ended: its device could not
stream." (or, when this Mac has not built the stim-frames helper the device
needs, that reason); the raw error can name workspaces, so it stays in the
server log. A device that is away, however long, never ends the share this
way.

A viewer whose connection drops (a stim-server restart or update, a network
change, a phone that slept) keeps the dimmed last frame, shows
"Reconnecting..." and rejoins on its own, with no reload: it retries after 1
second, doubling up to 15 seconds, and at once when the browser is back online
or the page becomes visible. When the server no longer knows its sign-in
(after a restart) it shows the login page of the same link; when the link is
not found (a stopped share) it keeps trying every 30 seconds for 10 minutes, so
a share that comes back with the same link is joined again. When stim-server
itself stops, viewers get a plain close, not "ended", and reconnect the same
way. "This share has ended." from a stop or expiry is final.

WHAT ENDS A SHARE

A share ends at its expiry. Apart from a device that cannot stream (above),
only an explicit stop ends it early: stim share stop, stim stop (the
workspace, or one slot with --slot), stim worktree remove, Stop in Stim
Desktop, or stim-server stopping. Ending closes its viewers' sockets. Tell the
user a share survives a rebuild; never run stim share stop to "restart" one.`,
    },
    viewers: {
      summary: 'names and presence, the one touch pointer, tab titles, video or JPEG, and the ?stats panel',
      body: () => `VIEWERS SEE EACH OTHER

Every viewer has a name (asked on first load, optional; empty means Guest 1,
Guest 2 and so on) and a color. The names Host, Agent (also
"Agent \u00b7 <command>") and Guest N are the server's own, so a viewer that
picks one of them is shown as its Guest N. Viewers of one share see each
other's touches live, with the name, and never those of another share's
viewers, even of the same device; every share also sees the agent's actions
(from stim agent-device, or from agent-device run directly on an owned
simulator or emulator) and the host's touches, shown as Host, when the device
is controlled from Stim Desktop or the phone. The names live in stim-server's
memory for the share and are never logged or written to disk. Clicking the row
of colored initials in the top bar opens a People list: each person with a
role (controlling, can control or view only), the host and the agent when
they are on the device, and a Change name action on the viewer's own row.
Presence shows where people tap, a PIN pad included; the screen is already
shared, so it adds little, but say so when you share a device that shows
secrets.

One viewer at a time holds the touch pointer, from finger down to finger up or
ten seconds without input: another viewer's touch meanwhile is dropped and
that viewer sees who is using the screen ("Name is using the screen"). A
view-only viewer sees the same and sends nothing. Hosted sessions (--remote)
work the same: viewers, touches and the pointer grab live in this machine's
stim-server, and the agent's actions on the hosted device come from the host
Mac.

TAB TITLES

The viewer tab is titled "<app name> \u00b7 <device model> \u00b7 Stim" (a
simulator app's display name from its Info.plist, else "Live iOS app"; the
model from the simulator name without the Stim label and runtime version), the
login page "<app name> \u00b7 Stim", and an ended or unknown link
"Share ended \u00b7 Stim". They never carry the project, workspace or branch
name, and the viewer tab follows the app when it changes.

VIDEO

A browser that decodes H.264 with WebCodecs (Chrome, Edge, Safari 16.4+ on
macOS and iOS, desktop Firefox 130+) gets video at up to 60 fps, 1280 px on
the long edge, 3 to 8 Mbit/s (4.5 at most for hosted video); others, and a
browser whose decoder fails, get JPEG at 10 fps. A viewer that falls behind
skips to the next keyframe, and a joining viewer gets a keyframe at once.
#jpeg on the link forces JPEG. Measured on a local iOS simulator share of an
animation in Chrome through Funnel: H.264 54 fps at 4.8 Mbit/s, 7 ms median
capture to screen; JPEG 9 fps at 4.0 Mbit/s.

Capture starts only when a signed-in viewer (any viewer with the link, for a
share without a password) connects and stops about 10 seconds after the last
one leaves. A share never records: footage of share viewing is not written to
disk.

STATS PANEL

Add ?stats to a viewer link to show a panel over the page with the video's
round trip, frames per second, bitrate, delay (p50 and p95) and keyframe
requests. The page measures them over its share socket; the round trip and
delay need the page to ping the server every 2 s, which it does on a page
opened with ?stats.`,
    },
    control: {
      summary: 'what --control sends: taps, gestures, keys, buttons, the device keyboard switch and the clipboard',
      body: () => `CONTROL (--control)

Control goes through stim-server's control hub and device lease, which Desktop
and the phone app use too. A viewer that can control starts the share's
session, and so takes the device lease, when it connects, and the session ends
after 5 minutes without input or when the last viewer leaves. It carries taps,
two-finger gestures, text, the arrow keys, Escape and keyboard shortcuts,
rotation and the hardware buttons of the shared device, plus writes to the
device clipboard on an iOS simulator, an Android emulator or an Android phone
only. On a touch-first browser a Keyboard button in the device toolbar opens a
"Type on the device" field above the phone's keyboard, because a phone cannot
type through the canvas; a desktop browser types through the canvas. Viewers,
Stim Desktop, the phone app and agents control the device at the same time;
none of them refuses or takes over the others' control. The device has one
touch pointer (stim guide share viewers).

Device keyboard, on a local iOS simulator: an iOS simulator Stim shares draws
no on-screen keyboard while a viewer types, because stim-server attaches the
hardware keyboard to it. A viewer with control gets a Device keyboard switch
in the options menu, off by default, that detaches it so the simulator draws
its own keyboard. The setting belongs to the share: every viewer sees it, a
viewer who connects later gets it, and it is sent again after the frames
helper restarts or control restarts. Stopping stim-server resets it to off.
Android emulators, physical devices, macOS apps and hosted sessions have no
switch, and a view-only viewer cannot change it. Two live shares of one
simulator do not coordinate the switch, and ending one turns it off for the
other.

Clipboard, on an iOS simulator, Android emulator or Android phone: a share
link writes the device clipboard and never reads it, because a simulator or
emulator may share its clipboard with the host Mac; stim-server answers a
viewer's clipboard read with clipboard-read-refused before it starts control.
Command-V or Control-V while the screen has focus pastes the browser's
clipboard text (up to 8 KiB) into the device's focused field; an iOS simulator
types printable ASCII, line breaks and tabs, and pastes other text with
Command-V, which lands without a prompt in an app Stim installed on an owned
simulator (Stim allows its paste permission) and where iOS can ask first in
any other app. The top bar's options menu has a Send clipboard switch, on by
default for control viewers and remembered in the browser: where the browser
allows reading its clipboard (Chromium, after one permission prompt) it sends
the browser's new text to the device clipboard when the page regains focus. On
a touch-first browser (a phone or tablet) a page can read the clipboard only
inside a tap, so the switch is replaced by a Paste to device button, which
reads the browser clipboard inside the tap (iOS Safari shows its own Paste
button to confirm, Android Chrome asks for clipboard permission once) and
sends it as the same paste Command-V sends, with a short note when the read is
denied or empty. Command-V still works on a tablet with a keyboard. Sending
the browser's text is an input: it starts the control session like a paste,
and on an Android phone takes its lease. A share without --control, a web page
and a macOS app never set the device clipboard, and the text is never logged.
The stim-server protocol method is input.clipboard.set; paired clients such as
Stim Desktop and the phone app also use input.clipboard.get.

Two-finger gestures on an iOS simulator, Android emulator or Android phone:
two real fingers on a phone or tablet, Option-drag with a mouse for a pinch
(the second finger mirrors the first through the screen center) and
Shift-Option-drag to move both fingers together. A circle marks each finger
while Option is held.`,
    },
    needs: {
      summary:
        'macOS or Linux, the stim-server inside stimd, Tailscale Funnel or a proxy, an owned device or hosted session',
      body: () => `WHAT A SHARE NEEDS

- macOS or Linux. On Windows every stim share action refuses at once with
  STIM_SHARE_REFUSED and starts nothing. Run stim share on the macOS or Linux
  host that runs the device.
- A stim-server for this Stim home: the net thread inside its stimd, which
  stim talks to through stimd's socket. The share lives inside it (stim guide
  share reuse for what a restart does); any stim command starts a stimd, and
  nothing starts one by itself. When none runs, stim share asks stimd, started
  when none runs, to start one for shares (loopback only, no Tailscale
  listener). That net thread stops on its own when its last share ends (stim
  share stop, expiry, stim stop, worktree remove) or when no share starts
  within 2 minutes, and removes its Funnel route on the way out (it stays up,
  retrying, while that removal fails), unless Stim Desktop, stim pair or stim
  serve asked for it meanwhile. When it cannot start, such as while another
  process holds its port, stim share refuses with STIM_SERVER_NOT_RUNNING and
  the reason; while a stimd of another Stim build holds the home, with
  STIM_DAEMON_UNAVAILABLE naming that build.
- One way to reach the share from the internet (share.exposure):
  - tailscale: Tailscale running on this Mac, with Funnel allowed for this
    node by the tailnet policy, and one free Funnel port (443, 8443 or 10000,
    as the tailnet allows) that nothing in tailscale serve status uses. Stim
    never changes tailnet settings.
  - proxy: your own reverse proxy and domain (stim guide share proxy).
  - auto, the default: tailscale when the tailscale command is installed and
    logged in, else proxy.
- The device booted and owned by this workspace (or leased with --device).
  A physical iPhone is view only; --control with ios --device is refused.
- Or a ready hosted session (ios|android --remote <machine>): this machine's
  stim-server relays frames and input through its existing device-host
  connection, one host stream for the H.264 viewers and one for the JPEG
  viewers, none while nobody watches. The host needs no new approval. A
  session that is not ready refuses the share; once started, a session that
  stops, is replaced or loses its capture makes the share stop for now and
  come back (stim guide share away); control the host refuses reaches the
  viewer as "Control is not available right now".`,
    },
    workspace: {
      summary: 'a live share keeps its workspace and device up; the native-run claim a share start holds',
      body: () => `A SHARE KEEPS ITS WORKSPACE UP

A share that has not ended or expired, including one stopped for now, keeps
its workspace out of the idle stage, the pressure ladder and the dormant
stage, whether or not anyone watches; with no stim-daemon, the dev server's
supervisor keeps it up too. The daemon never shuts its device down for a run
waiting for a device slot; that run keeps waiting and its progress line names
the share. Automatic maintenance and stim gc keep the devices of its finished
worktree. Watching APKSim also counts as activity. The stage line of stim
status and the daemon's workspace_kept log name the share. stim share stop
or the share's expiry lets the idle stage
proceed: a workspace with no activity for idle.minutes goes idle on the next
tick. When stim-server cannot list its shares, the workspace stays up (guide
lifecycle budget).

A share start, and the restart of a saved share with stim-server, holds the
workspace's native-run claim (native-run.lock) while it reads the device and
registers the share, so an automatic shutdown or device deletion runs before
or after it, never in between. It waits up to 30 seconds for a stim ios,
android or stop run or an automatic shutdown that holds the claim, then fails
with STIM_SHARE_REFUSED naming the claim; run stim share again once that run
ends. A restart retries on its own for as long as its saved entry is live.
stim stop and stim ios wait for a start to finish, including opening the
share's route.`,
    },
    proxy: {
      summary: 'serve shares from your own domain: share.exposure proxy, share.publicUrl, share.port, Caddy and nginx',
      body: () => `CUSTOM DOMAIN (PROXY MODE)

Without Tailscale, for example on a cloud VM with Caddy, serve the share
listener through your own reverse proxy:

  stim settings set share.exposure proxy      # auto picks proxy only when tailscale is absent or logged out
  stim settings set share.publicUrl https://demo.example.com
  stim settings set share.port 7790           # the default; the proxy names this port

  demo.example.com {
    reverse_proxy 127.0.0.1:7790
  }

In proxy mode stim never runs tailscale serve or tailscale funnel (an auto
choice only reads tailscale status). The share listener binds 127.0.0.1 and
share.port only, so the proxy must run on the same machine; a port that is
taken refuses the share and names share.port. Links print under
share.publicUrl. Without it stim prints the loopback link and a warning, and
the link then only works on this machine.

The proxy must forward WebSocket upgrades (Caddy does; nginx needs the
Upgrade and Connection headers). It need not preserve the Host header or set
X-Forwarded-Host: the frame socket accepts exactly the Origin of
share.publicUrl and ignores Host and X-Forwarded-*. A path prefix in
share.publicUrl, such as https://example.com/stim, must be left on the path
when forwarding (Caddy handle /stim/*, never handle_path); the session cookie
and redirects are then scoped to the prefixed path. The proxy must end TLS:
the cookie is Secure.

By default, viewers behind one proxy share a budget of ten wrong passwords
in ten minutes, so one viewer can lock out other new logins. Set
share.trustForwardedFor to true to give each viewer address its own budget.
Enable it only if your reverse proxy overwrites or appends X-Forwarded-For
itself. Passing the header through unchanged can weaken the per-client limit.

A setting changed while a share is live applies to the next listener, after
the last share ends; with the background service and
share.publicUrl set it applies when the next share starts or the service
restarts. Only one stim-server can bind share.port at a time.

Links that ended or never existed: when stim-server runs as the background
service (stim service install) and share.publicUrl is set in proxy mode,
the listener binds share.port when the service starts and stays bound with no
share live. It answers every request that is not a live share's, any path and
method, with a "This share has ended or the link is wrong" page in the viewer's
design and status 404, the same for a link that ended and one that never
existed (nothing about an ended share is kept). The page holds no share data
and lists no shares; it sends Cache-Control: no-store and a strict CSP. The
listener binds 127.0.0.1 only, adds no Tailscale route and no
server/share-route claim, and closes when the service stops. A net thread
stim share started still ends after its last share, and tailscale exposure
keeps no listener. A taken port is logged once; the next stim share refuses and
names share.port.

When stim-server is not running at all, the proxy needs its own page. The
stim package ships dist/share-viewer/not-running.html (the same
design, stylesheet inlined, no script). Copy it next to the proxy config, for
example:

  cd "$(mktemp -d)" && npm pack stim
  tar -xzf stim-*.tgz package/dist/share-viewer/not-running.html
  sudo install -D -m 644 package/dist/share-viewer/not-running.html /var/www/stim-share/not-running.html

and answer 503 (temporary: the same link works once Stim runs) for the proxy's
own 502, 503 and 504, never for the listener's 404, which passes through.
Caddy:

  demo.example.com {
    reverse_proxy 127.0.0.1:7790
    handle_errors {
      @down expression {http.error.status_code} in [502, 503, 504]
      handle @down {
        rewrite * /not-running.html
        file_server {
          root /var/www/stim-share
          status 503
        }
      }
    }
  }

nginx (proxy_intercept_errors replaces only the codes named in error_page;
$connection_upgrade comes from the usual map block):

  location / {
    proxy_pass http://127.0.0.1:7790;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;
    proxy_intercept_errors on;
    error_page 502 503 504 =503 /not-running.html;
  }
  location = /not-running.html {
    internal;
    root /var/www/stim-share;
  }`,
    },
    security: {
      summary: 'the share listener, Funnel route, link and password strength, login lockout, sessions and cookies',
      body: () => `SECURITY MODEL

- stim-server serves shares on its own listener, on a loopback port separate
  from its API. In tailscale mode only the share adds a Funnel route, and only
  to that listener: tailscale funnel --bg --yes --https=<port>
  http://127.0.0.1:<listener>. The route is removed when the last share ends.
  stim setup and service never enable Funnel. In proxy mode nothing is
  added to Tailscale, and the listener is reachable only by what runs on this
  machine, normally your reverse proxy.
- The listener serves three things for each share: the viewer page, the frame
  stream of the one shared device, and, with --control, input to that same
  device. Everything else, an unknown link included, is 404: no other device,
  log, file, command or stim-server method is reachable through it.
- The URL carries 256 random bits. The generated password is 16 random
  characters (about 79 bits); a password you set is 8 to 128 characters.
  Either is kept only as a SHA-256 digest and compared in constant time. Ten
  wrong passwords in ten minutes lock the login for that client for the rest of
  the window, and 200 from all clients lock it for everyone, so guessing stays
  slow whatever addresses it comes from.
- A share can have a view password next to its control password. Login
  compares what was typed with both digests, always both, in constant time,
  and the matching password sets the session's access: control or view. Wrong
  passwords of either kind count against the one window. The server drops
  every input from a view session whatever the page sends; the page then shows
  "View only" and no device controls. A view session can raise itself to
  control from the bar by entering the control password (same login, same
  cookie); a session is never lowered. The access level is held in the
  server's memory, never in the cookie. A share keeps 32 sessions. A new login
  drops the oldest session of its own access first; a view login never drops a
  control session and is refused when only control sessions are left, and a
  share admits 30 new view sessions in ten minutes.
- A correct password sets an HttpOnly, Secure, SameSite=Strict cookie scoped
  to the share's path that ends with the share. The frame socket needs that
  cookie and a same-origin request. A share without a password needs no
  cookie: the link admits the page and the frame socket, which still needs a
  same-origin request. At most 5 viewers watch one share.
- Ending a share closes its viewers' sockets (stim guide share away for what
  ends one). The last one removes the Funnel route first and only then closes
  the listener, so the route never points at a free port (the listener the
  background service keeps in proxy mode stays bound until the service stops).
- In tailscale mode the route is recorded under an ownership claim at
  $STIM_HOME/server/share-route. When stim-server crashed, the route stays
  public, pointing at a free loopback port, until the next stim-server start
  removes it, and only while the serve config still holds exactly that route;
  a route someone changed is left alone.`,
    },
  },
};
