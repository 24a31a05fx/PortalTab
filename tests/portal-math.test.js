'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const PortalMath = require('../portal-math.js');

test('getBounds converts the browser window top to the page viewport top', () => {
  assert.deepEqual(
    PortalMath.getBounds({
      screenX: 120,
      screenY: 40,
      outerHeight: 720,
      innerHeight: 640,
      innerWidth: 900,
    }),
    { x: 120, y: 120, width: 900, height: 640 }
  );
});

test('getBounds never applies a negative chrome offset', () => {
  assert.equal(
    PortalMath.getBounds({
      screenX: 0, screenY: 30, outerHeight: 600, innerHeight: 620, innerWidth: 800,
    }).y,
    30
  );
});

test('findDoorways detects right and left neighbors with vertical offset', () => {
  const a = { x: 0, y: 80, width: 800, height: 600 };
  const b = { x: 800, y: 120, width: 800, height: 600 };
  assert.deepEqual(
    PortalMath.findDoorways(a, [{ id: 'B', bounds: b }]),
    { left: null, right: { peerId: 'B', top: 120, bottom: 680, size: 560 } }
  );
  assert.equal(
    PortalMath.findDoorways(b, [{ id: 'A', bounds: a }]).left.peerId,
    'A'
  );
});

test('findDoorways rejects distant, non-overlapping, and undersized overlaps', () => {
  const me = { x: 0, y: 0, width: 800, height: 600 };
  assert.equal(
    PortalMath.findDoorways(me, [{ id: 'far', bounds: { x: 900, y: 0, width: 800, height: 600 } }]).right,
    null
  );
  assert.equal(
    PortalMath.findDoorways(me, [{ id: 'low', bounds: { x: 800, y: 600, width: 800, height: 600 } }]).right,
    null
  );
  assert.equal(
    PortalMath.findDoorways(me, [{ id: 'tiny', bounds: { x: 800, y: 565, width: 800, height: 600 } }]).right,
    null
  );
});

test('coordinate conversion preserves desktop position across a vertical offset', () => {
  const sender = { x: 0, y: 80 };
  const receiver = { x: 800, y: 120 };
  const localY = 200.9;
  const screenY = PortalMath.toScreenY(sender, localY);
  assert.equal(screenY, 280.9);
  assert.ok(Math.abs(PortalMath.toLocalY(receiver, screenY) - 160.9) < 1e-9);
});

test('doorway containment includes its endpoints', () => {
  const door = { top: 120, bottom: 680 };
  assert.equal(PortalMath.inDoorway(door, 120), true);
  assert.equal(PortalMath.inDoorway(door, 680), true);
  assert.equal(PortalMath.inDoorway(door, 681), false);
});
