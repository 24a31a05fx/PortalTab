/* Geometry for lining two browser windows up on one screen.
   Pure functions, no DOM, so they can be run from node as well as the page. */
const PortalMath = (() => {
  'use strict';

  // Two windows count as "side by side" when their facing edges are this close
  // (OS borders and shadows leave small gaps, or overlap by a few pixels).
  const GAP_TOLERANCE = 48;
  // Shared vertical span needed before a doorway is worth drawing.
  const MIN_OVERLAP = 40;

  // Viewport rectangle in desktop coordinates. screenY is the top of the whole
  // window, so the toolbar/tab strip height (outer minus inner) is added to
  // get the top of the page area itself.
  function getBounds(win) {
    const chromeOffsetY = Math.max(0, win.outerHeight - win.innerHeight);
    return {
      x: win.screenX,
      y: win.screenY + chromeOffsetY,
      width: win.innerWidth,
      height: win.innerHeight,
    };
  }

  // Vertical stretch (desktop coordinates) that two windows have in common.
  function sharedSpan(a, b) {
    const top = Math.max(a.y, b.y);
    const bottom = Math.min(a.y + a.height, b.y + b.height);
    return bottom - top >= MIN_OVERLAP ? { top, bottom } : null;
  }

  // peers: [{ id, bounds }]. Returns the doorway on each side of `me`, or null.
  // A doorway is { peerId, top, bottom } with top/bottom in desktop coordinates.
  function findDoorways(me, peers) {
    const found = { left: null, right: null };
    for (const peer of peers) {
      const span = sharedSpan(me, peer.bounds);
      if (!span) continue;
      const size = span.bottom - span.top;

      const gapRight = peer.bounds.x - (me.x + me.width);
      if (Math.abs(gapRight) <= GAP_TOLERANCE && (!found.right || size > found.right.size)) {
        found.right = { peerId: peer.id, top: span.top, bottom: span.bottom, size };
      }

      const gapLeft = me.x - (peer.bounds.x + peer.bounds.width);
      if (Math.abs(gapLeft) <= GAP_TOLERANCE && (!found.left || size > found.left.size)) {
        found.left = { peerId: peer.id, top: span.top, bottom: span.bottom, size };
      }
    }
    return found;
  }

  // viewport <-> desktop
  const toScreenX = (bounds, localX) => bounds.x + localX;
  const toScreenY = (bounds, localY) => bounds.y + localY;
  const toLocalX = (bounds, screenX) => screenX - bounds.x;
  const toLocalY = (bounds, screenY) => screenY - bounds.y;

  // Is a point (desktop y) inside the doorway?
  const inDoorway = (door, screenY) => screenY >= door.top && screenY <= door.bottom;

  const clamp = (n, lo, hi) => Math.min(Math.max(n, lo), hi);

  return {
    GAP_TOLERANCE,
    MIN_OVERLAP,
    getBounds,
    sharedSpan,
    findDoorways,
    toScreenX,
    toScreenY,
    toLocalX,
    toLocalY,
    inDoorway,
    clamp,
  };
})();

if (typeof module !== 'undefined') module.exports = PortalMath;
