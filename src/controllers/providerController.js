/**
 * Provider Onboarding + Management Controller
 *
 * Routes:
 *  POST   /api/v1/providers/apply          – Step 1+2: basic + professional
 *  POST   /api/v1/providers/kyc            – Step 3: KYC doc URLs
 *  POST   /api/v1/providers/bank           – Step 4: bank details
 *  GET    /api/v1/providers/me             – get own provider profile
 *  PUT    /api/v1/providers/availability   – toggle online/offline
 *  GET    /api/v1/providers/dashboard      – dashboard summary (today stats)
 *  GET    /api/v1/providers/earnings       – earnings breakdown
 *
 *  Admin:
 *  GET    /api/v1/providers/admin/pending  – pending approval queue
 *  GET    /api/v1/providers/admin/all      – all providers (with filter by status)
 *  PUT    /api/v1/providers/admin/:id/approve
 *  PUT    /api/v1/providers/admin/:id/reject
 */

const Provider  = require('../models/Provider');
const Booking   = require('../models/Booking');
const User      = require('../models/User');
const ServiceArea = require('../models/ServiceArea');
const ApiError  = require('../utils/ApiError');
const ApiResponse = require('../utils/ApiResponse');
const asyncHandler = require('../utils/asyncHandler');
const { firestoreSet, firestoreIncrement, firestoreAdd } = require('../config/firebase');
const { Notif } = require('../services/notifications');
const { nowIST } = require('../services/salonSlots');
const { parseTime } = require('../services/bookingAvailability');

const AuditLog  = require('../models/AuditLog');

async function auditProvider(req, action, providerId, meta = {}) {
  try {
    await AuditLog.create({
      action, actor: req.user._id, actorRole: req.user.role,
      targetType: 'Provider', targetId: String(providerId), meta, ip: req.ip,
    });
  } catch (err) {
    console.warn('[audit] skipped:', err.message);
  }
}

const PROVIDER_WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

function validateWorkingHours(workingHours) {
  if (!workingHours || typeof workingHours !== 'object' || Array.isArray(workingHours)) {
    throw ApiError.badRequest('workingHours must define a schedule for each weekday.');
  }
  const schedule = {};
  for (const day of PROVIDER_WEEKDAYS) {
    const hours = workingHours[day];
    if (!hours || typeof hours !== 'object' || typeof hours.off !== 'boolean') {
      throw ApiError.badRequest(`workingHours.${day} must include an off flag.`);
    }
    if (hours.off) {
      schedule[day] = { off: true };
      continue;
    }
    const from = String(hours.from || '');
    const to = String(hours.to || '');
    const validTime = (value) => /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
    if (!validTime(from) || !validTime(to) || from >= to) {
      throw ApiError.badRequest(`workingHours.${day} must have valid 24-hour from and to times.`);
    }
    schedule[day] = { from, to, off: false };
  }
  return schedule;
}

// ── User: Apply as Provider ───────────────────────────────────────────────────

const applyAsProvider = asyncHandler(async (req, res) => {
  const existing = await Provider.findOne({ user: req.user.id });
  if (existing && existing.status === 'suspended') {
    throw ApiError.forbidden('Your partner account is suspended. Contact support.');
  }
  if (existing) {
    return ApiResponse.success(res, { data: existing, message: 'Application exists' });
  }

  const {
    displayName, bio, avatar, city, pincode, dateOfBirth,
    servicesOffered, categories, experience, certifications,
  } = req.body;

  const provider = await Provider.create({
    user: req.user.id,
    displayName, bio, avatar, city, pincode, dateOfBirth,
    servicesOffered, categories, experience, certifications,
    status:         'pending',
    onboardingStep: 2,
  });

  await User.findByIdAndUpdate(req.user.id, { provider_status: 'pending' });

  try {
    await firestoreIncrement('admin_metrics', new Date().toISOString().slice(0, 10), 'pendingProviders');
    await firestoreAdd('admin_events', {
      type:        'new_provider_application',
      providerId:  provider._id.toString(),
      displayName: displayName || 'Unknown',
    });
  } catch (fbErr) {
    console.warn('[Firebase] firestoreAdd/Increment skipped:', fbErr.message);
  }

  require('../services/whatsappNotify').sendWhatsAppAlert(
    `🧑‍🔧 New Provider application\n${displayName || 'Unnamed'}${city ? ` · 📍 ${city}` : ''}`
  ).catch(() => {});
  return ApiResponse.created(res, {
    data: provider,
    message: 'Application submitted. Please complete KYC next.',
  });
});

