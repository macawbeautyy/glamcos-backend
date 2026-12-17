const mongoose = require('mongoose');
const Service = require('../models/Service');
const Category = require('../models/Category');
const Provider = require('../models/Provider');
const ApiError = require('../utils/ApiError');
const ApiResponse = require('../utils/ApiResponse');
const asyncHandler = require('../utils/asyncHandler');
const { parsePagination } = require('../utils/helpers');

const FREE_TEST_TAG = 'free-test-booking';

const requireActiveProviderUsers = async (providerIds) => {
  const uniqueIds = [...new Set(Array.isArray(providerIds) ? providerIds.map(String) : [])];
  if (!uniqueIds.length || uniqueIds.some((providerId) => !mongoose.Types.ObjectId.isValid(providerId))) {
    throw ApiError.badRequest('Select a valid active provider.');
  }

  const providers = await Provider.find({
    user: { $in: uniqueIds },
    status: { $in: ['active', 'approved'] },
  }).select('user').lean();
  if (providers.length !== uniqueIds.length) {
    throw ApiError.badRequest('Every selected account must have an active provider profile.');
  }

  return uniqueIds;
};

async function validateRecommendedAddOns(input, serviceId) {
  if (!Array.isArray(input) || input.length > 20) {
    throw ApiError.badRequest('Recommended add-ons must be a list of at most 20 services.');
  }
  const ids = [...new Set(input.map((value) => String(value?._id || value).trim().toLowerCase()))];
  if (ids.some((id) => !mongoose.isValidObjectId(id) || id === String(serviceId || '').toLowerCase())) {
    throw ApiError.badRequest('Recommended add-ons must be valid services and cannot include this service.');
  }
  if (!ids.length) return [];

  const available = await Service.find({
    _id: { $in: ids },
    status: 'active',
    isActive: true,
    isAvailable: { $ne: false },
    isPublished: { $ne: false },
  }).select('_id').lean();
  if (available.length !== ids.length) {
    throw ApiError.badRequest('Every recommended add-on must be an active, published service.');
  }
  return ids;
}

/**
 * @desc    Get all services for admin (no status filter)
 * @route   GET /api/v1/services/admin/all
 * @access  Private (Admin, Superadmin)
 */
// Macaw's share per service: visible to finance and settings roles, changed by settings roles.
const { hasPermission } = require('../config/adminPermissions');
const canSeeShare = (user) => hasPermission(user, 'finance.view') || hasPermission(user, 'settings.manage');
function cleanShare(value, user) {
  if (value === undefined) return undefined;
  if (!hasPermission(user, 'settings.manage')) throw ApiError.forbidden('Only people who manage settings can change the Macaw share.');
  if (value === null || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 100) throw ApiError.badRequest('Macaw share must be between 0 and 100%.');
  return Math.round(n * 100) / 100;
}

// Optional display fields the Admin Panel edits; checked and trimmed here.
function optionalFields(body) {
  const out = {};
  const text = (v, max) => String(v ?? '').trim().slice(0, max);
  if (body.shortDescription !== undefined) out.shortDescription = text(body.shortDescription, 200);
  if (body.serviceType !== undefined) out.serviceType = text(body.serviceType, 60);
  if (body.pressureLabel !== undefined) out.pressureLabel = text(body.pressureLabel, 60);
  if (body.genderEligibility !== undefined) {
    if (!['both', 'women', 'men'].includes(body.genderEligibility)) throw ApiError.badRequest('Choose who the service is for.');
    out.genderEligibility = body.genderEligibility;
  }
  if (body.availableCities !== undefined) {
    if (!Array.isArray(body.availableCities)) throw ApiError.badRequest('Cities must be a list.');
    out.availableCities = [...new Set(body.availableCities.map((c) => text(c, 80)).filter(Boolean))].slice(0, 100);
  }
  if (body.isAvailable !== undefined) out.isAvailable = Boolean(body.isAvailable);
  if (body.comparePrice !== undefined) {
    if (body.comparePrice === null || body.comparePrice === '') out.comparePrice = null;
    else {
      const n = Number(body.comparePrice);
      if (!Number.isFinite(n) || n < 0) throw ApiError.badRequest('MRP must be a positive number.');
      out.comparePrice = n;
    }
  }
  if (Array.isArray(body.images)) out.images = body.images.map((u) => text(u, 500)).filter(Boolean).slice(0, 10);
  return out;
}

