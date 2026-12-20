# PortalTab (2-Window Edition)

A ball that bounces around one browser window, and when you put a second window next to it, rolls straight across the gap into the other one. Plain HTML, CSS and JavaScript: canvas for the ball, `BroadcastChannel` for the windows talking to each other, no libraries and no physics engine.

**Live site:** https://portaltab-dusky.vercel.app/

## Setup

1. Serve the folder over HTTP(S) and open it. `python3 -m http.server 8000`, then `http://localhost:8000`, or any static host. (`crypto.randomUUID()` needs a secure context; there is a fallback id, but https or localhost is the intended setup.)
2. Open the same URL in a **second browser window**, not a tab (`Ctrl/Cmd+N`, then paste the URL). Both windows must be in the same browser profile and not in a private window, otherwise they cannot share a `BroadcastChannel`.
3. Put the windows side by side on one monitor. On Windows, `Win + Left` and `Win + Right` snap them to the two halves. On macOS, drag them by hand. Keep both at the same browser zoom.
4. The HUD should show `Peers: 1 connected`, and a cyan glow appears along the facing edges. Flick the ball toward the glow.
5. Drag one window away, or close it, and the glow fades back to a plain wall.

Controls: grab the ball and throw it (speed comes from how fast you move just before letting go). **Reset / Spawn ball** puts a fresh ball in the window you click in and removes the old one everywhere.

Open with `?debug` to expose a read-only `window.portalTab.state()` snapshot for debugging.

## Screenshots

| Connected, glowing edges (right window sits 36px lower) | Ball crossing the seam | After the right window crashed |
| --- | --- | --- |
| ![connected](screenshots/1-connected.png) | ![crossing](screenshots/2-crossing.png) | ![lost](screenshots/3-peer-lost.png) |

In the first two the glow is only drawn along the stretch both windows share, so the offset between them is visible.

## Files

| File | What it does |
| --- | --- |
| `index.html` | Canvas, two edge elements, the HUD (`aside` with a `dl`), the reset button |
| `style.css` | Full-viewport zero-overflow layout, glow edges, HUD |
| `portal-math.js` | Window geometry only: `getBounds`, `findDoorways`, coordinate conversion. No DOM |
| `app.js` | Physics loop, channel messages, handoff, heartbeat, flicking, teardown |

## How it works

**Coordinates.** `getBounds` in `portal-math.js` gives each window's page area in desktop pixels: `x = screenX`, `y = screenY + (outerHeight - innerHeight)`, plus `innerWidth` and `innerHeight`. Each window sends that rectangle over the channel every 400 ms, on resize, and whenever it moves (the loop compares it every frame and sends at most every 60 ms).

**Doorways.** `findDoorways` in `portal-math.js` says a peer is on my right when its left edge is within 48 px of my right edge and the two share at least 40 px of height. The doorway is that shared stretch, in desktop coordinates. Only the shared stretch glows, and a ball outside it just bounces.

**Physics.** `requestAnimationFrame` with delta time (`frame` in `app.js`, capped at 1/20 s so a stalled tab does not teleport the ball). Walls give back 98% of the speed. There is no gravity.

**Handoff.** When the leading edge of the ball touches a side wall that has a doorway at the ball's height, the window sends one `handoff` message and gives up ownership. The receiver puts the ball where it belongs on its own screen, so the ball glides in with no jump. The sender keeps drawing a non-interactive "ghost" until the ball has fully left, so you see it in both windows at once while it straddles the seam.

**Heartbeat.** Peers are stamped when a `hello` arrives. A peer silent for 1.5 s is dropped (`purgePeers` in `app.js`), the doorway disappears, and the glow fades. A clean close also sends `bye`, which removes the peer at once.

**Single ball.** Exactly one window owns the ball. If a window is alone it spawns one after 0.7 s. If the owner window dies with the ball, the lowest-id surviving window spawns a new one after 2.5 s. If two windows ever end up with a ball at once, the one with the higher id drops it.

## Messages

| `type` | Fields | Sent when |
| --- | --- | --- |
| `hello` | `id, x, y, width, height, hasBall, timestamp` | every 400 ms, on move/resize, and to answer a new peer |
| `handoff` | `handoffId, from, to, side, sentAt, screenX, screenY, vx, vy, hops` | the ball hits a live portal edge |
| `ack` | `from, to, handoffId` | the receiver accepted a handoff |
| `clear` | `from` | Reset pressed: others drop their ball |
| `bye` | `from` | `beforeunload` / `pagehide` |

## Answers

### Question 01

> What exact values go over `BroadcastChannel` when the ball crosses? If Window B is lower than Window A, where do you adjust y?

`beginHandoff` in `app.js` sends:

```js
{ type: 'handoff', handoffId, from, to, side,      // side: 'right' or 'left' of the sender
  sentAt: Date.now(),
  screenX: me.x + b.x,                             // ball centre in desktop pixels
  screenY: me.y + b.y,
  vx: b.vx, vy: b.vy,                              // untouched, so speed and angle survive
  hops: b.hops + 1 }
```

The sender never needs to know how far down the other window is. It sends the ball's height in **desktop** coordinates (`me.y + b.y`), and the receiver converts that into its **own** viewport in `onHandoff` in `app.js`:

```js
const y = clamp(toLocalY(me, m.screenY), RADIUS, view.h - RADIUS);   // screenY - me.y
```

