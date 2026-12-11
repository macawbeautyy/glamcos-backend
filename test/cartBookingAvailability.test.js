const test = require('node:test');
const assert = require('node:assert/strict');

const Booking = require('../src/models/Booking');
const Provider = require('../src/models/Provider');
const Service = require('../src/models/Service');
const ServiceArea = require('../src/models/ServiceArea');
const ServiceAreaConfig = require('../src/models/ServiceAreaConfig');
const BookingReservation = require('../src/models/BookingReservation');
const bookingController = require('../src/controllers/bookingController');
const bookingRoutes = require('../src/routes/bookingRoutes');
const providerController = require('../src/controllers/providerController');
const providerRoutes = require('../src/routes/providerRoutes');
const { Notif } = require('../src/services/notifications');
const {
  getProviderSlots,
  getTodayAndTime,
  parseDate,
} = require('../src/services/bookingAvailability');
const { reserveProviderTime, releaseProviderTime } = require('../src/services/bookingReservations');
const { dispatchBooking } = require('../src/services/bookingDispatch');

const SERVICE_ID = '507f1f77bcf86cd799439011';
const PROVIDER_ID = '507f191e810c19729de860ea';
const SECOND_SERVICE_ID = '507f191e810c19729de860eb';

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
    select() { return this; },
    populate() { return this; },
    sort() { return this; },
    limit() { return this; },
    skip() { return this; },
    lean() { return Promise.resolve(value); },
    then(resolve, reject) { return Promise.resolve(value).then(resolve, reject); },
  };
}

function rejectingQuery(error) {
  return {
    select() { return this; },
    lean() { return Promise.reject(error); },
  };
}

function activeService(id = SERVICE_ID, { duration = 30, price = 100 } = {}) {
  return {
    _id: id,
    name: `Service ${id}`,
    price,
    duration,
    currency: 'INR',
    status: 'active',
    isActive: true,
    isAvailable: true,
    isPublished: true,
    serviceArea: 'on_site',
    availableCities: [],
  };
}

function patchAvailabilityModels(t, { services = [activeService()], providers, bookings = [] } = {}) {
  patch(ServiceAreaConfig, 'findOne', () => query(null), t);
  patch(Service, 'find', (filter) => {
    if (filter.status === 'active') return query(services);
    return query([]);
  }, t);
  patch(Provider, 'find', (filter) => {
    assert.deepEqual(filter.servicesOffered, {
      $all: services.map((service) => service._id),
    });
    return query(providers);
  }, t);
  patch(Booking, 'find', () => query(bookings), t);
}

test('availability uses serviceItems quantities and returns real provider slots and prices', async (t) => {
  const provider = {
    _id: PROVIDER_ID,
    servicesOffered: [SERVICE_ID],
    workingHours: { mon: { from: '09:00', to: '12:00', off: false } },
  };
  patchAvailabilityModels(t, { providers: [provider] });

  const result = await responseHandler(bookingController.getAvailability, {
    query: {
      serviceIds: `${SERVICE_ID},${SERVICE_ID}`,
      serviceItems: JSON.stringify([{ serviceId: SERVICE_ID, quantity: 2 }]),
      date: '2030-01-07',
      serviceMode: 'home',
      city: 'Toronto',
      latitude: '43.6532',
      longitude: '-79.3832',
    },
  });

  assert.equal(result.statusCode, 200);
  assert.equal(result.body.data.duration, 60);
  assert.equal(result.body.data.amount, 200);
  assert.deepEqual(result.body.data.slots.map(({ time, slot, providerCount }) => ({
    time, slot, providerCount,
  })), [
    { time: '09:00 AM', slot: '09:00 AM', providerCount: 1 },
    { time: '09:30 AM', slot: '09:30 AM', providerCount: 1 },
    { time: '10:00 AM', slot: '10:00 AM', providerCount: 1 },
    { time: '10:30 AM', slot: '10:30 AM', providerCount: 1 },
    { time: '11:00 AM', slot: '11:00 AM', providerCount: 1 },
  ]);
});

