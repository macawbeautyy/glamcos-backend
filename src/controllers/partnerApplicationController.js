/**
 * Partner onboarding.
 *
 * Applicant flow (Partner App, no account yet):
 *   POST /partner-applications/otp/send      → WhatsApp code to the phone
 *   POST /partner-applications/otp/verify    → resolves what this phone is:
 *        approved partner  → normal login tokens
 *        suspended partner → state only
 *        application / new → short-lived application token
 *   POST /partner-applications/firebase      → same, after Firebase SMS OTP
 *   GET  /partner-applications/me            → draft + missing sections + config
 *   PUT  /partner-applications/me            → save one section of the draft
 *   POST /partner-applications/me/documents/:key → upload one document image
 *   POST /partner-applications/me/submit     → terms accepted + submit for review
 *
 * Admin flow: list, view (signed document links), approve, reject with a
 * reason, request changes, and the onboarding settings (document types,
 * terms version). Approval is the only path that creates or links the User +
 * Provider records, so an unknown phone number can never get partner access
 * on its own.
 */
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const crypto = require('crypto');

const PartnerApplication = require('../models/PartnerApplication');
const Provider = require('../models/Provider');
const SalonPartner = require('../models/SalonPartner');
const User = require('../models/User');
const Category = require('../models/Category');
const Service = require('../models/Service');
const ServiceArea = require('../models/ServiceArea');
const PlatformSetting = require('../models/PlatformSetting');
const AuditLog = require('../models/AuditLog');
const ApiError = require('../utils/ApiError');
const ApiResponse = require('../utils/ApiResponse');
const asyncHandler = require('../utils/asyncHandler');
const { sanitizeUser } = require('../utils/helpers');
const config = require('../config/env');
const {
  DEFAULT_DOCUMENTS, DEFAULT_TERMS_VERSION, DEFAULT_TERMS_URL, SECTIONS, REVIEW_SECTIONS,
} = require('../config/partnerOnboarding');
const docs = require('../services/partnerDocumentStorage');
const auth = require('./authController');
const { hasApprovedLead, ensureSalonDraft } = require('./partnerLeadController');
const PartnerLead = require('../models/PartnerLead');

const APPLICATION_TOKEN_TTL = '7d';
const APPLICATION_TOKEN_TYPE = 'partner_application';
const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const EDITABLE_STATUSES = ['draft', 'changes_requested', 'rejected'];

// ── Helpers ───────────────────────────────────────────────────────────────────

const isObjectId = (v) => mongoose.Types.ObjectId.isValid(String(v || ''));

/** Older accounts may hold the phone as 10 digits or 91XXXXXXXXXX. */
const phoneVariants = (e164) => {
  const digits = e164.replace(/\D/g, '');
  const variants = new Set([e164, digits]);
  if (e164.startsWith('+91') && digits.length === 12) {
    const national = digits.slice(2);
    variants.add(national);
    variants.add(`0${national}`);
    variants.add(`91${national}`);
  }
  return [...variants];
};

async function getOnboardingConfig() {
  const settings = await PlatformSetting.get();
  const saved = settings.partnerOnboarding || {};
  const documents = (saved.documents && saved.documents.length ? saved.documents : DEFAULT_DOCUMENTS)
    .map((d) => ({
      key: d.key, label: d.label, hint: d.hint || '',
      required: d.required !== false, active: d.active !== false,
    }));
  return {
    documents,
    termsVersion: saved.termsVersion || DEFAULT_TERMS_VERSION,
    termsUrl: saved.termsUrl || DEFAULT_TERMS_URL,
    supportPhone: saved.supportPhone || '',
    supportEmail: saved.supportEmail || '',
    inviteOnly: saved.inviteOnly !== false,
    sections: REVIEW_SECTIONS,
  };
}

const signApplicationToken = (phone) => jwt.sign(
  { typ: APPLICATION_TOKEN_TYPE, phone },
  config.jwt.secret,
  { expiresIn: APPLICATION_TOKEN_TTL },
);

async function issueUserTokens(user) {
  const accessToken = user.getSignedToken();
  const refreshToken = user.getRefreshToken();
  user.refreshToken = refreshToken;
  user.lastLogin = new Date();
  user.loginCount = (user.loginCount || 0) + 1;
  user.isPhoneVerified = true;
  await user.save({ validateBeforeSave: false });
  return { accessToken, refreshToken, expiresIn: config.jwt.expire };
}

