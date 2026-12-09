const asyncHandler = require('../utils/asyncHandler');
const ApiError = require('../utils/ApiError');
const ApiResponse = require('../utils/ApiResponse');
const ServiceArea = require('../models/ServiceArea');
const Provider = require('../models/Provider');
const {
  disableCoverageIfNoActiveAreas,
  findCoveringAreas,
  isCoverageEnabled,
  isValidPolygon,
  parseCoordinates,
  setCoverageEnabled,
} = require('../services/serviceAreas');

const parsePoint = (lat, lng) => {
  try {
    return parseCoordinates(lat, lng);
  } catch (_) {
    throw ApiError.badRequest('Pin your exact location on the map to check service availability.');
  }
};

const validateZone = (name, boundary) => {
  const trimmedName = String(name || '').trim();
  if (!trimmedName || trimmedName.length > 80) {
    throw ApiError.badRequest('Zone name is required and must be 80 characters or fewer.');
  }
  if (!isValidPolygon(boundary)) {
    throw ApiError.badRequest('Draw a valid closed boundary with at least three points.');
  }
  return trimmedName;
};

exports.listActive = asyncHandler(async (_req, res) => {
  const areas = await ServiceArea.find({ isActive: true }).select('_id name').sort({ name: 1 }).lean();
  return ApiResponse.success(res, { data: areas, message: 'Active service areas' });
});

exports.checkCoverage = asyncHandler(async (req, res) => {
  const coverageEnabled = await isCoverageEnabled();
  if (!coverageEnabled) {
    return ApiResponse.success(res, {
      data: { available: true, coverageEnabled: false, zones: [] },
      message: 'Launch coverage is not active',
    });
  }
  const { latitude, longitude } = parsePoint(req.body?.lat, req.body?.lng);
  const areas = await findCoveringAreas(latitude, longitude);
  return ApiResponse.success(res, {
    data: {
      available: areas.length > 0,
      coverageEnabled: true,
      zones: areas.map(({ _id, name }) => ({ _id, name })),
    },
    message: areas.length ? 'Service is available at this location' : 'This location is outside our current service area',
  });
});

exports.adminList = asyncHandler(async (_req, res) => {
  const areas = await ServiceArea.find().sort({ createdAt: -1 }).lean();
  return ApiResponse.success(res, { data: areas, message: 'Service areas fetched' });
});

exports.getConfig = asyncHandler(async (_req, res) => {
  return ApiResponse.success(res, {
    data: { isEnabled: await isCoverageEnabled() },
    message: 'Launch coverage settings',
  });
});

exports.updateConfig = asyncHandler(async (req, res) => {
  if (typeof req.body?.isEnabled !== 'boolean') {
    throw ApiError.badRequest('isEnabled must be true or false.');
  }
  try {
    const config = await setCoverageEnabled(req.body.isEnabled);
    return ApiResponse.success(res, {
      data: { isEnabled: config.isEnabled },
      message: config.isEnabled ? 'Launch coverage enabled' : 'Launch coverage disabled',
    });
  } catch (error) {
    if (error.message.startsWith('Activate at least one')) {
      throw ApiError.badRequest(error.message);
    }
    throw error;
  }
});

exports.create = asyncHandler(async (req, res) => {
  const name = validateZone(req.body?.name, req.body?.boundary);
  const area = await ServiceArea.create({ name, boundary: req.body.boundary, isActive: false });
  return ApiResponse.created(res, { data: area, message: 'Draft service area created' });
});

exports.update = asyncHandler(async (req, res) => {
  const area = await ServiceArea.findById(req.params.id);
  if (!area) throw ApiError.notFound('Service area not found');

  const name = validateZone(req.body?.name, req.body?.boundary);
  area.name = name;
  area.boundary = req.body.boundary;
  await area.save();

  return ApiResponse.success(res, {
    data: area,
    message: 'Service area updated',
  });
});

exports.setActive = asyncHandler(async (req, res) => {
  if (typeof req.body?.isActive !== 'boolean') {
    throw ApiError.badRequest('isActive must be true or false.');
  }
  const area = await ServiceArea.findById(req.params.id);
  if (!area) throw ApiError.notFound('Service area not found');
  if (req.body.isActive && !isValidPolygon(area.boundary)) {
    throw ApiError.badRequest('Draw and save a valid boundary before activating this zone.');
  }
  const previousIsActive = area.isActive;
  const previousCoverageEnabled = await isCoverageEnabled();
  try {
    area.isActive = req.body.isActive;
    await area.save();
    if (area.isActive) await setCoverageEnabled(true);
    else await disableCoverageIfNoActiveAreas();
  } catch (error) {
    const rollbackErrors = [];
    try {
      area.isActive = previousIsActive;
      await area.save();
    } catch (rollbackError) {
      rollbackErrors.push(rollbackError);
    }
    try {
      const activeArea = await ServiceArea.exists({ isActive: true });
      if (previousCoverageEnabled && activeArea) await setCoverageEnabled(true);
      else await setCoverageEnabled(false);
    } catch (rollbackError) {
      rollbackErrors.push(rollbackError);
    }
    if (rollbackErrors.length) {
      throw new Error(
        `Service-area update failed (${error.message}); rollback also failed (${rollbackErrors.map((failure) => failure.message).join('; ')}).`
      );
    }
    throw error;
  }
  return ApiResponse.success(res, { data: area, message: area.isActive ? 'Service area activated' : 'Service area deactivated' });
});

exports.remove = asyncHandler(async (req, res) => {
  const area = await ServiceArea.findById(req.params.id);
  if (!area) throw ApiError.notFound('Service area not found');
  const previousCoverageEnabled = await isCoverageEnabled();
  const otherActiveArea = area.isActive && await ServiceArea.exists({
    _id: { $ne: area._id },
    isActive: true,
  });
  const removingLastActiveArea = Boolean(area.isActive && !otherActiveArea);
  if (removingLastActiveArea && previousCoverageEnabled) await setCoverageEnabled(false);
  try {
    const deletedArea = await ServiceArea.findByIdAndDelete(req.params.id);
    if (!deletedArea) throw ApiError.notFound('Service area not found');
  } catch (error) {
    if (removingLastActiveArea && previousCoverageEnabled) {
      try {
        await setCoverageEnabled(true);
      } catch (rollbackError) {
        throw new Error(
          `Service-area deletion failed (${error.message}); coverage rollback also failed (${rollbackError.message}).`
        );
      }
    }
    throw error;
  }
  if (!removingLastActiveArea) await disableCoverageIfNoActiveAreas();
  await Provider.updateMany({ serviceAreas: area._id }, { $pull: { serviceAreas: area._id } });
  return ApiResponse.success(res, { data: null, message: 'Service area deleted' });
});

exports.parsePoint = parsePoint;