test('instant availability uses Kolkata today, online providers, and hides provider IDs', async (t) => {
  const today = getTodayAndTime();
  const weekday = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'][
    parseDate(today.date).getUTCDay()
  ];
  const provider = {
    _id: PROVIDER_ID,
    servicesOffered: [SERVICE_ID],
    workingHours: { [weekday]: { from: '00:00', to: '23:59', off: false } },
  };
  let providerFilter;
  patchAvailabilityModels(t, { providers: [provider] });
  patch(Provider, 'find', (filter) => {
    providerFilter = filter;
    return query([provider]);
  }, t);

  const result = await responseHandler(bookingController.getAvailability, {
    query: {
      serviceId: SERVICE_ID,
      date: '2030-01-07',
      bookingType: 'instant',
      serviceMode: 'home',
    },
  });

  assert.equal(result.body.data.date, today.date);
  assert.equal(result.body.data.bookingType, 'instant');
  assert.equal(providerFilter.isOnline, true);
  assert.equal(providerFilter.isAvailable, true);
  assert.ok(result.body.data.slots.every((slot) => !Object.hasOwn(slot, 'providerId')));
});

test('instant booking rejects a client-supplied date other than today', async (t) => {
  patch(Service, 'find', () => query([activeService()]), t);
  await assert.rejects(responseHandler(bookingController.createBooking, {
    user: { _id: 'customer-id', firstName: 'Customer' },
    body: {
      services: [{ serviceId: SERVICE_ID, quantity: 1 }],
      bookingType: 'instant',
      date: '2030-01-07',
      time: '10:00 AM',
      serviceMode: 'home',
    },
  }), (error) => {
    assert.equal(error.statusCode, 409);
    return true;
  });
});

test('scheduled requests notify eligible providers without assigning before acceptance', async (t) => {
  const service = activeService();
  const providers = [
    {
      _id: PROVIDER_ID,
      user: 'provider-user-1',
      servicesOffered: [SERVICE_ID],
    },
    {
      _id: '507f191e810c19729de860ec',
      user: 'provider-user-2',
      servicesOffered: [SERVICE_ID],
    },
  ];
  const notifiedProviders = [];
  let booking;
  patchAvailabilityModels(t, { services: [service], providers });
  patch(Booking, 'findOne', () => query(null), t);
  patch(Booking, 'create', async (data) => {
    booking = {
      ...data,
      populate: async function () {
        this.service = service;
        return this;
      },
    };
    return booking;
  }, t);
  patch(Booking, 'countDocuments', async () => 1, t);
  patch(Booking, 'updateOne', async () => ({ matchedCount: 1 }), t);
  patch(Notif, 'bookingReceived', async () => {}, t);
  patch(Notif, 'newBookingRequest', async (providerId) => {
    notifiedProviders.push(providerId);
  }, t);

  const result = await responseHandler(bookingController.createBooking, {
    user: { _id: 'customer-id', firstName: 'Customer' },
    body: {
      services: [{ serviceId: SERVICE_ID, quantity: 1 }],
      bookingType: 'scheduled',
      date: '2030-01-07',
      time: '09:00 AM',
      serviceMode: 'home',
      userLat: 43.6532,
      userLng: -79.3832,
    },
  });

  assert.equal(result.statusCode, 201);
  assert.equal(booking.provider, null);
  assert.equal(booking.bookingType, 'scheduled');
  assert.deepEqual(notifiedProviders, ['provider-user-1', 'provider-user-2']);
});