/** Which required sections still have gaps. Pure: easy to test. */
function missingSections(app, onboardingConfig) {
  const missing = [];
  const p = app.personal || {};
  if (!p.fullName || p.fullName.trim().length < 2) missing.push('personal');

  const pro = app.professional || {};
  if (!pro.partnerType
    || (pro.partnerType === 'business' && !pro.businessName)
    || pro.experienceYears === undefined || pro.experienceYears === null
    || !(pro.categories && pro.categories.length)) missing.push('professional');

  if (!(app.services && app.services.length)) missing.push('services');

  // Location is not asked any more: partners accept orders by distance from
  // their live location. An older application may still carry it.

  const hours = app.workingHours || {};
  if (!WEEKDAYS.some((d) => hours[d] && !hours[d].off && hours[d].from && hours[d].to)) missing.push('availability');

  const bank = app.bank || {};
  if (!bank.accountHolderName || !bank.ifscCode || !bank.hasAccountNumber) missing.push('bank');

  const uploaded = new Set((app.documents || []).map((d) => d.key));
  const needed = onboardingConfig.documents.filter((d) => d.active && d.required);
  if (needed.some((d) => !uploaded.has(d.key))) missing.push('documents');

  return missing;
}

/** Applicant-facing view: no storage paths, no full account number. */
async function presentApplication(app, onboardingConfig, { forAdmin = false } = {}) {
  const obj = app.toObject ? app.toObject() : { ...app };
  const accountNumber = obj.bank && obj.bank.accountNumber;
  const bank = {
    ...(obj.bank || {}),
    hasAccountNumber: Boolean(accountNumber),
    accountNumberLast4: accountNumber ? String(accountNumber).slice(-4) : '',
  };
  if (!forAdmin) delete bank.accountNumber;

  const documents = await Promise.all((obj.documents || []).map(async (d) => ({
    key: d.key,
    label: d.label,
    contentType: d.contentType,
    uploadedAt: d.uploadedAt,
    url: await docs.signedUrl(d).catch(() => null),
  })));

  const view = {
    ...obj,
    bank,
    documents,
    missing: missingSections({ ...obj, bank }, onboardingConfig),
  };

  // Show names, not ids, wherever the caller didn't populate them.
  const named = async (Model, list, fields) => {
    if (!Array.isArray(list) || !list.length || list.every((x) => x && x.name)) return list;
    const ids = list.map((x) => (x && x._id) || x);
    const rows = await Model.find({ _id: { $in: ids } }).select(fields).lean();
    const byId = new Map(rows.map((r) => [String(r._id), r]));
    return ids.map((id) => byId.get(String(id)) || { _id: id, name: '' });
  };
  [view.professional, view.services, view.location] = await Promise.all([
    obj.professional ? named(Category, obj.professional.categories, 'name')
      .then((categories) => ({ ...obj.professional, categories })) : obj.professional,
    named(Service, obj.services, 'name price duration'),
    obj.location ? named(ServiceArea, obj.location.serviceAreas, 'name city')
      .then((serviceAreas) => ({ ...obj.location, serviceAreas })) : obj.location,
  ]);
  if (!forAdmin) {
    delete view.history;
    delete view.reviewedBy;
  }
  return view;
}

async function audit(req, action, targetId, meta = {}) {
  try {
    await AuditLog.create({
      action,
      actor: req.user._id,
      actorRole: req.user.role,
      targetType: 'PartnerApplication',
      targetId: String(targetId),
      meta,
      ip: req.ip,
    });
  } catch (err) {
    console.warn('[audit] skipped:', err.message);
  }
}

/**
 * Salon owners use the same Partner app as professionals. A salon approved in
 * the Admin Panel signs in with the owner's phone. Older salon applications
 * sent without an account get one here, since the code just proved the number.
 */
async function resolveSalon(phone, users) {
  const variants = phoneVariants(phone);
  const userIds = users.map((u) => u._id);
  const salons = await SalonPartner.find({
    $or: [{ userId: { $in: userIds } }, { phone: { $in: variants } }],
  }).sort({ updatedAt: -1 });
  const approved = salons.find((s) => s.status === 'approved');
  if (!approved) {
    // Registration in progress (draft / under review / changes asked / rejected).
    let open = salons.find((s) => s.status !== 'rejected') || salons[0];
    if (!open) {
      // Salon request approved before registrations were opened automatically.
      const lead = await PartnerLead.findOne({ phone: { $in: variants }, kind: 'salon', status: 'approved' }).sort({ createdAt: -1 });
      if (lead) open = await ensureSalonDraft(lead);
    }
    return open ? { application: open } : null;
  }

  let user = users.find((u) => approved.userId && String(u._id) === String(approved.userId));
  if (!user && approved.userId) user = await User.findById(approved.userId);
  if (!user) user = users[0];
  if (!user) {
    const [firstName, ...rest] = String(approved.ownerName || 'Salon owner').trim().split(/\s+/);
    // Email is unique and required on accounts: use the salon's email when it
    // is free, else the same per-phone placeholder professionals get.
    let email = String(approved.email || '').trim().toLowerCase();
    if (email && await User.exists({ email })) email = '';
    user = await new User({
      firstName: firstName || 'Salon',
      lastName: rest.join(' '),
      email: email || `phone-${String(phone).replace(/\D/g, '')}@users.macaw.invalid`,
      phone,
      authProvider: 'phone',
      isPhoneVerified: true,
      profileComplete: false,
      role: 'user',
      status: 'active',
      isVerified: true,
      password: crypto.randomBytes(32).toString('hex'),
    }).save({ validateBeforeSave: false });
  }
  if (!approved.userId || String(approved.userId) !== String(user._id)) {
    approved.userId = user._id;
    await approved.save({ validateBeforeSave: false });
  }
  return { approved, user };
}

