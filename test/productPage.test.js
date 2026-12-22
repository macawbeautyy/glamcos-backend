/**
 * Product page parts: saving, checks, sizes that point at each other, review bars.
 *   ADMIN_TEST_MONGO_URI=mongodb://127.0.0.1:27095/product_page node --test test/productPage.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const MONGO = process.env.ADMIN_TEST_MONGO_URI;

test('product page', { skip: !MONGO && 'set ADMIN_TEST_MONGO_URI to run', timeout: 60000 }, async (t) => {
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
  const Category = require('../src/models/Category');
  const Review = require('../src/models/Review');
  const cat = await Category.create({ name: 'Hair', type: 'product', createdBy: owner._id });
  const add = async (name, extra) => {
    const r = await call('POST', '/products/admin-create', { name, description: 'A long enough text', category: cat._id, price: 100, stock: 5, ...extra }, admin);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.data._id;
  };
  const get = async (id) => (await call('GET', `/products/${id}`)).body.data;
  const sizes = async (id) => (await get(id)).otherSizes.map((x) => x._id).sort();
  const put = (id, body, token = admin) => call('PUT', `/products/${id}`, body, token);

  const a = await add('Shampoo 300ml', { keyIngredients: [{ name: 'Shea', text: 'Soft', image: '' }] });
  const b = await add('Shampoo 500ml');
  const c = await add('Shampoo 1000ml', { otherSizes: [b] });
  assert.equal((await get(a)).keyIngredients[0].name, 'Shea');
  assert.deepEqual(await sizes(b), [c]);

  // Joining all three makes each list the other two; taking one out empties its list.
  assert.equal((await put(a, { otherSizes: [b, c, a] })).status, 200);
  assert.deepEqual(await sizes(a), [b, c].sort());
  assert.deepEqual(await sizes(b), [a, c].sort());
  assert.deepEqual(await sizes(c), [a, b].sort());
  await put(a, { otherSizes: [b] });
  assert.deepEqual(await sizes(b), [a]);
  assert.deepEqual(await sizes(c), []);
  await put(b, { status: 'draft' });
  assert.deepEqual(await sizes(a), []);

  const good = { steps: [{ text: 'Wet hair', image: 'https://example.test/1.jpg' }], faqs: [{ question: 'Daily?', answer: 'Yes' }], aboutImage: 'https://example.test/a.jpg', video: 'https://example.test/v.mp4' };
  assert.equal((await put(a, good)).status, 200);
  const saved = await get(a);
  assert.equal(saved.steps[0].text, 'Wet hair');
  assert.equal(saved.faqs[0].answer, 'Yes');
  assert.equal(saved.video, good.video);
  assert.equal(saved.keyIngredients.length, 1); // untouched

  assert.equal((await put(a, { video: 'javascript:alert(1)' })).status, 400);
  assert.equal((await put(a, { faqs: [{ question: 'No answer' }] })).status, 400);
  assert.equal((await put(a, { steps: 'x' })).status, 400);
  assert.equal((await put(a, { faqs: [] }, customer.getSignedToken())).status, 403);

  await Review.create({ product: a, user: customer._id, rating: 4, comment: 'Good' });
  const reviews = (await call('GET', `/reviews/product/${a}`)).body;
  assert.equal(reviews.meta.distribution['4'], 1);
  assert.equal(reviews.meta.pagination.total, 1);
  await new Promise((done) => setTimeout(done, 300));
  assert.equal((await get(a)).rating, 4);
});