test('home booking is accepted and starts dispatch when no provider is currently available', async (t) => {
  const service = activeService();
  let savedBooking;
  let dispatchUpdate;
  patchAvailabilityModels(t, { services: [service], providers: [] });
  patch(Booking, 'findOne', () => query(null), t);
  patch(Booking, 'create', async (payload) => {
    savedBooking = {
      ...payload,
      populate: async function () {
        this.service = service;
        return this;
      },
    };
    return savedBooking;
  }, t);
  patch(Booking, 'countDocuments', async () => 1, t);
  patch(Booking, 'updateOne', async (_filter, update) => {
    dispatchUpdate = update;
    return { matchedCount: 1 };
  }, t);
  patch(Notif, 'bookingReceived', async () => {}, t);

  const result = await responseHandler(bookingController.createBooking, {
    user: { _id: 'customer-id', firstName: 'Customer' },
    body: {
      services: [{ serviceId: SERVICE_ID, quantity: 1 }],
      bookingType: 'scheduled',
      date: '2030-01-07',
      time: '09:00 AM',
      serviceMode: 'home',
      userLat: 43.6532,
      userLng: -79.3832,
    },
  });

  assert.equal(result.statusCode, 201);
  assert.equal(savedBooking.provider, null);
  assert.equal(dispatchUpdate.$set.dispatchStage, 1);
  assert.equal(dispatchUpdate.$set.dispatchRadiusKm, 1);
});

test('availability blocks overlapping existing appointments and days without working hours', () => {
  const provider = {
    _id: PROVIDER_ID,
    workingHours: { mon: { from: '09:00', to: '12:00', off: false } },
  };
  const serviceDurations = new Map([[SERVICE_ID, 30]]);
  const blocked = getProviderSlots({
    provider,
    date: '2030-01-07',
    duration: 60,
    now: new Date('2029-01-01T00:00:00Z'),
    serviceDurations,
    bookings: [{ provider: PROVIDER_ID, service: SERVICE_ID, time: '09:30 AM' }],
  });
  assert.deepEqual(blocked, ['10:00 AM', '10:30 AM', '11:00 AM']);
  assert.deepEqual(getProviderSlots({
    provider: { _id: PROVIDER_ID, workingHours: {} },
    date: '2030-01-07',
    duration: 30,
    now: new Date('2029-01-01T00:00:00Z'),
  }), []);
});

test('home availability keeps customer coverage but matches providers by location, not assigned areas', async (t) => {
  const areaId = '507f1f77bcf86cd799439012';
  const area = {
    _id: areaId,
    name: 'Central',
    boundary: {
      type: 'Polygon',
      coordinates: [[
        [-80, 43], [-79, 43], [-79, 44], [-80, 44], [-80, 43],
      ]],
    },
  };
  const service = activeService();
  const provider = {
    _id: PROVIDER_ID,
    servicesOffered: [SERVICE_ID],
    workingHours: { mon: { from: '09:00', to: '10:00', off: false } },
  };
  patch(ServiceAreaConfig, 'findOne', () => query({ isEnabled: true }), t);
  patch(ServiceArea, 'find', (filter) => {
    assert.deepEqual(filter, { isActive: true });
    return query([area]);
  }, t);
  patch(Service, 'find', (filter) => filter.status === 'active' ? query([service]) : query([]), t);
  let providerCalls = 0;
  patch(Provider, 'find', (filter) => {
    providerCalls += 1;
    assert.equal(filter.serviceAreas, undefined);
    assert.equal(filter.location.$near.$maxDistance, 20_000);
    assert.deepEqual(filter.location.$near.$geometry.coordinates, [-79.5, 43.5]);
    return query([provider]);
  }, t);
  patch(Booking, 'find', () => query([]), t);

  const request = (latitude, longitude) => responseHandler(bookingController.getAvailability, {
    query: {
      serviceIds: SERVICE_ID,
      serviceItems: JSON.stringify([{ serviceId: SERVICE_ID, quantity: 1 }]),
      date: '2030-01-07',
      serviceMode: 'home',
      latitude,
      longitude,
    },
  });

  const inside = await request('43.5', '-79.5');
  assert.equal(inside.body.data.slots.length, 2);
  assert.equal(providerCalls, 1);
  const outside = await request('45', '-79.5');
  assert.equal(outside.body.data.available, false);
  assert.match(outside.body.data.reason, /No provider/);
  assert.equal(providerCalls, 1);
});

