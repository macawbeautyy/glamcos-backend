/**
 * Admin Panel access to Firestore data, through the server's Firebase Admin
 * SDK, so the Firestore rules can refuse every request that isn't from the
 * owner of the data. Before this, the Admin Panel read Firestore directly
 * without signing in, which only worked because the live rules were open to
 * anyone.
 *
 *   GET   /admin/support/conversations?status=open
 *   GET   /admin/support/conversations/:id/messages
 *   POST  /admin/support/conversations/:id/messages   { text }
 *   PATCH /admin/support/conversations/:id            { status }
 *   GET   /admin/live/:kind   (presence | sessions | userEvents | screenTime)
 *   POST  /admin/sync/:type   (services | categories | banners)
 */
const admin = require('../config/firebase');
const ApiError = require('../utils/ApiError');
const ApiResponse = require('../utils/ApiResponse');
const asyncHandler = require('../utils/asyncHandler');
const { audit } = require('../utils/audit');

function firestore() {
  if (!admin.apps.length) throw ApiError.internal('Live data is not available: Firebase is not set up on this server.');
  return admin.firestore();
}
const FieldValue = () => admin.firestore.FieldValue;

/** Firestore Timestamps become ISO strings so the browser can read them. */
function plain(value) {
  if (value == null) return value;
  if (typeof value.toDate === 'function') return value.toDate().toISOString();
  if (Array.isArray(value)) return value.map(plain);
  if (typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plain(v)]));
  return value;
}
const docOut = (d) => ({ id: d.id, ...plain(d.data()) });
const validId = (id) => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id);

const listConversations = asyncHandler(async (req, res) => {
  const status = ['open', 'pending', 'closed'].includes(req.query.status) ? req.query.status : null;
  let q = firestore().collection('support_conversations');
  if (status) q = q.where('status', '==', status);
  const snap = await q.orderBy('lastMessageAt', 'desc').limit(Math.min(Number(req.query.limit) || 50, 200)).get();
  return ApiResponse.success(res, { data: snap.docs.map(docOut) });
});

const conversationMessages = asyncHandler(async (req, res) => {
  if (!validId(req.params.id)) throw ApiError.notFound('Conversation not found');
  const ref = firestore().collection('support_conversations').doc(req.params.id);
  const [conv, msgs] = await Promise.all([
    ref.get(),
    ref.collection('messages').orderBy('createdAt', 'asc').limitToLast(300).get(),
  ]);
  if (!conv.exists) throw ApiError.notFound('Conversation not found');
  // Opening the chat marks it read for support.
  if (conv.data().unreadAdmin) await ref.update({ unreadAdmin: 0 }).catch(() => {});
  return ApiResponse.success(res, { data: { conversation: docOut(conv), messages: msgs.docs.map(docOut) } });
});

const replyToConversation = asyncHandler(async (req, res) => {
  if (!validId(req.params.id)) throw ApiError.notFound('Conversation not found');
  const text = String(req.body.text || '').trim();
  if (!text) throw ApiError.badRequest('Write a message first.');
  if (text.length > 2000) throw ApiError.badRequest('Keep the message under 2000 characters.');
  const ref = firestore().collection('support_conversations').doc(req.params.id);
  const conv = await ref.get();
  if (!conv.exists) throw ApiError.notFound('Conversation not found');
  const now = FieldValue().serverTimestamp();
  const msg = await ref.collection('messages').add({
    text, from: 'admin', senderName: 'MACAW Support', createdAt: now, read: false,
    staffId: String(req.user._id),
  });
  await ref.update({
    lastMessage: text.slice(0, 200), lastMessageAt: now, adminTyping: null,
    status: conv.data().status === 'closed' ? 'open' : (conv.data().status || 'open'),
    unreadUser: FieldValue().increment(1),
  });
  // Push to the customer (best effort, same as before).
  try {
    await require('./supportController').notifyUserById(req.params.id, text);
  } catch (_) { /* push is optional */ }
  await audit(req, 'support.reply', { targetType: 'support_conversation', targetId: req.params.id }).catch(() => {});
  return ApiResponse.created(res, { data: { id: msg.id } });
});

