const test = require('node:test');
const assert = require('node:assert/strict');

const Category = require('../src/models/Category');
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

test('free test services can be created without selecting providers', async (t) => {
  let createdService;

  patch(Category, 'findById', async () => ({ _id: 'category-id' }), t);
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
    },
  });

  assert.equal(result.statusCode, 201);
  assert.equal(createdService.provider, 'admin-user-id');
  assert.deepEqual(createdService.testProviderUsers, []);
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