const getAllServicesAdmin = asyncHandler(async (req, res) => {
  const services = await Service.find()
    .select(canSeeShare(req.user) ? '+commissionPercent' : '')
    .sort('-createdAt')
    .populate('category', 'name slug icon')
    .populate('provider', 'firstName lastName email')
    .populate('recommendedAddOns', 'name price duration thumbnail images status isAvailable isPublished')

  return ApiResponse.success(res, {
    data: services,
    message: 'All services fetched',
  });
});

/**
 * @desc    Get all services pending approval
 * @route   GET /api/v1/services/admin/pending
 * @access  Private (Admin, Superadmin)
 */
const getPendingServices = asyncHandler(async (req, res) => {
  const { page, limit, skip } = parsePagination(req.query);

  const filter = { status: 'pending_approval' };

  const [services, total] = await Promise.all([
    Service.find(filter)
      .sort({ createdAt: -1 }) // Newest first
      .skip(skip)
      .limit(limit)
      .populate('category', 'name slug')
      .populate('provider', 'firstName lastName email providerProfile.businessName'),
    Service.countDocuments(filter),
  ]);

  return ApiResponse.paginated(res, {
    data: services,
    page,
    limit,
    total,
    message: 'Pending services fetched successfully',
  });
});

/**
 * @desc    Admin creates a service directly (auto-approved, active immediately)
 * @route   POST /api/v1/services/admin/create
 * @access  Private (Admin, Superadmin)
 */
const createServiceAsAdmin = asyncHandler(async (req, res) => {
  const {
    name, description, category, price, duration,
    thumbnail, image, tags, serviceArea, recommendedAddOns, commissionPercent,
  } = req.body;
  const share = cleanShare(commissionPercent, req.user);
  const extra = optionalFields(req.body);
  if (extra.comparePrice != null && extra.comparePrice < Number(price)) throw ApiError.badRequest('MRP must be equal to or higher than the price.');

  // Validate category
  const cat = await Category.findById(category);
  if (!cat) throw ApiError.badRequest('Category does not exist');

  const service = await Service.create({
    name,
    description:  description || `${name} service provided by GlamCos.`,
    category,
    provider:     req.user.id,
    price:        Number(price),
    duration:     Number(duration) || 60,
    thumbnail:    thumbnail || image || '',
    images:       image ? [image] : [],
    tags:         tags || [],
    testProviderUsers: Array.isArray(tags) && tags.includes(FREE_TEST_TAG) ? [] : undefined,
    serviceArea:  serviceArea || 'flexible',
    recommendedAddOns: recommendedAddOns === undefined
      ? []
      : await validateRecommendedAddOns(recommendedAddOns),
    ...(share !== undefined ? { commissionPercent: share } : {}),
    ...extra,
    images:       extra.images?.length ? extra.images : (image ? [image] : []),
    // New services stay hidden from customers until an admin publishes them.
    isPublished:  false,
    status:       'active',    // auto-approved
    isActive:     true,
    isFeatured:   false,
  });

  await service.populate([
    { path: 'category', select: 'name slug' },
    { path: 'recommendedAddOns', select: 'name price duration thumbnail images' },
  ]);

  return ApiResponse.created(res, {
    data: service,
    message: 'Service created and published',
  });
});

/**
 * @desc    Admin updates a service directly
 * @route   PUT /api/v1/services/admin/:id
 * @access  Private (Admin, Superadmin)
 */
