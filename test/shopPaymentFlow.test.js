/**
 * Shop orders paid online are only "placed" once the payment is verified.
 *
 * Needs a throwaway MongoDB replica set (orders use transactions), e.g.
 *   SHOP_TEST_MONGO_URI=mongodb://127.0.0.1:27094/shop_test?directConnection=true node --test test/shopPaymentFlow.test.js
 * The database is dropped at the start and end of the run.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const MONGO = process.env.SHOP_TEST_MONGO_URI;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'test-refresh-secret';
process.env.RAZORPAY_KEY_SECRET = 'test-razorpay-secret';

test('online shop orders: cancel releases stock and keeps the bag, late success revives', { skip: !MONGO && 'set SHOP_TEST_MONGO_URI to run' }, async (t) => {
  const mongoose = require('mongoose');
  const express = require('express');
  const jwt = require('jsonwebtoken');
  const config = require('../src/config/env');
  const routes = require('../src/routes');
  const { errorHandler } = require('../src/middleware/errorHandler');
  const User = require('../src/models/User');
  const Product = require('../src/models/Product');
  const Cart = require('../src/models/Cart');
  const Order = require('../src/models/Order');
  const { Notif } = require('../src/services/notifications');

  // Count "order placed" notifications instead of sending them.
  const placed = [];
  const original = Notif.orderPlaced;
  Notif.orderPlaced = async (userId, data) => { placed.push(String(data.orderNumber)); };

  await mongoose.connect(MONGO);
  await mongoose.connection.db.dropDatabase();
  await Promise.all([User.syncIndexes(), Order.syncIndexes(), Cart.syncIndexes()]);

  const app = express();
  app.use(express.json());
  app.use('/api/v1', routes);
  app.use(errorHandler);
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  t.after(async () => {
    Notif.orderPlaced = original;
    server.close();
    await mongoose.connection.db.dropDatabase();
    await mongoose.disconnect();
  });

  const seller = await User.create({ firstName: 'Shop', lastName: 'Owner', email: 'seller@example.test', role: 'admin', password: 'Password123!' });
  const buyer = await User.create({ firstName: 'Buyer', lastName: 'Test', email: 'buyer@example.test', phone: '+919876500001', role: 'user', password: 'Password123!' });
  const product = await Product.create({
    name: 'Face wash', description: 'Test product', category: new mongoose.Types.ObjectId(), seller: seller._id,
    price: 299, stock: 5, trackInventory: true, status: 'active', isActive: true,
  });
  const fillCart = () => Cart.findOneAndUpdate(
    { user: buyer._id },
    { items: [{ product: product._id, seller: seller._id, name: 'Face wash', price: 299, quantity: 1 }] },
    { upsert: true, new: true },
  );

  const auth = { 'Content-Type': 'application/json', Authorization: `Bearer ${jwt.sign({ id: buyer._id }, config.jwt.secret)}` };
  const call = async (method, path, body) => {
    const r = await fetch(base + path, { method, headers: auth, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json() };
  };
  const shippingAddress = { fullName: 'Buyer Test', phone: '+919876500001', line1: 'Flat 1', city: 'Noida', state: 'UP', pincode: '201309' };
  const stock = async () => (await Product.findById(product._id).lean()).stock;
  const cartCount = async () => ((await Cart.findOne({ user: buyer._id }).lean())?.items || []).length;

  // 1. Online order: created, stock reserved, bag kept, nobody told yet.
  await fillCart();
  const created = await call('POST', '/orders', { shippingAddress, paymentMethod: 'razorpay' });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const order = created.body.data;
  assert.equal(await stock(), 4);
  assert.equal(await cartCount(), 1, 'bag must stay until the payment succeeds');
  assert.deepEqual(placed, [], 'no "order placed" notification before payment');

  // 2. Payment cancelled: order cancelled, stock back, hidden from My orders.
  const failed = await call('POST', '/payments/razorpay/failed', { orderId: order._id, reason: 'Payment cancelled' });
  assert.equal(failed.status, 200, JSON.stringify(failed.body));
  const afterFail = await Order.findById(order._id).lean();
  assert.equal(afterFail.status, 'cancelled');
  assert.equal(afterFail.payment.status, 'failed');
  assert.equal(await stock(), 5);
  assert.equal(await cartCount(), 1);
  const mine = await call('GET', '/orders/my-orders');
  assert.equal(mine.status, 200);
  assert.equal(mine.body.data.length, 0, 'cancelled unpaid order must not show in My orders');

  // 3. The payment succeeds late: verification brings the order back.
  const rzpOrderId = 'order_test_1';
  await Order.updateOne({ _id: order._id }, { 'payment.razorpayOrderId': rzpOrderId });
  const paymentId = 'pay_test_1';
  const signature = crypto.createHmac('sha256', process.env.RAZORPAY_KEY_SECRET).update(`${rzpOrderId}|${paymentId}`).digest('hex');
  const verified = await call('POST', '/payments/razorpay/verify', { razorpayOrderId: rzpOrderId, razorpayPaymentId: paymentId, razorpaySignature: signature });
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  const afterPay = await Order.findById(order._id).lean();
  assert.equal(afterPay.status, 'confirmed');
  assert.equal(afterPay.payment.status, 'paid');
  assert.equal(await stock(), 4, 'stock taken again for the revived order');
  assert.equal(await cartCount(), 0, 'bag emptied once paid');
  assert.deepEqual(placed, [order.orderNumber], 'one "order placed" notification after payment');
  assert.equal((await call('GET', '/orders/my-orders')).body.data.length, 1);

  // 4. Cash on delivery is placed straight away and empties the bag.
  await fillCart();
  const cod = await call('POST', '/orders', { shippingAddress, paymentMethod: 'cod' });
  assert.equal(cod.status, 201, JSON.stringify(cod.body));
  assert.equal(await cartCount(), 0);
  assert.equal(placed.length, 2);
});
