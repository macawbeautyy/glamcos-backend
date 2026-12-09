const ServiceArea = require('../models/ServiceArea');
const ServiceAreaConfig = require('../models/ServiceAreaConfig');
const { isValidPolygon, pointInPolygon } = require('../utils/polygon');

async function findCoveringAreas(lat, lng) {
  const activeAreas = await ServiceArea.find({ isActive: true }).select('_id name boundary').lean();
  const point = [Number(lng), Number(lat)];
  return activeAreas.filter((area) => pointInPolygon(point, area.boundary));
}

async function isCoverageEnabled() {
  const config = await ServiceAreaConfig.findOne({ key: 'launch' }).select('isEnabled').lean();
  return Boolean(config?.isEnabled);
}

async function setCoverageEnabled(isEnabled) {
  if (isEnabled) {
    const activeAreas = await ServiceArea.find({ isActive: true }).select('boundary').lean();
    if (!activeAreas.some((area) => isValidPolygon(area.boundary))) {
      throw new Error('Activate at least one service area before enabling launch coverage.');
    }
  }
  return ServiceAreaConfig.findOneAndUpdate(
    { key: 'launch' },
    { $set: { isEnabled } },
    { new: true, upsert: true, setDefaultsOnInsert: true }
  );
}

async function disableCoverageIfNoActiveAreas() {
  const activeArea = await ServiceArea.exists({ isActive: true });
  if (activeArea) return false;
  await ServiceAreaConfig.findOneAndUpdate(
    { key: 'launch' },
    { $set: { isEnabled: false } },
    { new: true, upsert: true, setDefaultsOnInsert: true }
  );
  return true;
}

function parseCoordinates(lat, lng) {
  if (!['number', 'string'].includes(typeof lat) ||
      !['number', 'string'].includes(typeof lng) ||
      (typeof lat === 'string' && !lat.trim()) ||
      (typeof lng === 'string' && !lng.trim())) {
    throw new TypeError('Latitude and longitude are required.');
  }
  const latitude = Number(lat);
  const longitude = Number(lng);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude) ||
      latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
    throw new TypeError('Latitude or longitude is out of range.');
  }
  return { latitude, longitude };
}

module.exports = {
  disableCoverageIfNoActiveAreas,
  findCoveringAreas,
  isCoverageEnabled,
  isValidPolygon,
  parseCoordinates,
  pointInPolygon,
  setCoverageEnabled,
};