const updateServiceAsAdmin = asyncHandler(async (req, res) => {
  const {
    name, description, category, price, duration,
    thumbnail, image, tags, serviceArea, isActive, isFeatured,
    provider: requestedProvider, recommendedAddOns, commissionPercent,
  } = req.body;

  const updateData = {};
  const share = cleanShare(commissionPercent, req.user);
  if (share !== undefined) updateData.commissionPercent = share;
  Object.assign(updateData, optionalFields(req.body));
  if (updateData.comparePrice != null) {
    const priceNow = price !== undefined ? Number(price) : (await Service.findById(req.params.id).select('price').lean())?.price;
    if (priceNow != null && updateData.comparePrice < priceNow) throw ApiError.badRequest('MRP must be equal to or higher than the price.');
  }
  if (name        !== undefined) updateData.name        = name;
  if (description !== undefined) updateData.description = description;
  if (category    !== undefined) {
    const cat = await Category.findById(category);
    if (!cat) throw ApiError.badRequest('Category does not exist');
    updateData.category = category;
  }
  if (price       !== undefined) updateData.price       = Number(price);
  if (duration    !== undefined) updateData.duration    = Number(duration);
  if (thumbnail   !== undefined) updateData.thumbnail   = thumbnail;
  if (image       !== undefined) { updateData.thumbnail = image; updateData.images = [image]; }
  if (tags        !== undefined) updateData.tags        = tags;
  if (Array.isArray(tags) && tags.includes(FREE_TEST_TAG)) {
    updateData.provider = req.user.id;
    updateData.testProviderUsers = [];
  } else {
    if (tags !== undefined) updateData.testProviderUsers = [];
    if (requestedProvider !== undefined) {
      updateData.provider = (await requireActiveProviderUsers([requestedProvider]))[0];
    }
  }
  if (serviceArea !== undefined) updateData.serviceArea = serviceArea;
  if (isActive    !== undefined) updateData.isActive    = isActive;
  if (isFeatured  !== undefined) updateData.isFeatured  = isFeatured;
  if (recommendedAddOns !== undefined) {
    updateData.recommendedAddOns = await validateRecommendedAddOns(recommendedAddOns, req.params.id);
  }

  const service = await Service.findByIdAndUpdate(
    req.params.id,
    updateData,
    { new: true, runValidators: true }
  ).select(canSeeShare(req.user) ? '+commissionPercent' : '')
   .populate('category', 'name slug')
   .populate('recommendedAddOns', 'name price duration thumbnail images');

  if (!service) throw ApiError.notFound('Service not found');

  return ApiResponse.success(res, {
    data: service,
    message: 'Service updated successfully',
  });
});

/** Show or hide a service for customers. @route POST /services/admin/:id/publish|unpublish */
const setPublished = (isPublished) => asyncHandler(async (req, res) => {
  const service = await Service.findByIdAndUpdate(req.params.id, { isPublished }, { new: true })
    .select(canSeeShare(req.user) ? '+commissionPercent' : '')
    .populate('category', 'name slug');
  if (!service) throw ApiError.notFound('Service not found');
  return ApiResponse.success(res, { data: service, message: isPublished ? 'Service published' : 'Service hidden from customers' });
});
const publishServiceAsAdmin = setPublished(true);
const unpublishServiceAsAdmin = setPublished(false);

/** Copy a service as a hidden draft. @route POST /services/admin/:id/duplicate */
const duplicateServiceAsAdmin = asyncHandler(async (req, res) => {
  const original = await Service.findById(req.params.id).select('+commissionPercent').lean();
  if (!original) throw ApiError.notFound('Service not found');
  const {
    _id, id, slug, createdAt, updatedAt, rating, totalReviews, totalBookings, approvedAt, approvedBy, __v, ...copy
  } = original;
  const service = await Service.create({ ...copy, name: `${original.name} (copy)`.slice(0, 100), isPublished: false });
  await service.populate('category', 'name slug');
  return ApiResponse.created(res, { data: service, message: 'Service duplicated as a hidden draft' });
});

/**
 * @desc    Approve a service
 * @route   PUT /api/v1/services/:id/approve
 * @access  Private (Admin, Superadmin)
 */
const approveService = asyncHandler(async (req, res) => {
  const service = await Service.findById(req.params.id);

  if (!service) throw ApiError.notFound('Service not found');

  if (service.status !== 'pending_approval') {
    throw ApiError.badRequest(`Cannot approve a service with status '${service.status}'`);
  }

  service.status          = 'active';
  service.approvedBy      = req.user.id;
  service.approvedAt      = new Date();
  service.rejectionReason = null;
  await service.save();

  return ApiResponse.success(res, {
    data: service,
    message: 'Service approved successfully',
  });
});

/**
 * @desc    Reject a service
 * @route   PUT /api/v1/services/:id/reject
 * @access  Private (Admin, Superadmin)
 */
const rejectService = asyncHandler(async (req, res) => {
  const { reason } = req.body;

  if (!reason) throw ApiError.badRequest('Rejection reason is required');

  const service = await Service.findById(req.params.id);

  if (!service) throw ApiError.notFound('Service not found');

  if (service.status !== 'pending_approval') {
    throw ApiError.badRequest(`Cannot reject a service with status '${service.status}'`);
  }

  service.status          = 'rejected';
  service.rejectionReason = reason;
  await service.save();

  return ApiResponse.success(res, {
    data: service,
    message: 'Service rejected',
  });
});

module.exports = {
  publishServiceAsAdmin,
  unpublishServiceAsAdmin,
  duplicateServiceAsAdmin,
  getAllServicesAdmin,
  getPendingServices,
  createServiceAsAdmin,
  updateServiceAsAdmin,
  approveService,
  rejectService,
};
