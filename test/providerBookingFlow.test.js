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

const Booking = require('../src/models/Booking');
const Provider = require('../src/models/Provider');
const Service = require('../src/models/Service');
const ServiceAreaConfig = require('../src/models/ServiceAreaConfig');
const BookingReservation = require('../src/models/BookingReservation');
const bookingController = require('../src/controllers/bookingController');
const bookingRoutes = require('../src/routes/bookingRoutes');
const { Notif } = require('../src/services/notifications');
const loyalty = require('../src/services/loyalty');
const { requireProvider } = require('../src/middleware/auth');

const SERVICE_ID = '507f1f77bcf86cd799439011';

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

function query(value) {
  return {
    populate() { return this; },
    select() { return this; },
    sort() { return this; },
    limit() { return this; },
    lean() { return Promise.resolve(value); },
    then(resolve, reject) { return Promise.resolve(value).then(resolve, reject); },
  };
}

function rejectingQuery(error) {
  return {
    populate() { return this; },
    select() { return this; },
    sort() { return this; },
    limit() { return this; },
    lean() { return Promise.reject(error); },
    then(resolve, reject) { return Promise.reject(error).then(resolve, reject); },
  };
}

test('provider booking routes require an active provider profile on the shared user account', async (t) => {
  for (const [path, method] of [
    ['/provider', 'get'],
    ['/:id/accept', 'put'],
    ['/:id/reject', 'put'],
    ['/:id/provider-status', 'put'],
  ]) {
    const route = bookingRoutes.stack.find((layer) =>
      layer.route?.path === path && layer.route.methods[method]
    );
    assert.ok(route, `${method.toUpperCase()} ${path} route exists`);
    assert.equal(route.route.stack[1].handle, requireProvider);
  }

  const provider = { _id: 'provider-id', status: 'active' };
  patch(Provider, 'findOne', async (filter) => {
    assert.deepEqual(filter, {
      user: 'user-id',
      status: { $in: ['active', 'approved'] },
    });
    return provider;
  }, t);

  const req = { user: { _id: 'user-id', role: 'user' } };
  await responseHandler(requireProvider, req);
  assert.equal(req.provider, provider);
});

test('provider booking list includes the pending pool for an active provider', async (t) => {
  const provider = { _id: 'provider-id' };
  const pending = [{ _id: 'booking-id', status: 'pending', provider: null }];
  const bookingFilters = [];
  patch(Provider, 'findOne', async () => provider, t);
  patch(Service, 'find', () => query([]), t);
  patch(Booking, 'find', (filter) => {
    bookingFilters.push(filter);
    return query(filter.provider === provider._id ? [] : pending);
  }, t);

  const result = await responseHandler(bookingController.getProviderBookings, {
    user: { _id: 'user-id' },
    query: {},
  });

  assert.equal(result.statusCode, 200);
  assert.ok(bookingFilters.some((filter) => filter.provider === provider._id));
  assert.ok(bookingFilters.some((filter) =>
    filter.provider === null &&
    filter.status === 'pending' &&
    filter.declinedBy?.$ne === provider._id
  ));
  assert.deepEqual(result.body.data, pending);
});

test('home requests enter the provider queue only inside the booking dispatch radius', async (t) => {
  const provider = {
    _id: 'provider-id',
    servicesOffered: [SERVICE_ID],
    location: { coordinates: [0, 0] },
  };
  const nearby = {
    _id: 'nearby-booking',
    status: 'pending',
    provider: null,
    serviceMode: 'home',
    service: SERVICE_ID,
    userLocation: { coordinates: [0, 0] },
    dispatchStage: 1,
    dispatchRadiusKm: 1,
    createdAt: new Date('2030-01-02'),
  };
  const farther = {
    ...nearby,
    _id: 'farther-booking',
    userLocation: { coordinates: [0, 0.02] },
  };
  const bookingFilters = [];
  patch(Provider, 'findOne', async () => provider, t);
  patch(Service, 'find', () => query([]), t);
  patch(Booking, 'find', (filter) => {
    bookingFilters.push(filter);
    if (filter.serviceMode === 'home') return query([nearby, farther]);
    return query([]);
  }, t);

  const result = await responseHandler(bookingController.getProviderBookings, {
    user: { _id: 'provider-user' },
    query: {},
  });

  assert.ok(bookingFilters.some((filter) => filter.userLocation?.$near?.$maxDistance === 20_000));
  assert.deepEqual(result.body.data.map((booking) => booking._id), ['nearby-booking']);
});

