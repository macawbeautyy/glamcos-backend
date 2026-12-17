const test = require('node:test');
const assert = require('node:assert/strict');

// Partner money is covered by test/partnerMoney.test.js against a real
// database; here its database calls are replaced so these model mocks hold.
const partnerMoney = require('../src/services/partnerMoney');
Object.assign(partnerMoney, {
  computeSplit: async () => ({ grossPaise: 0, platformSharePaise: 0, partnerEarningPaise: 0 }),
  reserveCover: async () => true,
  releaseCover: async () => 0,
  settleCompletedBooking: async () => null,
  moneyOf: async () => null,
  settings: async () => ({ requireCompletionCode: false, partnerReleaseCutoffHours: 2, holdDays: 3 }),
});
Object.assign(require('../src/services/serviceCode'), {
  codeFor: async () => '1234',
  checkCode: async () => ({ ok: true }),
});

const ServiceArea = require('../src/models/ServiceArea');
const ServiceAreaConfig = require('../src/models/ServiceAreaConfig');
const Provider = require('../src/models/Provider');
const Service = require('../src/models/Service');
const Booking = require('../src/models/Booking');
const BookingReservation = require('../src/models/BookingReservation');
const polygon = require('../src/utils/polygon');
const serviceAreas = require('../src/services/serviceAreas');
const bookingController = require('../src/controllers/bookingController');
const serviceAreaController = require('../src/controllers/serviceAreaController');
const providerController = require('../src/controllers/providerController');
const serviceAreaRoutes = require('../src/routes/serviceAreaRoutes');
const providerRoutes = require('../src/routes/providerRoutes');
const rootRoutes = require('../src/routes');
const { Notif } = require('../src/services/notifications');

const zoneId = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const serviceId = '507f1f77bcf86cd799439011';
const validZone = {
  type: 'Polygon',
  coordinates: [
    [[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]],
    [[4, 4], [6, 4], [6, 6], [4, 6], [4, 4]],
  ],
};

function patch(target, key, value, t) {
  const original = target[key];
  target[key] = value;
  t.after(() => { target[key] = original; });
}

function modelQuery(value) {
  return {
    select() { return this; },
    lean: async () => value,
  };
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

function setCoverageMocks(t, enabled, zones = [{ _id: zoneId, name: 'Central', boundary: validZone }]) {
  patch(ServiceArea, 'find', () => modelQuery(zones), t);
  patch(ServiceAreaConfig, 'findOne', () => modelQuery({ isEnabled: enabled }), t);
}

function activeService(serviceArea = 'on_site') {
  return {
    _id: serviceId,
    name: 'Cleaning',
    price: 100,
    duration: 30,
    status: 'active',
    isActive: true,
    isAvailable: true,
    isPublished: true,
    serviceArea,
    tags: [],
  };
}

test('validates closed polygons, holes, and rejects malformed geometry', () => {
  assert.equal(polygon.isValidPolygon(validZone), true);
  assert.equal(polygon.pointInPolygon([2, 2], validZone), true);
  assert.equal(polygon.pointInPolygon([5, 5], validZone), false);
  assert.equal(polygon.pointInPolygon([20, 20], validZone), false);

  const openRing = { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 1]]] };
  const selfIntersecting = {
    type: 'Polygon',
    coordinates: [[[0, 0], [2, 2], [0, 2], [2, 0], [0, 0]]],
  };
  const holeOutside = {
    type: 'Polygon',
    coordinates: [
      [[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]],
      [[11, 11], [12, 11], [12, 12], [11, 12], [11, 11]],
    ],
  };

  assert.equal(polygon.isValidPolygon(openRing), false);
  assert.equal(polygon.isValidPolygon(selfIntersecting), false);
  assert.equal(polygon.isValidPolygon(holeOutside), false);
  assert.equal(polygon.isValidPolygon({
    type: 'Polygon',
    coordinates: [[[0, 0], ['1', 0], [1, 1], [0, 1], [0, 0]]],
  }), false);
});

test('service-area model enforces polygon validation', async () => {
  const valid = new ServiceArea({ name: 'Central', boundary: validZone });
  await valid.validate();

  const invalid = new ServiceArea({
    name: 'Broken',
    boundary: { type: 'Polygon', coordinates: [] },
  });
  await assert.rejects(invalid.validate(), /Boundary must be a valid Polygon/);
});

test('coverage config cannot be enabled without a valid active area', async (t) => {
  patch(ServiceArea, 'find', () => modelQuery([{ boundary: { type: 'Polygon', coordinates: [] } }]), t);
  await assert.rejects(serviceAreas.setCoverageEnabled(true), /Activate at least one service area/);
});