test('booking dispatch expands by timed radius waves and never notifies a provider twice', async (t) => {
  const providerOne = { _id: '507f191e810c19729de860ea', user: 'provider-user-1' };
  const providerTwo = { _id: '507f191e810c19729de860eb', user: 'provider-user-2' };
  const filters = [];
  const updates = [];
  const notified = [];
  patch(Provider, 'find', (filter) => {
    filters.push(filter);
    const radius = filter.location.$near.$maxDistance;
    return query(radius === 1000 ? [providerOne] : [providerTwo]);
  }, t);
  patch(Booking, 'updateOne', async (filter, update) => {
    updates.push({ filter, update });
    return { matchedCount: 1 };
  }, t);
  patch(Notif, 'newBookingRequest', async (user) => { notified.push(user); }, t);

  const booking = {
    _id: 'booking-id',
    service: SERVICE_ID,
    services: [{ service: SERVICE_ID }],
    status: 'pending',
    provider: null,
    userLocation: { coordinates: [-79.5, 43.5] },
  };
  const firstWave = await dispatchBooking(booking, { bookingId: booking._id });
  const secondWave = await dispatchBooking({
    ...booking,
    dispatchStage: firstWave.stage,
    notifiedProviders: [providerOne._id],
  }, { bookingId: booking._id }, { startStage: firstWave.stage });

  assert.deepEqual([firstWave.radiusKm, secondWave.radiusKm], [1, 5]);
  assert.deepEqual([filters[0].location.$near.$maxDistance, filters[1].location.$near.$maxDistance], [1000, 5000]);
  assert.deepEqual(filters[1]._id.$nin, [providerOne._id]);
  assert.deepEqual(filters[0].servicesOffered, { $all: [SERVICE_ID] });
  assert.deepEqual(notified, ['provider-user-1', 'provider-user-2']);
  assert.equal(updates[0].update.$set.dispatchStage, 1);
  assert.equal(updates[1].update.$set.dispatchStage, 2);
});

test('booking dispatch falls back to coordinate filtering when the provider geo index is missing', async (t) => {
  const nearbyProvider = {
    _id: PROVIDER_ID,
    user: 'nearby-provider',
    location: { coordinates: [-79.5, 43.5] },
  };
  const distantProvider = {
    _id: '507f191e810c19729de860ec',
    user: 'distant-provider',
    location: { coordinates: [-79.5, 43.52] },
  };
  const filters = [];
  const notified = [];
  patch(Provider, 'find', (filter) => {
    filters.push(filter);
    if (filter.location?.$near) {
      const error = new Error('unable to find index for $geoNear query');
      error.code = 291;
      return rejectingQuery(error);
    }
    return query([nearbyProvider, distantProvider]);
  }, t);
  patch(Booking, 'updateOne', async () => ({ matchedCount: 1 }), t);
  patch(Notif, 'newBookingRequest', async (user) => { notified.push(user); }, t);

  const result = await dispatchBooking({
    _id: 'booking-id',
    service: SERVICE_ID,
    services: [{ service: SERVICE_ID }],
    status: 'pending',
    provider: null,
    userLocation: { coordinates: [-79.5, 43.5] },
  }, { bookingId: 'booking-id' });

  assert.equal(result.notified, 1);
  assert.deepEqual(notified, ['nearby-provider']);
  assert.equal(filters.length, 2);
  assert.equal(filters[1].location, undefined);
});

test('free test dispatch reaches every nearby active provider without service assignments', async (t) => {
  const providers = [
    { _id: PROVIDER_ID, user: 'provider-user-1' },
    { _id: 'provider-record-2', user: 'provider-user-2' },
  ];
  let providerFilter;
  const notified = [];
  patch(Provider, 'find', (filter) => {
    providerFilter = filter;
    return query(providers);
  }, t);
  patch(Booking, 'updateOne', async () => ({ matchedCount: 1 }), t);
  patch(Notif, 'newBookingRequest', async (user) => { notified.push(user); }, t);

  const freeTestService = { _id: SERVICE_ID, tags: ['free-test-booking'] };
  const result = await dispatchBooking({
    _id: 'free-test-booking-id',
    service: freeTestService,
    services: [{ service: freeTestService }],
    status: 'pending',
    provider: null,
    userLocation: { coordinates: [-79.5, 43.5] },
  }, { bookingId: 'free-test-booking-id' });

  assert.equal(providerFilter.servicesOffered, undefined);
  assert.equal(providerFilter.user, undefined);
  assert.equal(result.notified, 2);
  assert.deepEqual(notified, providers.map((provider) => provider.user));
});

