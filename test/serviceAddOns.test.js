const test = require('node:test');
const assert = require('node:assert/strict');

const Service = require('../src/models/Service');
const Category = require('../src/models/Category');
const { createServiceAsAdmin, updateServiceAsAdmin } = require('../src/controllers/serviceAdminController');

const SERVICE_ID = '507f1f77bcf86cd799439011';
const ADD_ON_ID = '507f191e810c19729de860ea';

function patch(target, key, value, t) {
  const original = target[key];
  target[key] = value;
  t.after(() => { target[key] = original; });
}

function responseHandler(handler, req) {
  return new Promise((resolve, reject) => {
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(body) { resolve({ statusCode: this.statusCode, body }); },
    };
    handler(req, res, (error) => error ? reject(error) : resolve(null));
  });
}

test('admin service creation rejects a non-list add-on payload', async (t) => {
  patch(Category, 'findById', async () => ({ _id: 'category-id' }), t);
  let createCalls = 0;
  patch(Service, 'create', async () => { createCalls += 1; }, t);

  await assert.rejects(responseHandler(createServiceAsAdmin, {
    user: { id: 'admin-id' },
    body: {
      name: 'Hair service',
      category: 'category-id',
      price: 100,
      duration: 30,
      recommendedAddOns: ADD_ON_ID,
    },
  }), (error) => error.statusCode === 400 && /list of at most 20/i.test(error.message));
  assert.equal(createCalls, 0);
});

test('admin service updates reject a self-referencing add-on', async () => {
  await assert.rejects(responseHandler(updateServiceAsAdmin, {
    params: { id: SERVICE_ID },
    body: { recommendedAddOns: [SERVICE_ID] },
  }), (error) => error.statusCode === 400 && /cannot include this service/i.test(error.message));
});

test('admin service updates reject unpublished add-on services', async (t) => {
  patch(Service, 'find', (filter) => {
    assert.deepEqual(filter, {
      _id: { $in: [ADD_ON_ID] },
      status: 'active',
      isActive: true,
      isAvailable: { $ne: false },
      isPublished: { $ne: false },
    });
    return {
      select() { return this; },
      lean: async () => [],
    };
  }, t);

  await assert.rejects(responseHandler(updateServiceAsAdmin, {
    params: { id: SERVICE_ID },
    body: { recommendedAddOns: [ADD_ON_ID] },
  }), (error) => error.statusCode === 400 && /active, published/i.test(error.message));
});