test('provider booking queue falls back to distance filtering when the booking geo index is missing', async (t) => {
  const provider = {
    _id: 'provider-id',
    location: { coordinates: [0, 0] },
  };
  const pending = {
    _id: 'booking-id',
    status: 'pending',
    provider: null,
    serviceMode: 'home',
    userLocation: { coordinates: [0, 0] },
    dispatchStage: 1,
    dispatchRadiusKm: 1,
  };
  const bookingFilters = [];
  patch(Provider, 'findOne', async () => provider, t);
  patch(Service, 'find', () => query([]), t);
  patch(Booking, 'find', (filter) => {
    bookingFilters.push(filter);
    if (filter.userLocation?.$near) {
      const error = new Error('unable to find index for $geoNear query');
      error.code = 291;
      return rejectingQuery(error);
    }
    return query(filter.serviceMode === 'home' ? [pending] : []);
  }, t);

  const result = await responseHandler(bookingController.getProviderBookings, {
    user: { _id: 'user-id' },
    query: {},
  });

  assert.equal(result.statusCode, 200);
  assert.deepEqual(result.body.data.map((booking) => booking._id), ['booking-id']);
  assert.ok(bookingFilters.some((filter) => filter.serviceMode === 'home' && !filter.userLocation));
});

test('a customer booking appears in the provider queue and can be accepted', async (t) => {
  const provider = { _id: 'provider-id', servicesOffered: [SERVICE_ID] };
  let booking;

  patch(Booking, 'create', async (data) => {
    booking = {
      ...data,
      _id: 'booking-id',
      status: 'pending',
      provider: null,
      populate: async function () {
        this.service = { _id: SERVICE_ID, name: 'Haircut', duration: 30 };
        return this;
      },
    };
    return booking;
  }, t);
  patch(Booking, 'countDocuments', async () => 1, t);
  patch(Booking, 'find', () => query([booking]), t);
  patch(Booking, 'findOne', async () => null, t);
  patch(Booking, 'findById', async () => booking, t);
  patch(Booking, 'findOneAndUpdate', (filter, update) => {
    if (filter.status !== booking.status) return query(null);
    Object.assign(booking, update);
    return query({ ...booking });
  }, t);
  patch(BookingReservation, 'updateOne', async () => ({ acknowledged: true }), t);
  patch(BookingReservation, 'findOneAndUpdate', () => query({ reservations: [] }), t);
  patch(Provider, 'find', () => ({ select: () => ({ lean: async () => [] }) }), t);
  patch(Provider, 'findOne', async () => provider, t);
  patch(Service, 'find', (filter) => filter.tags === 'free-test-booking' ? query([]) : query([{
    _id: SERVICE_ID, name: 'Haircut', price: 100, duration: 30,
    status: 'active', isActive: true, isAvailable: true, isPublished: true,
    serviceArea: 'at_provider', tags: [],
  }]), t);
  patch(Service, 'findById', () => query({ duration: 30 }), t);
  patch(Service, 'findOne', () => query(null), t);
  patch(Notif, 'bookingReceived', async () => {}, t);
  patch(Notif, 'bookingConfirmed', async () => {}, t);

  const created = await responseHandler(bookingController.createBooking, {
    user: { _id: 'customer-id', firstName: 'Customer' },
    body: {
      service: SERVICE_ID,
      date: '2030-01-07',
      time: '10:00 AM',
      amount: 100,
      serviceMode: 'salon',
    },
  });
  assert.equal(created.statusCode, 201);
  assert.equal(booking.status, 'pending');

  const queued = await responseHandler(bookingController.getProviderBookings, {
    user: { _id: 'provider-user-id' },
    query: {},
  });
  assert.equal(queued.body.data[0]._id, 'booking-id');

  const accepted = await responseHandler(bookingController.acceptBooking, {
    user: { _id: 'provider-user-id' },
    params: { id: 'booking-id' },
  });
  assert.equal(accepted.body.data.status, 'confirmed');
  assert.equal(accepted.body.data.provider, provider._id);
});