// ── User: Submit KYC ──────────────────────────────────────────────────────────

const submitKYC = asyncHandler(async (req, res) => {
  const { aadhaarFront, aadhaarBack, pan, selfie } = req.body;

  const provider = await Provider.findOneAndUpdate(
    { user: req.user.id },
    {
      kycDocs: { aadhaarFront, aadhaarBack, pan, selfie },
      status:  'kyc_pending',
      onboardingStep: 3,
    },
    { new: true, runValidators: true }
  );

  if (!provider) throw ApiError.notFound('Provider application not found');

  return ApiResponse.success(res, {
    data: provider,
    message: 'KYC documents submitted',
  });
});

// ── User: Submit Bank Details ─────────────────────────────────────────────────

const submitBankDetails = asyncHandler(async (req, res) => {
  const { accountHolderName, bankName, accountNumber, ifscCode, accountType } = req.body;

  const existing = await Provider.findOne({ user: req.user.id }).select('bankDetails status');
  if (!existing) throw ApiError.notFound('Provider application not found');
  const changed = String(existing.bankDetails?.accountNumber || '') !== String(accountNumber || '')
    || String(existing.bankDetails?.ifscCode || '').toUpperCase() !== String(ifscCode || '').toUpperCase();
  const update = {
    bankDetails: { accountHolderName, bankName, accountNumber, ifscCode, accountType, verified: changed ? false : Boolean(existing.bankDetails?.verified) },
    onboardingStep: 4,
  };
  // A changed account is checked again, and payouts wait out a cooling-off period.
  if (changed && existing.bankDetails?.accountNumber) update.bankDetailsChangedAt = new Date();
  const provider = await Provider.findOneAndUpdate({ user: req.user.id }, update, { new: true });

  return ApiResponse.success(res, {
    data: provider,
    message: 'Bank details saved. Application is under review.',
  });
});

// ── User: Get own provider profile ───────────────────────────────────────────

const getMyProviderProfile = asyncHandler(async (req, res) => {
  const provider = await Provider.findOne({ user: req.user.id })
    .populate('servicesOffered', 'name price thumbnail')
    .populate('categories', 'name icon');

  if (!provider) {
    return ApiResponse.success(res, { data: null, message: 'No application found' });
  }

  // Counted from the bookings themselves; the stored counters are not kept up.
  const [totalBookings, completedCount] = await Promise.all([
    Booking.countDocuments({ provider: provider._id, status: { $ne: 'cancelled' } }),
    Booking.countDocuments({ provider: provider._id, status: 'completed' }),
  ]);
  // Partner App 1.0.x reads the number of reviews as reviewCount.
  return ApiResponse.success(res, { data: { ...provider.toObject(), reviewCount: provider.totalReviews || 0, totalBookings, completedCount }, message: 'Provider profile' });
});

// ── Provider: Edit the public profile ────────────────────────────────────────

const updateMyProviderProfile = asyncHandler(async (req, res) => {
  const limits = { displayName: 60, bio: 500, city: 60 };
  const set = {};
  for (const [field, max] of Object.entries(limits)) {
    if (typeof req.body[field] === 'string') set[field] = req.body[field].trim().slice(0, max);
  }
  if (set.displayName === '') throw ApiError.badRequest('Please enter your name.');
  const provider = await Provider.findOneAndUpdate({ user: req.user.id }, { $set: set }, { new: true })
    .select('displayName bio city').lean();
  if (!provider) throw ApiError.notFound('Provider not found');
  return ApiResponse.success(res, { data: provider, message: 'Profile updated' });
});

// ── Provider: Toggle availability ────────────────────────────────────────────

