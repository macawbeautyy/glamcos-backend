/**
 * Admin Panel Firestore access through the server: support chat, live data,
 * app update prompt and the Firebase sign-in token. Firebase is replaced by
 * an in-memory fake, so no real project is touched.
 *   ADMIN_TEST_MONGO_URI=mongodb://127.0.0.1:27095/admin_fs node --test test/adminFirestore.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const MONGO = process.env.ADMIN_TEST_MONGO_URI;

function fakeFirebase() {
  const store = new Map(); // path -> data
  let n = 0;
  const TS = { __ts: true };
  const resolve = (v) => {
    if (v === TS) return { toDate: () => new Date('2026-12-17T10:00:00Z') };
    if (v && v.__inc) return v;
    return v;
  };
  const snap = (p) => ({ id: p.split('/').pop(), exists: store.has(p), data: () => store.get(p) });
  function docRef(p) {
    return {
      id: p.split('/').pop(),
      get: async () => snap(p),
      set: async (data, opt) => { const base = opt?.merge ? (store.get(p) || {}) : {}; store.set(p, { ...base, ...Object.fromEntries(Object.entries(data).map(([k, v]) => [k, resolve(v)])) }); },
      update: async (data) => {
        if (!store.has(p)) throw new Error('missing');
        const cur = { ...store.get(p) };
        for (const [k, v] of Object.entries(data)) cur[k] = v && v.__inc ? (cur[k] || 0) + v.__inc : resolve(v);
        store.set(p, cur);
      },
      collection: (c) => colRef(`${p}/${c}`),
    };
  }
  function colRef(p, filters = []) {
    const q = {
      doc: (id) => docRef(`${p}/${id}`),
      add: async (data) => { const id = `auto${++n}`; await docRef(`${p}/${id}`).set(data); return { id }; },
      where: (f, _op, v) => colRef(p, [...filters, [f, v]]),
      orderBy: () => q, limit: () => q, limitToLast: () => q,
      get: async () => {
        const docs = [...store.keys()].filter((k) => k.startsWith(p + '/') && !k.slice(p.length + 1).includes('/'))
          .map(snap).filter((d) => filters.every(([f, v]) => d.data()[f] === v));
        return { docs };
      },
    };
    return q;
  }
  const fs = () => ({ collection: (c) => colRef(c) });
  fs.FieldValue = { serverTimestamp: () => TS, increment: (x) => ({ __inc: x }) };
  return {
    store,
    admin: { apps: [{}], firestore: fs, auth: () => ({ createCustomToken: async (uid, claims) => `token-for-${uid}-${claims.role}` }) },
  };
}

test('admin firestore endpoints', { skip: !MONGO && 'set ADMIN_TEST_MONGO_URI to run', timeout: 60000 }, async (t) => {
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-fs';
  const fake = fakeFirebase();
  const fbPath = path.resolve(__dirname, '../src/config/firebase.js');
  require.cache[fbPath] = { id: fbPath, filename: fbPath, loaded: true, exports: fake.admin };
  globalThis.fetch = ((orig) => async (url, opts) => (String(url).includes('exp.host') ? { json: async () => ({}) } : orig(url, opts)))(globalThis.fetch);

  const mongoose = require('mongoose');
  const express = require('express');
  await mongoose.connect(MONGO);
  await mongoose.connection.db.dropDatabase();
  const routes = require('../src/routes');
  const { errorHandler } = require('../src/middleware/errorHandler');
  const User = require('../src/models/User');
  const AuditLog = require('../src/models/AuditLog');
  const app = express();
  app.use(express.json());
  app.use('/api/v1', routes);
  app.use(errorHandler);
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  t.after(async () => { server.closeAllConnections?.(); server.close(); await mongoose.connection.db.dropDatabase(); await mongoose.disconnect(); });

  const owner = await User.create({ firstName: 'O', lastName: 'W', email: 'o@example.test', password: 'Str0ngPass99', role: 'superadmin' });
  const customer = await User.create({ firstName: 'C', lastName: 'U', email: 'c@example.test', password: 'Str0ngPass99', role: 'user', phone: '+919800000001' });
  const call = async (token, method, p, body) => {
    const r = await fetch(base + p, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json() };
  };
  const adminTok = owner.getAdminToken();
  const userTok = customer.getSignedToken();

  const cid = String(customer._id);
  fake.store.set(`support_conversations/${cid}`, { userId: cid, userName: 'C', status: 'closed', unreadAdmin: 2, lastMessageAt: { toDate: () => new Date('2026-12-17T09:00:00Z') } });
  fake.store.set(`support_conversations/${cid}/messages/a1`, { text: 'Help', from: 'user', createdAt: { toDate: () => new Date('2026-12-17T09:00:00Z') } });
  fake.store.set('presence/u1', { userId: 'u1', online: true });

  // Customers can't use admin routes.
  let r = await call(userTok, 'GET', '/admin/support/conversations');
  assert.equal(r.status, 403);

  r = await call(adminTok, 'GET', '/admin/support/conversations');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.data.length, 1);
  assert.equal(r.body.data[0].lastMessageAt, '2026-12-17T09:00:00.000Z', 'timestamps become ISO strings');
  r = await call(adminTok, 'GET', '/admin/support/conversations?status=open');
  assert.equal(r.body.data.length, 0, 'status filter');

  r = await call(adminTok, 'GET', `/admin/support/conversations/${cid}/messages`);
  assert.equal(r.status, 200);
  assert.equal(r.body.data.messages.length, 1);
  assert.equal(fake.store.get(`support_conversations/${cid}`).unreadAdmin, 0, 'opening marks read');

  r = await call(adminTok, 'POST', `/admin/support/conversations/${cid}/messages`, { text: '  ' });
  assert.equal(r.status, 400);
  r = await call(adminTok, 'POST', `/admin/support/conversations/${cid}/messages`, { text: 'We are on it' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const conv = fake.store.get(`support_conversations/${cid}`);
  assert.equal(conv.status, 'open', 'a reply reopens a closed chat');
  assert.equal(conv.lastMessage, 'We are on it');
  const reply = fake.store.get(`support_conversations/${cid}/messages/${r.body.data.id}`);
  assert.equal(reply.from, 'admin');

  r = await call(adminTok, 'PATCH', `/admin/support/conversations/${cid}`, { status: 'weird' });
  assert.equal(r.status, 400);
  r = await call(adminTok, 'PATCH', `/admin/support/conversations/${cid}`, { status: 'closed' });
  assert.equal(r.status, 200);
  r = await call(adminTok, 'GET', '/admin/support/conversations/..%2Fpresence/messages');
  assert.equal(r.status, 404, 'odd ids refused');

  r = await call(adminTok, 'GET', '/admin/live/presence');
  assert.equal(r.body.data[0].id, 'u1');
  r = await call(adminTok, 'GET', '/admin/live/secrets');
  assert.equal(r.status, 404);

  // App update prompt.
  r = await call(adminTok, 'PUT', '/admin/app-update', { enabled: true, latestVersion: 'v2', forceUpdate: true });
  assert.equal(r.status, 400, 'bad version refused');
  r = await call(adminTok, 'PUT', '/admin/app-update', { enabled: true, latestVersion: '1.2.0', forceUpdate: true, releaseNotes: ['Faster booking', '', 'New Shop'] });
  assert.equal(r.status, 200);
  assert.deepEqual(fake.store.get('config/appUpdate').releaseNotes, ['Faster booking', 'New Shop']);
  r = await call(adminTok, 'PUT', '/admin/app-update', { enabled: false, latestVersion: '1.2.0', forceUpdate: true });
  assert.equal(fake.store.get('config/appUpdate').forceUpdate, false, 'force is off when the prompt is off');
  r = await call(adminTok, 'GET', '/admin/app-update');
  assert.equal(r.body.data.latestVersion, '1.2.0');

  r = await call(adminTok, 'POST', '/admin/sync/services');
  assert.equal(r.status, 200);
  assert.ok(fake.store.get('sync/services').lastUpdated);

  // Firebase sign-in token for the app carries the Macaw id.
  r = await call(userTok, 'POST', '/auth/firebase-custom-token');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.data.uid, cid);
  assert.equal(r.body.data.token, `token-for-${cid}-user`);

  assert.ok(await AuditLog.findOne({ action: 'app_update.change' }), 'app update change is audited');
});