test('last-zone deactivation disables launch coverage but other active zones retain it', async (t) => {
  let activeArea = null;
  let update;
  patch(ServiceArea, 'exists', async () => activeArea, t);
  patch(ServiceAreaConfig, 'findOneAndUpdate', async (...args) => { update = args; }, t);

  assert.equal(await serviceAreas.disableCoverageIfNoActiveAreas(), true);
  assert.deepEqual(update[1], { $set: { isEnabled: false } });

  activeArea = { _id: zoneId };
  update = undefined;
  assert.equal(await serviceAreas.disableCoverageIfNoActiveAreas(), false);
  assert.equal(update, undefined);
});

test('public config and coverage check are available without admin authentication', async (t) => {
  setCoverageMocks(t, true);
  const config = await responseHandler(serviceAreaController.getConfig, {});
  const check = await responseHandler(serviceAreaController.checkCoverage, {
    body: { lat: 2, lng: 2 },
  });

  assert.equal(config.body.data.isEnabled, true);
  assert.equal(check.body.data.available, true);
  assert.deepEqual(check.body.data.zones.map((area) => area._id), [zoneId]);
});

test('deactivating the last area through the admin controller disables coverage', async (t) => {
  const area = {
    _id: zoneId,
    isActive: true,
    boundary: validZone,
    save: async function () {},
  };
  let update;
  patch(ServiceArea, 'findById', async () => area, t);
  patch(ServiceArea, 'exists', async () => null, t);
  patch(ServiceAreaConfig, 'findOne', () => modelQuery({ isEnabled: true }), t);
  patch(ServiceAreaConfig, 'findOneAndUpdate', async (...args) => { update = args; }, t);

  const result = await responseHandler(serviceAreaController.setActive, {
    params: { id: zoneId },
    body: { isActive: false },
  });

  assert.equal(result.body.data.isActive, false);
  assert.deepEqual(update[1], { $set: { isEnabled: false } });
});

test('failed activation restores the area and previous coverage setting', async (t) => {
  const area = {
    _id: zoneId,
    isActive: false,
    boundary: validZone,
    save: async function () {},
  };
  let saveCalls = 0;
  let configUpdates = [];
  area.save = async function () {
    saveCalls += 1;
    if (saveCalls === 1) return;
  };
  patch(ServiceArea, 'findById', async () => area, t);
  patch(ServiceArea, 'exists', async () => null, t);
  patch(ServiceArea, 'find', () => modelQuery([{ boundary: validZone }]), t);
  patch(ServiceAreaConfig, 'findOne', () => modelQuery({ isEnabled: false }), t);
  patch(ServiceAreaConfig, 'findOneAndUpdate', async (...args) => {
    configUpdates.push(args[1]);
    if (configUpdates.length === 1) throw new Error('config write failed');
  }, t);

  await assert.rejects(responseHandler(serviceAreaController.setActive, {
    params: { id: zoneId },
    body: { isActive: true },
  }), /config write failed/);

  assert.equal(area.isActive, false);
  assert.equal(saveCalls, 2);
  assert.deepEqual(configUpdates, [
    { $set: { isEnabled: true } },
    { $set: { isEnabled: false } },
  ]);
});

test('failed deletion restores coverage for the last active area', async (t) => {
  const area = { _id: zoneId, isActive: true };
  const configUpdates = [];
  patch(ServiceArea, 'findById', async () => area, t);
  patch(ServiceArea, 'find', () => modelQuery([{ boundary: validZone }]), t);
  patch(ServiceArea, 'exists', async () => null, t);
  patch(ServiceArea, 'findByIdAndDelete', async () => { throw new Error('delete failed'); }, t);
  patch(ServiceAreaConfig, 'findOne', () => modelQuery({ isEnabled: true }), t);
  patch(ServiceAreaConfig, 'findOneAndUpdate', async (...args) => {
    configUpdates.push(args[1]);
  }, t);

  await assert.rejects(responseHandler(serviceAreaController.remove, {
    params: { id: zoneId },
  }), /delete failed/);

  assert.deepEqual(configUpdates, [
    { $set: { isEnabled: false } },
    { $set: { isEnabled: true } },
  ]);
});