const presentSalon = (salon) => ({ _id: salon._id, salonName: salon.salonName, city: salon.city });

/** Work out what a verified phone number is to the partner side. */
async function resolvePhone(phone) {
  const onboardingConfig = await getOnboardingConfig();
  const support = { phone: onboardingConfig.supportPhone, email: onboardingConfig.supportEmail };

  const users = await User.find({ phone: { $in: phoneVariants(phone) } });
  for (const user of users) {
    const provider = await Provider.findOne({ user: user._id });
    if (!provider) continue;
    if (provider.status === 'suspended' || user.provider_status === 'suspended') {
      return { state: 'suspended', reason: provider.suspensionReason || '', support };
    }
    if (['active', 'approved'].includes(provider.status) && user.provider_status === 'approved') {
      if (user.status === 'suspended' || user.status === 'banned' || user.isDeleted) {
        return { state: 'suspended', reason: '', support };
      }
      const tokens = await issueUserTokens(user);
      const salonMatch = await resolveSalon(phone, [user]);
      return {
        state: 'approved',
        accountType: 'professional',
        salon: salonMatch?.approved ? presentSalon(salonMatch.approved) : null,
        user: sanitizeUser(user),
        tokens,
      };
    }
  }

  // Approved salon owner (and not an approved professional).
  const salonMatch = await resolveSalon(phone, users);
  if (salonMatch?.approved) {
    const { user } = salonMatch;
    if (user.status === 'suspended' || user.status === 'banned' || user.isDeleted) {
      return { state: 'suspended', reason: '', support };
    }
    const tokens = await issueUserTokens(user);
    return { state: 'approved', accountType: 'salon', salon: presentSalon(salonMatch.approved), user: sanitizeUser(user), tokens };
  }
  if (salonMatch?.application) {
    // The Partner app opens the salon registration with this token.
    return {
      state: 'salon_application',
      applicationToken: signApplicationToken(phone),
      salonStatus: salonMatch.application.status,
      support,
    };
  }

  const applicationToken = signApplicationToken(phone);
  const application = await PartnerApplication.findOne({ phone });
  if (application) {
    return {
      state: application.status,
      applicationToken,
      application: await presentApplication(application, onboardingConfig),
      config: onboardingConfig,
    };
  }

  // Applied through the older in-app form (Provider record, no application).
  for (const user of users) {
    const provider = await Provider.findOne({ user: user._id }).select('status rejectionReason createdAt');
    if (provider && ['pending', 'kyc_pending'].includes(provider.status)) {
      return { state: 'submitted', legacy: true, submittedAt: provider.createdAt, support };
    }
  }

  // New number: when invite-only is on, it needs an approved request from
  // the customer app's "Become a Macaw Professional" form first.
  if (onboardingConfig.inviteOnly && !(await hasApprovedLead(phone))) {
    return { state: 'not_invited', support };
  }

  return { state: 'new', applicationToken, config: onboardingConfig };
}

// ── Middleware: application token ─────────────────────────────────────────────

const protectApplication = asyncHandler(async (req, _res, next) => {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) throw ApiError.unauthorized('Verify your phone number to continue.');
  let decoded;
  try {
    decoded = jwt.verify(token, config.jwt.secret);
  } catch {
    throw ApiError.unauthorized('Your session has expired. Verify your phone number again.');
  }
  if (decoded.typ !== APPLICATION_TOKEN_TYPE || !decoded.phone) {
    throw ApiError.unauthorized('Verify your phone number to continue.');
  }
  req.applicantPhone = decoded.phone;
  next();
});

async function loadOrCreateApplication(phone) {
  const existing = await PartnerApplication.findOne({ phone });
  if (existing) return existing;
  const { inviteOnly } = await getOnboardingConfig();
  if (inviteOnly && !(await hasApprovedLead(phone))) {
    throw ApiError.forbidden('Send your details from the Macaw app first. You can continue here once our team approves them.');
  }
  try {
    return await PartnerApplication.create({ phone, history: [{ action: 'created' }] });
  } catch (err) {
    if (err.code === 11000) return PartnerApplication.findOne({ phone });
    throw err;
  }
}

// ── Applicant endpoints ───────────────────────────────────────────────────────

const getConfig = asyncHandler(async (_req, res) => {
  const onboardingConfig = await getOnboardingConfig();
  return ApiResponse.success(res, { data: onboardingConfig });
});

