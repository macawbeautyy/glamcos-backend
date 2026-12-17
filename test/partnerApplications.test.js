/**
 * Partner onboarding end-to-end against a real MongoDB.
 *
 * Runs only when PARTNER_TEST_MONGO_URI points at a throwaway database, e.g.
 *   PARTNER_TEST_MONGO_URI=mongodb://127.0.0.1:27091/partner_test?directConnection=true node --test test/partnerApplications.test.js
 * The database is dropped at the start and end of the run.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const MONGO = process.env.PARTNER_TEST_MONGO_URI;

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'test-refresh-secret';

// Capture OTP codes instead of sending WhatsApp messages. Must happen before
// the controllers are required (they destructure sendWhatsAppOtp at load).
const sentCodes = {};
const whatsapp = require('../src/services/whatsappNotify');
whatsapp.sendWhatsAppOtp = async (phone, code) => { sentCodes[phone] = code; };
whatsapp.sendWhatsAppAlert = async () => {};

// Documents go to memory in this test.
const storage = require('../src/services/partnerDocumentStorage');
storage.saveDocument = async ({ applicationId, key }) => ({ storage: 'cloudinary', path: `https://example.test/${applicationId}/${key}.jpg` });
storage.deleteDocument = async () => {};

const { Notif } = require('../src/services/notifications');
Notif.providerApproved = async () => {};

test('partner onboarding flow', { skip: !MONGO && 'set PARTNER_TEST_MONGO_URI to run' }, async (t) => {
  const mongoose = require('mongoose');
  const express = require('express');
  const routes = require('../src/routes');
  const { errorHandler } = require('../src/middleware/errorHandler');
  const User = require('../src/models/User');
  const Provider = require('../src/models/Provider');
  const Category = require('../src/models/Category');
  const Service = require('../src/models/Service');
  const PartnerApplication = require('../src/models/PartnerApplication');
  const PartnerLead = require('../src/models/PartnerLead');
  const AuditLog = require('../src/models/AuditLog');

  await mongoose.connect(MONGO);
  await mongoose.connection.db.dropDatabase();
  await Promise.all([User, Provider, PartnerApplication, PartnerLead].map((m) => m.syncIndexes()));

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

  const call = async (method, path, body, token, isForm) => {
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body && !isForm) headers['Content-Type'] = 'application/json';
    const res = await fetch(base + path, { method, headers, body: isForm ? body : (body ? JSON.stringify(body) : undefined) });
    return { status: res.status, body: await res.json() };
  };

  // Seed: admin, a category with one service.
  const adminUser = await User.create({
    firstName: 'Admin', lastName: 'One', email: 'admin@test.invalid', password: 'Password123!',
    role: 'admin', status: 'active',
  });
  const adminToken = adminUser.getSignedToken();
  const category = await Category.create({ name: 'Facials', type: 'service', createdBy: adminUser._id });
  const service = await Service.collection.insertOne({
    name: 'Classic facial', category: category._id, status: 'active', isActive: true, price: 999,
  });
  const serviceId = String(service.insertedId);

  const PHONE = '+919811122233';

  // ── Unknown number: OTP then "new" with an application token ──────────────
  let r = await call('POST', '/partner-applications/otp/send', { phone: PHONE });
  assert.equal(r.status, 400, 'consent is required');
  r = await call('POST', '/partner-applications/otp/send', { phone: PHONE, whatsappConsent: true });
  assert.equal(r.status, 200);
  r = await call('POST', '/partner-applications/otp/verify', { phone: PHONE, otp: '000000' === sentCodes[PHONE] ? '111111' : '000000' });
  assert.equal(r.status, 400, 'wrong code rejected');
  r = await call('POST', '/partner-applications/otp/verify', { phone: PHONE, otp: sentCodes[PHONE] });
  assert.equal(r.status, 200);
  assert.equal(r.body.data.state, 'not_invited', 'invite-only: unknown numbers need an approved request');
  assert.equal(r.body.data.applicationToken, undefined);

  // ── "Become a Macaw Professional" request from the customer app ──────────
  r = await call('GET', '/partner-leads/page');
  assert.equal(r.status, 200);
  assert.ok(r.body.data.form.professions.length > 0);
  const leadBody = { name: 'Test Partner', phone: '9811122233', city: 'Delhi', profession: 'Beautician', gender: 'female', homeServices: true };
  r = await call('POST', '/partner-leads', leadBody);
  assert.equal(r.status, 400, 'consent is required');
  r = await call('POST', '/partner-leads', { ...leadBody, acceptTerms: true });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.data.phone, PHONE, 'stored as E.164');
  r = await call('POST', '/partner-leads', { ...leadBody, city: 'Gurugram', acceptTerms: true });
  assert.equal(r.status, 201);
  r = await call('GET', '/partner-leads/admin?status=new', null, adminToken);
  assert.equal(r.body.data.total, 1, 'a repeat request updates the open one');
  assert.equal(r.body.data.items[0].city, 'Gurugram');
  const leadId = r.body.data.items[0].id;
  r = await call('POST', `/partner-leads/admin/${leadId}/reject`, {}, adminToken);
  assert.equal(r.status, 400, 'rejection needs a reason');
  r = await call('POST', `/partner-leads/admin/${leadId}/approve`, {}, adminToken);
  assert.equal(r.status, 200);
  r = await call('PUT', '/partner-leads/admin/page', { hero: { title: 'Join us', imageUrl: 'http://insecure' } }, adminToken);
  assert.equal(r.status, 400, 'image links must be https');
  r = await call('PUT', '/partner-leads/admin/page', { hero: { title: 'Join us' }, faqs: [{ q: 'Q?', a: 'A.' }] }, adminToken);
  assert.equal(r.status, 200);
  r = await call('GET', '/partner-leads/page');
  assert.equal(r.body.data.hero.title, 'Join us');
  assert.equal(r.body.data.faqs.length, 1);
  assert.ok(r.body.data.benefits.length > 0, 'untouched sections keep their defaults');

  await call('POST', '/partner-applications/otp/send', { phone: PHONE, whatsappConsent: true });
  r = await call('POST', '/partner-applications/otp/verify', { phone: PHONE, otp: sentCodes[PHONE] });
  assert.equal(r.status, 200);
  assert.equal(r.body.data.state, 'new');
  assert.equal(r.body.data.tokens, undefined, 'no login tokens for unknown numbers');
  const appToken = r.body.data.applicationToken;
  assert.ok(appToken);
  assert.equal(await User.countDocuments({ phone: PHONE }), 0, 'no account created');

  // Application token is not a user token, and a user token is not an application token.
  r = await call('GET', '/auth/me', null, appToken);
  assert.equal(r.status, 401);
  r = await call('GET', '/partner-applications/me', null, adminToken);
  assert.equal(r.status, 401);

  // ── Fill sections ─────────────────────────────────────────────────────────
  r = await call('PUT', '/partner-applications/me', { section: 'personal', data: { fullName: 'Priya Sharma', email: 'priya@test.invalid' } }, appToken);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.data.missing, ['professional', 'services', 'location', 'availability', 'bank', 'documents']);

  r = await call('PUT', '/partner-applications/me', { section: 'personal', data: { dateOfBirth: '2015-01-01' } }, appToken);
  assert.equal(r.status, 400, 'under-18 rejected');
  r = await call('PUT', '/partner-applications/me', { section: 'professional', data: { partnerType: 'individual', experienceYears: 4, categories: [String(category._id)] } }, appToken);
  assert.equal(r.status, 200);
  r = await call('PUT', '/partner-applications/me', { section: 'services', data: { services: [new mongoose.Types.ObjectId().toString()] } }, appToken);
  assert.equal(r.status, 400, 'unknown service rejected');
  r = await call('PUT', '/partner-applications/me', { section: 'services', data: { services: [serviceId] } }, appToken);
  assert.equal(r.status, 200);
  r = await call('PUT', '/partner-applications/me', { section: 'location', data: { city: 'Delhi', address: '12 MG Road', pincode: '110001', latitude: 28.6, longitude: 77.2 } }, appToken);
  assert.equal(r.status, 200);
  r = await call('PUT', '/partner-applications/me', { section: 'availability', data: { workingHours: { mon: { from: '18:00', to: '09:00' } } } }, appToken);
  assert.equal(r.status, 400, 'closing before opening rejected');
  r = await call('PUT', '/partner-applications/me', { section: 'availability', data: { workingHours: { mon: { from: '09:00', to: '18:00' }, sun: { off: true } } } }, appToken);
  assert.equal(r.status, 200);
  r = await call('PUT', '/partner-applications/me', { section: 'bank', data: { accountHolderName: 'Priya Sharma', accountNumber: '123456789012', ifscCode: 'sbin0001234' } }, appToken);
  assert.equal(r.status, 200);
  assert.equal(r.body.data.bank.accountNumber, undefined, 'full account number never returned to the app');
  assert.equal(r.body.data.bank.accountNumberLast4, '9012');
  assert.deepEqual(r.body.data.missing, ['documents']);

  // Submit before documents → 422
  const cfg = (await call('GET', '/partner-applications/config')).body.data;
  r = await call('POST', '/partner-applications/me/submit', { termsAccepted: true, termsVersion: cfg.termsVersion }, appToken);
  assert.equal(r.status, 422);

  // ── Documents ─────────────────────────────────────────────────────────────
  for (const d of cfg.documents.filter((x) => x.required)) {
    const form = new FormData();
    form.append('file', new Blob([Buffer.from('fake-jpeg')], { type: 'image/jpeg' }), `${d.key}.jpg`);
    r = await call('POST', `/partner-applications/me/documents/${d.key}`, form, appToken, true);
    assert.equal(r.status, 200, `upload ${d.key}`);
  }
  const bad = new FormData();
  bad.append('file', new Blob([Buffer.from('x')], { type: 'image/jpeg' }), 'x.jpg');
  r = await call('POST', '/partner-applications/me/documents/not_a_doc', bad, appToken, true);
  assert.equal(r.status, 400, 'unknown document type rejected');
  assert.deepEqual((await call('GET', '/partner-applications/me', null, appToken)).body.data.application.missing, []);

  // ── Terms + submit (twice: idempotent) ────────────────────────────────────
  r = await call('POST', '/partner-applications/me/submit', { termsAccepted: false, termsVersion: cfg.termsVersion }, appToken);
  assert.equal(r.status, 400, 'terms required');
  r = await call('POST', '/partner-applications/me/submit', { termsAccepted: true, termsVersion: 'old' }, appToken);
  assert.equal(r.status, 409, 'stale terms version rejected');
  const [s1, s2] = await Promise.all([
    call('POST', '/partner-applications/me/submit', { termsAccepted: true, termsVersion: cfg.termsVersion }, appToken),
    call('POST', '/partner-applications/me/submit', { termsAccepted: true, termsVersion: cfg.termsVersion }, appToken),
  ]);
  assert.equal(s1.status, 200); assert.equal(s2.status, 200);
  const stored = await PartnerApplication.findOne({ phone: PHONE });
  assert.equal(stored.status, 'submitted');
  assert.equal(stored.history.filter((h) => h.action === 'submitted').length, 1, 'one submission recorded');
  assert.equal(stored.terms.version, cfg.termsVersion);

  r = await call('PUT', '/partner-applications/me', { section: 'personal', data: { fullName: 'Changed' } }, appToken);
  assert.equal(r.status, 409, 'locked while under review');

  // Signing in again while under review → state submitted, still no tokens.
  await PhoneOtpReset();
  r = await call('POST', '/partner-applications/otp/send', { phone: PHONE, whatsappConsent: true });
  assert.equal(r.status, 200);
  // resend cooldown
  r = await call('POST', '/partner-applications/otp/send', { phone: PHONE, whatsappConsent: true });
  assert.equal(r.status, 429, 'resend too soon blocked');

  // ── Admin: request changes → applicant edits → resubmit ───────────────────
  r = await call('GET', '/partner-applications/admin?status=submitted', null, adminToken);
  assert.equal(r.status, 200);
  assert.equal(r.body.data.length, 1);
  const appId = r.body.data[0]._id;
  r = await call('GET', `/partner-applications/admin/${appId}`, null, adminToken);
  assert.equal(r.body.data.application.bank.accountNumber, '123456789012', 'admin sees bank account');
  assert.ok(r.body.data.application.documents.every((d) => d.url));

  r = await call('GET', `/partner-applications/admin`, null, appToken);
  assert.equal(r.status, 401, 'applicant cannot reach admin');

  r = await call('POST', `/partner-applications/admin/${appId}/request-changes`, { note: 'PAN photo is blurry', sections: ['documents'] }, adminToken);
  assert.equal(r.status, 200);
  r = await call('GET', '/partner-applications/me', null, appToken);
  assert.equal(r.body.data.application.status, 'changes_requested');
  assert.equal(r.body.data.application.reviewNote, 'PAN photo is blurry');
  const again = new FormData();
  again.append('file', new Blob([Buffer.from('better')], { type: 'image/jpeg' }), 'pan.jpg');
  r = await call('POST', '/partner-applications/me/documents/pan_card', again, appToken, true);
  assert.equal(r.status, 200);
  r = await call('POST', '/partner-applications/me/submit', { termsAccepted: true, termsVersion: cfg.termsVersion }, appToken);
  assert.equal(r.status, 200);
  assert.ok((await PartnerApplication.findById(appId)).history.some((h) => h.action === 'resubmitted'));

  // ── Admin approves → account + provider exist, phone signs in ─────────────
  r = await call('POST', `/partner-applications/admin/${appId}/approve`, {}, adminToken);
  assert.equal(r.status, 200);
  r = await call('POST', `/partner-applications/admin/${appId}/approve`, {}, adminToken);
  assert.equal(r.status, 200, 'approve is idempotent');
  const user = await User.findOne({ phone: PHONE });
  assert.equal(user.provider_status, 'approved');
  assert.equal(user.role, 'provider');
  assert.equal(await User.countDocuments({ phone: PHONE }), 1);
  const provider = await Provider.findOne({ user: user._id });
  assert.equal(provider.status, 'active');
  assert.equal(provider.bankDetails.accountNumber, '123456789012');
  assert.deepEqual(provider.location.coordinates, [77.2, 28.6]);
  assert.equal(await AuditLog.countDocuments({ action: 'partner_application.approve' }), 1);

  // The waiting applicant's token now yields a dashboard session.
  r = await call('GET', '/partner-applications/me', null, appToken);
  assert.equal(r.body.data.application.status, 'approved');
  assert.ok(r.body.data.session.tokens.accessToken);

  await PhoneOtpReset();
  await call('POST', '/partner-applications/otp/send', { phone: PHONE, whatsappConsent: true });
  r = await call('POST', '/partner-applications/otp/verify', { phone: PHONE, otp: sentCodes[PHONE] });
  assert.equal(r.body.data.state, 'approved');
  const partnerToken = r.body.data.tokens.accessToken;
  r = await call('GET', '/providers/status', null, partnerToken);
  assert.equal(r.body.data.provider_status, 'approved');

  // ── Suspend → sign-in shows suspended, operations blocked; reactivate ─────
  r = await call('PUT', `/providers/admin/${provider._id}/suspend`, {}, adminToken);
  assert.equal(r.status, 400, 'reason required');
  r = await call('PUT', `/providers/admin/${provider._id}/suspend`, { reason: 'Customer complaints' }, adminToken);
  assert.equal(r.status, 200);
  r = await call('GET', '/providers/status', null, partnerToken);
  assert.equal(r.body.data.provider_status, 'suspended');
  assert.equal(r.body.data.suspension_reason, 'Customer complaints');
  await PhoneOtpReset();
  await call('POST', '/partner-applications/otp/send', { phone: PHONE, whatsappConsent: true });
  r = await call('POST', '/partner-applications/otp/verify', { phone: PHONE, otp: sentCodes[PHONE] });
  assert.equal(r.body.data.state, 'suspended');
  assert.equal(r.body.data.tokens, undefined);
  r = await call('PUT', `/providers/admin/${provider._id}/reactivate`, {}, adminToken);
  assert.equal(r.status, 200);
  assert.equal((await User.findById(user._id)).provider_status, 'approved');
  r = await call('GET', `/providers/admin/${provider._id}/history`, null, adminToken);
  assert.deepEqual(r.body.data.map((e) => e.action).sort(), ['partner_application.approve', 'partner_application.request_changes', 'provider.reactivate', 'provider.suspend']);

  // ── Rejection path for a second applicant ─────────────────────────────────
  const PHONE2 = '+919800000001';
  // Invite-only off: any verified number can start an application.
  r = await call('PUT', '/partner-applications/admin/settings', { inviteOnly: false }, adminToken);
  assert.equal(r.body.data.inviteOnly, false);
  await call('POST', '/partner-applications/otp/send', { phone: PHONE2, whatsappConsent: true });
  const v2 = await call('POST', '/partner-applications/otp/verify', { phone: PHONE2, otp: sentCodes[PHONE2] });
  await call('PUT', '/partner-applications/me', { section: 'personal', data: { fullName: 'Second Person' } }, v2.body.data.applicationToken);
  const app2 = await PartnerApplication.findOne({ phone: PHONE2 });
  r = await call('POST', `/partner-applications/admin/${app2._id}/reject`, { reason: 'x' }, adminToken);
  assert.equal(r.status, 409, 'drafts cannot be rejected');
  await PartnerApplication.updateOne({ _id: app2._id }, { status: 'submitted' });
  r = await call('POST', `/partner-applications/admin/${app2._id}/reject`, {}, adminToken);
  assert.equal(r.status, 400, 'reason required');
  r = await call('POST', `/partner-applications/admin/${app2._id}/reject`, { reason: 'Service area not open yet' }, adminToken);
  assert.equal(r.status, 200);
  await PhoneOtpReset();
  await call('POST', '/partner-applications/otp/send', { phone: PHONE2, whatsappConsent: true });
  r = await call('POST', '/partner-applications/otp/verify', { phone: PHONE2, otp: sentCodes[PHONE2] });
  assert.equal(r.body.data.state, 'rejected');
  assert.equal(r.body.data.application.reviewNote, 'Service area not open yet');
  assert.equal(await User.countDocuments({ phone: PHONE2 }), 0, 'rejected applicant has no account');

  // ── Settings: admin edits document list ───────────────────────────────────
  r = await call('PUT', '/partner-applications/admin/settings', { documents: [{ label: 'Profile photo', key: 'profile_photo' }, { label: 'Address proof' }], supportPhone: '+911234567890' }, adminToken);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.data.documents.map((d) => d.key), ['profile_photo', 'address_proof']);
  r = await call('PUT', '/partner-applications/admin/settings', { termsUrl: 'http://insecure' }, adminToken);
  assert.equal(r.status, 400);

  async function PhoneOtpReset() {
    // Skip the 30 s resend cooldown between steps of this test.
    await mongoose.connection.db.collection('phoneotpchallenges').deleteMany({});
  }
});
