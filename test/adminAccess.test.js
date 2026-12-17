/**
 * Admin Panel access: staff-only sign-in, lockout, roles and permissions
 * enforced by the backend, session end on role change, audit trail.
 *
 *   ADMIN_TEST_MONGO_URI=mongodb://127.0.0.1:27095/admin_access node --test test/adminAccess.test.js
 * The database is dropped at the start and end of the run.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const MONGO = process.env.ADMIN_TEST_MONGO_URI;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'test-refresh-secret';
process.env.RATE_LIMIT_MAX = '100000';

test('admin access control', { skip: !MONGO && 'set ADMIN_TEST_MONGO_URI to run' }, async (t) => {
  const mongoose = require('mongoose');
  const express = require('express');
  const routes = require('../src/routes');
  const { errorHandler } = require('../src/middleware/errorHandler');
  const User = require('../src/models/User');
  const AuditLog = require('../src/models/AuditLog');
  const Provider = require('../src/models/Provider');

  await mongoose.connect(MONGO);
  await mongoose.connection.db.dropDatabase();
  await Promise.all([User.syncIndexes(), require('../src/models/AdminRole').syncIndexes()]);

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

  // Each caller gets its own address so the shared auth rate limit never trips.
  let ipN = 10;
  const call = async (method, path, { token, body } = {}) => {
    const headers = { 'Content-Type': 'application/json', 'X-Forwarded-For': `10.0.0.${ipN++}` };
    if (token) headers.Authorization = `Bearer ${token}`;
    const r = await fetch(base + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
    let json = null;
    try { json = await r.json(); } catch { /* empty */ }
    return { status: r.status, body: json };
  };
  const signIn = (email, password) => call('POST', '/auth/admin/login', { body: { email, password } });

  const PASS = 'Str0ngPass99';
  await User.create({ firstName: 'Owner', lastName: 'One', email: 'owner@example.test', password: PASS, role: 'superadmin' });
  await User.create({ firstName: 'Old', lastName: 'Admin', email: 'legacy@example.test', password: PASS, role: 'admin' });
  await User.create({ firstName: 'Cust', lastName: 'Omer', email: 'customer@example.test', phone: '+919876500002', password: PASS, role: 'user' });
  const provider = await Provider.create({
    user: new mongoose.Types.ObjectId(), businessName: 'Test partner', status: 'pending',
  }).catch(() => null);

  await t.test('the push-to-user endpoint needs an admin', async () => {
    const r = await call('POST', '/support/notify-user', { body: { userId: 'x', message: 'hi' } });
    assert.equal(r.status, 401);
  });

  await t.test('customers cannot sign in to the Admin Panel', async () => {
    const r = await signIn('customer@example.test', PASS);
    assert.equal(r.status, 401);
    assert.match(r.body.message, /Incorrect email or password/);
  });

  let ownerToken;
  await t.test('a Super Admin signs in and holds every permission', async () => {
    const r = await signIn('owner@example.test', PASS);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    ownerToken = r.body.data.token;
    assert.ok(r.body.data.permissions.includes('team.manage'));
    const me = await call('GET', '/admin/me', { token: ownerToken });
    assert.equal(me.status, 200);
    assert.equal(me.body.data.user.isSuperAdmin, true);
  });

  await t.test('legacy admins keep access but cannot manage the team', async () => {
    const r = await signIn('legacy@example.test', PASS);
    assert.equal(r.status, 200);
    assert.equal(r.body.data.user.legacyFullAccess, true);
    assert.ok(r.body.data.permissions.includes('bank.reveal'));
    assert.ok(!r.body.data.permissions.includes('team.manage'));
    const create = await call('POST', '/admin/team', { token: r.body.data.token, body: { firstName: 'X', email: 'x@example.test', password: PASS, isSuperAdmin: true } });
    assert.equal(create.status, 403);
  });

  await t.test('five wrong passwords lock the account', async () => {
    for (let i = 0; i < 5; i += 1) assert.equal((await signIn('legacy@example.test', 'wrong-password-1')).status, 401);
    const locked = await signIn('legacy@example.test', PASS);
    assert.equal(locked.status, 429);
    const viaAppLogin = await call('POST', '/auth/login', { body: { email: 'legacy@example.test', password: PASS } });
    assert.equal(viaAppLogin.status, 429, 'the app sign-in must respect the same lock');
    await User.updateOne({ email: 'legacy@example.test' }, { $set: { lockUntil: null } });
  });

  let supportRoleId; let staffId; let staffToken;
  await t.test('default role templates exist and employees can be added', async () => {
    const roles = await call('GET', '/admin/roles', { token: ownerToken });
    assert.equal(roles.status, 200);
    const names = roles.body.data.map((r) => r.name);
    for (const n of ['Sales Manager', 'Customer Support', 'Finance Manager', 'Marketing Executive']) assert.ok(names.includes(n), n);
    supportRoleId = roles.body.data.find((r) => r.key === 'customer_support').id;

    const bad = await call('POST', '/admin/team', { token: ownerToken, body: { firstName: 'Sam', email: 'sam@example.test', password: 'short', roleId: supportRoleId } });
    assert.equal(bad.status, 400);
    const dupe = await call('POST', '/admin/team', { token: ownerToken, body: { firstName: 'Sam', email: 'customer@example.test', password: PASS, roleId: supportRoleId } });
    assert.equal(dupe.status, 409, 'a customer account is not silently turned into staff');

    const made = await call('POST', '/admin/team', { token: ownerToken, body: { firstName: 'Sam', lastName: 'Support', email: 'sam@example.test', password: PASS, roleId: supportRoleId } });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    staffId = made.body.data.id;
    assert.equal(made.body.data.role.name, 'Customer Support');

    const r = await signIn('sam@example.test', PASS);
    assert.equal(r.status, 200);
    staffToken = r.body.data.token;
    assert.ok(!r.body.data.permissions.includes('bank.reveal'));
  });

  await t.test('the backend enforces the role, not just the screen', async () => {
    const users = await call('GET', '/auth/admin/users', { token: staffToken });
    assert.equal(users.status, 200);
    const cust = users.body.data.users.find((u) => u.firstName === 'Cust');
    assert.equal(cust.phone, '+91******0002', 'phone numbers are masked without customers.reveal');
    assert.match(cust.email, /^c\*\*\*@example\.test$/);

    const ownerView = await call('GET', '/auth/admin/users', { token: ownerToken });
    assert.equal(ownerView.body.data.users.find((u) => u.firstName === 'Cust').phone, '+919876500002');

    assert.equal((await call('GET', '/payouts/admin/bank-details', { token: staffToken })).status, 403);
    assert.equal((await call('PATCH', '/payouts/admin/requests/abc/approve', { token: staffToken })).status, 403);
    if (provider) assert.equal((await call('PUT', `/providers/admin/${provider._id}/approve`, { token: staffToken })).status, 403);
    assert.equal((await call('POST', '/notifications/broadcast', { token: staffToken, body: { title: 'x', body: 'y' } })).status, 403);
    assert.equal((await call('GET', '/bookings/admin', { token: staffToken })).status, 200);
    assert.equal((await call('GET', '/admin/team', { token: staffToken })).status, 403);
    assert.equal((await call('GET', '/admin/audit-logs', { token: staffToken })).status, 403);
  });

  await t.test('nobody changes their own access or grants more than they hold', async () => {
    const self = await call('PATCH', `/admin/team/${(await User.findOne({ email: 'owner@example.test' }))._id}`, { token: ownerToken, body: { status: 'suspended' } });
    assert.equal(self.status, 403);
    const unknown = await call('POST', '/admin/roles', { token: ownerToken, body: { name: 'Odd', permissions: ['everything.ever'] } });
    assert.equal(unknown.status, 400);
  });

  await t.test('changing a role ends that person\'s Admin Panel session', async () => {
    const roles = (await call('GET', '/admin/roles', { token: ownerToken })).body.data;
    const finance = roles.find((r) => r.key === 'finance_manager').id;
    const r = await call('PATCH', `/admin/team/${staffId}`, { token: ownerToken, body: { roleId: finance } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal((await call('GET', '/admin/me', { token: staffToken })).status, 401);
    const again = await signIn('sam@example.test', PASS);
    assert.ok(again.body.data.permissions.includes('bank.reveal'));
  });

  await t.test('several Super Admins are allowed', async () => {
    const r = await call('POST', '/admin/team', { token: ownerToken, body: { firstName: 'Second', email: 'second@example.test', password: PASS, isSuperAdmin: true } });
    assert.equal(r.status, 201);
    assert.equal(r.body.data.isSuperAdmin, true);
    const supers = await call('GET', '/admin/team?roleId=super', { token: ownerToken });
    assert.equal(supers.body.data.length, 2);
  });

  await t.test('everything above is in the audit log, which cannot be edited', async () => {
    const logs = await call('GET', '/admin/audit-logs?limit=100', { token: ownerToken });
    assert.equal(logs.status, 200);
    const actions = logs.body.data.items.map((l) => `${l.action}:${l.result}`);
    for (const a of ['auth.admin_login:success', 'auth.admin_login:failure', 'auth.admin_locked:denied', 'team.create:success', 'team.update:success']) {
      assert.ok(actions.includes(a), `missing ${a}`);
    }
    const denied = logs.body.data.items.find((l) => l.action.startsWith('GET /payouts') || l.action.includes('approve'));
    assert.ok(denied, 'denied sensitive requests are recorded');
    const created = logs.body.data.items.find((l) => l.action === 'team.create');
    assert.ok(!JSON.stringify(created).includes(PASS), 'passwords never reach the audit log');
    await assert.rejects(AuditLog.updateOne({ _id: created._id }, { $set: { action: 'x' } }));
    await assert.rejects(AuditLog.deleteMany({}));
  });
});
