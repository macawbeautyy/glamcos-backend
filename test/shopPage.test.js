/**
 * Shop page: defaults, admin edits, hidden items, who may edit.
 *   ADMIN_TEST_MONGO_URI=mongodb://127.0.0.1:27095/shop_page node --test test/shopPage.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const MONGO = process.env.ADMIN_TEST_MONGO_URI;

test('shop page', { skip: !MONGO && 'set ADMIN_TEST_MONGO_URI to run', timeout: 60000 }, async (t) => {
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-shop-page';
  const mongoose = require('mongoose');
  const express = require('express');
  await mongoose.connect(MONGO);
  await mongoose.connection.db.dropDatabase();
  const User = require('../src/models/User');
  const app = express();
  app.use(express.json());
  app.use('/api/v1', require('../src/routes'));
  app.use(require('../src/middleware/errorHandler').errorHandler);
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  t.after(async () => { server.closeAllConnections?.(); server.close(); await mongoose.connection.db.dropDatabase(); await mongoose.disconnect(); });
  const owner = await User.create({ firstName: 'O', lastName: 'W', email: 'o@example.test', password: 'Str0ngPass99', role: 'superadmin' });
  const customer = await User.create({ firstName: 'C', lastName: 'U', email: 'c@example.test', password: 'Str0ngPass99' });
  const call = async (method, path, body, token) => {
    const r = await fetch(base + path, { method, headers: { ...(token && { Authorization: `Bearer ${token}` }), 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  const admin = owner.getAdminToken();
  const page = async () => (await call('GET', '/shop-page')).body.data;
  const save = (body) => call('PUT', '/shop-page/admin', body, admin);

  const first = await page();
  assert.equal(first.concerns.length, 5);
  assert.equal(first.ingredients.length, 5);
  assert.deepEqual(first.reels, []);

  assert.equal((await call('PUT', '/shop-page/admin', { reels: [] })).status, 401);
  assert.equal((await call('PUT', '/shop-page/admin', { reels: [] }, customer.getSignedToken())).status, 403);
  assert.equal((await call('GET', '/shop-page/admin', null, customer.getSignedToken())).status, 403);

  // Hiding one concern leaves the ingredients on their defaults.
  let r = await save({ concerns: first.concerns.map((c, i) => ({ ...c, isActive: i !== 0 })) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.data.concerns.length, 5);
  assert.equal((await page()).concerns.length, 4);
  assert.equal((await page()).ingredients.length, 5);

  assert.equal((await save({ reels: [{ title: 'No video' }] })).status, 400);
  assert.equal((await save({ reels: [{ title: 'Bad link', video: 'javascript:alert(1)' }] })).status, 400);
  assert.equal((await save({ concerns: [{ name: 'Bad colour', color: 'red' }] })).status, 400);
  assert.equal((await save({})).status, 400);
  const id = String(new mongoose.Types.ObjectId());
  r = await save({ reels: [
    { title: 'Shiny hair', video: 'https://res.cloudinary.com/x/video/upload/v1/reels/a.mp4', products: [id, 'nope'] },
    { title: 'Hidden', video: 'https://example.test/b.mp4', isActive: false },
  ] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const [reel, ...rest] = (await page()).reels;
  assert.equal(rest.length, 0);
  assert.ok(reel.key);
  assert.equal(reel.cover, 'https://res.cloudinary.com/x/video/upload/v1/reels/a.jpg');
  assert.deepEqual(reel.products, [id]);

  // Emptying a list keeps it empty, and a hidden section sends nothing.
  await save({ ingredients: [] });
  assert.deepEqual((await page()).ingredients, []);
  await save({ show: { reels: false } });
  assert.deepEqual((await page()).reels, []);
  assert.equal((await page()).show.concerns, true);
  await save({ trust: { title: 'Trusted', points: ['One', 'Two'] }, help: { title: 'Help', line: '' } });
  assert.deepEqual((await page()).trust, { title: 'Trusted', points: ['One', 'Two'] });
});
