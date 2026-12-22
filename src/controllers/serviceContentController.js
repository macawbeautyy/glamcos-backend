const Service = require('../models/Service');
const ServiceContent = require('../models/ServiceContent');
const AuditLog = require('../models/AuditLog');
const ApiError = require('../utils/ApiError');
const ApiResponse = require('../utils/ApiResponse');
const asyncHandler = require('../utils/asyncHandler');

const SECTION_TYPES = new Set([
  'overview', 'image_grid', 'setup_at_home', 'ambience', 'products',
  'procedure', 'care', 'things_to_know', 'faq', 'gallery', 'video',
  'text', 'banner', 'custom',
]);

function normalizeSections(sections) {
  if (!Array.isArray(sections) || sections.length > 60) {
    throw ApiError.badRequest('sections must be an array with no more than 60 entries');
  }

  const keys = new Set();
  return sections.map((section, index) => {
    if (!section || typeof section !== 'object' || Array.isArray(section)) {
      throw ApiError.badRequest(`Section ${index + 1} must be an object`);
    }

    const key = String(section.key || '').trim();
    const type = String(section.type || '');
    const title = String(section.title || '').trim();
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(key) || keys.has(key)) {
      throw ApiError.badRequest(`Section ${index + 1} has an invalid or duplicate key`);
    }
    if (!SECTION_TYPES.has(type)) {
      throw ApiError.badRequest(`Section ${index + 1} has an unsupported type`);
    }
    if (!title || title.length > 120) {
      throw ApiError.badRequest(`Section ${index + 1} needs a title of 1-120 characters`);
    }

    const content = section.content ?? {};
    if (typeof content !== 'object' || content === null || Array.isArray(content)) {
      throw ApiError.badRequest(`Section ${index + 1} content must be a JSON object`);
    }
    if (JSON.stringify(content).length > 100000) {
      throw ApiError.badRequest(`Section ${index + 1} content is too large`);
    }

    keys.add(key);
    return {
      key,
      type,
      title,
      content,
      enabled: section.enabled !== false,
      order: Number.isInteger(Number(section.order)) && Number(section.order) >= 0
        ? Number(section.order)
        : index,
    };
  }).sort((a, b) => a.order - b.order);
}

async function writeAudit(req, action, serviceId) {
  await AuditLog.create({
    action,
    actor: req.user._id,
    actorRole: req.user.role,
    targetType: 'ServiceContent',
    targetId: String(serviceId),
    ip: req.ip,
  });
}

exports.getServiceContentAdmin = asyncHandler(async (req, res) => {
  const service = await Service.findById(req.params.id).select('_id quickDetailEnabled');
  if (!service) throw ApiError.notFound('Treatment not found');

  const content = await ServiceContent.findOne({ service: service._id }).lean();
  return ApiResponse.success(res, {
    data: content || {
      service: service._id,
      draftSections: [],
      publishedSections: [],
      draftQuickDetailEnabled: service.quickDetailEnabled,
      publishedQuickDetailEnabled: service.quickDetailEnabled,
    },
    message: 'Treatment detail content fetched',
  });
});

exports.saveServiceContentDraft = asyncHandler(async (req, res) => {
  const service = await Service.findById(req.params.id).select('_id');
  if (!service) throw ApiError.notFound('Treatment not found');
  const draftSections = normalizeSections(req.body.sections);
  const draftQuickDetailEnabled = req.body.quickDetailEnabled !== false;

  const content = await ServiceContent.findOneAndUpdate(
    { service: service._id },
    {
      $set: {
        draftSections,
        draftQuickDetailEnabled,
        updatedBy: req.user._id,
      },
      $setOnInsert: {
        service: service._id,
        publishedSections: [],
        publishedQuickDetailEnabled: true,
      },
    },
    { new: true, upsert: true, runValidators: true, setDefaultsOnInsert: true }
  );
  await writeAudit(req, 'service.content.save_draft', service._id);

  return ApiResponse.success(res, {
    data: content,
    message: 'Treatment detail draft saved',
  });
});

exports.publishServiceContent = asyncHandler(async (req, res) => {
  const content = await ServiceContent.findOne({ service: req.params.id });
  if (!content) throw ApiError.badRequest('Save a treatment detail draft before publishing');

  content.publishedSections = content.draftSections;
  content.publishedQuickDetailEnabled = content.draftQuickDetailEnabled;
  content.publishedBy = req.user._id;
  content.publishedAt = new Date();
  await content.save();

  await Service.findByIdAndUpdate(content.service, {
    quickDetailEnabled: content.publishedQuickDetailEnabled,
  });
  await writeAudit(req, 'service.content.publish', content.service);

  return ApiResponse.success(res, {
    data: content,
    message: 'Treatment detail content published',
  });
});
