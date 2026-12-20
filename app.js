(() => {
  'use strict';

  const { getBounds, findDoorways, toLocalX, toLocalY, inDoorway, clamp } = PortalMath;

  /* ---------- tuning ---------- */

  const CHANNEL_NAME = 'portaltab-sync';
  const RADIUS = 22;
  const RESTITUTION = 0.98; // a little energy lost on every wall hit
  const MAX_SPEED = 3200; // px/s, cap on a flick
  const MAX_DT = 1 / 20; // longest step the physics will take (tab switches, stalls)

  const HEARTBEAT_MS = 400; // how often each window announces itself
  const PEER_TIMEOUT_MS = 1500; // silence longer than this and the peer is gone
  const HANDOFF_TTL_MS = 500; // receiver refuses handoffs older than this...
  const RECLAIM_MS = 700; // ...so the sender can safely take the ball back after this
  const FIRST_SPAWN_MS = 700; // wait this long for a peer to show up before spawning
  const LOST_MS = 2500; // nobody has had the ball for this long: respawn it
  const MOVE_BROADCAST_GAP_MS = 60;

  /* ---------- identity and channel ---------- */

  function makeId() {
    if (window.crypto && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }

  const myId = makeId();
  const channel = new BroadcastChannel(CHANNEL_NAME);
  const lifetime = new AbortController(); // every listener below hangs off this signal
  const { signal } = lifetime;

  function send(message) {
    try {
      channel.postMessage(message);
    } catch (err) {
      /* channel already closed during teardown */
    }
  }

  /* ---------- elements ---------- */

  const $ = (id) => document.getElementById(id);
  const canvas = $('stage');
  const ctx = canvas.getContext('2d');
  const hud = {
    id: $('hud-id'),
    peers: $('hud-peers'),
    left: $('hud-left'),
    right: $('hud-right'),
    ball: $('hud-ball'),
    hops: $('hud-hops'),
    hint: $('hud-hint'),
  };
  const edges = { left: $('edge-left'), right: $('edge-right') };
  const resetBtn = $('reset');

  /* ---------- state ---------- */

  const peers = new Map(); // id -> { bounds, seen, hasBall }
  const handled = new Map(); // handoff id -> time received, so repeats are ignored

  let ball = null; // the ball, only while THIS window owns it
  let ghost = null; // sender-side leftover that finishes sliding out after a handoff
  let pending = null; // a handoff we sent and have not heard an ack for
  let lastHandoff = null; // kept for the ?debug view

  let view = { w: window.innerWidth, h: window.innerHeight };
  let me = getBounds(window);
  let doors = { left: null, right: null };
  let lastBroadcast = { x: NaN, y: NaN, width: NaN, height: NaN, at: 0 };

  let everSawBall = false;
  let lastBallSeen = performance.now();
  let grab = null; // pointer drag in progress

  let raf = 0;
  let beat = 0;
  let lastT = performance.now();
  let lastHud = 0;
  let tornDown = false;

  /* ---------- canvas sizing ---------- */

  function fitCanvas() {
    const dpr = window.devicePixelRatio || 1;
    view = { w: window.innerWidth, h: window.innerHeight };
    canvas.width = Math.round(view.w * dpr);
    canvas.height = Math.round(view.h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (ball && !ball.entering) {
      ball.x = clamp(ball.x, RADIUS, view.w - RADIUS);
      ball.y = clamp(ball.y, RADIUS, view.h - RADIUS);
    }
    announce(true);
  }

  /* ---------- telling the others where we are ---------- */

  function boundsMessage() {
    return {
      type: 'hello',
      id: myId,
      x: me.x,
      y: me.y,
      width: me.width,
      height: me.height,
      hasBall: Boolean(ball),
      timestamp: Date.now(),
    };
  }

  function announce(force) {
    const now = performance.now();
    const moved =
      me.x !== lastBroadcast.x ||
      me.y !== lastBroadcast.y ||
      me.width !== lastBroadcast.width ||
      me.height !== lastBroadcast.height;
    if (!force && (!moved || now - lastBroadcast.at < MOVE_BROADCAST_GAP_MS)) return;
    lastBroadcast = { x: me.x, y: me.y, width: me.width, height: me.height, at: now };
    send(boundsMessage());
  }

  function refreshGeometry() {
    me = getBounds(window);
    announce(false);
    const list = [];
    peers.forEach((p, id) => list.push({ id, bounds: p.bounds }));
    doors = findDoorways(me, list);
  }

  function purgePeers(now) {
    peers.forEach((peer, id) => {
      if (now - peer.seen > PEER_TIMEOUT_MS) peers.delete(id);
    });
    handled.forEach((at, id) => {
      if (now - at > 5000) handled.delete(id);
    });
  }

  /* ---------- incoming messages ---------- */

  channel.addEventListener(
    'message',
    (event) => {
      const m = event.data;
      if (!m || typeof m !== 'object' || m.id === myId || m.from === myId) return;
      switch (m.type) {
        case 'hello':
          onHello(m);
          break;
        case 'bye':
          peers.delete(m.from);
          break;
        case 'handoff':
          if (m.to === myId) onHandoff(m);
          break;
        case 'ack':
          if (m.to === myId) onAck(m);
          break;
        case 'clear':
          ball = null;
          ghost = null;
          pending = null;
          grab = null;
          lastBallSeen = performance.now();
          break;
        default:
      }
    },
    { signal }
  );

  function onHello(m) {
    const now = performance.now();
    const known = peers.has(m.id);
    peers.set(m.id, {
      bounds: { x: m.x, y: m.y, width: m.width, height: m.height },
      seen: now,
      hasBall: Boolean(m.hasBall),
    });
    if (!known) announce(true); // newcomer: answer straight away so both sides see each other fast
    if (m.hasBall) {
      everSawBall = true;
      lastBallSeen = now;
      // Two windows both think they own the ball (they spawned at the same moment):
      // the one with the lower id keeps it.
      if (ball && !ball.held && m.id < myId) ball = null;
    }
  }

  function onHandoff(m) {
    if (handled.has(m.handoffId)) {
      send({ type: 'ack', from: myId, to: m.from, handoffId: m.handoffId }); // sender may have missed our ack
      return;
    }
    if (Date.now() - m.sentAt > HANDOFF_TTL_MS) return; // too late: the sender is about to take it back
    if (ball) return; // don't acknowledge a handoff we cannot accept; sender will reclaim it

    handled.set(m.handoffId, performance.now());
    send({ type: 'ack', from: myId, to: m.from, handoffId: m.handoffId });

    refreshGeometry();
    const x = toLocalX(me, m.screenX);
    const y = clamp(toLocalY(me, m.screenY), RADIUS, view.h - RADIUS);
    ball = {
      x,
      y,
      vx: m.vx,
      vy: m.vy,
      held: false,
      hops: m.hops,
      entering: null,
    };
    // Entered through our left edge if the sender used its right edge, and vice versa.
    if (m.side === 'right' && x - RADIUS < 0) ball.entering = 'left';
    if (m.side === 'left' && x + RADIUS > view.w) ball.entering = 'right';
    lastHandoff = { role: 'received', hops: m.hops, screenX: m.screenX, screenY: m.screenY, vx: m.vx, vy: m.vy, localY: y };
    everSawBall = true;
    lastBallSeen = performance.now();
    pulse(m.side === 'right' ? 'left' : 'right');
  }

  function onAck(m) {
    if (!pending || pending.handoffId !== m.handoffId) return;
    const peer = peers.get(pending.to);
    if (peer) peer.hasBall = true;
    pending = null;
    lastBallSeen = performance.now();
  }

  /* ---------- the ball ---------- */

  function spawn() {
    const toTheRight = Math.random() < 0.5 ? 1 : -1;
    const angle = (Math.random() - 0.5) * 1.8; // roughly +-50 degrees off horizontal
    const speed = 420 + Math.random() * 200;
    ball = {
      x: view.w / 2,
      y: view.h / 2,
      vx: Math.cos(angle) * speed * toTheRight,
      vy: Math.sin(angle) * speed,
      held: false,
      hops: 0,
      entering: null,
    };
    ghost = null;
    pending = null;
    everSawBall = true;
    lastBallSeen = performance.now();
  }

  function resetBall() {
    send({ type: 'clear', from: myId }); // the others drop theirs first, so only one ball exists
    grab = null;
    spawn();
  }

  function stepBall(dt) {
    const b = ball;
    if (!b || b.held) return;
    const r = RADIUS;
    b.x += b.vx * dt;
    b.y += b.vy * dt;

    if (b.y - r < 0) {
      b.y = r;
      b.vy = Math.abs(b.vy) * RESTITUTION;
    } else if (b.y + r > view.h) {
      b.y = view.h - r;
      b.vy = -Math.abs(b.vy) * RESTITUTION;
    }

    // A ball that just came through a portal starts outside the viewport. It must not
    // bounce off the wall it came through until it is fully inside.
    if (b.entering === 'left' && b.x - r >= 0) b.entering = null;
    if (b.entering === 'right' && b.x + r <= view.w) b.entering = null;

    if (b.vx > 0 && b.entering !== 'right' && b.x + r >= view.w) hitSide('right');
    else if (b.vx < 0 && b.entering !== 'left' && b.x - r <= 0) hitSide('left');
  }

  // The frame where the leading edge of the ball touches a side wall.
  function hitSide(side) {
    const b = ball;
    const door = doors[side];
    if (door && inDoorway(door, me.y + b.y)) {
      beginHandoff(side, door);
      return;
    }
    if (side === 'right') {
      b.x = view.w - RADIUS;
      b.vx = -Math.abs(b.vx) * RESTITUTION;
    } else {
      b.x = RADIUS;
      b.vx = Math.abs(b.vx) * RESTITUTION;
    }
  }

  function beginHandoff(side, door) {
    const b = ball;
    const handoffId = makeId();
    const message = {
      type: 'handoff',
      handoffId,
      from: myId,
      to: door.peerId,
      side,
      sentAt: Date.now(),
      // the ball centre in shared desktop coordinates: the receiver converts it
      // into its own viewport, which is what lines the two windows up vertically
      screenX: me.x + b.x,
      screenY: me.y + b.y,
      vx: b.vx,
      vy: b.vy,
      hops: b.hops + 1,
    };

    // Everything below happens in one synchronous block. After it, `ball` is null,
    // so no later frame can reach this code again for the same ball.
    ghost = { x: b.x, y: b.y, vx: b.vx, vy: b.vy, born: performance.now() };
    pending = { handoffId, to: door.peerId, side, sentAt: performance.now(), ball: { ...b } };
    ball = null;
    lastHandoff = { role: 'sent', hops: message.hops, screenX: message.screenX, screenY: message.screenY, vx: b.vx, vy: b.vy };
    send(message);
    pulse(side);
  }

  function checkPending(now) {
    if (!pending || now - pending.sentAt < RECLAIM_MS) return;
    // No ack: the peer is gone or too slow. Take the ball back and bounce it off the wall.
    const b = pending.ball;
    if (pending.side === 'right') {
      b.x = view.w - RADIUS;
      b.vx = -Math.abs(b.vx) * RESTITUTION;
    } else {
      b.x = RADIUS;
      b.vx = Math.abs(b.vx) * RESTITUTION;
    }
    b.entering = null;
    ball = b;
    ghost = null;
    pending = null;
  }

  function stepGhost(dt, now) {
    if (!ghost) return;
    ghost.x += ghost.vx * dt;
    ghost.y += ghost.vy * dt;
    const gone = ghost.x - RADIUS > view.w || ghost.x + RADIUS < 0 || now - ghost.born > 1500;
    if (gone) ghost = null;
  }

  // If nobody has held the ball for a while, the lowest-id window puts a new one in play.
  function maybeRecover(now) {
    if (ball || pending) {
      lastBallSeen = now;
      return;
    }
    for (const peer of peers.values()) {
      if (peer.hasBall) {
        lastBallSeen = now;
        return;
      }
    }
    if (now - lastBallSeen < (everSawBall ? LOST_MS : FIRST_SPAWN_MS)) return;
    for (const id of peers.keys()) if (id < myId) return;
    spawn();
  }

  /* ---------- flicking ---------- */

  canvas.addEventListener(
    'pointerdown',
    (e) => {
      if (!ball || ball.entering || e.button !== 0 || grab) return;
      if (Math.hypot(e.clientX - ball.x, e.clientY - ball.y) > RADIUS + 16) return;
      grab = {
        pointerId: e.pointerId,
        dx: ball.x - e.clientX,
        dy: ball.y - e.clientY,
        samples: [{ t: e.timeStamp, x: e.clientX, y: e.clientY }],
      };
      ball.held = true;
      ball.vx = 0;
      ball.vy = 0;
      try {
        canvas.setPointerCapture(e.pointerId);
      } catch (err) {
        /* synthetic pointers can refuse capture */
      }
      e.preventDefault();
    },
    { signal }
  );

  canvas.addEventListener(
    'pointermove',
    (e) => {
      if (!grab || e.pointerId !== grab.pointerId || !ball) return;
      grab.samples.push({ t: e.timeStamp, x: e.clientX, y: e.clientY });
      while (grab.samples.length > 2 && e.timeStamp - grab.samples[0].t > 110) grab.samples.shift();
      ball.x = clamp(e.clientX + grab.dx, RADIUS, view.w - RADIUS);
      ball.y = clamp(e.clientY + grab.dy, RADIUS, view.h - RADIUS);
    },
    { signal }
  );

  function releaseGrab(e) {
    if (!grab) return;
    const g = grab;
    grab = null;
    try {
      if (canvas.hasPointerCapture(g.pointerId)) canvas.releasePointerCapture(g.pointerId);
    } catch (err) {
      /* already released */
    }
    if (!ball) return;
    ball.held = false;
    const first = g.samples[0];
    const last = g.samples[g.samples.length - 1];
    const span = (last.t - first.t) / 1000;
    const stale = e && e.timeStamp !== undefined && e.timeStamp - last.t > 90; // user paused before letting go
    if (stale || g.samples.length < 2 || span < 0.008) return;
    let vx = (last.x - first.x) / span;
    let vy = (last.y - first.y) / span;
    const speed = Math.hypot(vx, vy);
    if (speed > MAX_SPEED) {
      vx *= MAX_SPEED / speed;
      vy *= MAX_SPEED / speed;
    }
    ball.vx = vx;
    ball.vy = vy;
  }

  canvas.addEventListener('pointerup', releaseGrab, { signal });
  canvas.addEventListener('pointercancel', releaseGrab, { signal });
  canvas.addEventListener('lostpointercapture', releaseGrab, { signal });
  window.addEventListener('blur', () => releaseGrab(null), { signal });

  resetBtn.addEventListener('click', resetBall, { signal });

  /* ---------- drawing ---------- */

  function drawBall(b, held) {
    ctx.save();
    ctx.shadowColor = 'rgba(255, 176, 0, 0.55)';
    ctx.shadowBlur = 20;
    ctx.fillStyle = '#ffb000';
    ctx.beginPath();
    ctx.arc(b.x, b.y, RADIUS, 0, Math.PI * 2);
    ctx.fill();
    ctx.shadowBlur = 0;
    ctx.fillStyle = 'rgba(255, 244, 214, 0.75)';
    ctx.beginPath();
    ctx.arc(b.x - RADIUS * 0.3, b.y - RADIUS * 0.32, RADIUS * 0.28, 0, Math.PI * 2);
    ctx.fill();
    if (held) {
      ctx.strokeStyle = '#36e2c4';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(b.x, b.y, RADIUS + 6, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();
  }

  function draw() {
    ctx.clearRect(0, 0, view.w, view.h);
    if (ghost) drawBall(ghost, false);
    if (ball) drawBall(ball, ball.held);
  }

  const edgeKey = { left: '', right: '' };

  function updateEdges() {
    ['left', 'right'].forEach((side) => {
      const door = doors[side];
      const node = edges[side];
      if (!door) {
        if (edgeKey[side] !== 'off') {
          edgeKey[side] = 'off';
          node.classList.remove('is-live');
        }
        return;
      }
      const top = Math.max(0, Math.round(door.top - me.y));
      const bottom = Math.min(view.h, Math.round(door.bottom - me.y));
      const key = `${top}:${bottom}`;
      if (edgeKey[side] !== key) {
        edgeKey[side] = key;
        node.style.top = `${top}px`;
        node.style.height = `${Math.max(0, bottom - top)}px`;
        node.classList.add('is-live');
      }
    });
  }

  function pulse(side) {
    const node = edges[side];
    node.classList.remove('pulse');
    void node.offsetWidth; // restart the animation
    node.classList.add('pulse');
  }
  Object.values(edges).forEach((node) =>
    node.addEventListener('animationend', () => node.classList.remove('pulse'), { signal })
  );

  /* ---------- HUD ---------- */

  const shortId = (id) => id.replace(/-/g, '').slice(0, 8);

  function setText(node, text, state) {
    if (node.textContent !== text) node.textContent = text;
    if (state !== undefined && node.dataset.state !== state) node.dataset.state = state;
  }

  function updateHud() {
    setText(hud.id, shortId(myId));
    const count = peers.size;
    setText(hud.peers, count ? `${count} connected` : 'searching...', count ? 'ok' : 'wait');
    ['left', 'right'].forEach((side) => {
      const door = doors[side];
      setText(hud[side], door ? `portal to ${shortId(door.peerId)}` : 'solid wall', door ? 'ok' : 'off');
    });
    let where = 'none, respawning';
    let state = 'wait';
    if (ball) [where, state] = [ball.held ? 'held' : 'in this window', 'ok'];
    else if (pending || [...peers.values()].some((p) => p.hasBall)) [where, state] = ['in the other window', 'ok'];
    setText(hud.ball, where, state);
    setText(hud.hops, String(ball ? ball.hops : lastHandoff ? lastHandoff.hops || 0 : 0));
    setText(
      hud.hint,
      count
        ? 'Flick the ball toward the glowing edge.'
        : 'Open this page in a second window and snap it beside this one.'
    );
  }

  /* ---------- main loop ---------- */

  function frame(t) {
    raf = requestAnimationFrame(frame);
    const dt = Math.min((t - lastT) / 1000, MAX_DT);
    lastT = t;

    refreshGeometry();
    purgePeers(t);
    stepBall(dt);
    stepGhost(dt, t);
    checkPending(t);
    maybeRecover(t);
    draw();
    updateEdges();
    if (t - lastHud > 120) {
      lastHud = t;
      updateHud();
    }
  }

  /* ---------- lifecycle ---------- */

  function teardown() {
    if (tornDown) return;
    tornDown = true;
    send({ type: 'bye', from: myId });
    cancelAnimationFrame(raf);
    clearInterval(beat);
    lifetime.abort(); // drops every listener registered with { signal }
    channel.close();
  }

  window.addEventListener('beforeunload', teardown, { signal });
  window.addEventListener('pagehide', teardown, { signal });
  window.addEventListener(
    'pageshow',
    (e) => {
      if (e.persisted) location.reload(); // restored from the back/forward cache after teardown
    },
    { signal }
  );

  window.addEventListener('resize', fitCanvas, { signal });

  fitCanvas();
  beat = setInterval(() => {
    refreshGeometry();
    send(boundsMessage());
    lastBroadcast.at = performance.now();
  }, HEARTBEAT_MS);
  send(boundsMessage());
  raf = requestAnimationFrame(frame);

  // Read-only peek used by the test run, opened with ?debug
  if (/[?&]debug\b/.test(location.search)) {
    window.portalTab = {
      state: () => ({
        id: myId,
        ball: ball && { x: ball.x, y: ball.y, vx: ball.vx, vy: ball.vy, hops: ball.hops, entering: ball.entering },
        ghost: Boolean(ghost),
        pending: Boolean(pending),
        peers: peers.size,
        doors: { left: Boolean(doors.left), right: Boolean(doors.right) },
        me,
        lastHandoff,
      }),
    };
  }
})();
