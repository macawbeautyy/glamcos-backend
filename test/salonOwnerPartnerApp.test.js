/**
 * Salon owners sign in to the Partner app with their phone and manage their
 * bookings. Runs against a throwaway MongoDB:
 *   PARTNER_TEST_MONGO_URI=mongodb://127.0.0.1:27095/salon_owner_test node --test test/salonOwnerPartnerApp.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const MONGO = process.env.PARTNER_TEST_MONGO_URI;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'test-refresh-secret';

const sentCodes = {};
const whatsapp = require('../src/services/whatsappNotify');
whatsapp.sendWhatsAppOtp = async (phone, code) => { sentCodes[phone] = code; };
whatsapp.sendWhatsAppAlert = async () => {};
const storage = require('../src/services/partnerDocumentStorage');
storage.saveDocument = async ({ applicationId, key }) => ({ storage: 'cloudinary', path: `https://example.test/${applicationId}/${key}.jpg` });
storage.deleteDocument = async () => {};
const { Notif } = require('../src/services/notifications');
const pushed = [];
Notif.salonAppointmentUpdated = async (userId, info) => { pushed.push({ userId: String(userId), ...info }); };

test('salon owner uses the Partner app', { skip: !MONGO && 'set PARTNER_TEST_MONGO_URI to run' }, async (t) => {
  const mongoose = require('mongoose');
  const express = require('express');
  const routes = require('../src/routes');
  const { errorHandler } = require('../src/middleware/errorHandler');
  const User = require('../src/models/User');
  const SalonPartner = require('../src/models/SalonPartner');
  const SalonAppointment = require('../src/models/SalonAppointment');

  await mongoose.connect(MONGO);
  await mongoose.connection.db.dropDatabase();
  await Promise.all([User, SalonPartner, SalonAppointment].map((m) => m.syncIndexes()));

  const app = express();
  app.use(express.json({ limit: '5mb' }));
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
  const signIn = async (phone) => {
    await call('POST', '/partner-applications/otp/send', { phone, whatsappConsent: true });
    const r = await call('POST', '/partner-applications/otp/verify', { phone, otp: sentCodes[phone] });
    assert.equal(r.status, 200);
    return r.body.data;
  };

  const salonFields = {
    salonName: 'Glow Studio', yearsOld: 3, address: '12 Market Road', city: 'Noida', pincode: '201301',
    avgMonthlySale: 100000, seatingCapacity: 4, services: ['Hair'],
  };

  // 1. Salon applied without an account (guest form), still under review.
  const PENDING = '+919800000001';
  await SalonPartner.create({ ...salonFields, ownerName: 'Pending Owner', phone: '9800000001' });
  let d = await signIn(PENDING);
  assert.equal(d.state, 'salon_application');
  assert.equal(d.salonStatus, 'pending', 'pending salon shows the review screen');

  // 2. Approved salon that was sent as a guest: sign-in creates and links the account.
  const OWNER = '+919800000002';
  const salon = await SalonPartner.create({ ...salonFields, ownerName: 'Riya Sharma', phone: '9800000002', status: 'approved' });
  d = await signIn(OWNER);
  assert.equal(d.state, 'approved');
  assert.equal(d.accountType, 'salon');
  assert.equal(d.salon.salonName, 'Glow Studio');
  assert.ok(d.tokens.accessToken);
  const linked = await SalonPartner.findById(salon._id);
  assert.ok(linked.userId, 'salon now linked to the account');
  assert.equal(String(linked.userId), String(d.user._id));
  const token = d.tokens.accessToken;

  // Same number again: no second account.
  d = await signIn(OWNER);
  assert.equal(String(d.user._id), String(linked.userId));
  assert.equal(await User.countDocuments({ phone: OWNER }), 1);

  // 3. Owner reads their salon and bookings.
  let r = await call('GET', '/salon-partners/my', null, token);
  assert.equal(r.body.partner.status, 'approved');

  const customer = await User.create({ firstName: 'Cust', lastName: 'One', email: 'c1@test.invalid', password: 'Password123!', role: 'user', status: 'active' });
  const today = new Date().toISOString().slice(0, 10);
  const unpaid = await SalonAppointment.create({ partnerId: salon._id, userId: customer._id, userName: 'Cust One', userPhone: '9811111111', service: 'Hair', date: today, timeSlot: '10:00' });
  const paid = await SalonAppointment.create({ partnerId: salon._id, userId: customer._id, userName: 'Cust One', userPhone: '9811111111', service: 'Hair', date: today, timeSlot: '11:00', paid: true, tokenAmount: 100 });

  r = await call('GET', '/salon-appointments/owner?filter=today', null, token);
  assert.equal(r.status, 200);
  assert.equal(r.body.appointments.length, 2);

  // 4. Confirm, then mark done; illegal moves refused.
  r = await call('PATCH', `/salon-appointments/owner/${unpaid._id}/status`, { status: 'completed' }, token);
  assert.equal(r.status, 409, 'cannot finish a booking that was never confirmed');
  r = await call('PATCH', `/salon-appointments/owner/${unpaid._id}/status`, { status: 'confirmed' }, token);
  assert.equal(r.status, 200);
  r = await call('PATCH', `/salon-appointments/owner/${unpaid._id}/status`, { status: 'completed' }, token);
  assert.equal(r.status, 200);
  assert.equal(r.body.appointment.status, 'completed');
  assert.deepEqual(pushed.map((p) => p.status), ['confirmed', 'completed']);
  assert.equal(pushed[0].userId, String(customer._id), 'customer is told');

  // Paid booking can't be declined by the salon (refund goes via support).
  r = await call('PATCH', `/salon-appointments/owner/${paid._id}/status`, { status: 'cancelled' }, token);
  assert.equal(r.status, 409);

  // 5. Someone else can't touch this salon's bookings.
  const other = await signIn('+919800000003').catch(() => null);
  assert.ok(other);
  const stranger = await User.create({ firstName: 'Str', lastName: 'Anger', email: 's@test.invalid', password: 'Password123!', role: 'user', status: 'active' });
  r = await call('PATCH', `/salon-appointments/owner/${paid._id}/status`, { status: 'confirmed' }, stranger.getSignedToken());
  assert.equal(r.status, 404);
});

test('salon request to live salon', { skip: !MONGO && 'set PARTNER_TEST_MONGO_URI to run' }, async (t) => {
  const mongoose = require('mongoose');
  const express = require('express');
  const routes = require('../src/routes');
  const { errorHandler } = require('../src/middleware/errorHandler');
  const User = require('../src/models/User');
  const SalonPartner = require('../src/models/SalonPartner');
  const PartnerLead = require('../src/models/PartnerLead');

  await mongoose.connect(MONGO.replace(/\/([^/?]+)(\?|$)/, '/$1_flow$2'));
  await mongoose.connection.db.dropDatabase();
  await Promise.all([User, SalonPartner, PartnerLead].map((m) => m.syncIndexes()));
  const app = express();
  app.use('/api/v1/salon-partners/onboarding/me/photos', express.json({ limit: '3mb' }));
  app.use(express.json({ limit: '10kb' }));
  app.use('/api/v1', routes);
  app.use(errorHandler);
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  t.after(async () => { server.close(); await mongoose.connection.db.dropDatabase(); await mongoose.disconnect(); });
  const call = async (method, path, body, token, form) => {
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body && !form) headers['Content-Type'] = 'application/json';
    const res = await fetch(base + path, { method, headers, body: form ? body : (body ? JSON.stringify(body) : undefined) });
    return { status: res.status, body: await res.json() };
  };
  const signIn = async (phone) => {
    await call('POST', '/partner-applications/otp/send', { phone, whatsappConsent: true });
    const r = await call('POST', '/partner-applications/otp/verify', { phone, otp: sentCodes[phone] });
    assert.equal(r.status, 200);
    return r.body.data;
  };
  const admin = await User.create({ firstName: 'Ad', lastName: 'Min', email: 'a@test.invalid', password: 'Password123!', role: 'admin', status: 'active' });
  const adminToken = admin.getSignedToken();

  // 1. Owner sends the short form from the customer app.
  let r = await call('POST', '/partner-leads', { kind: 'salon', name: 'Riya Sharma', phone: '9800000011', city: 'Noida', salonName: 'Glow Studio', area: 'Sector 18', acceptTerms: true });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.data.kind, 'salon');
  r = await call('POST', '/partner-leads', { kind: 'salon', name: 'No Salon', phone: '9800000012', city: 'Noida', acceptTerms: true });
  assert.equal(r.status, 400, 'salon name is required');

  // Not approved yet: the Partner app can't open anything for this number.
  const PHONE = '+919800000011';
  let d = await signIn(PHONE);
  assert.notEqual(d.state, 'salon_application');

  // 2. Admin sees it tagged as a salon and approves.
  r = await call('GET', '/partner-leads/admin?kind=salon', null, adminToken);
  assert.equal(r.body.data.items.length, 1);
  const leadId = r.body.data.items[0].id;
  r = await call('POST', `/partner-leads/admin/${leadId}/approve`, {}, adminToken);
  assert.equal(r.status, 200);
  assert.equal(await SalonPartner.countDocuments({ status: 'draft' }), 1, 'approval opens a salon registration');

  // 3. Owner signs in to the Partner app and lands in the salon registration.
  d = await signIn(PHONE);
  assert.equal(d.state, 'salon_application');
  assert.equal(d.salonStatus, 'draft');
  const tok = d.applicationToken;
  r = await call('GET', '/salon-partners/onboarding/me', null, tok);
  assert.equal(r.status, 200);
  assert.equal(r.body.data.salon.salonName, 'Glow Studio');
  assert.deepEqual(r.body.data.salon.missing, ['salon', 'treatments', 'hours', 'photos', 'documents', 'bank']);

  // Submitting early is refused.
  r = await call('POST', '/salon-partners/onboarding/me/submit', { termsAccepted: true }, tok);
  assert.equal(r.status, 400);

  // 4. Fill every step.
  r = await call('PUT', '/salon-partners/onboarding/me', { section: 'salon', data: { pincode: '1234' } }, tok);
  assert.equal(r.status, 400, 'bad pincode');
  r = await call('PUT', '/salon-partners/onboarding/me', { section: 'salon', data: { salonName: 'Glow Studio', address: '12 Market Road', city: 'Noida', pincode: '201301', seatingCapacity: 4, yearsOld: 3 } }, tok);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(r.body.data.missing.includes('salon'), 'map pin still needed');
  r = await call('PUT', '/salon-partners/onboarding/me', { section: 'salon', data: { lat: 0, lng: 0 } }, tok);
  assert.equal(r.status, 400, 'pin outside India is refused');
  r = await call('PUT', '/salon-partners/onboarding/me', { section: 'salon', data: { lat: 28.5703, lng: 77.3218 } }, tok);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(!r.body.data.missing.includes('salon'), 'salon details complete with the pin');
  r = await call('PUT', '/salon-partners/onboarding/me', { section: 'treatments', data: { services: ['hair', 'Nails', '  Bridal   makeup ', 'Nails', 'x'] } }, tok);
  assert.deepEqual(r.body.data.services, ['Hair', 'Nails', 'Bridal makeup'], 'common ones matched, own ones kept, junk dropped');
  r = await call('PUT', '/salon-partners/onboarding/me', { section: 'hours', data: { openHours: 'Open daily: 10:00 AM – 9:00 PM' } }, tok);
  assert.equal(r.status, 200);
  const photo = 'data:image/jpeg;base64,' + Buffer.alloc(40000, 1).toString('base64');
  r = await call('POST', '/salon-partners/onboarding/me/photos', { image: photo }, tok);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.data.images.length, 1);
  r = await call('POST', '/salon-partners/onboarding/me/staff', { name: 'Pooja', role: 'Stylist' }, tok);
  assert.equal(r.body.data.staff.length, 1);
  const form = new FormData();
  form.append('file', new Blob([Buffer.from('fake')], { type: 'image/jpeg' }), 'id.jpg');
  r = await call('POST', '/salon-partners/onboarding/me/documents/owner_id', form, tok, true);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await call('PUT', '/salon-partners/onboarding/me', { section: 'bank', data: { accountHolderName: 'Riya Sharma', accountNumber: '123456789012', ifscCode: 'HDFC0001234' } }, tok);
  assert.equal(r.body.data.bank.accountNumberLast4, '9012');
  assert.equal(r.body.data.bank.accountNumber, undefined, 'full account number never sent to the app');
  assert.deepEqual(r.body.data.missing, []);

  // 5. Submit: locked for editing while under review.
  r = await call('POST', '/salon-partners/onboarding/me/submit', { termsAccepted: true }, tok);
  assert.equal(r.status, 200);
  assert.equal(r.body.data.status, 'pending');
  r = await call('PUT', '/salon-partners/onboarding/me', { section: 'hours', data: { openHours: 'x' } }, tok);
  assert.equal(r.status, 409);

  // Not live for customers until approved.
  r = await call('GET', '/salon-appointments/salons');
  assert.equal(r.body.salons.length, 0);

  // 6. Admin asks for a change, owner fixes and resubmits, admin approves.
  r = await call('GET', '/salon-partners?status=pending', null, adminToken);
  const listed = r.body.partners[0];
  assert.equal(listed.documents[0].key, 'owner_id');
  assert.equal(listed.bank.accountNumber, '123456789012', 'admin sees the account number');
  r = await call('PATCH', `/salon-partners/${listed._id}/status`, { status: 'changes_requested' }, adminToken);
  assert.equal(r.status, 400, 'needs a note');
  r = await call('PATCH', `/salon-partners/${listed._id}/status`, { status: 'changes_requested', adminNote: 'Add a photo of the front' }, adminToken);
  assert.equal(r.status, 200);
  d = await signIn(PHONE);
  assert.equal(d.salonStatus, 'changes_requested');
  r = await call('GET', '/salon-partners/onboarding/me', null, d.applicationToken);
  assert.equal(r.body.data.salon.adminNote, 'Add a photo of the front');
  r = await call('POST', '/salon-partners/onboarding/me/photos', { image: photo }, d.applicationToken);
  assert.equal(r.status, 200);
  r = await call('POST', '/salon-partners/onboarding/me/submit', { termsAccepted: true }, d.applicationToken);
  assert.equal(r.body.data.status, 'pending');
  r = await call('PATCH', `/salon-partners/${listed._id}/status`, { status: 'approved' }, adminToken);
  assert.equal(r.status, 200);

  // 7. The waiting status screen gets a session; next sign-in goes to the dashboard.
  r = await call('GET', '/salon-partners/onboarding/me', null, d.applicationToken);
  assert.ok(r.body.data.session?.tokens?.accessToken, 'session handed over after approval');
  assert.equal(r.body.data.session.salon.salonName, 'Glow Studio');
  d = await signIn(PHONE);
  assert.equal(d.state, 'approved');
  assert.equal(d.accountType, 'salon');
  r = await call('GET', '/salon-appointments/salons');
  assert.equal(r.body.salons.length, 1, 'live for customers');
  const pub = r.body.salons[0];
  assert.equal(pub.lat, 28.5703, 'map pin shown to customers');
  for (const key of ['phone', 'email', 'documents', 'bank', 'gstNumber', 'adminNote', 'userId', 'terms', 'leadId']) {
    assert.equal(pub[key], undefined, `public salon list must not include ${key}`);
  }
});
