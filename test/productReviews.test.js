/**
 * Product reviews: who may write one, checks, and hiding from the Admin Panel.
 *   ADMIN_TEST_MONGO_URI=mongodb://127.0.0.1:27095/product_reviews node --test test/productReviews.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const MONGO = process.env.ADMIN_TEST_MONGO_URI;

test('product reviews', { skip: !MONGO && 'set ADMIN_TEST_MONGO_URI to run', timeout: 60000 }, async (t) => {
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-reviews';
  const mongoose = require('mongoose');
  const express = require('express');
  await mongoose.connect(MONGO);
  await mongoose.connection.db.dropDatabase();
  const User = require('../src/models/User');
  const Product = require('../src/models/Product');
  const Category = require('../src/models/Category');
  const Order = require('../src/models/Order');
  const Review = require('../src/models/Review');
  await Review.init();
  const app = express();
  app.use(express.json());
  app.use('/api/v1', require('../src/routes'));
  app.use(require('../src/middleware/errorHandler').errorHandler);
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  t.after(async () => { server.closeAllConnections?.(); server.close(); await mongoose.connection.db.dropDatabase(); await mongoose.disconnect(); });
  const person = (firstName, role) => User.create({ firstName, lastName: 'X', email: `${firstName}@example.test`.toLowerCase(), password: 'Str0ngPass99', role });
  const owner = await person('Owner', 'superadmin');
  const buyer = await person('Buyer');
  const other = await person('Other');
  const call = async (method, path, body, token) => {
    const r = await fetch(base + path, { method, headers: { ...(token && { Authorization: `Bearer ${token}` }), 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  const admin = owner.getAdminToken();
  const mine = buyer.getSignedToken();
  const cat = await Category.create({ name: 'Hair', type: 'product', createdBy: owner._id });
  const product = (name) => Product.create({ name, description: 'A long enough text', category: cat._id, price: 100, stock: 5, status: 'active', seller: owner._id });
  const [a, b] = await Promise.all([product('Shampoo'), product('Serum')]);
  const line = (p, status = 'pending') => ({ product: p._id, seller: owner._id, name: p.name, price: 100, quantity: 1, subtotal: 100, status });
  const order = await Order.create({
    user: buyer._id, items: [line(a), line(b)], itemsTotal: 200, total: 200, status: 'shipped', payment: { method: 'cod' },
    shippingAddress: { fullName: 'B', phone: '9800000001', line1: '1', city: 'Noida', state: 'UP', pincode: '201301' },
  });
  const full = { productId: a._id, rating: 4, title: ' Lovely ', comment: 'Soft hair', images: ['https://example.test/1.jpg'] };
  const post = (body, token = mine) => call('POST', '/reviews', body, token);

  // Not delivered yet, not signed in, or not the buyer.
  assert.equal((await post(full)).status, 403);
  assert.equal((await call('POST', '/reviews', full)).status, 401);
  assert.deepEqual((await call('GET', '/reviews/mine', null, mine)).body.data, []);

  // One parcel of two has arrived.
  order.items[0].status = 'delivered';
  await order.save();
  assert.deepEqual((await call('GET', '/reviews/mine', null, mine)).body.data.map((x) => x.name), ['Shampoo']);
  assert.equal((await post({ ...full, productId: b._id })).status, 403);
  assert.equal((await post(full, other.getSignedToken())).status, 403);

  // Checks on what was written.
  for (const bad of [{ rating: 0 }, { rating: 4.5 }, { rating: undefined }, { title: 'x'.repeat(121) }, { comment: { $gt: '' } }, { images: ['javascript:alert(1)'] }, { images: Array(6).fill(full.images[0]) }]) {
    assert.equal((await post({ ...full, ...bad })).status, 400, JSON.stringify(bad));
  }
  process.env.NODE_ENV = 'production';
  process.env.CLOUDINARY_CLOUD_NAME = 'macaw';
  assert.equal((await post(full)).status, 400); // a photo from elsewhere
  process.env.NODE_ENV = 'test';

  const made = await post(full);
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.equal(made.body.data.title, 'Lovely');
  assert.equal(made.body.data.isVerifiedPurchase, true);
  assert.equal((await post(full)).status, 409);
  const id = made.body.data._id;
  assert.equal((await call('GET', `/reviews/mine?productId=${a._id}`, null, mine)).body.data[0].review._id, id);

  assert.equal((await call('PUT', `/reviews/${id}`, { rating: 2 }, other.getSignedToken())).status, 403);
  const edited = await call('PUT', `/reviews/${id}`, { rating: 2, images: [] }, mine);
  assert.equal(edited.body.data.rating, 2);
  assert.equal(edited.body.data.comment, 'Soft hair');

  // Admin Panel.
  const shown = async () => (await call('GET', `/reviews/product/${a._id}`)).body.meta.pagination.total;
  const rating = async () => { await new Promise((done) => setTimeout(done, 300)); return (await Product.findById(a._id)).rating; };
  assert.equal(await rating(), 2);
  assert.equal((await call('GET', '/reviews/admin', null, mine)).status, 403);
  assert.equal((await call('PATCH', `/reviews/admin/${id}`, { status: 'hidden' }, mine)).status, 403);
  const list = await call('GET', '/reviews/admin?search=shamp&rating=2', null, admin);
  assert.equal(list.body.data[0].product.name, 'Shampoo');
  assert.equal(list.body.meta.counts.published, 1);
  assert.equal((await call('GET', '/reviews/admin?search=nothing', null, admin)).body.data.length, 0);
  assert.equal((await call('PATCH', `/reviews/admin/${id}`, { status: 'hidden' }, admin)).status, 200);
  assert.equal(await shown(), 0);
  assert.equal(await rating(), 0);
  await call('PUT', `/reviews/${id}`, { rating: 5 }, mine); // editing does not bring it back
  assert.equal(await shown(), 0);
  assert.equal((await call('PATCH', `/reviews/admin/${id}`, { status: 'published' }, admin)).status, 200);
  assert.equal(await shown(), 1);
  assert.equal((await call('DELETE', `/reviews/${id}`, null, other.getSignedToken())).status, 403);
  assert.equal((await call('DELETE', `/reviews/${id}`, null, mine)).status, 200);
  const again = (await Review.create({ product: a._id, user: other._id, rating: 1 }))._id;
  assert.equal((await call('DELETE', `/reviews/${again}`, null, admin)).status, 200);
  assert.equal(await rating(), 0);

  // A returned order can no longer be reviewed.
  order.status = 'returned';
  await order.save();
  assert.equal((await post(full)).status, 403);
});
