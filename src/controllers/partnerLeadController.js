/**
 * "Become a Macaw Professional" — page content and join requests.
 *
 * Customer app:  GET  /partner-leads/page   (public)
 *                POST /partner-leads        (public, rate limited)
 *                GET  /partner-leads/mine   (signed in)
 * Admin Panel:   GET  /partner-leads/admin, approve / reject / reopen,
 *                GET|PUT /partner-leads/admin/page
 *
 * Approving a request lets that phone number sign in to the Partner app
 * (see partnerApplicationController.resolvePhone), where the full
 * application with documents is completed and approved separately.
 */
const mongoose = require('mongoose');
const PartnerLead = require('../models/PartnerLead');
const PartnerPage = require('../models/PartnerPage');
const AuditLog = require('../models/AuditLog');
const ApiError = require('../utils/ApiError');
const ApiResponse = require('../utils/ApiResponse');
const asyncHandler = require('../utils/asyncHandler');
const { DEFAULT_PARTNER_PAGE } = require('../config/partnerPage');

const isObjectId = (v) => mongoose.Types.ObjectId.isValid(String(v || ''));
const str = (v, max) => (v === undefined || v === null ? '' : String(v).trim().slice(0, max));
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Accepts 10-digit Indian numbers or full E.164; returns E.164. */
function normalizePhone(value) {
  const raw = String(value || '').trim().replace(/[()\s-]/g, '');
  if (/^[6-9]\d{9}$/.test(raw)) return `+91${raw}`;
  if (/^91[6-9]\d{9}$/.test(raw)) return `+${raw}`;
  if (/^\+[1-9]\d{9,14}$/.test(raw)) return raw;
  throw ApiError.badRequest('Enter a valid 10-digit mobile number.');
}

/** Same number in the formats older records may use. */
function phoneVariants(e164) {
  const digits = e164.replace(/\D/g, '');
  const out = new Set([e164, digits]);
  if (e164.startsWith('+91') && digits.length === 12) {
    const national = digits.slice(2);
    out.add(national); out.add(`0${national}`); out.add(`91${national}`);
  }
  return [...out];
}

/** An approved professional request (a salon request doesn't open the professional form). */
async function hasApprovedLead(e164) {
  return !!(await PartnerLead.exists({ phone: { $in: phoneVariants(e164) }, status: 'approved', kind: { $ne: 'salon' } }));
}

/**
 * Approving a salon request opens a salon registration (draft) for that
 * number, which the owner completes in the Partner app. Safe to call again.
 */
async function ensureSalonDraft(lead) {
  const SalonPartner = require('../models/SalonPartner');
  const variants = phoneVariants(lead.phone);
  const open = await SalonPartner.findOne({ phone: { $in: variants }, status: { $ne: 'rejected' } });
  if (open) return open;
  return SalonPartner.create({
    ownerName: lead.name,
    phone: lead.phone,
    salonName: lead.salonName || `${lead.name}'s salon`,
    city: lead.city,
    area: lead.area || undefined,
    userId: lead.user || undefined,
    leadId: lead._id,
    enableBooking: true,
    openHours: '', // the owner picks their hours in the Partner app
    status: 'draft',
  });
}

async function audit(req, action, targetId, meta = {}) {
  try {
    await AuditLog.create({
      action, actor: req.user._id, actorRole: req.user.role,
      targetType: 'PartnerLead', targetId: String(targetId), meta, ip: req.ip,
    });
  } catch (err) {
    console.warn('[audit] skipped:', err.message);
  }
}

// ── Page content ─────────────────────────────────────────────────────────────

const ICON = /^[a-z0-9-]{2,40}$/;
const URL_OK = (u) => !u || /^https:\/\/\S+$/.test(u);

const cleanList = (list, max, mapItem) => {
  if (!Array.isArray(list)) return undefined;
  return list.slice(0, max).map(mapItem).filter(Boolean);
};

