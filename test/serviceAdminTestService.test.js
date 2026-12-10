const test = require('node:test');
const assert = require('node:assert/strict');

const Category = require('../src/models/Category');
const Provider = require('../src/models/Provider');
const Service = require('../src/models/Service');
const serviceAdminController = require('../src/controllers/serviceAdminController');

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

test('free test services store all selected active provider users', async (t) => {
  const providerUserIds = [
    '507f1f77bcf86cd799439011',
    '507f1f77bcf86cd799439012',
  ];
  let createdService;

  patch(Category, 'findById', async () => ({ _id: 'category-id' }), t);
  patch(Provider, 'find', (filter) => {
    assert.deepEqual(filter, {
      user: { $in: providerUserIds },
      status: { $in: ['active', 'approved'] },
    });
    return {
      select() { return this; },
      lean: async () => providerUserIds.map((user) => ({ user })),
    };
  }, t);
  patch(Service, 'create', async (data) => {
    createdService = { ...data, populate: async function () { return this; } };
    return createdService;
  }, t);

  const result = await responseHandler(serviceAdminController.createServiceAsAdmin, {
    user: { id: 'admin-user-id' },
    body: {
      name: 'Free Test Home Service',
      description: 'Temporary free test booking service.',
      category: 'category-id',
      price: 0,
      duration: 30,
      tags: ['test', 'free', 'free-test-booking'],
      provider: providerUserIds[0],
      providerIds: providerUserIds,
    },
  });

  assert.equal(result.statusCode, 201);
  assert.equal(createdService.provider, providerUserIds[0]);
  assert.notEqual(createdService.provider, 'admin-user-id');
  assert.deepEqual(createdService.testProviderUsers, providerUserIds);
});

test('free test services reject missing or invalid provider assignments', async (t) => {
  let createCalled = false;
  patch(Category, 'findById', async () => ({ _id: 'category-id' }), t);
  patch(Service, 'create', async () => { createCalled = true; }, t);

  await assert.rejects(
    responseHandler(serviceAdminController.createServiceAsAdmin, {
      user: { id: 'admin-user-id' },
      body: {
        name: 'Free Test Home Service',
        description: 'Temporary free test booking service.',
        category: 'category-id',
        price: 0,
        duration: 30,
        tags: ['free-test-booking'],
      },
    }),
    (error) => error.statusCode === 400
  );
  assert.equal(createCalled, false);
});

test('regular admin-created services keep their existing admin ownership', async (t) => {
  let createdService;
  patch(Category, 'findById', async () => ({ _id: 'category-id' }), t);
  patch(Service, 'create', async (data) => {
    createdService = { ...data, populate: async function () { return this; } };
    return createdService;
  }, t);

  await responseHandler(serviceAdminController.createServiceAsAdmin, {
    user: { id: 'admin-user-id' },
    body: {
      name: 'Regular Service',
      description: 'A regular service created by an admin.',
      category: 'category-id',
      price: 100,
      duration: 30,
    },
  });

  assert.equal(createdService.provider, 'admin-user-id');
});