const updateAvailability = asyncHandler(async (req, res) => {
  const { isAvailable, isOnline, lat, lng } = req.body;

  const provider = await Provider.findOneAndUpdate(
    { user: req.user.id, status: 'active' },
    { isAvailable, isOnline },
    { new: true }
  );

  if (!provider) throw ApiError.forbidden('Only active providers can toggle availability');

  try {
    await firestoreSet('provider_presence', provider._id.toString(), {
      isOnline:    !!isOnline,
      isAvailable: !!isAvailable,
      lat:         lat || null,
      lng:         lng || null,
      providerId:  provider._id.toString(),
    });
  } catch (fbErr) {
    console.warn('[Firebase] firestoreSet skipped:', fbErr.message);
  }

  return ApiResponse.success(res, {
    data: { isAvailable: provider.isAvailable, isOnline: provider.isOnline },
    message: `You are now ${isOnline ? 'online' : 'offline'}`,
  });
});

const updateWorkingHours = asyncHandler(async (req, res) => {
  const workingHours = validateWorkingHours(req.body?.workingHours);
  const provider = await Provider.findOneAndUpdate(
    { user: req.user._id, status: { $in: ['active', 'approved'] } },
    { $set: { workingHours } },
    { new: true, runValidators: true }
  ).select('_id workingHours');
  if (!provider) throw ApiError.forbidden('An active provider profile is required to edit working hours.');
  return ApiResponse.success(res, {
    data: provider.workingHours,
    message: 'Weekly working hours updated',
  });
});

// ── Provider: Dashboard summary ───────────────────────────────────────────────

const getProviderDashboard = asyncHandler(async (req, res) => {
  // Auto-create a provider profile if one doesn't exist yet
  // (handles the case where a user with role=provider has no Provider doc)
  let provider = await Provider.findOne({ user: req.user.id });
  if (!provider) {
    provider = await Provider.create({
      user:   req.user.id,
      status: 'pending',
      displayName: req.user.firstName || req.user.email?.split('@')[0] || 'Provider',
    });
  }

  // Today in India: appointments on today's date, and money from jobs finished today.
  const todayDate = nowIST().date;
  const dayStart = new Date(`${todayDate}T00:00:00+05:30`);

  const [todayBookings, pendingBookings, allTime] = await Promise.allSettled([
    Booking.find({
      provider: provider._id,
      $or: [{ date: todayDate, status: { $ne: 'cancelled' } }, { status: 'completed', completedAt: { $gte: dayStart } }],
    })
      .populate('user', 'firstName lastName')
      .populate('service', 'name price')
      .select('+money')
      .sort('date')
      .lean(),
    Booking.countDocuments({ provider: provider._id, status: 'pending' }),
    // The partner's own earnings (older bookings without a split count in full).
    Booking.aggregate([
      { $match: { provider: provider._id, status: 'completed' } },
      { $group: { _id: null, revenue: { $sum: { $ifNull: [{ $divide: ['$money.partnerEarningPaise', 100] }, '$amount'] } }, count: { $sum: 1 } } },
    ]),
  ]);

  const earningOf = (b) => (b.money?.partnerEarningPaise != null ? b.money.partnerEarningPaise / 100 : (b.amount || 0));
  const todayRaw     = todayBookings.status === 'fulfilled' ? todayBookings.value : [];
  const todayRevenue = Math.round(todayRaw
    .filter(b => b.status === 'completed' && (!b.completedAt || b.completedAt >= dayStart))
    .reduce((sum, b) => sum + earningOf(b), 0) * 100) / 100;
  const todayData = todayRaw.filter((b) => b.date === todayDate).sort((a, b) => parseTime(a.time) - parseTime(b.time)).map(({ money: m, completionCode, ...b }) => ({ ...b, yourEarning: earningOf({ money: m, amount: b.amount }) }));

  return ApiResponse.success(res, {
    data: {
      provider: {
        displayName:   provider.displayName,
        rating:        provider.rating,
        isAvailable:   provider.isAvailable,
        walletBalance: Math.round(provider.money?.balancePaise || 0) / 100,
      },
      today: {
        bookings: todayData,
        revenue:  todayRevenue,
        count:    todayData.length,
      },
      pending: pendingBookings.status === 'fulfilled' ? pendingBookings.value : 0,
      allTime: allTime.status === 'fulfilled' && allTime.value[0]
        ? allTime.value[0]
        : { revenue: 0, count: 0 },
    },
    message: 'Dashboard loaded',
  });
});

// ── Provider: Earnings breakdown ──────────────────────────────────────────────