test('admin CRUD validates polygons and deleting a zone removes provider references', async (t) => {
  let created;
  const area = { _id: zoneId, isActive: true };
  let removedProviderArea;
  let update;
  patch(ServiceArea, 'create', async (data) => { created = data; return data; }, t);
  patch(ServiceArea, 'findById', async () => area, t);
  patch(ServiceArea, 'findByIdAndDelete', async () => area, t);
  patch(ServiceAreaConfig, 'findOne', () => modelQuery({ isEnabled: true }), t);
  patch(Provider, 'updateMany', async (...args) => { removedProviderArea = args; }, t);
  patch(ServiceArea, 'exists', async () => null, t);
  patch(ServiceAreaConfig, 'findOneAndUpdate', async (...args) => { update = args; }, t);

  const create = await responseHandler(serviceAreaController.create, {
    body: { name: ' Central ', boundary: validZone },
  });
  assert.equal(create.statusCode, 201);
  assert.equal(created.name, 'Central');

  await assert.rejects(responseHandler(serviceAreaController.create, {
    body: { name: 'Invalid', boundary: { type: 'Polygon', coordinates: [] } },
  }), (error) => error.statusCode === 400);

  const remove = await responseHandler(serviceAreaController.remove, { params: { id: zoneId } });
  assert.equal(remove.body.data, null);
  assert.deepEqual(removedProviderArea, [
    { serviceAreas: zoneId },
    { $pull: { serviceAreas: zoneId } },
  ]);
  assert.deepEqual(update[1], { $set: { isEnabled: false } });
});

test('admin provider service-area assignment accepts only active area IDs', async (t) => {
  const provider = {
    _id: 'provider-id',
    serviceAreas: [],
    save: async function () {},
    populate: async function () { return this; },
  };
  let activeAreas = [{ _id: zoneId }];
  patch(ServiceArea, 'find', () => modelQuery(activeAreas), t);
  patch(Provider, 'findById', async () => provider, t);

  const result = await responseHandler(providerController.assignProviderServiceAreas, {
    params: { id: 'provider-id' },
    body: { serviceAreaIds: [zoneId] },
  });
  assert.equal(result.body.data.serviceAreas[0], zoneId);
  activeAreas = [];
  await assert.rejects(responseHandler(providerController.assignProviderServiceAreas, {
    params: { id: 'provider-id' },
    body: { serviceAreaIds: [zoneId] },
  }), (error) => error.statusCode === 400);

  const assignRoute = providerRoutes.stack.find((layer) =>
    layer.route?.path === '/admin/:id/service-areas'
  );
  assert.ok(assignRoute);
  const authorizeAdmin = assignRoute.route.stack[1].handle;
  assert.throws(
    () => authorizeAdmin({ user: { role: 'provider' } }, {}, () => {}),
    { statusCode: 403 }
  );
  let allowed = false;
  authorizeAdmin({ user: { role: 'admin' } }, {}, () => { allowed = true; });
  assert.equal(allowed, true);
});

test('service-area API is mounted with public read/check routes and protected admin CRUD', () => {
  assert.ok(rootRoutes.stack.some((layer) => layer.handle === serviceAreaRoutes));
  const routeFor = (path, method) => serviceAreaRoutes.stack.find((layer) =>
    layer.route?.path === path && layer.route.methods[method]
  );

  assert.ok(routeFor('/', 'get'));
  assert.ok(routeFor('/check', 'post'));
  assert.ok(routeFor('/config', 'get'));
  assert.equal(routeFor('/', 'get').route.stack.length, 1);
  assert.equal(routeFor('/check', 'post').route.stack.length, 1);
  for (const [path, method] of [
    ['/admin', 'post'],
    ['/admin/:id', 'put'],
    ['/admin/:id/active', 'patch'],
    ['/admin/config', 'patch'],
    ['/admin/:id', 'delete'],
  ]) {
    const route = routeFor(path, method);
    assert.ok(route);
    assert.equal(route.route.stack.length, 3);
    assert.throws(
      () => route.route.stack[1].handle({ user: { role: 'provider' } }, {}, () => {}),
      { statusCode: 403 }
    );
  }
});

test('home booking requires customer coverage and starts provider dispatch at the nearest radius', async (t) => {
  setCoverageMocks(t, true);
  patch(Service, 'find', () => modelQuery([activeService()]), t);
  let created;
  let providerFilter;
  patch(Booking, 'create', async (data) => {
    created = data;
    return {
      _id: 'booking-id',
      userLocation: data.userLocation,
      service: data.service,
      populate: async function () {
        this.service = { name: 'Cleaning' };
        return this;
      },
    };
  }, t);
  let dispatchUpdate;
  patch(Booking, 'updateOne', async (filter, update) => {
    dispatchUpdate = { filter, update };
    return { matchedCount: 1 };
  }, t);
  patch(Booking, 'countDocuments', async () => 1, t);
  patch(Provider, 'find', (filter) => {
    providerFilter = filter;
    return modelQuery([]);
  }, t);
  patch(Notif, 'bookingReceived', async () => {}, t);

  const result = await responseHandler(bookingController.createBooking, {
    user: { _id: 'user-id', firstName: 'A' },
    body: {
      service: serviceId,
      date: '2030-01-07',
      time: '10:00',
      amount: 100,
      serviceMode: 'home',
      // Pay-after-service goes to partners at once; "Pay now" waits for payment.
      paymentMode: 'pay_at_salon',
      userLat: 2,
      userLng: 2,
    },
  });

  assert.equal(result.statusCode, 201);
  assert.deepEqual(created.userLocation, { type: 'Point', coordinates: [2, 2] });
  assert.equal(created.paymentMode, 'pay_at_salon');
  assert.equal(created.awaitingPayment, false);
  assert.equal(providerFilter.serviceAreas, undefined);
  assert.equal(providerFilter.location.$near.$maxDistance, 1000);
  assert.deepEqual(providerFilter.location.$near.$geometry.coordinates, [2, 2]);
  assert.equal(dispatchUpdate.update.$set.dispatchRadiusKm, 1);
});