test('grouped booking persists a server-priced snapshot and selected provider', async (t) => {
  const service = activeService(SERVICE_ID, { duration: 25, price: 240 });
  const secondService = activeService(SECOND_SERVICE_ID, { duration: 40, price: 100 });
  const provider = {
    _id: PROVIDER_ID,
    user: 'provider-user-id',
    servicesOffered: [SERVICE_ID, SECOND_SERVICE_ID],
    workingHours: { mon: { from: '09:00', to: '12:00', off: false } },
  };
  patchAvailabilityModels(t, { services: [service, secondService], providers: [provider] });
  let savedBooking = null;
  let createCalls = 0;
  patch(Booking, 'findOne', () => query(savedBooking), t);
  patch(BookingReservation, 'updateOne', async () => ({ acknowledged: true }), t);
  patch(BookingReservation, 'findOneAndUpdate', () => query({ reservations: [] }), t);
  let created;
  patch(Booking, 'create', async (payload) => {
    createCalls += 1;
    created = payload;
    savedBooking = {
      ...payload,
      _id: payload._id,
      populate: async function () {
        this.service = service;
        this.provider = provider;
        return this;
      },
    };
    return savedBooking;
  }, t);
  patch(Booking, 'countDocuments', async () => 1, t);
  patch(Notif, 'bookingReceived', async () => {}, t);
  patch(Notif, 'newBookingRequest', async () => {}, t);

  const result = await responseHandler(bookingController.createBooking, {
    user: { _id: 'customer-id', firstName: 'Customer' },
    body: {
      services: [
        { serviceId: SERVICE_ID, quantity: 2 },
        { serviceId: SECOND_SERVICE_ID, quantity: 1 },
      ],
      date: '2030-01-07',
      time: '09:00 AM',
      providerId: PROVIDER_ID,
      serviceMode: 'home',
      paymentMode: 'pay_online',
      userLat: 43.6532,
      userLng: -79.3832,
      amount: 1,
    },
  });

  assert.equal(result.statusCode, 201);
  assert.equal(created.amount, 580);
  assert.equal(String(created.service), SERVICE_ID);
  assert.equal(String(created.provider), PROVIDER_ID);
  assert.deepEqual(created.services, [
    { service: service._id, quantity: 2, unitPrice: 240, duration: 25 },
    { service: secondService._id, quantity: 1, unitPrice: 100, duration: 40 },
  ]);

  const duplicate = await responseHandler(bookingController.createBooking, {
    user: { _id: 'customer-id', firstName: 'Customer' },
    body: {
      services: [
        { serviceId: SERVICE_ID, quantity: 2 },
        { serviceId: SECOND_SERVICE_ID, quantity: 1 },
      ],
      date: '2030-01-07',
      time: '09:00 AM',
      providerId: PROVIDER_ID,
      serviceMode: 'home',
      paymentMode: 'pay_online',
      userLat: 43.6532,
      userLng: -79.3832,
      amount: 1,
    },
  });
  assert.equal(duplicate.statusCode, 200);
  assert.equal(createCalls, 1);
});

