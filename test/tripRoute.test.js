const test = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');
const { tripRoute, decode, metresOffRoad } = require('../src/services/tripRoute');

// A real road near Kangra.
const PATH = 'mo|bEqiopMqDa@u@bCgC|@cKmAcDsC@yAxEuBtAoDhE_DjEwJ?aRw@wBQsKlDa[tCmCe@{H}LiGuBeCyVet@kJ}IoEiImM}JwQnWcEdBcPjEua@jDpAyBUiA';
const from = { lat: 32.0999, lng: 76.2692 };
const to = { lat: 32.1237, lng: 76.2971 };

test('reads a road and how far a position is from it', () => {
  const p = decode(PATH);
  assert.ok(Math.abs(p[0][0] - from.lat) < 0.001 && Math.abs(p.at(-1)[1] - to.lng) < 0.001);
  assert.ok(metresOffRoad(p, { lat: p[9][0], lng: p[9][1] }) < 1);
  assert.ok(metresOffRoad(p, { lat: 32.15, lng: 76.2 }) > 3000);
});

test('asks Google once per trip, again only off the road, and never breaks', async (t) => {
  let calls = 0; let sent; let broken = false;
  t.mock.method(axios, 'post', async (_, body, opts) => {
    calls += 1; sent = { body, opts };
    if (broken) throw Object.assign(new Error('x'), { response: { status: 403 } });
    return { data: { routes: [{ polyline: { encodedPolyline: PATH }, distanceMeters: 6198, duration: '544s' }] } };
  });
  let now = 1e12;
  t.mock.method(Date, 'now', () => now);

  delete process.env.GOOGLE_ROUTES_API_KEY;
  assert.equal(await tripRoute('a', from, to), null);
  assert.equal(calls, 0, 'no key, no question');

  process.env.GOOGLE_ROUTES_API_KEY = 'test-key';
  t.after(() => { delete process.env.GOOGLE_ROUTES_API_KEY; });
  const [one, two] = await Promise.all([tripRoute('a', from, to), tripRoute('a', from, to)]);
  assert.deepEqual(one, { path: PATH, metres: 6198, seconds: 544 });
  assert.deepEqual(two, one);
  assert.equal(calls, 1, 'both apps asking together is one question');
  assert.equal(sent.body.routingPreference, 'TRAFFIC_UNAWARE');

  const mid = decode(PATH)[12];
  now += 10 * 60000;
  await tripRoute('a', { lat: mid[0], lng: mid[1] }, to);
  assert.equal(calls, 1, 'further along the same road');
  const off = { lat: 32.15, lng: 76.2 };
  await tripRoute('a', off, to);
  await tripRoute('a', off, to);
  assert.equal(calls, 2, 'left the road: asked again, once a minute at most');
  now += 61000; broken = true;
  assert.equal((await tripRoute('a', off, to)).metres, 6198, 'Google down: keeps the last road');
  assert.equal(await tripRoute('b', from, to), null);
});
