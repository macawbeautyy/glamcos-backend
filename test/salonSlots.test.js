/**
 * Salon slots follow the owner's hours and seats, and a full slot cannot be
 * booked again. Runs against a throwaway MongoDB:
 *   PARTNER_TEST_MONGO_URI=mongodb://127.0.0.1:27095/salon_slots_test node --test test/salonSlots.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseHours, slotTimes, seatsOf } = require('../src/services/salonSlots');

const MONGO = process.env.PARTNER_TEST_MONGO_URI;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'test-refresh-secret';

const { Notif } = require('../src/services/notifications');
Notif.salonAppointmentBooked = async () => {};
Notif.salonAppointmentCancelled = async () => {};

// A date some days ahead in India, with its weekday name.
function dayAhead(n) {
  const t = new Date(Date.now() + 330 * 60000 + n * 86400000);
  return { date: t.toISOString().slice(0, 10), weekday: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][t.getUTCDay()] };
}

test('hours text from the Partner app', () => {
  const h = parseHours('Mon, Tue, Wed: 10:00 AM – 1:00 PM');
  assert.deepEqual(h.days, ['Mon', 'Tue', 'Wed']);
  assert.equal(h.opens, 600);
  assert.equal(h.closes, 780);
  assert.equal(parseHours('Open daily: 9:00 AM – 9:00 PM').days.length, 7);
  assert.equal(parseHours('Closed').days.length, 0);
  assert.equal(seatsOf({ seatingCapacity: 3 }), 3);
  assert.equal(seatsOf({}), 1);

  const { date, weekday } = dayAhead(2);
  const open = slotTimes({ openHours: `${weekday}: 10:00 AM – 12:00 PM` }, date);
  assert.equal(open.closed, false);
  assert.deepEqual(open.times.map((t) => t.time), ['10:00', '10:30', '11:00', '11:30'], 'last slot ends at closing');
  const other = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].find((d) => d !== weekday);
  assert.equal(slotTimes({ openHours: `${other}: 10:00 AM – 12:00 PM` }, date).closed, true, 'closed day has no slots');
  assert.equal(slotTimes({ openHours: 'Open daily: 10:00 AM – 12:00 PM' }, dayAhead(-1).date).closed, true, 'no past days');
});

test('seats per slot', { skip: !MONGO && 'set PARTNER_TEST_MONGO_URI to run' }, async (t) => {
  const mongoose = require('mongoose');
  const express = require('express');
  const routes = require('../src/routes');
  const { errorHandler } = require('../src/middleware/errorHandler');
  const SalonPartner = require('../src/models/SalonPartner');
  const SalonAppointment = require('../src/models/SalonAppointment');
  const User = require('../src/models/User');

  await mongoose.connect(MONGO);
  await mongoose.connection.db.dropDatabase();
  await SalonAppointment.syncIndexes();

  const app = express();
  app.use(express.json());
  app.use('/api/v1', routes);
  app.use(errorHandler);
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  t.after(async () => {
    server.close();
    await mongoose.connection.db.dropDatabase();
    await mongoose.disconnect();
  });
  const call = async (method, path, body, token) => {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(base + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };

  const { date } = dayAhead(3);
  const salon = await SalonPartner.create({
    ownerName: 'Riya', phone: '9800000002', salonName: 'Glow Studio', city: 'Noida',
    status: 'approved', seatingCapacity: 2, openHours: 'Open daily: 10:00 AM – 12:00 PM',
  });
  const tokens = {};
  for (const n of [1, 2, 3, 4, 5]) {
    const u = await User.create({ firstName: 'Guest', lastName: String(n), email: `g${n}@test.invalid`, password: 'Password123!', role: 'user', status: 'active' });
    tokens[n] = u.getSignedToken();
  }
  const who = (n) => ({ partnerId: String(salon._id), date, timeSlot: '10:30', service: 'Hair cut', userName: `Guest ${n}`, userPhone: `98111111${String(n).padStart(2, '0')}` });

  let r = await call('GET', `/salon-appointments/slots/${salon._id}?date=${date}`);
  assert.equal(r.status, 200);
  assert.equal(r.body.seats, 2);
  assert.deepEqual(r.body.slots.map((s) => s.time), ['10:00', '10:30', '11:00', '11:30']);
  assert.ok(r.body.slots.every((s) => s.available && s.seatsLeft === 2));

  // Three people race for a slot with two seats: exactly two get in.
  const results = await Promise.all([1, 2, 3].map((n) => call('POST', '/salon-appointments', who(n), tokens[n])));
  assert.deepEqual(results.map((x) => x.status).sort(), [201, 201, 409]);
  assert.equal(await SalonAppointment.countDocuments({ partnerId: salon._id, date, timeSlot: '10:30' }), 2);

  r = await call('GET', `/salon-appointments/slots/${salon._id}?date=${date}`);
  const full = r.body.slots.find((s) => s.time === '10:30');
  assert.equal(full.available, false);
  assert.equal(full.seatsLeft, 0);

  // Booking without paying needs sign-in.
  r = await call('POST', '/salon-appointments', { ...who(4), timeSlot: '11:00' });
  assert.equal(r.status, 401);

  // Times outside the salon's hours are refused.
  r = await call('POST', '/salon-appointments', { ...who(4), timeSlot: '15:00' }, tokens[4]);
  assert.equal(r.status, 400);

  // The same person cannot hold two seats in one slot.
  r = await call('POST', '/salon-appointments', { ...who(4), timeSlot: '11:00' }, tokens[4]);
  assert.equal(r.status, 201);
  r = await call('POST', '/salon-appointments', { ...who(4), timeSlot: '11:00' }, tokens[4]);
  assert.equal(r.status, 409);

  // Cancelling frees the seat for someone else.
  const first = await SalonAppointment.findOne({ partnerId: salon._id, date, timeSlot: '10:30' });
  await SalonAppointment.updateOne({ _id: first._id }, { $set: { status: 'cancelled' }, $unset: { seat: 1 } });
  r = await call('POST', '/salon-appointments', who(5), tokens[5]);
  assert.equal(r.status, 201, 'freed seat can be booked');

  // The payment order is refused for a full slot, before anyone pays.
  r = await call('POST', '/salon-appointments/create-order', { partnerId: String(salon._id), date, timeSlot: '10:30' });
  assert.equal(r.status, 409);
});