test('provider-time reservations atomically reject overlapping concurrent slots and release on cancellation', async (t) => {
  const reservations = [];
  patch(BookingReservation, 'updateOne', async (filter, update) => {
    if (update.$pull) {
      const bookingId = String(update.$pull.reservations.bookingId);
      for (let index = reservations.length - 1; index >= 0; index -= 1) {
        if (String(reservations[index].bookingId) === bookingId) reservations.splice(index, 1);
      }
    }
    return { acknowledged: true };
  }, t);
  patch(BookingReservation, 'findOneAndUpdate', (filter, update) => {
    const candidate = update.$push.reservations;
    assert.deepEqual(filter.reservations.$not.$elemMatch, {
      startMinute: { $lt: candidate.endMinute },
      endMinute: { $gt: candidate.startMinute },
    });
    const overlaps = reservations.some((entry) =>
      entry.startMinute < candidate.endMinute && entry.endMinute > candidate.startMinute
    );
    if (overlaps) return query(null);
    reservations.push(candidate);
    return query({ reservations: [...reservations] });
  }, t);
  patch(BookingReservation, 'findOne', () => query({ reservations: [...reservations] }), t);

  const [first, overlapping] = await Promise.all([
    reserveProviderTime({
      providerId: PROVIDER_ID,
      date: '2030-01-07',
      bookingId: 'booking-one',
      requestFingerprint: 'fingerprint-one',
      startMinute: 540,
      endMinute: 600,
    }),
    reserveProviderTime({
      providerId: PROVIDER_ID,
      date: '2030-01-07',
      bookingId: 'booking-two',
      requestFingerprint: 'fingerprint-two',
      startMinute: 570,
      endMinute: 630,
    }),
  ]);
  assert.deepEqual([first.reserved, overlapping.reserved].sort(), [false, true]);
  const winnerId = first.reserved ? 'booking-one' : 'booking-two';
  const duplicate = await reserveProviderTime({
    providerId: PROVIDER_ID,
    date: '2030-01-07',
    bookingId: winnerId,
    requestFingerprint: first.reserved ? 'fingerprint-one' : 'fingerprint-two',
    startMinute: first.reserved ? 540 : 570,
    endMinute: first.reserved ? 600 : 630,
  });
  assert.equal(duplicate.reserved, true);
  assert.equal(duplicate.existing, true);

  await releaseProviderTime(PROVIDER_ID, '2030-01-07', winnerId);
  assert.equal(reservations.length, 0);

  const firstSlot = await reserveProviderTime({
    providerId: PROVIDER_ID,
    date: '2030-01-07',
    bookingId: 'booking-three',
    requestFingerprint: 'fingerprint-three',
    startMinute: 540,
    endMinute: 600,
  });
  const adjacentSlot = await reserveProviderTime({
    providerId: PROVIDER_ID,
    date: '2030-01-07',
    bookingId: 'booking-four',
    requestFingerprint: 'fingerprint-four',
    startMinute: 600,
    endMinute: 630,
  });
  assert.equal(firstSlot.reserved, true);
  assert.equal(adjacentSlot.reserved, true);
});

test('provider working hours endpoint rejects incomplete schedules and saves valid weekly hours', async (t) => {
  const route = providerRoutes.stack.find((layer) =>
    layer.route?.path === '/working-hours' && layer.route.methods.put
  );
  assert.ok(route);
  let filter;
  let update;
  patch(Provider, 'findOneAndUpdate', (nextFilter, nextUpdate) => {
    filter = nextFilter;
    update = nextUpdate;
    return query({ workingHours: nextUpdate.$set.workingHours });
  }, t);

  const invalid = Object.fromEntries(
    ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((day) => [day, { off: true }])
  );
  delete invalid.sun;
  await assert.rejects(responseHandler(providerController.updateWorkingHours, {
    user: { _id: 'user-id' },
    body: { workingHours: invalid },
  }), (error) => error.statusCode === 400);

  const schedule = Object.fromEntries(
    ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((day) => [day, { off: true }])
  );
  schedule.mon = { off: false, from: '09:00', to: '17:00' };
  const result = await responseHandler(providerController.updateWorkingHours, {
    user: { _id: 'user-id' },
    body: { workingHours: schedule },
  });
  assert.equal(result.statusCode, 200);
  assert.deepEqual(filter, { user: 'user-id', status: { $in: ['active', 'approved'] } });
  assert.equal(update.$set.workingHours.mon.from, '09:00');
  assert.equal(result.body.data.mon.to, '17:00');
});

test('availability endpoint is registered before route parameters', () => {
  const availability = bookingRoutes.stack.find((layer) =>
    layer.route?.path === '/availability' && layer.route.methods.get
  );
  assert.ok(availability);
  assert.equal(availability.route.stack[availability.route.stack.length - 1].handle,
    bookingController.getAvailability);
});