const getProviderEarnings = asyncHandler(async (req, res) => {
  const provider = await Provider.findOne({ user: req.user.id });
  if (!provider) throw ApiError.notFound('Provider not found');

  const { period = 'week' } = req.query;

  const from = new Date();
  if (period === 'week')  from.setDate(from.getDate() - 7);
  if (period === 'month') from.setMonth(from.getMonth() - 1);
  if (period === 'year')  from.setFullYear(from.getFullYear() - 1);

  const bookings = await Booking.find({
    provider:  provider._id,
    status:    'completed',
    $or: [{ completedAt: { $gte: from } }, { completedAt: null, createdAt: { $gte: from } }],
  }).select('amount date createdAt completedAt +money').sort('createdAt').lean();

  // The partner's own earning on each job (older bookings have no split: full amount).
  const earningOf = (b) => (b.money?.partnerEarningPaise != null ? b.money.partnerEarningPaise / 100 : (b.amount || 0));
  const byDay = {};
  bookings.forEach((b) => {
    const day = nowIST(new Date(b.completedAt || b.createdAt)).date;
    byDay[day] = byDay[day] || { revenue: 0, bookings: 0 };
    byDay[day].revenue += earningOf(b);
    byDay[day].bookings += 1;
  });

  const round = (n) => Math.round(n * 100) / 100;
  const chartData    = Object.entries(byDay).sort(([a], [b]) => a.localeCompare(b)).map(([date, d]) => ({ date, revenue: round(d.revenue), bookings: d.bookings }));
  const totalRevenue = round(bookings.reduce((s, b) => s + earningOf(b), 0));

  return ApiResponse.success(res, {
    data: {
      totalRevenue,               // the partner's earnings in the period
      totalBookings: bookings.length,
      walletBalance: Math.round(provider.money?.balancePaise || 0) / 100,
      chartData,
      period,
    },
    message: 'Earnings fetched',
  });
});

// ── Admin: Pending approval queue ─────────────────────────────────────────────

const getPendingProviders = asyncHandler(async (req, res) => {
  const providers = await Provider.find({ status: { $in: ['pending', 'kyc_pending'] } })
    .sort({ createdAt: -1 })
    .populate('user', 'firstName lastName email phone')
    .lean();

  return ApiResponse.success(res, {
    data: providers,
    message: `${providers.length} pending applications`,
  });
});

// ── Admin: Get ALL providers (filterable by status) ───────────────────────────

const getAllProviders = asyncHandler(async (req, res) => {
  const { status } = req.query;

  const filter = {};
  if (status && status !== 'all') {
    // Support comma-separated statuses: ?status=pending,kyc_pending
    const statuses = status.split(',').map(s => s.trim()).filter(Boolean);
    filter.status = statuses.length === 1 ? statuses[0] : { $in: statuses };
  }

  const providers = await Provider.find(filter)
    .sort({ createdAt: -1 })
    .populate('user', 'firstName lastName email phone status createdAt')
    .lean();

  return ApiResponse.success(res, {
    data: providers,
    message: `${providers.length} providers found`,
  });
});

// ── Admin: Approve Provider ───────────────────────────────────────────────────

const approveProvider = asyncHandler(async (req, res) => {
  const provider = await Provider.findByIdAndUpdate(
    req.params.id,
    {
      status:     'active',
      approvedBy: req.user.id,
      approvedAt: new Date(),
      rejectionReason: null,
    },
    { new: true }
  ).populate('user', 'firstName email fcmTokens');

  if (!provider) throw ApiError.notFound('Provider not found');

  await User.findByIdAndUpdate(provider.user._id, {
    role:                   'provider',
    provider_status:        'approved',
    provider_welcome_shown: false,
  });

  try {
    await firestoreIncrement('admin_metrics', new Date().toISOString().slice(0, 10), 'activeProviders');
  } catch (fbErr) {
    console.warn('[Firebase] firestoreIncrement skipped:', fbErr.message);
  }

  try {
    await Notif.providerApproved(provider.user._id);
  } catch (notifErr) {
    console.warn('[Notif] providerApproved skipped:', notifErr.message);
  }

  await auditProvider(req, 'provider.approve', provider._id);
  return ApiResponse.success(res, { data: provider, message: 'Provider approved' });
});

// ── Admin: Reject Provider ────────────────────────────────────────────────────