test('a tagged free test service can be booked at zero total for a home visit', async (t) => {
  let booking;
  let providerFilter;
  const notifiedUsers = [];
  const onlineProviderUsers = ['provider-user-1', 'provider-user-2', 'provider-user-3'];
  const legacyProviderUsers = ['provider-user-1'];
  patch(Service, 'find', () => query([{
    _id: SERVICE_ID, name: 'Free Test Home Service', price: 0, duration: 30,
    status: 'active', isActive: true, isAvailable: true, isPublished: true,
    serviceArea: 'on_site', tags: ['free-test-booking'],
    provider: 'provider-user-1',
    testProviderUsers: ['provider-user-1'],
  }]), t);
  patch(Service, 'findOne', (filter) => {
    assert.equal(filter.tags, 'free-test-booking');
    return query({
      _id: SERVICE_ID,
      provider: legacyProviderUsers[0],
      testProviderUsers: legacyProviderUsers,
    });
  }, t);
  patch(ServiceAreaConfig, 'findOne', () => query(null), t);
  patch(Booking, 'create', async (data) => {
    booking = {
      ...data,
      _id: 'free-booking-id',
      populate: async function () {
        this.service = { name: 'Free Test Home Service' };
        return this;
      },
    };
    return booking;
  }, t);
  patch(Booking, 'countDocuments', async () => 1, t);
  patch(Provider, 'find', (filter) => {
    providerFilter = filter;
    return { select() { return this; }, lean: async () => onlineProviderUsers.map((user) => ({ user })) };
  }, t);
  patch(Notif, 'bookingReceived', async () => {}, t);
  patch(Notif, 'newBookingRequest', async (user) => { notifiedUsers.push(user); }, t);

  const result = await responseHandler(bookingController.createBooking, {
    user: { _id: 'customer-id', firstName: 'Customer' },
    body: {
      service: SERVICE_ID,
      date: '2030-01-07',
      time: '10:00 AM',
      amount: 0,
      serviceMode: 'home',
      homeAddress: 'Test address',
    },
  });

  assert.equal(result.statusCode, 201);
  assert.equal(booking.amount, 0);
  assert.equal(booking.serviceMode, 'home');
  assert.equal(providerFilter.user, undefined);
  assert.equal(providerFilter.servicesOffered, undefined);
  assert.deepEqual(notifiedUsers, onlineProviderUsers);
});

test('free test booking queue includes every active provider within the dispatch radius', async (t) => {
  const provider = {
    _id: 'provider-record-id',
    servicesOffered: [],
    location: { coordinates: [-79.5, 43.5] },
  };
  const pendingBooking = {
    _id: 'free-test-booking-id',
    status: 'pending',
    provider: null,
    service: 'test-service-id',
    serviceMode: 'home',
    userLocation: { coordinates: [-79.5, 43.5] },
    dispatchStage: 1,
    dispatchRadiusKm: 1,
  };
  const bookingFilters = [];
  patch(Provider, 'findOne', async () => provider, t);
  patch(Service, 'find', () => query([{
    _id: 'test-service-id',
    provider: 'provider-user-1',
    testProviderUsers: ['provider-user-1', 'provider-user-2'],
  }]), t);
  patch(Booking, 'find', (filter) => {
    bookingFilters.push(filter);
    const matchesTestService = filter.service?.$in?.includes('test-service-id');
    const matchesMode = filter.serviceMode === 'home'
      ? pendingBooking.serviceMode === 'home'
      : filter.serviceMode?.$ne === 'home'
        ? pendingBooking.serviceMode !== 'home'
        : false;
    return query(matchesTestService && matchesMode ? [pendingBooking] : []);
  }, t);

  const providerOutsideLegacyAssignment = await responseHandler(bookingController.getProviderBookings, {
    user: { _id: 'provider-user-3' },
    query: {},
  });
  assert.deepEqual(providerOutsideLegacyAssignment.body.data.map((booking) => booking._id), ['free-test-booking-id']);
  assert.ok(bookingFilters.some((filter) => filter.service?.$in?.includes('test-service-id')));

  bookingFilters.length = 0;
  const anotherProvider = await responseHandler(bookingController.getProviderBookings, {
    user: { _id: 'provider-user-4' },
    query: {},
  });
  assert.deepEqual(anotherProvider.body.data.map((booking) => booking._id), ['free-test-booking-id']);
  assert.ok(bookingFilters.some((filter) => filter.service?.$in?.includes('test-service-id')));
});

test('any active provider can accept a free test booking without service or legacy provider assignments', async (t) => {
  const provider = { _id: 'provider-record-id', status: 'active', servicesOffered: [] };
  const pending = {
    _id: 'free-test-booking-id',
    provider: null,
    status: 'pending',
    service: 'test-service-id',
    services: [],
    serviceMode: 'salon',
    date: '2030-01-07',
    time: '10:00 AM',
  };
  const eligibleUser = 'unselected-provider-user';
  let accepted;
  patch(Provider, 'findOne', async () => provider, t);
  patch(Booking, 'findOne', async () => null, t);
  patch(Booking, 'findById', async () => pending, t);
  patch(Service, 'find', () => query([{
    _id: 'test-service-id',
    provider: 'selected-provider-user',
    testProviderUsers: ['selected-provider-user'],
  }]), t);
  patch(Service, 'findById', () => query({ duration: 30 }), t);
  patch(BookingReservation, 'updateOne', async () => ({ acknowledged: true }), t);
  patch(BookingReservation, 'findOneAndUpdate', () => query({ reservations: [] }), t);
  patch(Booking, 'findOneAndUpdate', (_filter, update) => {
    accepted = {
      ...pending,
      ...update,
      provider: provider._id,
      user: { _id: 'customer-user-id' },
    };
    return query(accepted);
  }, t);
  patch(Notif, 'bookingConfirmed', async () => {}, t);

  const result = await responseHandler(bookingController.acceptBooking, {
    user: { _id: eligibleUser },
    params: { id: pending._id },
  });

  assert.equal(result.statusCode, 200);
  assert.equal(accepted.status, 'confirmed');
});

