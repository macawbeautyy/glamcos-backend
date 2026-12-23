/**
 * Self-service account deletion against a real MongoDB.
 *
 * Runs only when PARTNER_TEST_MONGO_URI points at a throwaway database, e.g.
 *   PARTNER_TEST_MONGO_URI=mongodb://127.0.0.1:27091/delete_test?directConnection=true node --test test/deleteAccount.test.js
 * The database is dropped at the start and end of the run.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const MONGO = process.env.PARTNER_TEST_MONGO_URI;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'test-refresh-secret';

test('two customers can delete their accounts one after another', { skip: !MONGO && 'set PARTNER_TEST_MONGO_URI to run' }, async (t) => {
  const mongoose = require('mongoose');
  const express = require('express');
  const jwt = require('jsonwebtoken');
  const config = require('../src/config/env');
  const routes = require('../src/routes');
  const { errorHandler } = require('../src/middleware/errorHandler');
  const User = require('../src/models/User');

  await mongoose.connect(MONGO);
  await mongoose.connection.db.dropDatabase();
  await User.syncIndexes();

  const app = express();
  app.use(express.json());
  app.use('/api/v1', routes);
  app.use(errorHandler);
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  t.after(async () => {
    server.close();
    await mongoose.connection.db.dropDatabase();
    await mongoose.disconnect();
  });

  const make = (n) => User.create({
    firstName: `User${n}`, lastName: 'Test', email: `user${n}@example.test`,
    phone: `+9198765432${n}0`, username: `user_${n}`, firebaseUid: `uid-${n}`, role: 'user', password: 'Password123!',
  });
  const del = (u) => fetch(`${base}/auth/me`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${jwt.sign({ id: u._id }, config.jwt.secret)}` },
    body: JSON.stringify({ reason: 'not_using' }),
  });

  const a = await make(1);
  const b = await make(2);

  const r1 = await del(a);
  assert.equal(r1.status, 200, await r1.text());
  const r2 = await del(b);
  assert.equal(r2.status, 200, `second deletion failed: ${await r2.text()}`);

  const after = await User.findById(b._id).lean();
  assert.equal(after.isDeleted, true);
  assert.equal(after.phone, undefined);
  assert.equal(after.firebaseUid, undefined);
  assert.equal(after.email, `deleted_${b._id}@deleted.macaw`);

  // The deleted token no longer works.
  const again = await del(b);
  assert.equal(again.status, 401);

  // A partner can only leave once no customer is waiting for them.
  const Provider = require('../src/models/Provider');
  const Booking = require('../src/models/Booking');
  const c = await make(3);
  const p = (await Provider.collection.insertOne({ user: c._id, status: 'active', isAvailable: true })).insertedId;
  const job = (await Booking.collection.insertOne({ provider: p, status: 'confirmed' })).insertedId;
  assert.equal((await del(c)).status, 409);
  assert.equal((await User.findById(c._id).lean()).isDeleted === true, false);
  await Booking.collection.updateOne({ _id: job }, { $set: { status: 'completed' } });
  assert.equal((await del(c)).status, 200);
  const gone = await Provider.collection.findOne({ _id: p });
  assert.equal(gone.isAvailable, false);
  assert.equal(gone.status, 'suspended');

  // The same phone can register again as a new customer.
  await User.create({ firstName: 'New', email: 'new@example.test', phone: '+919876543220', role: 'user', password: 'Password123!' });
});