const rejectProvider = asyncHandler(async (req, res) => {
  const { reason } = req.body;
  if (!reason) throw ApiError.badRequest('Rejection reason is required');

  const provider = await Provider.findByIdAndUpdate(
    req.params.id,
    { status: 'rejected', rejectionReason: reason },
    { new: true }
  ).populate('user', 'firstName email fcmTokens');

  if (!provider) throw ApiError.notFound('Provider not found');

  await User.findByIdAndUpdate(provider.user._id, {
    provider_status: 'rejected',
  });

  try {
    await Notif.providerRejected(provider.user._id, { reason });
  } catch (notifErr) {
    console.warn('[Notif] providerRejected skipped:', notifErr.message);
  }

  await auditProvider(req, 'provider.reject', provider._id, { reason });
  return ApiResponse.success(res, { data: provider, message: 'Provider rejected' });
});

// ── Admin: Suspend / reactivate an approved partner ───────────────────────────

const suspendProvider = asyncHandler(async (req, res) => {
  const reason = String(req.body.reason || '').trim().slice(0, 500);
  if (!reason) throw ApiError.badRequest('A reason is required to suspend a partner.');
  const provider = await Provider.findOneAndUpdate(
    { _id: req.params.id, status: { $in: ['active', 'approved'] } },
    { status: 'suspended', suspensionReason: reason, suspendedAt: new Date(), isAvailable: false, isOnline: false },
    { new: true },
  );
  if (!provider) throw ApiError.conflict('Only active partners can be suspended.');
  await User.findByIdAndUpdate(provider.user, { provider_status: 'suspended', current_mode: 'user' });
  await auditProvider(req, 'provider.suspend', provider._id, { reason });
  return ApiResponse.success(res, { data: provider, message: 'Partner suspended' });
});

const reactivateProvider = asyncHandler(async (req, res) => {
  const provider = await Provider.findOneAndUpdate(
    { _id: req.params.id, status: 'suspended' },
    { status: 'active', suspensionReason: null, suspendedAt: null },
    { new: true },
  );
  if (!provider) throw ApiError.conflict('Only suspended partners can be reactivated.');
  await User.findByIdAndUpdate(provider.user, { provider_status: 'approved' });
  await auditProvider(req, 'provider.reactivate', provider._id);
  return ApiResponse.success(res, { data: provider, message: 'Partner reactivated' });
});

// ── Admin: decision history for one partner ───────────────────────────────────

const getProviderHistory = asyncHandler(async (req, res) => {
  const provider = await Provider.findById(req.params.id).select('application');
  if (!provider) throw ApiError.notFound('Provider not found');
  const ids = [String(provider._id), ...(provider.application ? [String(provider.application)] : [])];
  // Decisions only; raw request entries from the admin audit safety net stay in the full audit log.
  const entries = await AuditLog.find({ targetId: { $in: ids }, action: { $not: /^(GET|POST|PUT|PATCH|DELETE) / } })
    .sort({ createdAt: -1 }).limit(100)
    .populate('actor', 'firstName lastName email')
    .lean();
  return ApiResponse.success(res, { data: entries });
});

// ── User: Get Provider Status (called on every app open) ──────────────────────

const getProviderStatus = asyncHandler(async (req, res) => {
  const user     = await User.findById(req.user.id);
  const provider = await Provider.findOne({ user: req.user.id }).select('status rejectionReason suspensionReason');

  return ApiResponse.success(res, {
    data: {
      provider_status:        user?.provider_status || 'none',
      current_mode:           user?.current_mode    || 'user',
      provider_welcome_shown: user?.provider_welcome_shown || false,
      rejection_reason:       provider?.rejectionReason || null,
      partner_status:         provider?.status || null,
      suspension_reason:      provider?.suspensionReason || null,
    },
    message: 'Provider status fetched',
  });
});

// ── User / Provider: Switch between user / provider mode ──────────────────────

const switchMode = asyncHandler(async (req, res) => {
  const { mode } = req.body;

  if (!['user', 'provider'].includes(mode)) {
    throw ApiError.badRequest('mode must be "user" or "provider"');
  }

  const user = await User.findById(req.user.id);

  if (mode === 'provider' && user.provider_status !== 'approved') {
    throw ApiError.forbidden('Your provider application has not been approved yet');
  }

  const updates = { current_mode: mode };

  if (mode === 'provider' && !user.provider_welcome_shown) {
    updates.provider_welcome_shown = true;
  }

  await User.findByIdAndUpdate(req.user.id, updates);

  return ApiResponse.success(res, {
    data: { current_mode: mode },
    message: `Switched to ${mode} mode`,
  });
});