test('zero-total bookings are rejected for services not marked as the free test service', async (t) => {
  let bookingCreated = false;
  patch(Service, 'find', () => query([{
    _id: SERVICE_ID, name: 'Paid Service', price: 0, duration: 30,
    status: 'active', isActive: true, isAvailable: true, isPublished: true,
    serviceArea: 'at_provider', tags: [],
  }]), t);
  patch(Service, 'findOne', () => query(null), t);
  patch(Booking, 'create', async () => { bookingCreated = true; }, t);

  await assert.rejects(responseHandler(bookingController.createBooking, {
    user: { _id: 'customer-id' },
    body: {
      service: SERVICE_ID,
      date: '2030-01-07',
      time: '10:00 AM',
      amount: 0,
      serviceMode: 'salon',
    },
  }), (error) => error.statusCode === 400 && /free test treatment/.test(error.message));

  assert.equal(bookingCreated, false);
});

test('salon bookings progress from confirmed to in-progress to completed without a home-arrival step', async (t) => {
  const provider = { _id: 'provider-id' };
  const booking = {
    _id: 'booking-id',
    provider: provider._id,
    status: 'confirmed',
    serviceMode: 'salon',
    user: { _id: 'user-id' },
    service: { name: 'Haircut' },
    amount: 100,
  };
  const updates = [];

  patch(Provider, 'findOne', async () => provider, t);
  patch(Booking, 'findOne', async () => booking, t);
  patch(Booking, 'findOneAndUpdate', (filter, update) => {
    updates.push({ filter, update });
    const acceptedStatuses = filter.status.$in || [filter.status];
    if (!acceptedStatuses.includes(booking.status)) return query(null);
    Object.assign(booking, update);
    return query({ ...booking });
  }, t);
  patch(Notif, 'providerOnTheWay', async () => {}, t);
  patch(Notif, 'serviceCompleted', async () => {}, t);
  patch(loyalty, 'earnFromBooking', async () => {}, t);

  await assert.rejects(responseHandler(bookingController.updateProviderBookingStatus, {
    user: { _id: 'user-id' },
    params: { id: booking._id },
    body: { status: 'completed' },
  }), (error) => error.statusCode === 409);

  const started = await responseHandler(bookingController.updateProviderBookingStatus, {
    user: { _id: 'user-id' },
    params: { id: booking._id },
    body: { status: 'in-progress' },
  });
  assert.equal(started.body.data.status, 'in-progress');

  const completed = await responseHandler(bookingController.updateProviderBookingStatus, {
    user: { _id: 'user-id' },
    params: { id: booking._id },
    body: { status: 'completed' },
  });
  assert.equal(completed.body.data.status, 'completed');
  assert.deepEqual(updates.map(({ filter, update }) => [filter.status, update.status]), [
    ['confirmed', 'in-progress'],
    [{ $in: ['in-progress', 'in_progress'] }, 'completed'],
  ]);
});