/** Merge saved content over the defaults so the app always gets every field. */
function presentPage(saved = {}) {
  const d = DEFAULT_PARTNER_PAGE;
  const pick = (v, fallback) => (v === undefined || v === null ? fallback : v);
  return {
    enabled: pick(saved.enabled, d.enabled),
    hero: { ...d.hero, ...(saved.hero || {}) },
    stats: pick(saved.stats, d.stats),
    benefitsTitle: pick(saved.benefitsTitle, d.benefitsTitle),
    benefits: pick(saved.benefits, d.benefits),
    stepsTitle: pick(saved.stepsTitle, d.stepsTitle),
    steps: pick(saved.steps, d.steps),
    faqTitle: pick(saved.faqTitle, d.faqTitle),
    faqs: pick(saved.faqs, d.faqs),
    form: { ...d.form, ...(saved.form || {}) },
    ctaLabel: pick(saved.ctaLabel, d.ctaLabel),
    contact: { ...d.contact, ...(saved.contact || {}) },
  };
}

/** Validate an admin edit. Unknown keys are dropped; lengths are capped. */
function sanitizePage(body = {}) {
  const out = {};
  if (body.enabled !== undefined) out.enabled = body.enabled !== false;
  if (body.hero) {
    const imageUrl = str(body.hero.imageUrl, 500);
    if (!URL_OK(imageUrl)) throw ApiError.badRequest('Hero image link must start with https://');
    out.hero = {
      eyebrow: str(body.hero.eyebrow, 60),
      title: str(body.hero.title, 90) || DEFAULT_PARTNER_PAGE.hero.title,
      subtitle: str(body.hero.subtitle, 240),
      imageUrl,
    };
  }
  const stats = cleanList(body.stats, 4, (x) => (str(x?.value, 20) ? { value: str(x.value, 20), label: str(x.label, 30) } : null));
  if (stats) out.stats = stats;
  const benefits = cleanList(body.benefits, 8, (x) => {
    const title = str(x?.title, 50);
    if (!title) return null;
    const icon = str(x.icon, 40);
    return { icon: ICON.test(icon) ? icon : 'checkmark-circle-outline', title, text: str(x.text, 160) };
  });
  if (benefits) out.benefits = benefits;
  const steps = cleanList(body.steps, 6, (x) => (str(x?.title, 60) ? { title: str(x.title, 60), text: str(x.text, 160) } : null));
  if (steps) out.steps = steps;
  const faqs = cleanList(body.faqs, 12, (x) => (str(x?.q, 140) && str(x?.a, 600) ? { q: str(x.q, 140), a: str(x.a, 600) } : null));
  if (faqs) out.faqs = faqs;
  for (const k of ['benefitsTitle', 'stepsTitle', 'faqTitle']) if (body[k] !== undefined) out[k] = str(body[k], 60);
  if (body.ctaLabel !== undefined) out.ctaLabel = str(body.ctaLabel, 30) || DEFAULT_PARTNER_PAGE.ctaLabel;
  if (body.form) {
    const professions = cleanList(body.form.professions, 15, (p) => str(p, 40) || null) || DEFAULT_PARTNER_PAGE.form.professions;
    if (!professions.length) throw ApiError.badRequest('Add at least one profession.');
    out.form = {
      title: str(body.form.title, 60) || DEFAULT_PARTNER_PAGE.form.title,
      subtitle: str(body.form.subtitle, 160),
      professions,
      cities: cleanList(body.form.cities, 60, (c) => str(c, 60) || null) || [],
      submitLabel: str(body.form.submitLabel, 30) || DEFAULT_PARTNER_PAGE.form.submitLabel,
      successTitle: str(body.form.successTitle, 60) || DEFAULT_PARTNER_PAGE.form.successTitle,
      successText: str(body.form.successText, 300) || DEFAULT_PARTNER_PAGE.form.successText,
    };
  }
  if (body.contact) {
    const email = str(body.contact.email, 120);
    if (email && !/^\S+@\S+\.\S+$/.test(email)) throw ApiError.badRequest('Enter a valid contact email.');
    out.contact = { phone: str(body.contact.phone, 20), email };
  }
  return out;
}