const setConversationStatus = asyncHandler(async (req, res) => {
  if (!validId(req.params.id)) throw ApiError.notFound('Conversation not found');
  const status = req.body.status;
  if (!['open', 'pending', 'closed'].includes(status)) throw ApiError.badRequest('Unknown status.');
  const ref = firestore().collection('support_conversations').doc(req.params.id);
  if (!(await ref.get()).exists) throw ApiError.notFound('Conversation not found');
  await ref.update({ status });
  await audit(req, 'support.status', { targetType: 'support_conversation', targetId: req.params.id, after: { status } }).catch(() => {});
  return ApiResponse.success(res, { data: { id: req.params.id, status } });
});

const LIVE = {
  presence: (db) => db.collection('presence').limit(1000),
  sessions: (db) => db.collection('sessions').orderBy('startTime', 'desc').limit(200),
  userEvents: (db) => db.collection('userEvents').orderBy('timestamp', 'desc').limit(500),
  screenTime: (db) => db.collection('screenTime').limit(500),
};
const liveData = asyncHandler(async (req, res) => {
  const make = LIVE[req.params.kind];
  if (!make) throw ApiError.notFound('Unknown live data');
  try {
    const snap = await make(firestore()).get();
    return ApiResponse.success(res, { data: snap.docs.map(docOut) });
  } catch (err) {
    if (err instanceof ApiError) throw err;
    return ApiResponse.success(res, { data: [] }); // collection or index missing
  }
});

/** Tell the apps to reload a list after an admin change. */
const writeSyncSignal = asyncHandler(async (req, res) => {
  const type = req.params.type;
  if (!['services', 'categories', 'banners', 'products', 'home'].includes(type)) throw ApiError.badRequest('Unknown sync type.');
  await firestore().collection('sync').doc(type).set({ lastUpdated: FieldValue().serverTimestamp(), updatedBy: 'admin' }, { merge: true });
  return ApiResponse.success(res, { data: { type } });
});

/** The Main App's update prompt: Firestore config/appUpdate (read by UpdateContext). */
const VERSION = /^\d{1,3}\.\d{1,3}\.\d{1,3}$/;
const getAppUpdate = asyncHandler(async (req, res) => {
  const snap = await firestore().collection('config').doc('appUpdate').get();
  const d = snap.exists ? snap.data() : {};
  return ApiResponse.success(res, { data: {
    enabled: Boolean(d.enabled), latestVersion: d.latestVersion || '', forceUpdate: Boolean(d.forceUpdate),
    releaseNotes: Array.isArray(d.releaseNotes) ? d.releaseNotes : [],
  } });
});
const updateAppUpdate = asyncHandler(async (req, res) => {
  const { enabled, latestVersion, forceUpdate, releaseNotes } = req.body || {};
  const version = String(latestVersion || '').trim();
  if (enabled && !VERSION.test(version)) throw ApiError.badRequest('Write the version like 1.2.0, the same as the store build.');
  if (version && !VERSION.test(version)) throw ApiError.badRequest('Write the version like 1.2.0.');
  const notes = (Array.isArray(releaseNotes) ? releaseNotes : [])
    .map((n) => String(n).trim()).filter(Boolean).slice(0, 6).map((n) => n.slice(0, 120));
  const ref = firestore().collection('config').doc('appUpdate');
  const before = (await ref.get()).data() || null;
  const after = { enabled: Boolean(enabled), latestVersion: version, forceUpdate: Boolean(enabled && forceUpdate), releaseNotes: notes };
  await ref.set({ ...after, updatedAt: FieldValue().serverTimestamp() }, { merge: true });
  await audit(req, 'app_update.change', { targetType: 'config', targetId: 'appUpdate', before: before && plain(before), after }).catch(() => {});
  return ApiResponse.success(res, { data: after });
});

module.exports = { getAppUpdate, updateAppUpdate, listConversations, conversationMessages, replyToConversation, setConversationStatus, liveData, writeSyncSignal, plain };