const sendOtp = asyncHandler(async (req, res) => {
  const wanted = req.body.channel === 'sms' ? 'sms' : 'whatsapp';
  if (wanted === 'whatsapp' && req.body.whatsappConsent !== true) {
    throw ApiError.badRequest('Please agree to receive a WhatsApp verification code.');
  }
  const phone = auth.normalizeE164Phone(req.body.phone);
  const channel = await auth.createPhoneOtpChallenge(phone, 'partner', null, wanted);
  return ApiResponse.success(res, { data: { sent: true, channel, smsAvailable: auth.smsAvailable(phone) }, message: auth.otpSentMessage(channel) });
});

const verifyOtp = asyncHandler(async (req, res) => {
  const phone = auth.normalizeE164Phone(req.body.phone);
  await auth.consumePhoneOtpChallenge(phone, req.body.otp, 'partner');
  const result = await resolvePhone(phone);
  return ApiResponse.success(res, { data: result, message: 'Phone verified' });
});

/** Firebase SMS fallback: the client verified the code, we verify the token. */
const verifyFirebase = asyncHandler(async (req, res) => {
  const { idToken } = req.body;
  if (!idToken) throw ApiError.badRequest('Verification token is required.');
  let decoded;
  try {
    const admin = require('../config/firebase');
    decoded = await admin.auth().verifyIdToken(idToken);
  } catch {
    throw ApiError.unauthorized('Invalid or expired verification. Try again.');
  }
  if (!decoded.phone_number) throw ApiError.badRequest('This sign-in did not verify a phone number.');
  const phone = auth.normalizeE164Phone(decoded.phone_number);
  const result = await resolvePhone(phone);
  return ApiResponse.success(res, { data: result, message: 'Phone verified' });
});

const getMyApplication = asyncHandler(async (req, res) => {
  const onboardingConfig = await getOnboardingConfig();
  const app = await PartnerApplication.findOne({ phone: req.applicantPhone }).select('+bank.accountNumber');

  // Approved while the applicant waited: the application token already proves
  // this phone (OTP), so hand over a normal session for the dashboard.
  let session = null;
  if (app && app.status === 'approved') {
    const resolved = await resolvePhone(req.applicantPhone);
    if (resolved.state === 'approved') session = { user: resolved.user, tokens: resolved.tokens };
  }

  return ApiResponse.success(res, {
    data: {
      application: app ? await presentApplication(app, onboardingConfig) : null,
      config: onboardingConfig,
      session,
    },
  });
});

const str = (v, max) => (v === undefined || v === null ? undefined : String(v).trim().slice(0, max));
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

async function assertIds(Model, ids, label, extraFilter = {}) {
  if (!Array.isArray(ids)) throw ApiError.badRequest(`${label} must be a list.`);
  const clean = [...new Set(ids.map(String))];
  if (clean.some((id) => !isObjectId(id))) throw ApiError.badRequest(`Some ${label.toLowerCase()} are not valid.`);
  if (clean.length > 60) throw ApiError.badRequest(`Too many ${label.toLowerCase()} selected.`);
  const count = await Model.countDocuments({ _id: { $in: clean }, ...extraFilter });
  if (count !== clean.length) throw ApiError.badRequest(`Some ${label.toLowerCase()} are no longer available.`);
  return clean;
}