const getPage = asyncHandler(async (_req, res) => {
  const doc = await PartnerPage.get();
  return ApiResponse.success(res, { data: presentPage(doc.content) });
});

const adminGetPage = asyncHandler(async (_req, res) => {
  const doc = await PartnerPage.get();
  return ApiResponse.success(res, { data: { ...presentPage(doc.content), updatedAt: doc.updatedAt } });
});

const adminUpdatePage = asyncHandler(async (req, res) => {
  const doc = await PartnerPage.get();
  doc.content = { ...(doc.content || {}), ...sanitizePage(req.body) };
  doc.markModified('content');
  doc.updatedBy = req.user._id;
  await doc.save();
  await audit(req, 'partner_page.update', 'global', { fields: Object.keys(req.body || {}) });
  return ApiResponse.success(res, { data: presentPage(doc.content), message: 'Page saved' });
});

const adminResetPage = asyncHandler(async (req, res) => {
  const doc = await PartnerPage.get();
  doc.content = {};
  doc.markModified('content');
  doc.updatedBy = req.user._id;
  await doc.save();
  await audit(req, 'partner_page.reset', 'global');
  return ApiResponse.success(res, { data: presentPage({}), message: 'Page reset to the default content' });
});

// ── Join requests ────────────────────────────────────────────────────────────

const presentLead = (lead) => ({
  id: lead._id,
  name: lead.name,
  phone: lead.phone,
  city: lead.city,
  kind: lead.kind || 'professional',
  profession: lead.profession,
  gender: lead.gender,
  salonName: lead.salonName,
  area: lead.area,
  homeServices: lead.homeServices,
  status: lead.status,
  reviewNote: lead.reviewNote,
  createdAt: lead.createdAt,
  reviewedAt: lead.reviewedAt,
});

const submitLead = asyncHandler(async (req, res) => {
  const page = presentPage((await PartnerPage.get()).content);
  if (!page.enabled) throw ApiError.badRequest('Partner registrations are closed right now.');

  const body = req.body || {};
  const kind = body.kind === 'salon' ? 'salon' : 'professional';
  const name = str(body.name, 80);
  const city = str(body.city, 80);
  const profession = str(body.profession, 80);
  const gender = str(body.gender, 10).toLowerCase();
  const salonName = str(body.salonName, 120);
  const area = str(body.area, 120);
  if (name.length < 2) throw ApiError.badRequest('Enter your full name.');
  const phone = normalizePhone(body.phone);
  if (city.length < 2) throw ApiError.badRequest('Enter your city.');
  if (kind === 'salon') {
    if (salonName.length < 2) throw ApiError.badRequest('Enter your salon name.');
  } else {
    if (!profession) throw ApiError.badRequest('Choose your profession.');
    if (!['female', 'male', 'other'].includes(gender)) throw ApiError.badRequest('Choose your gender.');
  }
  if (body.acceptTerms !== true) throw ApiError.badRequest('Please agree to be contacted about joining Macaw.');

  const existing = await PartnerLead.findOne({ phone: { $in: phoneVariants(phone) }, kind: kind === 'salon' ? 'salon' : { $ne: 'salon' } }).sort({ createdAt: -1 });
  if (existing && existing.status === 'approved') {
    return ApiResponse.success(res, {
      data: presentLead(existing),
      message: 'This number is already approved. Sign in to the Macaw Partner app to continue.',
    });
  }

  const fields = {
    kind, name, phone, city,
    profession: kind === 'salon' ? undefined : profession,
    gender: kind === 'salon' ? undefined : gender,
    salonName: kind === 'salon' ? salonName : undefined,
    area: kind === 'salon' ? area : undefined,
    homeServices: kind === 'salon' ? false : body.homeServices === true,
    user: req.user?._id || existing?.user || null,
  };

  let lead;
  if (existing && existing.status === 'new') {
    // One open request per number: update it instead of adding duplicates.
    Object.assign(existing, fields);
    lead = await existing.save();
  } else {
    lead = await PartnerLead.create({ ...fields, history: [{ action: 'submitted' }] });
    try {
      const { sendToAdmins } = require('../services/notifications');
      await sendToAdmins({
        title: kind === 'salon' ? 'New salon request' : 'New partner request',
        body: kind === 'salon' ? `${salonName} (${name}) in ${city}` : `${name}, ${profession} in ${city}`,
        data: { screen: 'PartnerLeads', leadId: String(lead._id) },
      });
    } catch (err) {
      console.warn('[partner-lead] admin push skipped:', err.message);
    }
  }

  return ApiResponse.created(res, { data: presentLead(lead), message: 'Request received' });
});

