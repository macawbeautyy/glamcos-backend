const mongoose = require('mongoose');
const HomePageSection = require('../models/HomePageSection');
const Service = require('../models/Service');
const Category = require('../models/Category');
const AuditLog = require('../models/AuditLog');
const ApiError = require('../utils/ApiError');
const ApiResponse = require('../utils/ApiResponse');
const asyncHandler = require('../utils/asyncHandler');

const HOME_TYPES = new Set(['hero_banner', 'category_grid', 'service_collection', 'promotional_banner', 'brand_footer', 'custom']);

function validateDraft(type, content) {
  if (!HOME_TYPES.has(type)) throw ApiError.badRequest('Unsupported Home section type');
  if (!content || typeof content !== 'object' || Array.isArray(content)) {
    throw ApiError.badRequest('Section content must be an object');
  }
  if (JSON.stringify(content).length > 100000) {
    throw ApiError.badRequest('Section content is too large');
  }
  if (content.genderTargeting && !['both', 'women', 'men'].includes(content.genderTargeting)) {
    throw ApiError.badRequest('genderTargeting must be both, women or men');
  }
  if (content.title !== undefined && (typeof content.title !== 'string' || content.title.length > 120)) {
    throw ApiError.badRequest('title must be a string of no more than 120 characters');
  }
  for (const field of ['subtitle', 'eyebrow', 'cta', 'categoryName', 'image', 'link']) {
    if (content[field] !== undefined &&
        (typeof content[field] !== 'string' || content[field].length > 2048)) {
      throw ApiError.badRequest(`${field} must be a string of no more than 2048 characters`);
    }
  }
  if (content.layout !== undefined && !['horizontal', 'grid'].includes(content.layout)) {
    throw ApiError.badRequest('layout must be horizontal or grid');
  }
  if (content.showTrendingVideo !== undefined && typeof content.showTrendingVideo !== 'boolean') {
    throw ApiError.badRequest('showTrendingVideo must be a boolean');
  }
  if (content.cityTargeting !== undefined &&
      (!Array.isArray(content.cityTargeting) || content.cityTargeting.length > 100 ||
       content.cityTargeting.some((city) => typeof city !== 'string' || city.length > 80))) {
    throw ApiError.badRequest('cityTargeting must be an array of city names');
  }
  if (content.background !== undefined &&
      (typeof content.background !== 'string' || !/^#[0-9a-f]{6}$/i.test(content.background))) {
    throw ApiError.badRequest('background must be a 6-digit hex color');
  }
  if (content.serviceIds && (!Array.isArray(content.serviceIds) || content.serviceIds.length > 100)) {
    throw ApiError.badRequest('serviceIds must contain at most 100 IDs');
  }
  if (content.categoryIds && (!Array.isArray(content.categoryIds) || content.categoryIds.length > 100)) {
    throw ApiError.badRequest('categoryIds must contain at most 100 IDs');
  }
  if (type === 'category_grid' && (content.categoryIds || []).length > 8) {
    throw ApiError.badRequest('A Home category grid can contain at most 8 categories');
  }
}

function validateObjectIds(ids, label) {
  if ((ids || []).some((id) => !mongoose.isValidObjectId(id))) {
    throw ApiError.badRequest(`${label} contains an invalid ID`);
  }
}

function matchesTarget(content, gender, city) {
  const targetGender = content.genderTargeting || 'both';
  if (gender && targetGender !== 'both' && targetGender !== gender) return false;
  const cities = Array.isArray(content.cityTargeting) ? content.cityTargeting : [];
  if (city && cities.length > 0 && !cities.some((item) => String(item).toLowerCase() === city)) return false;
  return true;
}

async function writeAudit(req, action, sectionId) {
  await AuditLog.create({
    action,
    actor: req.user._id,
    actorRole: req.user.role,
    targetType: 'HomePageSection',
    targetId: String(sectionId),
    ip: req.ip,
  });
}

exports.getPublishedHomeSections = asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const gender = ['women', 'men'].includes(req.query.gender) ? req.query.gender : null;
  const city = typeof req.query.city === 'string' ? req.query.city.trim().slice(0, 80).toLowerCase() : '';
  const rows = await HomePageSection.find({
    isActive: true,
    isPublished: true,
    publishedContent: { $ne: null },
    publishedType: { $ne: null },
  }).sort({ sortOrder: 1, updatedAt: -1 }).limit(60).lean();
  const sections = rows.filter((row) => matchesTarget(row.publishedContent, gender, city));

  const serviceIds = [...new Set(sections.flatMap((row) =>
    row.publishedType === 'service_collection' ? (row.publishedContent.serviceIds || []).map(String) : []
  ))];
  const categoryIds = [...new Set(sections.flatMap((row) =>
    row.publishedType === 'category_grid' ? (row.publishedContent.categoryIds || []).map(String) : []
  ))];
  const serviceFilter = {
    _id: { $in: serviceIds },
    serviceArea: { $in: ['on_site', 'flexible'] },
    status: 'active',
    isActive: true,
  };
  if (gender) {
    serviceFilter.$or = [
      { genderEligibility: { $in: [gender, 'both'] } },
      { genderEligibility: { $exists: false } },
    ];
  }
  if (city) {
    serviceFilter.$or = [
      { availableCities: { $exists: false } },
      { availableCities: { $size: 0 } },
      { availableCities: { $regex: new RegExp(`^${city.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') } },
    ];
  }

  const [services, categories] = await Promise.all([
    serviceIds.length
      ? Service.find(serviceFilter).populate('category', 'name slug image genderEligibility').lean()
      : [],
    categoryIds.length
      ? Category.find({
        _id: { $in: categoryIds },
        isActive: true,
        type: { $in: ['service', 'both'] },
        ...(gender ? {
          $or: [
            { genderEligibility: { $in: [gender, 'both'] } },
            { genderEligibility: { $exists: false } },
          ],
        } : {}),
      }).lean()
      : [],
  ]);
  const serviceById = new Map(services
    .filter((service) => !gender || !service.category ||
      ['both', gender].includes(service.category.genderEligibility || 'both'))
    .map((service) => [String(service._id), service]));
  const categoryById = new Map(categories.map((category) => [String(category._id), category]));

  const data = sections.map((row) => {
    const content = row.publishedContent || {};
    if (row.publishedType === 'service_collection') {
      content.services = (content.serviceIds || []).map((id) => serviceById.get(String(id))).filter(Boolean);
    }
    if (row.publishedType === 'category_grid') {
      content.categories = (content.categoryIds || []).map((id) => categoryById.get(String(id))).filter(Boolean);
    }
    return {
      _id: row._id,
      type: row.publishedType,
      sortOrder: row.sortOrder,
      content,
    };
  }).filter((row) => row.type !== 'service_collection' || row.content.services.length > 0)
    .filter((row) => row.type !== 'category_grid' || row.content.categories.length > 0);

  return ApiResponse.success(res, { data, message: 'Home page sections fetched' });
});

exports.getHomeSectionsAdmin = asyncHandler(async (_req, res) => {
  const rows = await HomePageSection.find().sort({ sortOrder: 1, createdAt: -1 }).lean();
  return ApiResponse.success(res, { data: rows, message: 'Home sections fetched' });
});

exports.createHomeSection = asyncHandler(async (req, res) => {
  const { type, content = {}, sortOrder = 0 } = req.body;
  validateDraft(type, content);
  validateObjectIds(content.serviceIds, 'serviceIds');
  validateObjectIds(content.categoryIds, 'categoryIds');
  const order = Number(sortOrder);
  if (!Number.isInteger(order) || order < 0) throw ApiError.badRequest('sortOrder must be a non-negative integer');
  const section = await HomePageSection.create({
    draftType: type,
    draftContent: content,
    sortOrder: order,
    createdBy: req.user._id,
    updatedBy: req.user._id,
  });
  await writeAudit(req, 'home.section.create_draft', section._id);
  return ApiResponse.created(res, { data: section, message: 'Home section draft created' });
});

exports.updateHomeSectionDraft = asyncHandler(async (req, res) => {
  const section = await HomePageSection.findById(req.params.id);
  if (!section) throw ApiError.notFound('Home section not found');
  const type = req.body.type || section.draftType;
  const content = req.body.content === undefined ? section.draftContent : req.body.content;
  validateDraft(type, content);
  validateObjectIds(content.serviceIds, 'serviceIds');
  validateObjectIds(content.categoryIds, 'categoryIds');
  section.draftType = type;
  section.draftContent = content;
  if (req.body.sortOrder !== undefined) {
    const order = Number(req.body.sortOrder);
    if (!Number.isInteger(order) || order < 0) throw ApiError.badRequest('sortOrder must be a non-negative integer');
    section.sortOrder = order;
  }
  section.updatedBy = req.user._id;
  await section.save();
  await writeAudit(req, 'home.section.save_draft', section._id);
  return ApiResponse.success(res, { data: section, message: 'Home section draft saved' });
});

exports.publishHomeSection = asyncHandler(async (req, res) => {
  const section = await HomePageSection.findById(req.params.id);
  if (!section) throw ApiError.notFound('Home section not found');
  const content = section.draftContent || {};
  validateDraft(section.draftType, content);

  if (!String(content.title || '').trim()) throw ApiError.badRequest('A section title is required before publishing');
  if (['hero_banner', 'promotional_banner'].includes(section.draftType) && !content.image) {
    throw ApiError.badRequest('Add an image before publishing this banner');
  }
  if (section.draftType === 'service_collection' && !(content.serviceIds || []).length) {
    throw ApiError.badRequest('Select at least one service before publishing this collection');
  }
  if (section.draftType === 'category_grid' && !(content.categoryIds || []).length) {
    throw ApiError.badRequest('Select at least one category before publishing this grid');
  }

  if (content.serviceIds?.length) {
    const count = await Service.countDocuments({
      _id: { $in: content.serviceIds },
      serviceArea: { $in: ['on_site', 'flexible'] },
      status: 'active',
      isActive: true,
    });
    if (count !== new Set(content.serviceIds.map(String)).size) {
      throw ApiError.badRequest('Publish and activate all selected at-home services before publishing this section');
    }
  }
  if (content.categoryIds?.length) {
    const count = await Category.countDocuments({
      _id: { $in: content.categoryIds },
      isActive: true,
      type: { $in: ['service', 'both'] },
    });
    if (count !== new Set(content.categoryIds.map(String)).size) {
      throw ApiError.badRequest('All selected categories must be active service categories');
    }
  }

  section.publishedType = section.draftType;
  section.publishedContent = section.draftContent;
  section.isPublished = true;
  section.isActive = true;
  section.publishedBy = req.user._id;
  section.publishedAt = new Date();
  await section.save();
  await writeAudit(req, 'home.section.publish', section._id);
  return ApiResponse.success(res, { data: section, message: 'Home section published' });
});

exports.unpublishHomeSection = asyncHandler(async (req, res) => {
  const section = await HomePageSection.findByIdAndUpdate(
    req.params.id,
    { isPublished: false, updatedBy: req.user._id },
    { new: true }
  );
  if (!section) throw ApiError.notFound('Home section not found');
  await writeAudit(req, 'home.section.unpublish', section._id);
  return ApiResponse.success(res, { data: section, message: 'Home section unpublished' });
});

exports.deleteHomeSection = asyncHandler(async (req, res) => {
  const section = await HomePageSection.findByIdAndUpdate(
    req.params.id,
    { isActive: false, isPublished: false, updatedBy: req.user._id },
    { new: true }
  );
  if (!section) throw ApiError.notFound('Home section not found');
  await writeAudit(req, 'home.section.archive', section._id);
  return ApiResponse.success(res, { data: section, message: 'Home section archived' });
});