/** Validate one section's input and return the fields to $set. */
async function buildSectionUpdate(section, data = {}) {
  const set = {};
  switch (section) {
    case 'personal': {
      const fullName = str(data.fullName, 80);
      if (fullName !== undefined) {
        if (fullName.length < 2) throw ApiError.badRequest('Enter your full name.');
        set['personal.fullName'] = fullName;
      }
      const email = str(data.email, 120);
      if (email !== undefined) {
        if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw ApiError.badRequest('Enter a valid email address.');
        set['personal.email'] = email.toLowerCase();
      }
      if (data.gender !== undefined) {
        if (!['female', 'male', 'other', ''].includes(data.gender)) throw ApiError.badRequest('Choose a valid gender.');
        set['personal.gender'] = data.gender;
      }
      if (data.dateOfBirth !== undefined && data.dateOfBirth !== null && data.dateOfBirth !== '') {
        const dob = new Date(data.dateOfBirth);
        if (Number.isNaN(dob.getTime())) throw ApiError.badRequest('Enter a valid date of birth.');
        const eighteen = new Date(dob); eighteen.setFullYear(dob.getFullYear() + 18);
        if (eighteen > new Date()) throw ApiError.badRequest('Partners must be at least 18 years old.');
        set['personal.dateOfBirth'] = dob;
      }
      break;
    }
    case 'professional': {
      if (data.partnerType !== undefined) {
        if (!['individual', 'business'].includes(data.partnerType)) throw ApiError.badRequest('Choose individual or business.');
        set['professional.partnerType'] = data.partnerType;
      }
      if (data.businessName !== undefined) set['professional.businessName'] = str(data.businessName, 120);
      if (data.experienceYears !== undefined) {
        const years = Number(data.experienceYears);
        if (!Number.isInteger(years) || years < 0 || years > 60) throw ApiError.badRequest('Enter your experience in whole years.');
        set['professional.experienceYears'] = years;
      }
      if (data.bio !== undefined) set['professional.bio'] = str(data.bio, 500);
      if (data.categories !== undefined) {
        set['professional.categories'] = await assertIds(Category, data.categories, 'Categories', { type: { $in: ['service', 'both'] } });
      }
      break;
    }
    case 'services': {
      set.services = await assertIds(Service, data.services || [], 'Treatments', { status: 'active', isActive: true });
      break;
    }
    case 'location': {
      if (data.city !== undefined) set['location.city'] = str(data.city, 80);
      if (data.address !== undefined) set['location.address'] = str(data.address, 300);
      if (data.pincode !== undefined) {
        const pin = str(data.pincode, 10);
        if (pin && !/^\d{6}$/.test(pin)) throw ApiError.badRequest('Enter a valid 6-digit pincode.');
        set['location.pincode'] = pin;
      }
      if (data.latitude !== undefined || data.longitude !== undefined) {
        const lat = Number(data.latitude); const lng = Number(data.longitude);
        if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
          throw ApiError.badRequest('That location could not be read. Pick it again.');
        }
        set['location.latitude'] = lat;
        set['location.longitude'] = lng;
      }
      if (data.serviceAreas !== undefined) {
        set['location.serviceAreas'] = await assertIds(ServiceArea, data.serviceAreas, 'Areas', { isActive: true });
      }
      if (data.radiusKm !== undefined) {
        const r = Number(data.radiusKm);
        if (!Number.isFinite(r) || r < 1 || r > 50) throw ApiError.badRequest('Travel radius must be 1 to 50 km.');
        set['location.radiusKm'] = r;
      }
      break;
    }
    case 'availability': {
      const hours = data.workingHours || {};
      for (const day of WEEKDAYS) {
        const h = hours[day];
        if (!h) continue;
        const off = Boolean(h.off);
        if (!off && (!HHMM.test(h.from || '') || !HHMM.test(h.to || '') || h.from >= h.to)) {
          throw ApiError.badRequest('Check your working hours: closing time must be after opening time.');
        }
        set[`workingHours.${day}`] = { from: off ? '' : h.from, to: off ? '' : h.to, off };
      }
      break;
    }
    case 'bank': {
      if (data.accountHolderName !== undefined) set['bank.accountHolderName'] = str(data.accountHolderName, 120);
      if (data.bankName !== undefined) set['bank.bankName'] = str(data.bankName, 120);
      if (data.accountNumber !== undefined && data.accountNumber !== '') {
        const acct = String(data.accountNumber).replace(/\s/g, '');
        if (!/^\d{9,18}$/.test(acct)) throw ApiError.badRequest('Enter a valid bank account number.');
        set['bank.accountNumber'] = acct;
      }
      if (data.ifscCode !== undefined) {
        const ifsc = String(data.ifscCode).trim().toUpperCase();
        if (ifsc && !/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) throw ApiError.badRequest('Enter a valid IFSC code.');
        set['bank.ifscCode'] = ifsc;
      }
      break;
    }
    default:
      throw ApiError.badRequest('Unknown section.');
  }
  return set;
}

const saveSection = asyncHandler(async (req, res) => {
  const { section, data } = req.body || {};
  if (!SECTIONS.includes(section) || section === 'documents') throw ApiError.badRequest('Unknown section.');
  const app = await loadOrCreateApplication(req.applicantPhone);
  if (!EDITABLE_STATUSES.includes(app.status)) {
    throw ApiError.conflict('Your application is under review and cannot be edited right now.');
  }
  const set = await buildSectionUpdate(section, data || {});
  const updated = await PartnerApplication.findOneAndUpdate(
    { _id: app._id, status: { $in: EDITABLE_STATUSES } },
    { $set: set },
    { new: true },
  ).select('+bank.accountNumber');
  if (!updated) throw ApiError.conflict('Your application is under review and cannot be edited right now.');
  const onboardingConfig = await getOnboardingConfig();
  return ApiResponse.success(res, { data: await presentApplication(updated, onboardingConfig), message: 'Saved' });
});

const uploadDocument = asyncHandler(async (req, res) => {
  const { key } = req.params;
  const onboardingConfig = await getOnboardingConfig();
  const docType = onboardingConfig.documents.find((d) => d.key === key && d.active);
  if (!docType) throw ApiError.badRequest('This document type is not accepted.');
  if (!req.file) throw ApiError.badRequest('Choose a photo to upload.');

  const app = await loadOrCreateApplication(req.applicantPhone);
  if (!EDITABLE_STATUSES.includes(app.status)) {
    throw ApiError.conflict('Your application is under review and cannot be edited right now.');
  }

  const saved = await docs.saveDocument({
    applicationId: String(app._id),
    key,
    buffer: req.file.buffer,
    mimetype: req.file.mimetype,
  });
  const entry = {
    key, label: docType.label, storage: saved.storage, path: saved.path,
    contentType: req.file.mimetype, size: req.file.size, uploadedAt: new Date(),
  };
  const previous = (app.documents || []).find((d) => d.key === key);

  const updated = await PartnerApplication.findOneAndUpdate(
    { _id: app._id, status: { $in: EDITABLE_STATUSES } },
    { $pull: { documents: { key } } },
    { new: true },
  );
  if (!updated) {
    await docs.deleteDocument(entry);
    throw ApiError.conflict('Your application is under review and cannot be edited right now.');
  }
  updated.documents.push(entry);
  await updated.save();
  if (previous) await docs.deleteDocument(previous);

  const fresh = await PartnerApplication.findById(app._id).select('+bank.accountNumber');
  return ApiResponse.success(res, { data: await presentApplication(fresh, onboardingConfig), message: 'Uploaded' });
});