const getMyLead = asyncHandler(async (req, res) => {
  const or = [{ user: req.user._id }];
  if (req.user.phone) {
    try { or.push({ phone: { $in: phoneVariants(normalizePhone(req.user.phone)) } }); } catch { /* unusual stored phone */ }
  }
  const filter = { $or: or };
  if (req.query.kind === 'salon') filter.kind = 'salon';
  else if (req.query.kind === 'professional') filter.kind = { $ne: 'salon' };
  const lead = await PartnerLead.findOne(filter).sort({ createdAt: -1 });
  return ApiResponse.success(res, { data: lead ? presentLead(lead) : null });
});

const adminList = asyncHandler(async (req, res) => {
  const { status, search, kind } = req.query;
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
  const filter = {};
  if (['new', 'approved', 'rejected'].includes(status)) filter.status = status;
  const kindMatch = {};
  if (kind === 'salon') kindMatch.kind = 'salon';
  else if (kind === 'professional') kindMatch.kind = { $ne: 'salon' };
  Object.assign(filter, kindMatch);
  const q = str(search, 60);
  if (q) {
    const rx = new RegExp(escapeRegex(q), 'i');
    filter.$or = [{ name: rx }, { phone: rx }, { city: rx }, { profession: rx }, { salonName: rx }];
  }
  const [items, total, counts] = await Promise.all([
    PartnerLead.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit),
    PartnerLead.countDocuments(filter),
    PartnerLead.aggregate([{ $match: kindMatch }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
  ]);
  const byStatus = Object.fromEntries(counts.map((c) => [c._id, c.n]));
  return ApiResponse.success(res, {
    data: {
      items: items.map(presentLead),
      total, page, limit,
      counts: { new: byStatus.new || 0, approved: byStatus.approved || 0, rejected: byStatus.rejected || 0 },
    },
  });
});

async function review(req, res, nextStatus, action) {
  if (!isObjectId(req.params.id)) throw ApiError.badRequest('Invalid request id.');
  const lead = await PartnerLead.findById(req.params.id);
  if (!lead) throw ApiError.notFound('Request not found.');
  const note = str(req.body?.note, 500);
  if (nextStatus === 'rejected' && !note) throw ApiError.badRequest('Add a reason for rejecting.');
  lead.status = nextStatus;
  lead.reviewNote = note;
  lead.reviewedBy = req.user._id;
  lead.reviewedAt = new Date();
  lead.history.push({ action, by: req.user._id, note });
  await lead.save();
  if (lead.kind === 'salon' && nextStatus === 'approved') await ensureSalonDraft(lead);
  await audit(req, `partner_lead.${action}`, lead._id, { phone: lead.phone, note });
  return ApiResponse.success(res, { data: presentLead(lead), message: `Request ${nextStatus === 'new' ? 'reopened' : nextStatus}` });
}

const adminApprove = asyncHandler((req, res) => review(req, res, 'approved', 'approved'));
const adminReject = asyncHandler((req, res) => review(req, res, 'rejected', 'rejected'));
const adminReopen = asyncHandler((req, res) => review(req, res, 'new', 'reopened'));

module.exports = {
  getPage, submitLead, getMyLead,
  adminList, adminApprove, adminReject, adminReopen,
  adminGetPage, adminUpdatePage, adminResetPage,
  hasApprovedLead, ensureSalonDraft,
  _internal: { normalizePhone, phoneVariants, sanitizePage, presentPage },
};
