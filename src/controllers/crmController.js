/**
 * CRM: one list of every enquiry and lead, with owners, follow-ups and a
 * timeline. Data scope comes from the person's role:
 *   all                -> every lead
 *   team / department  -> leads owned by staff in the same department
 *   own / assigned     -> leads owned by this person
 * Anything outside the scope answers 404, so its existence is not revealed.
 */
const mongoose = require('mongoose');
const CrmLead = require('../models/CrmLead');
const CrmActivity = require('../models/CrmActivity');
const User = require('../models/User');
const ApiError = require('../utils/ApiError');
const ApiResponse = require('../utils/ApiResponse');
const asyncHandler = require('../utils/asyncHandler');
const { hasPermission, scopeFor } = require('../config/adminPermissions');
const crm = require('../services/crm');

const { STATUSES, OPEN_STATUSES, SOURCES, PRIORITIES } = CrmLead;
const ACTIVITY_INPUT = ['note', 'call', 'whatsapp', 'email', 'meeting'];
const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const isId = (id) => mongoose.Types.ObjectId.isValid(String(id || ''));
const nameOf = (u) => [u?.firstName, u?.lastName].filter((x) => x && x !== '-').join(' ') || u?.email || '';

async function scopeFilter(user) {
  const scope = scopeFor(user);
  if (scope === 'all') return {};
  if ((scope === 'team' || scope === 'department') && user.department) {
    const ids = await User.find({ role: { $in: ['admin', 'superadmin'] }, department: user.department }).distinct('_id');
    return { owner: { $in: ids } };
  }
  return { owner: user._id };
}

/** Staff the lead may be assigned to: active admins who can work enquiries. */
async function assignableStaff() {
  const staff = await User.find({ role: { $in: ['admin', 'superadmin'] }, status: 'active' })
    .select('firstName lastName email role adminRole department')
    .populate('adminRole', 'permissions isActive name scope')
    .lean();
  return staff.filter((u) => {
    const doc = { ...u, _adminRoleDoc: u.adminRole, adminRole: u.adminRole?._id || null };
    return hasPermission(doc, 'enquiries.manage');
  });
}

async function loadLead(req) {
  if (!isId(req.params.id)) throw ApiError.notFound('Enquiry not found.');
  const lead = await CrmLead.findOne({ _id: req.params.id, ...(await scopeFilter(req.user)) });
  if (!lead) throw ApiError.notFound('Enquiry not found.');
  return lead;
}

function present(lead) {
  const l = lead.toObject ? lead.toObject() : lead;
  const now = Date.now();
  return {
    ...l,
    id: String(l._id),
    owner: !l.owner ? null
      : l.owner instanceof mongoose.Types.ObjectId ? { id: String(l.owner) }
        : { id: String(l.owner._id), name: nameOf(l.owner), email: l.owner.email },
    isOpen: OPEN_STATUSES.includes(l.status),
    isOverdue: Boolean(l.followUpAt && OPEN_STATUSES.includes(l.status) && new Date(l.followUpAt).getTime() < now),
  };
}

const logActivity = (lead, req, type, extra = {}) => CrmActivity.create({
  lead: lead._id, type, actor: req.user._id, actorName: nameOf(req.user), ...extra,
});

/* ── Reads ───────────────────────────────────────────────────────────────── */

const listLeads = asyncHandler(async (req, res) => {
  await crm.backfill();
  const q = req.query;
  const page = Math.max(1, parseInt(q.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(q.limit, 10) || 25));
  const filter = { ...(await scopeFilter(req.user)) };
  const and = [];

  if (q.status === 'open') filter.status = { $in: OPEN_STATUSES };
  else if (q.status === 'closed_any') filter.status = { $in: ['won', 'lost', 'closed'] };
  else if (STATUSES.includes(q.status)) filter.status = q.status;
  if (SOURCES.includes(q.source)) filter.source = q.source;
  if (PRIORITIES.includes(q.priority)) filter.priority = q.priority;
  if (q.owner === 'me') and.push({ owner: req.user._id });
  else if (q.owner === 'unassigned') and.push({ owner: null });
  else if (isId(q.owner)) and.push({ owner: new mongoose.Types.ObjectId(String(q.owner)) });
  if (q.due === 'overdue') and.push({ followUpAt: { $lt: new Date() }, status: { $in: OPEN_STATUSES } });
  if (q.due === 'today') {
    const end = new Date(); end.setHours(23, 59, 59, 999);
    and.push({ followUpAt: { $lte: end }, status: { $in: OPEN_STATUSES } });
  }
  if (q.search && String(q.search).trim()) {
    const re = new RegExp(escapeRegex(String(q.search).trim().slice(0, 60)), 'i');
    and.push({ $or: [{ name: re }, { phone: re }, { email: re }, { city: re }, { subject: re }] });
  }
  if (and.length) filter.$and = and;

  const sort = q.sort === 'follow_up' ? { followUpAt: 1, createdAt: -1 } : { createdAt: -1 };
  const [items, total] = await Promise.all([
    CrmLead.find(filter).sort(sort).skip((page - 1) * limit).limit(limit)
      .populate('owner', 'firstName lastName email').lean(),
    CrmLead.countDocuments(filter),
  ]);
  return ApiResponse.success(res, { data: { items: items.map(present), total, page, limit } });
});

