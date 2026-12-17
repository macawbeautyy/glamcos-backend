/**
 * CRM: enquiries from the app land in one list, data scopes hold,
 * assignment rules hold, the timeline is append-only, and status changes
 * flow both ways with the original enquiry.
 *
 *   ADMIN_TEST_MONGO_URI=mongodb://127.0.0.1:27095/x node --test test/crm.test.js
 * Uses its own database (crm_test), dropped at the start and end of the run.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const MONGO = process.env.ADMIN_TEST_MONGO_URI && process.env.ADMIN_TEST_MONGO_URI.replace(/\/[^/]*$/, '/crm_test');
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'test-refresh-secret';
process.env.RATE_LIMIT_MAX = '100000';

test('CRM', { skip: !MONGO && 'set ADMIN_TEST_MONGO_URI to run' }, async (t) => {
  const mongoose = require('mongoose');
  const express = require('express');
  const routes = require('../src/routes');
  const { errorHandler } = require('../src/middleware/errorHandler');
  const User = require('../src/models/User');
  const AdminRole = require('../src/models/AdminRole');
  const CrmLead = require('../src/models/CrmLead');
  const CrmActivity = require('../src/models/CrmActivity');
  const FranchiseInquiry = require('../src/models/FranchiseInquiry');
  const SalonSpaceInquiry = require('../src/models/SalonSpaceInquiry');
  const crm = require('../src/services/crm');

  await mongoose.connect(MONGO);
  await mongoose.connection.db.dropDatabase();
  await CrmLead.syncIndexes();
  crm._resetBackfill();

  const app = express();
  app.set('trust proxy', true);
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

  let ip = 10;
  const call = async (method, path, token, body) => {
    const r = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'X-Forwarded-For': `10.2.0.${ip++}` },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const wait = () => new Promise((r) => setTimeout(r, 150)); // hooks run after the response

  const PASS = 'Str0ngPass99';
  const mgrRole = await AdminRole.create({ name: 'Sales lead', department: 'Sales', scope: 'department', permissions: ['enquiries.view', 'enquiries.manage', 'enquiries.assign'] });
  const execRole = await AdminRole.create({ name: 'Sales rep', department: 'Sales', scope: 'assigned', permissions: ['enquiries.view', 'enquiries.manage'] });
  const supportRole = await AdminRole.create({ name: 'Support', scope: 'all', permissions: ['customers.view'] });
  const owner = await User.create({ firstName: 'Owner', lastName: 'A', email: 'owner@example.test', password: PASS, role: 'superadmin' });
  const mgr = await User.create({ firstName: 'Mina', lastName: 'Lead', email: 'mgr@example.test', password: PASS, role: 'admin', adminRole: mgrRole._id, department: 'Sales' });
  const rep1 = await User.create({ firstName: 'Ravi', lastName: 'Rep', email: 'rep1@example.test', password: PASS, role: 'admin', adminRole: execRole._id, department: 'Sales' });
  const rep2 = await User.create({ firstName: 'Tara', lastName: 'Rep', email: 'rep2@example.test', password: PASS, role: 'admin', adminRole: execRole._id, department: 'Sales' });
  const support = await User.create({ firstName: 'Sam', lastName: 'Help', email: 'help@example.test', password: PASS, role: 'admin', adminRole: supportRole._id });
  const customer = await User.create({ firstName: 'Cust', lastName: 'Omer', email: 'cust@example.test', password: PASS, role: 'user' });
  const tok = Object.fromEntries([['owner', owner], ['mgr', mgr], ['rep1', rep1], ['rep2', rep2], ['support', support]].map(([k, u]) => [k, u.getAdminToken()]));

  // An enquiry from before the CRM, saved straight to its collection.
  await FranchiseInquiry.collection.insertOne({ name: 'Old Lead', phone: '+919800000001', franchiseName: 'Macaw Studio', status: 'closed', createdAt: new Date('2026-01-05'), updatedAt: new Date('2026-01-06') });

  let franchiseLead;
  await t.test('new enquiries from the app land in the CRM once, older ones are backfilled', async () => {
    const f = await FranchiseInquiry.create({ name: 'Asha', phone: '+919800000002', city: 'Pune', franchiseName: 'Macaw Studio', budget: '10-20L', user: customer._id });
    await SalonSpaceInquiry.create({ name: 'Imran', phone: '+919800000003', spaceTitle: 'Bandra chair', intent: 'rent' });
    await wait();
    const r = await call('GET', '/admin/crm/leads', tok.owner);
    assert.equal(r.status, 200);
    assert.equal(r.body.data.total, 3);
    franchiseLead = r.body.data.items.find((l) => l.name === 'Asha');
    assert.equal(franchiseLead.source, 'franchise');
    assert.equal(franchiseLead.subject, 'Macaw Studio');
    assert.equal(franchiseLead.details.budget, '10-20L');
    assert.equal(String(franchiseLead.sourceId), String(f._id));
    const old = r.body.data.items.find((l) => l.name === 'Old Lead');
    assert.equal(old.status, 'closed', 'closed elsewhere stays closed, with no invented outcome');
    // Running the backfill again adds nothing.
    crm._resetBackfill();
    assert.equal(await crm.backfill(), 0);
    assert.equal(await CrmLead.countDocuments(), 3);
  });

  await t.test('roles without CRM access are refused', async () => {
    assert.equal((await call('GET', '/admin/crm/leads', tok.support)).status, 403);
  });

  await t.test('a rep sees only their own leads; unassigned leads are hidden from them', async () => {
    const r = await call('GET', '/admin/crm/leads', tok.rep1);
    assert.equal(r.body.data.total, 0);
    assert.equal((await call('GET', `/admin/crm/leads/${franchiseLead.id}`, tok.rep1)).status, 404);
  });

  await t.test('only people allowed to assign can give a lead to someone else', async () => {
    const denied = await call('PATCH', `/admin/crm/leads/${franchiseLead.id}`, tok.rep2, { ownerId: String(rep1._id) });
    assert.equal(denied.status, 404, 'outside their scope it does not exist');
    const notStaff = await call('PATCH', `/admin/crm/leads/${franchiseLead.id}`, tok.owner, { ownerId: String(customer._id) });
    assert.equal(notStaff.status, 400);
    const ok = await call('PATCH', `/admin/crm/leads/${franchiseLead.id}`, tok.owner, { ownerId: String(rep1._id) });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.data.owner.name, 'Ravi Rep');
    const rep1List = await call('GET', '/admin/crm/leads', tok.rep1);
    assert.equal(rep1List.body.data.total, 1);
    assert.equal((await call('GET', '/admin/crm/leads', tok.rep2)).body.data.total, 0);
    // The manager sees leads owned by anyone in Sales.
    assert.equal((await call('GET', '/admin/crm/leads', tok.mgr)).body.data.total, 1);
    const reassign = await call('PATCH', `/admin/crm/leads/${franchiseLead.id}`, tok.rep1, { ownerId: String(rep2._id) });
    assert.equal(reassign.status, 403);
  });

  await t.test('a logged call moves a new lead to contacted and updates the customer enquiry', async () => {
    const r = await call('POST', `/admin/crm/leads/${franchiseLead.id}/activities`, tok.rep1, { type: 'call', text: 'Spoke, wants a brochure' });
    assert.equal(r.status, 201);
    await wait();
    const lead = await CrmLead.findById(franchiseLead.id).lean();
    assert.equal(lead.status, 'contacted');
    const src = await FranchiseInquiry.findById(franchiseLead.sourceId).lean();
    assert.equal(src.status, 'contacted');
    assert.equal((await call('POST', `/admin/crm/leads/${franchiseLead.id}/activities`, tok.rep1, { type: 'note', text: '  ' })).status, 400);
  });

  await t.test('follow-ups show as overdue; lost needs a reason; closing clears the follow-up', async () => {
    const past = new Date(Date.now() - 3600e3).toISOString();
    await call('PATCH', `/admin/crm/leads/${franchiseLead.id}`, tok.rep1, { followUpAt: past });
    const overdue = await call('GET', '/admin/crm/leads?due=overdue', tok.rep1);
    assert.equal(overdue.body.data.total, 1);
    assert.equal(overdue.body.data.items[0].isOverdue, true);
    const sum = await call('GET', '/admin/crm/summary', tok.rep1);
    assert.equal(sum.body.data.overdue, 1);
    assert.equal(sum.body.data.mine, 1);
    assert.equal((await call('PATCH', `/admin/crm/leads/${franchiseLead.id}`, tok.rep1, { status: 'lost' })).status, 400);
    const lost = await call('PATCH', `/admin/crm/leads/${franchiseLead.id}`, tok.rep1, { status: 'lost', lostReason: 'Budget too low' });
    assert.equal(lost.status, 200);
    assert.equal(lost.body.data.followUpAt, null);
    await wait();
    assert.equal((await FranchiseInquiry.findById(franchiseLead.sourceId).lean()).status, 'closed');
  });

  await t.test('a change on the older enquiries page is mirrored onto the lead', async () => {
    const lead = await CrmLead.findOne({ source: 'salon_space' });
    await SalonSpaceInquiry.findByIdAndUpdate(lead.sourceId, { $set: { status: 'contacted' } }, { new: true });
    await wait();
    assert.equal((await CrmLead.findById(lead._id).lean()).status, 'contacted');
  });

  await t.test('the timeline records each step and cannot be edited', async () => {
    const r = await call('GET', `/admin/crm/leads/${franchiseLead.id}`, tok.rep1);
    const types = r.body.data.activities.map((a) => a.type).reverse();
    assert.deepEqual(types, ['created', 'assign', 'call', 'follow_up', 'status']);
    await assert.rejects(CrmActivity.updateOne({ lead: franchiseLead.id }, { $set: { text: 'x' } }));
    await assert.rejects(CrmActivity.deleteMany({}));
  });

  await t.test('staff can add a lead by hand; it is theirs and needs a way to reach the person', async () => {
    assert.equal((await call('POST', '/admin/crm/leads', tok.rep2, { name: 'Walk-in' })).status, 400);
    const r = await call('POST', '/admin/crm/leads', tok.rep2, { name: 'Walk-in', phone: '+91 98000 00009', subject: 'Bridal package' });
    assert.equal(r.status, 201);
    assert.equal(r.body.data.owner.id, String(rep2._id));
    assert.equal((await call('GET', '/admin/crm/leads', tok.rep2)).body.data.total, 1);
    const sneaky = await call('POST', '/admin/crm/leads', tok.rep2, { name: 'X', phone: '+919800000010', ownerId: String(rep1._id) });
    assert.equal(sneaky.status, 403);
  });

  await t.test('assignable people are staff who can work enquiries', async () => {
    const r = await call('GET', '/admin/crm/owners', tok.mgr);
    const names = r.body.data.map((u) => u.name).sort();
    assert.deepEqual(names, ['Mina Lead', 'Owner A', 'Ravi Rep', 'Tara Rep']);
  });
});