// ── User: Acknowledge Provider Welcome Modal ──────────────────────────────────

const acknowledgeProviderWelcome = asyncHandler(async (req, res) => {
  await User.findByIdAndUpdate(req.user.id, { provider_welcome_shown: true });
  return ApiResponse.success(res, { data: null, message: 'Welcome acknowledged' });
});

// ── Provider: Update services offered ────────────────────────────────────────
// PUT /api/v1/providers/services
const updateServicesOffered = asyncHandler(async (req, res) => {
  const { servicesOffered } = req.body;
  if (!Array.isArray(servicesOffered)) {
    throw new ApiError('servicesOffered must be an array of treatment IDs', 400);
  }

  const provider = await Provider.findOneAndUpdate(
    { user: req.user.id },
    { servicesOffered },
    { new: true }
  ).populate('servicesOffered', 'name price thumbnail');

  if (!provider) throw new ApiError('Provider profile not found', 404);

  return ApiResponse.success(res, {
    data: provider.servicesOffered,
    message: 'Treatments updated successfully',
  });
});

// ── Provider: Get reviews for my bookings ─────────────────────────────────────
// GET /api/v1/providers/reviews
const getProviderReviews = asyncHandler(async (req, res) => {
  const Booking = require('../models/Booking');

  // Find the provider record linked to this user
  const providerRecord = await Provider.findOne({ user: req.user.id }).lean();
  if (!providerRecord) {
    return ApiResponse.success(res, { data: [], message: 'No provider profile found' });
  }

  // Find all completed bookings assigned to this provider that have a review
  const bookings = await Booking.find({
    provider: providerRecord._id,
    status: 'completed',
    'review.rating': { $exists: true, $ne: null },
  })
    .populate('user',    'firstName lastName')
    .populate('service', 'name')
    .sort({ 'review.createdAt': -1 })
    .lean();

  // Shape into the format the provider panel expects
  const reviews = bookings.map((b) => ({
    _id:         b._id,
    rating:      b.review.rating,
    review:      b.review.comment || '',
    user:        b.user  || { firstName: 'Anonymous', lastName: '' },
    serviceName: b.service?.name || 'Treatment',
    createdAt:   b.review.createdAt || b.updatedAt,
  }));

  return ApiResponse.success(res, { data: reviews, message: 'Reviews fetched' });
});

// ── Portfolio: Upload ─────────────────────────────────────────────────────────
const uploadPortfolioImage = asyncHandler(async (req, res) => {
  if (!req.file) throw ApiError.badRequest('No image file provided');

  const axios    = require('axios');
  const FormData = require('form-data');
  const path     = require('path');

  const cloudName    = process.env.CLOUDINARY_CLOUD_NAME;
  const uploadPreset = process.env.CLOUDINARY_UPLOAD_PRESET;
  const apiKey       = process.env.CLOUDINARY_API_KEY;
  const apiSecret    = process.env.CLOUDINARY_API_SECRET;

  if (!cloudName) throw ApiError.serviceUnavailable('Image storage not configured');

  const userId = req.user.id;
  const ext    = path.extname(req.file.originalname) || '.jpg';
  const folder = `portfolio/${userId}`;
  const form   = new FormData();
  form.append('file', req.file.buffer, { filename: `portfolio_${Date.now()}${ext}`, contentType: req.file.mimetype || 'image/jpeg' });
  form.append('resource_type', 'image');
  form.append('folder', folder);

  let imageUrl;
  if (uploadPreset) {
    form.append('upload_preset', uploadPreset);
    const r = await axios.post(`https://api.cloudinary.com/v1_1/${cloudName}/image/upload`, form, {
      headers: form.getHeaders(), maxBodyLength: Infinity, timeout: 60_000,
    });
    imageUrl = r.data.secure_url;
  } else if (apiKey && apiSecret) {
    const crypto    = require('crypto');
    const timestamp = Math.floor(Date.now() / 1000);
    const toSign    = `folder=${folder}&resource_type=image&timestamp=${timestamp}${apiSecret}`;
    const signature = crypto.createHash('sha1').update(toSign).digest('hex');
    form.append('api_key', apiKey);
    form.append('timestamp', String(timestamp));
    form.append('signature', signature);
    const r = await axios.post(`https://api.cloudinary.com/v1_1/${cloudName}/image/upload`, form, {
      headers: form.getHeaders(), maxBodyLength: Infinity, timeout: 60_000,
    });
    imageUrl = r.data.secure_url;
  } else {
    throw ApiError.serviceUnavailable('Cloudinary credentials not configured');
  }

  // Append to provider's portfolio (max 10 items)
  const provider = await Provider.findOne({ user: userId });
  if (!provider) throw ApiError.notFound('Provider profile not found');
  if ((provider.portfolio || []).length >= 10) throw ApiError.badRequest('Portfolio limit reached (max 10 photos)');

  provider.portfolio.push({ url: imageUrl, caption: req.body.caption || '', uploadedAt: new Date() });
  await provider.save();

  return ApiResponse.success(res, {
    data: { imageUrl, portfolio: provider.portfolio },
    message: 'Portfolio photo uploaded successfully',
  });
});