test('home visit arrival requires a nearby provider GPS fix before completion', async (t) => {
  const provider = { _id: 'provider-id' };
  const booking = {
    _id: 'booking-id',
    provider: provider._id,
    status: 'in-progress',
    serviceMode: 'home',
    userLocation: { type: 'Point', coordinates: [77, 12] },
    user: { _id: 'user-id' },
    service: { name: 'Haircut' },
    amount: 100,
  };
  const updates = [];

  patch(Provider, 'findOne', async () => provider, t);
  patch(Booking, 'findOne', async () => booking, t);
  patch(Booking, 'findOneAndUpdate', (filter, update) => {
    updates.push({ filter, update });
    const acceptedStatuses = filter.status.$in || [filter.status];
    if (!acceptedStatuses.includes(booking.status)) return query(null);
    Object.assign(booking, update);
    return query({ ...booking });
  }, t);
  patch(Notif, 'sendToUser', async () => {}, t);
  patch(Notif, 'serviceCompleted', async () => {}, t);
  patch(loyalty, 'earnFromBooking', async () => {}, t);

  await assert.rejects(responseHandler(bookingController.updateProviderBookingStatus, {
    user: { _id: 'user-id' },
    params: { id: booking._id },
    body: { status: 'reached', providerLat: 13, providerLng: 78 },
  }), (error) => error.statusCode === 400 && /within 50 m/.test(error.message));
  assert.equal(updates.length, 0);

  const reached = await responseHandler(bookingController.updateProviderBookingStatus, {
    user: { _id: 'user-id' },
    params: { id: booking._id },
    body: { status: 'reached', providerLat: 12, providerLng: 77 },
  });
  assert.equal(reached.body.data.status, 'reached');

  const completed = await responseHandler(bookingController.updateProviderBookingStatus, {
    user: { _id: 'user-id' },
    params: { id: booking._id },
    body: { status: 'completed' },
  });
  assert.equal(completed.body.data.status, 'completed');
  assert.deepEqual(updates.map(({ filter, update }) => [filter.status, update.status]), [
    [{ $in: ['confirmed', 'accepted', 'in-progress', 'in_progress'] }, 'reached'],
    ['reached', 'completed'],
  ]);
});

test('home bookings started in an older app can be reached and retried safely', async (t) => {
  const provider = { _id: 'provider-id' };
  const booking = {
    _id: 'booking-id',
    provider: provider._id,
    status: 'in_progress',
    serviceMode: 'home',
    userLocation: { type: 'Point', coordinates: [77, 12] },
    user: { _id: 'user-id' },
    service: { name: 'Haircut' },
    amount: 0,
  };
  const updates = [];
  let arrivalNotifications = 0;

  patch(Provider, 'findOne', async () => provider, t);
  patch(Booking, 'findOne', async () => booking, t);
  patch(Booking, 'findOneAndUpdate', (filter, update) => {
    updates.push({ filter, update });
    const acceptedStatuses = filter.status.$in || [filter.status];
    if (!acceptedStatuses.includes(booking.status)) return query(null);
    Object.assign(booking, update);
    return query({ ...booking });
  }, t);
  patch(Notif, 'sendToUser', async () => { arrivalNotifications += 1; }, t);
  patch(Notif, 'serviceCompleted', async () => {}, t);

  const req = {
    user: { _id: 'user-id' },
    params: { id: booking._id },
    body: { status: 'reached', providerLat: 12, providerLng: 77 },
  };
  const reached = await responseHandler(bookingController.updateProviderBookingStatus, req);
  assert.equal(reached.body.data.status, 'reached');
  assert.deepEqual(updates[0].filter.status, {
    $in: ['confirmed', 'accepted', 'in-progress', 'in_progress'],
  });

  const retried = await responseHandler(bookingController.updateProviderBookingStatus, req);
  assert.equal(retried.body.data.status, 'reached');
  assert.equal(updates.length, 1);
  assert.equal(arrivalNotifications, 1);

  const completed = await responseHandler(bookingController.updateProviderBookingStatus, {
    ...req,
    body: { status: 'completed' },
  });
  assert.equal(completed.body.data.status, 'completed');
});

test('a home booking with a stale start state can be marked reached when GPS confirms arrival', async (t) => {
  const provider = { _id: 'provider-id' };
  const booking = {
    _id: 'booking-id',
    provider: provider._id,
    status: 'confirmed',
    serviceMode: 'home',
    userLocation: { type: 'Point', coordinates: [77, 12] },
    user: { _id: 'user-id' },
    service: { name: 'Haircut' },
    amount: 0,
  };
  let updateFilter;

  patch(Provider, 'findOne', async () => provider, t);
  patch(Booking, 'findOne', async () => booking, t);
  patch(Booking, 'findOneAndUpdate', (filter, update) => {
    updateFilter = filter;
    const acceptedStatuses = filter.status.$in || [filter.status];
    if (!acceptedStatuses.includes(booking.status)) return query(null);
    Object.assign(booking, update);
    return query({ ...booking });
  }, t);
  patch(Notif, 'sendToUser', async () => {}, t);

  const result = await responseHandler(bookingController.updateProviderBookingStatus, {
    user: { _id: 'user-id' },
    params: { id: booking._id },
    body: { status: 'reached', providerLat: 12, providerLng: 77 },
  });

  assert.equal(result.body.data.status, 'reached');
  assert.deepEqual(updateFilter.status, {
    $in: ['confirmed', 'accepted', 'in-progress', 'in_progress'],
  });
});