test('salon bookings do not depend on home-service coverage configuration', async (t) => {
  patch(ServiceAreaConfig, 'findOne', () => {
    throw new Error('home-service coverage must not be queried for salon bookings');
  }, t);
  patch(Service, 'find', () => modelQuery([activeService('at_provider')]), t);
  let created;
  let providerFilter;
  patch(Booking, 'create', async (data) => {
    created = data;
    return { _id: 'booking-id', populate: async function () { this.service = {}; return this; } };
  }, t);
  patch(Booking, 'countDocuments', async () => 1, t);
  patch(Provider, 'find', (filter) => {
    providerFilter = filter;
    return { select: () => ({ lean: async () => [] }) };
  }, t);
  patch(Notif, 'bookingReceived', async () => {}, t);

  const result = await responseHandler(bookingController.createBooking, {
    user: { _id: 'user-id', firstName: 'A' },
    body: { service: serviceId, date: '2030-01-07', time: '10:00', amount: 100 },
  });

  assert.equal(result.statusCode, 201);
  assert.equal(created.serviceMode, 'salon');
  assert.equal(created.paymentMode, 'pay_at_salon');
  assert.equal(created.userLocation, undefined);
  assert.equal(providerFilter.serviceAreas, undefined);
});

test('provider acceptance validates customer coverage and provider distance without area assignment', async (t) => {
  setCoverageMocks(t, true);
  const provider = {
    _id: 'provider-id',
    location: { coordinates: [2, 2] },
    servicesOffered: [serviceId],
  };
  const pending = {
    _id: 'booking-id',
    status: 'pending',
    provider: null,
    serviceMode: 'home',
    service: serviceId,
    services: [{ service: serviceId, quantity: 1, duration: 30 }],
    date: '2030-01-07',
    time: '10:00 AM',
    userLocation: { coordinates: [2, 2] },
    dispatchRadiusKm: 1,
  };
  let acceptFilter;
  patch(Provider, 'findOne', async () => provider, t);
  patch(Booking, 'findOne', async () => null, t);
  patch(Booking, 'findById', async () => pending, t);
  patch(Service, 'find', () => modelQuery([]), t);
  patch(BookingReservation, 'updateOne', async () => ({ acknowledged: true }), t);
  patch(BookingReservation, 'findOneAndUpdate', () => modelQuery({ reservations: [] }), t);
  patch(Booking, 'findOneAndUpdate', (filter) => {
    acceptFilter = filter;
    const result = {
      populate() { return this; },
      then(resolve) {
        return Promise.resolve({
          _id: 'booking-id',
          user: { _id: 'user-id' },
          service: { name: 'Cleaning' },
        }).then(resolve);
      },
    };
    return result;
  }, t);
  patch(Notif, 'bookingConfirmed', async () => {}, t);

  const result = await responseHandler(bookingController.acceptBooking, {
    user: { _id: 'provider-user' },
    params: { id: 'booking-id' },
  });

  assert.equal(result.statusCode, 200);
  assert.equal(acceptFilter.status, 'pending');
});

test('home booking creation rejects locations outside coverage before persisting', async (t) => {
  setCoverageMocks(t, true);
  patch(Service, 'find', () => modelQuery([activeService()]), t);
  let createCalled = false;
  patch(Booking, 'create', async () => { createCalled = true; }, t);

  await assert.rejects(responseHandler(bookingController.createBooking, {
    user: { _id: 'user-id' },
    body: {
      service: serviceId,
      date: '2030-01-07',
      time: '10:00',
      amount: 100,
      serviceMode: 'home',
      userLat: 50,
      userLng: 50,
    },
  }), (error) => error.statusCode === 400);
  assert.equal(createCalled, false);
});