const summary = asyncHandler(async (req, res) => {
  await crm.backfill();
  const base = await scopeFilter(req.user);
  const [byStatus, overdue, unassigned, mine] = await Promise.all([
    CrmLead.aggregate([{ $match: base }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
    CrmLead.countDocuments({ ...base, status: { $in: OPEN_STATUSES }, followUpAt: { $lt: new Date() } }),
    scopeFor(req.user) === 'all' ? CrmLead.countDocuments({ status: { $in: OPEN_STATUSES }, owner: null }) : 0,
    CrmLead.countDocuments({ owner: req.user._id, status: { $in: OPEN_STATUSES } }),
  ]);
  const counts = Object.fromEntries(byStatus.map((r) => [r._id, r.n]));
  return ApiResponse.success(res, {
    data: {
      byStatus: counts,
      open: OPEN_STATUSES.reduce((a, s) => a + (counts[s] || 0), 0),
      overdue, unassigned, mine,
      scope: scopeFor(req.user),
    },
  });
});

const getLead = asyncHandler(async (req, res) => {
  const lead = await loadLead(req);
  await lead.populate('owner', 'firstName lastName email');
  const [activities, related] = await Promise.all([
    CrmActivity.find({ lead: lead._id }).sort({ createdAt: -1 }).limit(200).lean(),
    lead.phone
      ? CrmLead.find({ _id: { $ne: lead._id }, phone: lead.phone, ...(await scopeFilter(req.user)) })
        .select('name subject source status createdAt').sort({ createdAt: -1 }).limit(5).lean()
      : [],
  ]);
  return ApiResponse.success(res, { data: { lead: present(lead), activities, related } });
});

const listOwners = asyncHandler(async (req, res) => {
  const staff = await assignableStaff();
  return ApiResponse.success(res, {
    data: staff.map((u) => ({ id: String(u._id), name: nameOf(u), department: u.department || '', role: u.role === 'superadmin' ? 'Super Admin' : u.adminRole?.name || 'Admin' })),
  });
});

/* ── Writes ──────────────────────────────────────────────────────────────── */

function cleanContact(body, { partial }) {
  const out = {};
  const str = (k, max) => {
    if (body[k] === undefined) return;
    out[k] = String(body[k] ?? '').trim().slice(0, max);
  };
  str('name', 120); str('phone', 20); str('email', 160); str('city', 80); str('subject', 160); str('message', 2000);
  if (!partial && !out.name) throw ApiError.badRequest('Name is required.');
  if (out.name !== undefined && !out.name) throw ApiError.badRequest('Name cannot be empty.');
  if (out.phone && !/^\+?[0-9 ()-]{7,20}$/.test(out.phone)) throw ApiError.badRequest('Phone number looks wrong.');
  if (out.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(out.email)) throw ApiError.badRequest('Email looks wrong.');
  if (!partial && !out.phone && !out.email) throw ApiError.badRequest('Add a phone number or an email.');
  return out;
}

const createLead = asyncHandler(async (req, res) => {
  const fields = cleanContact(req.body, { partial: false });
  const priority = PRIORITIES.includes(req.body.priority) ? req.body.priority : 'normal';
  let owner = req.user._id; // a lead someone adds is theirs unless they assign it
  if (req.body.ownerId !== undefined && String(req.body.ownerId) !== String(req.user._id)) {
    if (!hasPermission(req.user, 'enquiries.assign')) throw ApiError.forbidden('You cannot assign leads to other people.');
    owner = req.body.ownerId ? await validOwner(req.body.ownerId) : null;
  }
  const lead = await CrmLead.create({ ...fields, priority, owner, source: 'manual', createdBy: req.user._id });
  await logActivity(lead, req, 'created', { text: 'Added by hand' });
  return ApiResponse.created(res, { data: present(lead) });
});

async function validOwner(id) {
  if (!isId(id)) throw ApiError.badRequest('Unknown person.');
  const ok = (await assignableStaff()).some((u) => String(u._id) === String(id));
  if (!ok) throw ApiError.badRequest('That person cannot work on enquiries.');
  return new mongoose.Types.ObjectId(String(id));
}

const updateLead = asyncHandler(async (req, res) => {
  const lead = await loadLead(req);
  const b = req.body || {};
  const changes = [];

  if (b.status !== undefined && b.status !== lead.status) {
    if (!STATUSES.includes(b.status)) throw ApiError.badRequest('Unknown status.');
    if (b.status === 'lost' && !String(b.lostReason || lead.lostReason || '').trim()) {
      throw ApiError.badRequest('Say why the lead was lost.');
    }
    changes.push(['status', { from: lead.status, to: b.status, text: b.status === 'lost' ? String(b.lostReason || lead.lostReason).trim() : '' }]);
    lead.status = b.status;
    lead.closedAt = OPEN_STATUSES.includes(b.status) ? null : new Date();
    if (b.status === 'lost') lead.lostReason = String(b.lostReason || lead.lostReason).trim().slice(0, 300);
    if (!OPEN_STATUSES.includes(b.status)) lead.followUpAt = null;
  }
  if (b.priority !== undefined) {
    if (!PRIORITIES.includes(b.priority)) throw ApiError.badRequest('Unknown priority.');
    lead.priority = b.priority;
  }
  if (b.followUpAt !== undefined) {
    const when = b.followUpAt ? new Date(b.followUpAt) : null;
    if (when && Number.isNaN(+when)) throw ApiError.badRequest('Follow-up date is not valid.');
    if (when && !OPEN_STATUSES.includes(lead.status)) throw ApiError.badRequest('Reopen the lead before planning a follow-up.');
    changes.push(['follow_up', { to: when ? when.toISOString() : null, text: b.followUpNote ? String(b.followUpNote).slice(0, 300) : '' }]);
    lead.followUpAt = when;
    if (when && lead.status === 'new') lead.status = 'follow_up';
  }
  if (b.ownerId !== undefined) {
    const next = b.ownerId ? String(b.ownerId) : null;
    const current = lead.owner ? String(lead.owner) : null;
    if (next !== current) {
      const selfClaim = next === String(req.user._id) && !current;
      if (!selfClaim && !hasPermission(req.user, 'enquiries.assign')) throw ApiError.forbidden('You cannot assign leads to other people.');
      lead.owner = next ? await validOwner(next) : null;
      const who = next ? (await User.findById(next).select('firstName lastName email').lean()) : null;
      changes.push(['assign', { from: current, to: next, text: who ? `Assigned to ${nameOf(who)}` : 'Unassigned' }]);
    }
  }
  Object.assign(lead, cleanContact(b, { partial: true }));

  lead.lastActivityAt = new Date();
  await lead.save();
  for (const [type, extra] of changes) await logActivity(lead, req, type, extra);
  if (changes.some(([t]) => t === 'status')) {
    crm.syncSourceStatus(lead).catch(() => {});
  }
  await lead.populate('owner', 'firstName lastName email');
  return ApiResponse.success(res, { data: present(lead) });
});

const addActivity = asyncHandler(async (req, res) => {
  const lead = await loadLead(req);
  const type = ACTIVITY_INPUT.includes(req.body.type) ? req.body.type : 'note';
  const text = String(req.body.text || '').trim().slice(0, 2000);
  if (!text) throw ApiError.badRequest('Write what happened.');
  const activity = await logActivity(lead, req, type, { text });
  lead.lastActivityAt = new Date();
  if (lead.status === 'new' && type !== 'note') lead.status = 'contacted';
  await lead.save();
  if (lead.status === 'contacted') crm.syncSourceStatus(lead).catch(() => {});
  return ApiResponse.created(res, { data: activity });
});

module.exports = { listLeads, summary, getLead, listOwners, createLead, updateLead, addActivity, scopeFilter };
