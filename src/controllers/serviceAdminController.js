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
    throw ApiError.badRequest('Select at least one active provider for the free test service');
  }

  const providers = await Provider.find({
    user: { $in: uniqueIds },
    status: { $in: ['active', 'approved'] },
  }).select('user').lean();
  if (providers.length !== uniqueIds.length) {
    throw ApiError.badRequest('Every selected account must have an active provider profile');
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
const getAllServicesAdmin = asyncHandler(async (req, res) => {
  const services = await Service.find()
    .select('+testProviderUsers')
    .sort('-createdAt')
    .populate('category', 'name slug icon')
    .populate('provider', 'firstName lastName email')
    .populate('testProviderUsers', 'firstName lastName email')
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
    thumbnail, image, tags, serviceArea, provider: requestedProvider, providerIds, recommendedAddOns,
  } = req.body;

  // Validate category
  const cat = await Category.findById(category);
  if (!cat) throw ApiError.badRequest('Category does not exist');

  const isFreeTestService = Array.isArray(tags) && tags.includes(FREE_TEST_TAG);
  const testProviderUsers = isFreeTestService
    ? await requireActiveProviderUsers(
      Array.isArray(providerIds) ? providerIds : requestedProvider ? [requestedProvider] : []
    )
    : [];
  const provider = isFreeTestService ? testProviderUsers[0] : req.user.id;

  const service = await Service.create({
    name,
    description:  description || `${name} service provided by GlamCos.`,
    category,
    provider,
    price:        Number(price),
    duration:     Number(duration) || 60,
    thumbnail:    thumbnail || image || '',
    images:       image ? [image] : [],
    tags:         tags || [],
    testProviderUsers,
    serviceArea:  serviceArea || 'flexible',
    recommendedAddOns: recommendedAddOns === undefined
      ? []
      : await validateRecommendedAddOns(recommendedAddOns),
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
    provider: requestedProvider, providerIds, recommendedAddOns,
  } = req.body;

  const updateData = {};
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
    const selectedIds = await requireActiveProviderUsers(
      Array.isArray(providerIds) ? providerIds : requestedProvider ? [requestedProvider] : []
    );
    updateData.provider = selectedIds[0];
    updateData.testProviderUsers = selectedIds;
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
  ).populate('category', 'name slug')
   .populate('recommendedAddOns', 'name price duration thumbnail images');

  if (!service) throw ApiError.notFound('Service not found');

  return ApiResponse.success(res, {
    data: service,
    message: 'Service updated successfully',
  });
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
  getAllServicesAdmin,
  getPendingServices,
  createServiceAsAdmin,
  updateServiceAsAdmin,
  approveService,
  rejectService,
};
