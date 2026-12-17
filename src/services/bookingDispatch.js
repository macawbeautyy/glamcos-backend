const Booking = require('../models/Booking');
const Provider = require('../models/Provider');
const { Notif } = require('./notifications');
const logger = require('../utils/logger');
const { distanceMetres, isMissingGeoIndexError } = require('../utils/geo');
const { coverFilter } = require('./partnerMoney');

const DISPATCH_RADII_KM = [1, 5, 20];
const FREE_TEST_TAG = 'free-test-booking';

function getServiceIds(booking) {
  const serviceItems = booking.services || [];
  const ids = serviceItems.flatMap((item) => {
    const service = item.service;
    if (!service || (typeof service === 'object' && service.tags?.includes(FREE_TEST_TAG))) return [];
    return [String(service._id || service)];
  });
  if (!serviceItems.length && booking.service &&
      !(typeof booking.service === 'object' && booking.service.tags?.includes(FREE_TEST_TAG))) {
    ids.push(String(booking.service._id || booking.service));
  }
  return [...new Set(ids)];
}

async function dispatchBooking(booking, payload, {
  eligibleProviderIds,
  eligibleServiceIds,
  startStage = 0,
  cashSharePaise = 0,
} = {}) {
  const coordinates = booking.userLocation?.coordinates;
  if (!Array.isArray(coordinates) || coordinates.length !== 2 ||
      !Number.isFinite(Number(coordinates[0])) || !Number.isFinite(Number(coordinates[1]))) {
    return { stage: 0, radiusKm: 0, notified: 0 };
  }

  const serviceIds = eligibleServiceIds === undefined ? getServiceIds(booking) : eligibleServiceIds;
  const alreadyNotified = (booking.notifiedProviders || []).map(String);
  const [longitude, latitude] = coordinates.map(Number);

  if (startStage >= DISPATCH_RADII_KM.length) {
    return { stage: startStage, radiusKm: DISPATCH_RADII_KM[DISPATCH_RADII_KM.length - 1], notified: 0 };
  }

  const stageIndex = startStage;
  const radiusKm = DISPATCH_RADII_KM[stageIndex];
  const providerFilter = {
    status: 'active',
    isOnline: true,
    isAvailable: true,
    location: {
      $near: {
        $geometry: { type: 'Point', coordinates: [longitude, latitude] },
        $maxDistance: radiusKm * 1000,
      },
    },
  };
  if (serviceIds.length) providerFilter.servicesOffered = { $all: serviceIds };
  // Pay-after-service jobs go only to partners whose cover holds Macaw's share.
  Object.assign(providerFilter, coverFilter(cashSharePaise));
  if (eligibleProviderIds) {
    providerFilter._id = { $in: eligibleProviderIds };
  }
  if (alreadyNotified.length) {
    providerFilter._id = {
      ...(providerFilter._id || {}),
      $nin: alreadyNotified,
    };
  }
  let providers;
  try {
    providers = await Provider.find(providerFilter).select('user location').lean();
  } catch (error) {
    if (!isMissingGeoIndexError(error)) throw error;
    logger.warn(`[Booking dispatch] Geo index unavailable; filtering providers by coordinates: ${error.message}`);
    const fallbackFilter = { ...providerFilter };
    delete fallbackFilter.location;
    const candidates = await Provider.find(fallbackFilter).select('user location').lean();
    providers = candidates.filter((provider) => {
      const providerCoordinates = provider.location?.coordinates;
      if (!Array.isArray(providerCoordinates) || providerCoordinates.length !== 2) return false;
      const [providerLongitude, providerLatitude] = providerCoordinates.map(Number);
      if (!Number.isFinite(providerLongitude) || !Number.isFinite(providerLatitude)) return false;
      return distanceMetres(
        latitude,
        longitude,
        providerLatitude,
        providerLongitude
      ) <= radiusKm * 1000;
    });
  }
  const providerIds = providers.map((provider) => provider._id);

  const update = await Booking.updateOne(
    { _id: booking._id, status: 'pending', provider: null },
    {
      $set: {
        dispatchStage: stageIndex + 1,
        dispatchRadiusKm: radiusKm,
        dispatchLastNotifiedAt: new Date(),
      },
      ...(providerIds.length
        ? { $addToSet: { notifiedProviders: { $each: providerIds } } }
        : {}),
    }
  );
  if (!update.matchedCount) return { stage: stageIndex + 1, radiusKm, notified: 0 };

  await Promise.allSettled(providers.map((provider) =>
    Notif.newBookingRequest(provider.user, payload)
  ));
  return { stage: stageIndex + 1, radiusKm, notified: providers.length };
}

module.exports = { DISPATCH_RADII_KM, dispatchBooking };