const submitApplication = asyncHandler(async (req, res) => {
  const onboardingConfig = await getOnboardingConfig();
  const app = await PartnerApplication.findOne({ phone: req.applicantPhone }).select('+bank.accountNumber');
  if (!app) throw ApiError.badRequest('Fill in your details before submitting.');
  if (app.status === 'submitted') {
    return ApiResponse.success(res, { data: await presentApplication(app, onboardingConfig), message: 'Already submitted' });
  }
  if (!EDITABLE_STATUSES.includes(app.status)) throw ApiError.conflict('This application cannot be submitted.');

  if (req.body.termsAccepted !== true) throw ApiError.badRequest('Accept the partner terms to submit.');
  if (req.body.termsVersion !== onboardingConfig.termsVersion) {
    throw ApiError.conflict('The partner terms were updated. Review them and accept again.');
  }

  const view = await presentApplication(app, onboardingConfig);
  if (view.missing.length) {
    throw new ApiError(`Complete these sections first: ${view.missing.join(', ')}.`, 422);
  }

  const action = app.submittedAt ? 'resubmitted' : 'submitted';
  const updated = await PartnerApplication.findOneAndUpdate(
    { _id: app._id, status: app.status },
    {
      $set: {
        status: 'submitted',
        submittedAt: new Date(),
        terms: { acceptedAt: new Date(), version: onboardingConfig.termsVersion, ip: req.ip },
        changesSections: [],
      },
      $push: { history: { action } },
    },
    { new: true },
  ).select('+bank.accountNumber');
  if (!updated) {
    const current = await PartnerApplication.findById(app._id).select('+bank.accountNumber');
    return ApiResponse.success(res, { data: await presentApplication(current, onboardingConfig), message: 'Already submitted' });
  }

  require('../services/whatsappNotify').sendWhatsAppAlert(
    `New partner application\n${updated.personal.fullName || 'Unnamed'}${updated.location.city ? ` · ${updated.location.city}` : ''}`,
  ).catch(() => {});

  return ApiResponse.success(res, { data: await presentApplication(updated, onboardingConfig), message: 'Submitted for verification' });
});

// ── Admin endpoints ───────────────────────────────────────────────────────────

const adminList = asyncHandler(async (req, res) => {
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 20));
  const filter = {};
  if (req.query.status && req.query.status !== 'all') {
    const statuses = String(req.query.status).split(',').filter(Boolean);
    filter.status = { $in: statuses };
  }
  if (req.query.search) {
    const q = String(req.query.search).trim().slice(0, 60).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    filter.$or = [
      { 'personal.fullName': { $regex: q, $options: 'i' } },
      { phone: { $regex: q } },
      { 'location.city': { $regex: q, $options: 'i' } },
      { 'professional.businessName': { $regex: q, $options: 'i' } },
    ];
  }
  const [items, total, counts] = await Promise.all([
    PartnerApplication.find(filter)
      .sort({ submittedAt: -1, updatedAt: -1 })
      .skip((page - 1) * limit).limit(limit)
      .populate('professional.categories', 'name')
      .select('phone status personal professional location.city submittedAt updatedAt documents.key')
      .lean(),
    PartnerApplication.countDocuments(filter),
    PartnerApplication.aggregate([{ $group: { _id: '$status', n: { $sum: 1 } } }]),
  ]);
  return res.status(200).json({
    success: true,
    status: 200,
    message: 'Applications',
    data: items,
    meta: {
      counts: Object.fromEntries(counts.map((c) => [c._id, c.n])),
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    },
  });
});

const findForAdmin = async (id) => {
  if (!isObjectId(id)) throw ApiError.notFound('Application not found');
  const app = await PartnerApplication.findById(id)
    .select('+bank.accountNumber')
    .populate('professional.categories', 'name')
    .populate('services', 'name price duration')
    .populate('location.serviceAreas', 'name city')
    .populate('history.by', 'firstName lastName email')
    .populate('reviewedBy', 'firstName lastName email');
  if (!app) throw ApiError.notFound('Application not found');
  return app;
};

const adminGet = asyncHandler(async (req, res) => {
  const onboardingConfig = await getOnboardingConfig();
  const app = await findForAdmin(req.params.id);
  return ApiResponse.success(res, {
    data: { application: await presentApplication(app, onboardingConfig, { forAdmin: true }), config: onboardingConfig },
  });
});

