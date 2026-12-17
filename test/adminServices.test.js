/**
 * Admin service editor: fields saved, publish/unpublish/duplicate, MRP check.
 *   ADMIN_TEST_MONGO_URI=mongodb://127.0.0.1:27095/admin_services node --test test/adminServices.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const MONGO = process.env.ADMIN_TEST_MONGO_URI;

test('admin service editor', { skip: !MONGO && 'set ADMIN_TEST_MONGO_URI to run', timeout: 60000 }, async (t) => {
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-services';
  const mongoose = require('mongoose');
  const express = require('express');
  await mongoose.connect(MONGO);
  await mongoose.connection.db.dropDatabase();
  const routes = require('../src/routes');
  const { errorHandler } = require('../src/middleware/errorHandler');
  const User = require('../src/models/User');
  const Category = require('../src/models/Category');
  const app = express();
  app.use(express.json());
  app.use('/api/v1', routes);
  app.use(errorHandler);
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  t.after(async () => { server.closeAllConnections?.(); server.close(); await mongoose.connection.db.dropDatabase(); await mongoose.disconnect(); });
  const owner = await User.create({ firstName: 'O', lastName: 'W', email: 'o@example.test', password: 'Str0ngPass99', role: 'superadmin' });
  const token = owner.getAdminToken();
  const call = async (method, path, body) => {
    const r = await fetch(base + path, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json() };
  };
  const cat = await Category.create({ name: 'Skin', slug: 'skin', createdBy: owner._id });

  let r = await call('POST', '/services/admin/create', { name: 'Glow facial', description: 'A facial for glowing skin.', category: cat._id, price: 999, comparePrice: 799, duration: 60 });
  assert.equal(r.status, 400, 'MRP below price refused');
  r = await call('POST', '/services/admin/create', {
    name: 'Glow facial', description: 'A facial for glowing skin.', category: cat._id, price: 999, comparePrice: 1299, duration: 60,
    shortDescription: 'Fruit facial', serviceType: 'Hydrating', pressureLabel: 'Gentle', genderEligibility: 'women', availableCities: ['Pune', ' Pune ', 'Mumbai'], isAvailable: true,
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const svc = r.body.data;
  assert.equal(svc.isPublished, false, 'new services start hidden');
  assert.equal(svc.comparePrice, 1299);
  assert.equal(svc.serviceType, 'Hydrating');
  assert.deepEqual(svc.availableCities, ['Pune', 'Mumbai']);

  r = await call('PUT', `/services/admin/${svc._id}`, { comparePrice: 500 });
  assert.equal(r.status, 400);
  r = await call('PUT', `/services/admin/${svc._id}`, { shortDescription: 'Fruit facial, 60 min', genderEligibility: 'both' });
  assert.equal(r.body.data.shortDescription, 'Fruit facial, 60 min');

  r = await call('POST', `/services/admin/${svc._id}/publish`);
  assert.equal(r.body.data.isPublished, true);
  r = await call('POST', `/services/admin/${svc._id}/unpublish`);
  assert.equal(r.body.data.isPublished, false);
  r = await call('POST', `/services/admin/${svc._id}/duplicate`);
  assert.equal(r.status, 201);
  assert.equal(r.body.data.name, 'Glow facial (copy)');
  assert.equal(r.body.data.isPublished, false);
  assert.notEqual(r.body.data.slug, svc.slug);
});
