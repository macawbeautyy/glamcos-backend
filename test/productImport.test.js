/**
 * Shop products: Admin Panel edits stay live, stock keeps status in step,
 * website import adds, skips and updates without duplicates.
 *   ADMIN_TEST_MONGO_URI=mongodb://127.0.0.1:27092/product_import_test node --test test/productImport.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const MONGO = process.env.ADMIN_TEST_MONGO_URI;

test('shop products and website import', { skip: !MONGO && 'set ADMIN_TEST_MONGO_URI to run', timeout: 60000 }, async (t) => {
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-products';
  delete process.env.CLOUDINARY_CLOUD_NAME;
  const mongoose = require('mongoose');
  const express = require('express');
  await mongoose.connect(MONGO);
  await mongoose.connection.db.dropDatabase();
  const storage = require('../src/utils/cloudinaryUpload');
  const copied = [];
  storage.uploadToCloudinary = async (url) => {
    if (url.includes('broken')) throw new Error('not found');
    copied.push(url); return `https://res.example/${copied.length}.jpg`;
  };
  const routes = require('../src/routes');
  const { errorHandler } = require('../src/middleware/errorHandler');
  const User = require('../src/models/User');
  const Category = require('../src/models/Category');
  const Product = require('../src/models/Product');
  await Product.init();
  const app = express();
  app.use(express.json({ limit: '500kb' }));
  app.use('/api/v1', routes);
  app.use(errorHandler);
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  t.after(async () => { server.closeAllConnections?.(); server.close(); await mongoose.connection.db.dropDatabase(); await mongoose.disconnect(); });
  const make = (role) => User.create({ firstName: role, lastName: 'W', email: `${role}@example.test`, password: 'Str0ngPass99', role });
  const owner = await make('superadmin'); const customer = await make('user');
  const call = async (method, path, body, token = owner.getAdminToken()) => {
    const r = await fetch(base + path, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json() };
  };
  const hair = await Category.create({ name: 'Hair Care', type: 'product', createdBy: owner._id });
  const skin = await Category.create({ name: 'Skin Care', type: 'product', createdBy: owner._id });
  const home = await Category.create({ name: 'Hair cut', type: 'service', createdBy: owner._id });
  const count = async (c) => (await Category.findById(c._id)).productCount;

  // Editing a live product
  let r = await call('POST', '/products/admin-create', { name: 'Keratin Shampoo (500 ml)', description: 'A daily shampoo.', category: hair._id, price: 500, comparePrice: 700, stock: 5 });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const id = r.body.data._id;
  r = await call('PUT', `/products/${id}`, { price: 450, name: 'Keratin Shampoo 500 ml', category: skin._id, comparePrice: null });
  assert.equal(r.body.data.status, 'active', 'an admin edit stays live');
  assert.equal(r.body.data.comparePrice, null);
  assert.deepEqual([await count(hair), await count(skin)], [0, 1]);
  r = await call('PUT', `/products/${id}`, { stock: 0 });
  assert.equal(r.body.data.status, 'out_of_stock');
  r = await call('PUT', `/products/${id}`, { stock: 8 });
  assert.deepEqual([r.body.data.status, r.body.data.stock], ['active', 8]);
  // One product in several categories
  const shampoo = await Category.create({ name: 'Shampoo', type: 'product', createdBy: owner._id });
  r = await call('PUT', `/products/${id}`, { moreCategories: [shampoo._id, skin._id, home._id, 'nonsense'] });
  assert.deepEqual(r.body.data.moreCategories.map(String), [String(shampoo._id)], 'only other Shop categories are kept');
  assert.deepEqual([await count(shampoo), await count(skin)], [1, 1]);
  r = await call('GET', `/products?category=${shampoo._id}`);
  assert.equal(r.body.data.length, 1, 'found through its other category');
  r = await call('PUT', `/products/${id}`, { moreCategories: [] });
  assert.equal(await count(shampoo), 0);
  r = await call('PUT', `/products/${id}`, { price: 455 });
  assert.equal(r.body.data.price, 455);
  r = await call('PUT', `/products/${id}`, { price: 450 });
  r = await call('PUT', `/products/${id}`, { price: 0 });
  assert.equal(r.status, 400);

  // Import
  const row = (x) => ({ ref: x.externalId, category: String(hair._id), price: 300, description: 'Real text', images: [], ...x });
  const rows = [
    row({ externalId: 'woo:1', name: 'KERATIN shampoo – 500 ml', price: 400, images: ['http://shop.example/a.jpg'] }),
    row({ externalId: 'woo:2', name: 'Botox Mask', sku: 'bm-1', comparePrice: 350, stock: 4, images: ['https://shop.example/b.jpg', 'https://shop.example/broken.jpg', 'javascript:alert(1)'] }),
    row({ externalId: 'woo:3', name: 'No price', price: '' }),
    row({ externalId: 'woo:4', name: 'Wrong place', category: String(home._id) }),
    row({ externalId: 'woo:5', name: 'Uncounted Serum', trackInventory: false, comparePrice: 100 }),
    null,
  ];
  r = await call('POST', '/products/admin-import', { rows }, customer.getSignedToken());
  assert.equal(r.status, 403, 'customers cannot import');
  r = await call('POST', '/products/admin-import', { rows, dryRun: true });
  assert.deepEqual(r.body.data.results.slice(0, 3).map((x) => x.result), ['exists', 'new', 'new']);
  assert.equal(await Product.countDocuments(), 1, 'checking saves nothing');

  r = await call('POST', '/products/admin-import', { rows });
  assert.deepEqual(r.body.data.results.map((x) => x.result), ['skipped', 'added', 'failed', 'failed', 'added', 'failed'], JSON.stringify(r.body.data));
  const mask = await Product.findOne({ sku: 'BM-1' }).lean();
  assert.deepEqual([mask.status, mask.stock, mask.comparePrice, mask.images.length], ['draft', 4, 350, 2]);
  assert.equal(mask.images[1], 'https://shop.example/broken.jpg', 'a picture that cannot be copied keeps its link');
  assert.ok(mask.images[0].startsWith('https://res.example/'));
  assert.equal((await Product.findOne({ externalId: 'woo:5' })).comparePrice, null, 'an MRP below the price is dropped');

  // The same file again adds nothing; "update" changes details but not whether it is live
  r = await call('POST', '/products/admin-import', { rows: rows.slice(0, 2) });
  assert.deepEqual(r.body.data.results.map((x) => x.result), ['skipped', 'skipped']);
  await Product.updateOne({ _id: mask._id }, { brand: 'GLAMCOS' });
  r = await call('POST', '/products/admin-import', { rows: [row({ externalId: 'woo:1', name: 'Keratin Shampoo 500 ml', price: 410, stock: 9 }), row({ externalId: 'woo:2', name: 'Botox Mask', sku: 'BM-1', price: 320, stock: 1, description: '' })], onExisting: 'update', status: 'draft' });
  assert.deepEqual(r.body.data.results.map((x) => x.result), ['updated', 'updated'], JSON.stringify(r.body.data));
  const live = await Product.findById(id).lean();
  assert.deepEqual([live.status, live.price, live.externalId], ['active', 410, 'woo:1']);
  const again = await Product.findById(mask._id).lean();
  assert.deepEqual([again.brand, again.description, again.price], ['GLAMCOS', 'Real text', 320], 'empty details in the file are ignored');
  assert.equal(await Product.countDocuments(), 3);

  // A person says which Shop product a website product is, whatever it is called
  const { generateMissingDetails: standard } = require('../src/services/productDetailGenerator');
  const old = await Product.create({ name: 'Clossy Serum', description: 'Old', category: hair._id, seller: owner._id, price: 214, stock: 7, status: 'archived' });
  await Product.updateOne({ _id: old._id }, { ...standard({ name: 'Clossy hair serum' }).updates });
  const linked = row({ externalId: 'woo:9', productId: String(old._id), name: 'Glossy Hair Serum 100ml', price: 209, comparePrice: 295, trackInventory: false, activeIngredients: 'Vitamin E', hairType: ['Dry'] });
  r = await call('POST', '/products/admin-import', { rows: [linked] });
  assert.equal(r.body.data.results[0].result, 'skipped', 'nothing changes unless asked');
  r = await call('POST', '/products/admin-import', { rows: [linked, { ...linked, externalId: 'woo:10' }], onExisting: 'update' });
  assert.deepEqual(r.body.data.results.map((x) => x.result), ['updated', 'failed'], JSON.stringify(r.body.data));
  const fixed = await Product.findById(old._id).lean();
  assert.deepEqual([fixed.name, fixed.price, fixed.comparePrice, fixed.stock, fixed.trackInventory, fixed.status, fixed.externalId], ['Glossy Hair Serum 100ml', 209, 295, 7, true, 'archived', 'woo:9']);
  assert.deepEqual([fixed.activeIngredients, fixed.ingredients, fixed.benefits, fixed.howToUse], ['Vitamin E', null, null, null], 'made-up standard text is removed');
  await Product.deleteOne({ _id: old._id });

  // Drafts are hidden from customers until put live together
  const shop = async () => (await call('GET', '/products?inStock=true&limit=100')).body.data.map((p) => p.name).sort();
  assert.deepEqual(await shop(), ['Keratin Shampoo 500 ml']);
  const drafts = (await call('GET', '/products/admin/all?status=draft&limit=200')).body.data.map((p) => p._id);
  r = await call('PATCH', '/products/admin/bulk-status', { ids: drafts, status: 'active' });
  assert.equal(r.body.data.changed, 2);
  assert.deepEqual(await shop(), ['Botox Mask', 'Keratin Shampoo 500 ml', 'Uncounted Serum'], 'uncounted stock is still for sale');
  assert.equal(await count(hair), 3);

  // Standard texts can be taken off again without touching real ones
  const { generateMissingDetails } = require('../src/services/productDetailGenerator');
  const { updates } = generateMissingDetails({ name: 'Botox hair mask' });
  await Product.updateOne({ _id: mask._id }, { ...updates, howToUse: 'My own steps' });
  assert.equal((await call('GET', '/admin-maintenance/generated-details')).body.data.count, 1);
  await call('POST', '/admin-maintenance/clear-generated-details');
  const clean = await Product.findById(mask._id).lean();
  assert.deepEqual([clean.ingredients, clean.benefits, clean.howToUse], [null, null, 'My own steps']);
});