const splitName = (fullName = '') => {
  const parts = fullName.trim().split(/\s+/);
  return { firstName: parts[0] || 'Partner', lastName: parts.slice(1).join(' ') };
};

const adminApprove = asyncHandler(async (req, res) => {
  const app = await PartnerApplication.findById(req.params.id).select('+bank.accountNumber');
  if (!app) throw ApiError.notFound('Application not found');
  if (app.status === 'approved') {
    return ApiResponse.success(res, { data: app, message: 'Already approved' });
  }
  if (app.status !== 'submitted') throw ApiError.conflict('Only submitted applications can be approved.');

  // 0. One person, one partner account: refuse a bank account another partner already uses.
  const accountNumber = String(app.bank?.accountNumber || '').replace(/\s/g, '');
  if (accountNumber) {
    const clash = await Provider.findOne({
      'bankDetails.accountNumber': accountNumber,
      status: { $ne: 'rejected' },
      user: { $nin: (await User.find({ phone: { $in: phoneVariants(app.phone) } }).distinct('_id')) },
    }).select('displayName status').lean();
    if (clash) {
      throw ApiError.conflict(`This bank account is already used by another partner (${clash.displayName || 'unnamed'}, ${clash.status}). Check the documents before approving.`);
    }
  }

  // 1. Find or create the account for this phone number.
  let user = await User.findOne({ phone: { $in: phoneVariants(app.phone) } });
  const { firstName, lastName } = splitName(app.personal.fullName);
  if (!user) {
    let email = app.personal.email || '';
    if (email && await User.exists({ email })) email = '';
    user = await User.create({
      firstName,
      lastName,
      email: email || `phone-${app.phone.replace(/\D/g, '')}@users.macaw.invalid`,
      phone: app.phone,
      password: crypto.randomBytes(32).toString('hex'),
      authProvider: 'phone',
      isPhoneVerified: true,
      isVerified: true,
      profileComplete: true,
      role: 'provider',
      status: 'active',
      provider_status: 'approved',
      provider_welcome_shown: false,
    });
  } else {
    if (['admin', 'superadmin'].includes(user.role) === false) user.role = 'provider';
    user.provider_status = 'approved';
    user.provider_welcome_shown = false;
    user.isPhoneVerified = true;
    if (user.firstName === 'User' && firstName) { user.firstName = firstName; user.lastName = lastName; }
    await user.save({ validateBeforeSave: false });
  }

  // 2. Create or update the operational Provider profile.
  const loc = { ...(app.location?.toObject ? app.location.toObject() : (app.location || {})) };
  if (!loc.city) {
    // The city from the join form, since the app no longer asks for it.
    const lead = await PartnerLead.findOne({ phone: { $in: phoneVariants(app.phone) }, kind: { $ne: 'salon' } })
      .sort({ createdAt: -1 }).select('city').lean();
    if (lead?.city) loc.city = lead.city;
  }
  const hasCoords = Number.isFinite(loc.latitude) && Number.isFinite(loc.longitude);
  const providerFields = {
    displayName: app.professional.businessName || app.personal.fullName,
    bio: app.professional.bio || '',
    city: loc.city,
    pincode: loc.pincode,
    dateOfBirth: app.personal.dateOfBirth,
    servicesOffered: app.services,
    categories: app.professional.categories,
    serviceAreas: loc.serviceAreas || [],
    experience: app.professional.experienceYears || 0,
    workingHours: app.workingHours,
    serviceRadius: loc.radiusKm || 10,
    bankDetails: {
      accountHolderName: app.bank.accountHolderName,
      bankName: app.bank.bankName,
      accountNumber: app.bank.accountNumber,
      ifscCode: app.bank.ifscCode,
      verified: true,
    },
    application: app._id,
    status: 'active',
    approvedBy: req.user._id,
    approvedAt: new Date(),
    rejectionReason: null,
    suspensionReason: null,
    onboardingStep: 5,
    ...(hasCoords ? { location: { type: 'Point', coordinates: [loc.longitude, loc.latitude] } } : {}),
  };
  const provider = await Provider.findOneAndUpdate(
    { user: user._id },
    { $set: providerFields, $setOnInsert: { user: user._id } },
    { new: true, upsert: true, setDefaultsOnInsert: true },
  );

  // 3. Close the application.
  app.status = 'approved';
  app.user = user._id;
  app.provider = provider._id;
  app.reviewedBy = req.user._id;
  app.reviewedAt = new Date();
  app.reviewNote = '';
  app.history.push({ action: 'approved', by: req.user._id });
  await app.save();

  await audit(req, 'partner_application.approve', app._id, { userId: String(user._id), providerId: String(provider._id) });
  try {
    await require('../services/notifications').Notif.providerApproved(user._id, { userName: firstName });
  } catch (err) {
    console.warn('[Notif] providerApproved skipped:', err.message);
  }

  return ApiResponse.success(res, { data: { application: app._id, user: user._id, provider: provider._id }, message: 'Partner approved' });
});