`me.y` there is the receiver's fresh top edge, already including its toolbar height. For example: A on top (page top at 80), B 40 px lower (page top at 120). A ball at A-local y 200.9 has `screenY` 280.9, and arrives at B-local y 160.9, which is the same spot on the monitor. The same line corrects x, which also absorbs a small gap or overlap between the windows. If the receiver is moved between the send and the receive, it still uses its current position.

Velocity is copied as is: `vx` and `vy` are sent unchanged, while `screenY` is converted into the receiver's local coordinate system.

### Question 02

> Walk me through the exact frame where the ball hits the portal edge. How do you stop the first window from sending several handoffs and spawning duplicate balls?

The frame, in `stepBall`, for a ball moving right:

1. `b.x += b.vx * dt` moves the ball.
2. The side-wall check: `b.vx > 0 && b.entering !== 'right' && b.x + r >= view.w` is true, so the leading edge has touched the wall, and `hitSide('right')` runs.
3. `hitSide` looks at `doors.right` and checks `inDoorway(door, me.y + b.y)`. If the ball is inside the shared stretch, it calls `beginHandoff`. Otherwise the ball bounces.
4. `beginHandoff`, in one synchronous block, builds the message, copies the ball into the `ghost` (display only) and into `pending`, sets `ball = null`, and calls `send`.

Why it cannot fire twice:

- **Ownership is gone before the next frame.** `ball` is `null` after step 4, and `stepBall` returns on its first line when there is no ball. The ghost has no collision code at all, so there is no path back to `hitSide`. JavaScript runs a frame to completion, so no second check can sneak in between.
- **Every handoff has a `handoffId`.** The receiver stores it in `handled`. A repeat is not applied again; it only re-sends the ack.
- **The receiver ignores a ball it did not expect.** If it already owns a ball, `onHandoff` does not acknowledge the new handoff. The sender therefore keeps its pending copy and reclaims it after the timeout.
- **The entry wall is switched off for the arriving ball.** The receiver marks the ball `entering: 'left'`, so it neither bounces off nor re-triggers the edge it just came through until it is fully inside in `stepBall`.
- **Lost handoffs are decided by time, not luck.** The receiver rejects a handoff older than 500 ms (`HANDOFF_TTL_MS`) and does not ack it. The sender only takes the ball back after 700 ms without an ack (`checkPending`). The 200 ms gap means a handoff can never be both reclaimed and accepted.
- **Safety net.** If two balls ever coexist anyway, the higher-id window drops its own (`onHello`).

## Checks

The repository includes a small Node test suite for the geometry and coordinate helpers:

```sh
node --check app.js
node --check portal-math.js
node --test tests/portal-math.test.js
```

The geometry suite covers browser-chrome offset handling, left/right neighbor detection, vertical overlap, gap rejection, desktop-to-viewport y alignment, and doorway boundary checks.

Before submitting, also run the two-window interaction check in a normal desktop browser:

1. Open the same deployed URL in two separate windows in the same browser profile.
2. Place them side by side and confirm both HUDs report one peer and the facing edges glow.
3. Flick the ball through the shared edge in both directions. Confirm it appears in the other window and the hand-off count increments once.
4. Repeat with one window slightly lower. Check that the ball keeps the same desktop y position.
5. Close one window without using the reset button. Confirm the remaining window removes the portal within two seconds.
6. Move the windows apart and confirm the edge becomes a solid wall.
7. Press Reset / Spawn ball and confirm only one ball remains.
8. Check the browser console for errors.

A headless browser run that simulates window geometry is not a substitute for checking actual desktop window placement. The real window-dragging, multi-monitor, and browser-specific chrome behavior should be checked on the machine used for judging.

## Known limits

- Both windows must be on the same monitor at the same zoom. Different pixel densities would scale the ball's speed.
- Browsers report window geometry in a way that assumes the toolbar is all on top. Side borders, a bottom status bar or docked DevTools shift the alignment by a few pixels. The 48 px gap tolerance absorbs this.
- Hidden or fully covered windows pause `requestAnimationFrame`, so a ball held by a hidden window freezes. Heartbeat timers are also throttled in background tabs, so a hidden window can briefly look disconnected to the other one.
- Only left and right handoff is implemented, with two windows. Vertical handoff and 3+ windows are not.

## Optional Features Implemented / Notes for Judges

- The ball can be grabbed and flicked; launch direction and speed come from the pointer movement.
- A short sender-side ghost animation makes the ball appear to pass through the shared edge rather than blink between windows.
- Handoffs use unique IDs and acknowledgements. A receiver that already owns a ball does not acknowledge a new handoff, allowing the sender to reclaim it safely.
- A lost acknowledgement triggers a sender-side reclaim and wall bounce.
- Reset / Spawn Ball clears remote ball state before spawning a new ball locally.
- The HUD shows each window's short ID, peer count, portal status, ball ownership, and hand-off count.
- A `?debug` query parameter exposes a read-only `window.portalTab.state()` snapshot for inspection.
- This edition intentionally implements the required two-window horizontal handoff only. Vertical portals and three-or-more-window routing are not included.

## Deploying

Any static host works. With GitHub Pages: push the folder, then Settings, Pages, deploy from the `main` branch root. Paste the URL at the top of this file.