// ── Portfolio: Delete by index ────────────────────────────────────────────────
const deletePortfolioImage = asyncHandler(async (req, res) => {
  const index = parseInt(req.params.index, 10);
  const provider = await Provider.findOne({ user: req.user.id });
  if (!provider) throw ApiError.notFound('Provider profile not found');
  if (isNaN(index) || index < 0 || index >= (provider.portfolio || []).length) {
    throw ApiError.badRequest('Invalid portfolio index');
  }
  provider.portfolio.splice(index, 1);
  await provider.save();
  return ApiResponse.success(res, { data: { portfolio: provider.portfolio }, message: 'Photo removed' });
});

// ── Update provider GPS location ──────────────────────────────────────────────
// Called by provider app every ~30s while online so nearest-provider queries work
const updateProviderLocation = asyncHandler(async (req, res) => {
  const { lat, lng } = req.body;
  if (!lat || !lng) throw ApiError.badRequest('lat and lng are required');
  const provider = await Provider.findOneAndUpdate(
    { user: req.user._id },
    {
      location: { type: 'Point', coordinates: [parseFloat(lng), parseFloat(lat)] },
      locationUpdatedAt: new Date(),
    },
    { new: true }
  );
  if (!provider) throw ApiError.notFound('Provider profile not found');
  return ApiResponse.success(res, { data: { location: provider.location }, message: 'Location updated' });
});

const assignProviderServiceAreas = asyncHandler(async (req, res) => {
  const requestedIds = req.body?.serviceAreaIds;
  if (!Array.isArray(requestedIds) || requestedIds.length > 100 ||
      requestedIds.some((id) => !/^[a-f\d]{24}$/i.test(String(id)))) {
    throw ApiError.badRequest('serviceAreaIds must be an array of valid area IDs.');
  }
  const serviceAreaIds = [...new Set(requestedIds.map((id) => String(id)))];
  const areas = await ServiceArea.find({ _id: { $in: serviceAreaIds }, isActive: true })
    .select('_id').lean();
  if (areas.length !== serviceAreaIds.length) {
    throw ApiError.badRequest('All assigned areas must exist and be active.');
  }

  const provider = await Provider.findById(req.params.id);
  if (!provider) throw ApiError.notFound('Provider not found');
  provider.serviceAreas = serviceAreaIds;
  await provider.save();
  await provider.populate('serviceAreas', 'name isActive');
  return ApiResponse.success(res, {
    data: provider,
    message: 'Provider areas updated',
  });
});

module.exports = {
  applyAsProvider,
  submitKYC,
  submitBankDetails,
  getMyProviderProfile,
  updateMyProviderProfile,
  updateAvailability,
  updateWorkingHours,
  updateProviderLocation,
  getProviderDashboard,
  getProviderEarnings,
  getPendingProviders,
  getAllProviders,
  approveProvider,
  rejectProvider,
  suspendProvider,
  reactivateProvider,
  getProviderHistory,
  getProviderStatus,
  switchMode,
  acknowledgeProviderWelcome,
  getProviderReviews,
  updateServicesOffered,
  assignProviderServiceAreas,
  uploadPortfolioImage,
  deletePortfolioImage,
};