const adminReject = asyncHandler(async (req, res) => {
  const reason = str(req.body.reason, 500);
  if (!reason) throw ApiError.badRequest('A rejection reason is required.');
  const app = await PartnerApplication.findOneAndUpdate(
    { _id: req.params.id, status: 'submitted' },
    {
      $set: { status: 'rejected', reviewNote: reason, reviewedBy: req.user._id, reviewedAt: new Date() },
      $push: { history: { action: 'rejected', by: req.user._id, note: reason } },
    },
    { new: true },
  );
  if (!app) throw ApiError.conflict('Only submitted applications can be rejected.');
  await audit(req, 'partner_application.reject', app._id, { reason });
  return ApiResponse.success(res, { data: { _id: app._id, status: app.status }, message: 'Application rejected' });
});

const adminRequestChanges = asyncHandler(async (req, res) => {
  const note = str(req.body.note, 500);
  if (!note) throw ApiError.badRequest('Tell the partner what to change.');
  const sections = (Array.isArray(req.body.sections) ? req.body.sections : []).filter((s) => REVIEW_SECTIONS.includes(s));
  const app = await PartnerApplication.findOneAndUpdate(
    { _id: req.params.id, status: 'submitted' },
    {
      $set: { status: 'changes_requested', reviewNote: note, changesSections: sections, reviewedBy: req.user._id, reviewedAt: new Date() },
      $push: { history: { action: 'changes_requested', by: req.user._id, note, sections } },
    },
    { new: true },
  );
  if (!app) throw ApiError.conflict('Only submitted applications can be sent back for changes.');
  await audit(req, 'partner_application.request_changes', app._id, { note, sections });
  return ApiResponse.success(res, { data: { _id: app._id, status: app.status }, message: 'Changes requested' });
});

const adminGetSettings = asyncHandler(async (_req, res) => {
  return ApiResponse.success(res, { data: await getOnboardingConfig() });
});

const adminUpdateSettings = asyncHandler(async (req, res) => {
  const body = req.body || {};
  const settings = await PlatformSetting.get();
  const current = settings.partnerOnboarding || {};
  const next = {
    documents: current.documents && current.documents.length ? current.documents : DEFAULT_DOCUMENTS,
    termsVersion: current.termsVersion || DEFAULT_TERMS_VERSION,
    termsUrl: current.termsUrl || DEFAULT_TERMS_URL,
    supportPhone: current.supportPhone || '',
    supportEmail: current.supportEmail || '',
    inviteOnly: current.inviteOnly !== false,
  };

  if (body.documents !== undefined) {
    if (!Array.isArray(body.documents) || body.documents.length > 20) throw ApiError.badRequest('Send up to 20 document types.');
    const seen = new Set();
    next.documents = body.documents.map((d) => {
      const label = str(d.label, 80);
      const key = str(d.key, 40) || (label || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
      if (!label || !/^[a-z0-9_]{2,40}$/.test(key)) throw ApiError.badRequest('Each document needs a name.');
      if (seen.has(key)) throw ApiError.badRequest(`"${label}" is listed twice.`);
      seen.add(key);
      return { key, label, hint: str(d.hint, 140) || '', required: d.required !== false, active: d.active !== false };
    });
  }
  if (body.termsVersion !== undefined) next.termsVersion = str(body.termsVersion, 40) || DEFAULT_TERMS_VERSION;
  if (body.termsUrl !== undefined) {
    const url = str(body.termsUrl, 300);
    if (url && !/^https:\/\//.test(url)) throw ApiError.badRequest('Terms link must start with https://');
    next.termsUrl = url;
  }
  if (body.supportPhone !== undefined) next.supportPhone = str(body.supportPhone, 20);
  if (body.supportEmail !== undefined) next.supportEmail = str(body.supportEmail, 120);
  if (body.inviteOnly !== undefined) next.inviteOnly = body.inviteOnly !== false;

  settings.partnerOnboarding = next;
  settings.updatedBy = req.user._id;
  await settings.save();
  await audit(req, 'partner_onboarding.settings', 'global', {
    documents: next.documents.map((d) => d.key), termsVersion: next.termsVersion,
  });
  return ApiResponse.success(res, { data: await getOnboardingConfig(), message: 'Settings saved' });
});

module.exports = {
  // applicant
  protectApplication,
  getConfig,
  sendOtp,
  verifyOtp,
  verifyFirebase,
  getMyApplication,
  saveSection,
  uploadDocument,
  submitApplication,
  // admin
  adminList,
  adminGet,
  adminApprove,
  adminReject,
  adminRequestChanges,
  adminGetSettings,
  adminUpdateSettings,
  // exported for tests
  _internal: { missingSections, phoneVariants, buildSectionUpdate, resolvePhone, getOnboardingConfig },
};
