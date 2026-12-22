const crypto = require('crypto');
const mongoose = require('mongoose');
const asyncHandler = require('../utils/asyncHandler');
const ApiError     = require('../utils/ApiError');
const ApiResponse  = require('../utils/ApiResponse');
const Booking      = require('../models/Booking');
const Provider     = require('../models/Provider');
const Service      = require('../models/Service');
const { reserveProviderTime, releaseProviderTime } = require('../services/bookingReservations');
const { dispatchBooking } = require('../services/bookingDispatch');
const { Notif, CH } = require('../services/notifications');
const bookingCancel = require('../services/bookingCancel');
const { sendToPartners } = require('../services/bookingPayments');
const User         = require('../models/User');
const loyalty      = require('../services/loyalty');
const logger       = require('../utils/logger');
const { distanceMetres, isMissingGeoIndexError } = require('../utils/geo');
const FREE_TEST_TAG = 'free-test-booking';
const {
  findCoveringAreas,
  isCoverageEnabled,
  parseCoordinates,
} = require('../services/serviceAreas');
const {
  getBookingDuration,
  getProviderSlots,
  getTodayAndTime,
  parseDate,
  parseTime,
} = require('../services/bookingAvailability');

const ok      = (res, data, message = 'Success')  => ApiResponse.success(res, { data, message });
const created = (res, data, message = 'Created')  => ApiResponse.created(res, { data, message });

const ACTIVE_BOOKING_STATUSES = ['pending', 'accepted', 'confirmed', 'in-progress', 'reached'];

function requestedServiceItems(input) {
  if (typeof input === 'string' && input.trim().startsWith('[')) {
    try {
      input = JSON.parse(input);
    } catch (_) {
      throw ApiError.badRequest('serviceItems must be valid JSON.');
    }
  }
  const rawItems = Array.isArray(input)
    ? input
    : typeof input === 'string'
      ? input.split(',').map((serviceId) => ({ serviceId, quantity: 1 }))
      : [];
  if (!rawItems.length || rawItems.length > 20) {
    throw ApiError.badRequest('Select between 1 and 20 treatments.');
  }

  const quantities = new Map();
  for (const raw of rawItems) {
    const serviceId = String(
      typeof raw === 'string' ? raw : raw?.serviceId || raw?.service || raw?._id || ''
    ).trim().toLowerCase();
    const quantity = Number(typeof raw === 'string' ? 1 : raw?.quantity ?? 1);
    if (!/^[a-f\d]{24}$/i.test(serviceId)) {
      throw ApiError.badRequest('Every selected treatment must have a valid treatment ID.');
    }
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 10) {
      throw ApiError.badRequest('Each treatment quantity must be between 1 and 10.');
    }
    const next = (quantities.get(serviceId) || 0) + quantity;
    if (next > 10) throw ApiError.badRequest('A treatment can have at most 10 sessions per booking.');
    quantities.set(serviceId, next);
  }
  return [...quantities].map(([serviceId, quantity]) => ({ serviceId, quantity }));
}

async function getSelectedServices(items) {
  const services = await Service.find({
    _id: { $in: items.map((item) => item.serviceId) },
    status: 'active',
    isActive: { $ne: false },
    isAvailable: { $ne: false },
    isPublished: { $ne: false },
  }).lean();
  const byId = new Map(services.map((service) => [String(service._id), service]));
  if (byId.size !== items.length) {
    throw ApiError.badRequest('One or more selected treatments are no longer available.');
  }

  const result = items.map((item) => {
    const service = byId.get(item.serviceId);
    const price = Number(service.price);
    const duration = Number(service.duration);
    if (!Number.isFinite(price) || price < 0 || !Number.isInteger(duration) || duration < 5) {
      throw ApiError.badRequest(`Pricing or duration is not configured for ${service.name || 'a selected treatment'}.`);
    }
    return { ...item, service, unitPrice: price, duration };
  });
  const totalDuration = result.reduce((sum, item) => sum + item.duration * item.quantity, 0);
  const totalAmount = result.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0);
  if (!Number.isSafeInteger(totalDuration) || totalDuration > 24 * 60 ||
      !Number.isFinite(totalAmount) || totalAmount < 0) {
    throw ApiError.badRequest('The selected treatments exceed supported booking limits.');
  }
  if (totalAmount === 0 && !result.every((item) => item.service.tags?.includes('free-test-booking'))) {
    throw ApiError.badRequest('Zero-total bookings are only available for the active free test treatment.');
  }
  return { items: result, totalDuration, totalAmount };
}

function validateCity(services, cityValue) {
  const city = String(cityValue || '').trim().slice(0, 80);
  for (const { service } of services) {
    const cities = (service.availableCities || []).map((value) => String(value).toLowerCase());
    if (cities.length && (!city || !cities.includes(city.toLowerCase()))) {
      throw ApiError.badRequest(city
        ? `${service.name} is not available in the selected city.`
        : 'Select a city to check availability.');
    }
  }
  return city;
}

function bookingServiceName(booking) {
  if (Array.isArray(booking?.services) && booking.services.length) {
    const names = booking.services
      .map((item) => item.service?.name)
      .filter(Boolean);
    if (names.length) return names.join(', ');
  }
  return booking?.service?.name || 'your treatment';
}

async function getPersistedBookingDuration(booking) {
  const duration = getBookingDuration(booking, new Map());
  if (duration !== null) return duration;
  const serviceId = booking.service?._id || booking.service;
  if (!serviceId) return null;
  const service = await Service.findById(serviceId).select('duration').lean();
  const serviceDuration = Number(service?.duration);
  return Number.isInteger(serviceDuration) && serviceDuration >= 5 ? serviceDuration : null;
}

function assertBookableInterval(date, time, duration) {
  const startMinute = parseTime(time);
  if (!parseDate(date) || startMinute === null || !Number.isInteger(duration) || duration < 5) {
    throw ApiError.conflict('The booking time or treatment duration is not configured well enough to verify availability.');
  }
  return { startMinute, endMinute: startMinute + duration };
}

function assertFutureBooking(date, time) {
  const startMinute = parseTime(time);
  const today = getTodayAndTime();
  if (date < today.date || (date === today.date && startMinute <= today.minutes)) {
    throw ApiError.conflict('This appointment time has passed. Refresh availability and choose a future slot.');
  }
}

async function releaseProviderTimeSafely(providerId, date, bookingId) {
  try {
    await releaseProviderTime(providerId, date, bookingId);
  } catch (error) {
    logger.warn('[Booking] Could not release provider time reservation:', error.message);
  }
}

function getRequestFingerprint({ userId, items, date, time, serviceMode, bookingType, body }) {
  const canonical = {
    userId: String(userId),
    services: items
      .map(({ service, quantity }) => ({ serviceId: String(service._id), quantity }))
      .sort((a, b) => a.serviceId.localeCompare(b.serviceId)),
    date,
    startMinute: time,
    serviceMode,
    bookingType,
    providerId: body.providerId ? String(body.providerId).toLowerCase() : null,
    city: String(body.city || '').trim().toLowerCase(),
    latitude: body.latitude ?? body.userLat ?? null,
    longitude: body.longitude ?? body.userLng ?? null,
    address: String(body.homeAddress || body.address || '').trim(),
    paymentMode: body.paymentMode || 'pay_at_salon',
    stylist: body.stylist ? String(body.stylist) : null,
    notes: String(body.notes || '').trim(),
  };
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

async function getAvailabilityContext(input) {
  const bookingType = input.bookingType || 'scheduled';
  const date = bookingType === 'instant' ? getTodayAndTime().date : input.date;
  const { serviceMode = 'home', city } = input;
  if (!['instant', 'scheduled'].includes(bookingType)) {
    throw ApiError.badRequest('bookingType must be instant or scheduled.');
  }
  if (!parseDate(date)) throw ApiError.badRequest('date must be a valid YYYY-MM-DD date.');
  if (!['home', 'salon'].includes(serviceMode)) {
    throw ApiError.badRequest('serviceMode must be home or salon.');
  }
  const items = requestedServiceItems(
    input.serviceItems ?? input.services ?? input.serviceIds ?? input.serviceId ?? input.service
  );
  const selection = await getSelectedServices(items);
  const isFreeTestBooking = selection.items.some((item) => item.service.tags?.includes(FREE_TEST_TAG));
  validateCity(selection.items, city);

  for (const { service } of selection.items) {
    if (serviceMode === 'home' && !['on_site', 'flexible'].includes(service.serviceArea)) {
      throw ApiError.badRequest(`${service.name} is not available for home visits.`);
    }
    if (serviceMode === 'salon' && !['at_provider', 'flexible'].includes(service.serviceArea)) {
      throw ApiError.badRequest(`${service.name} is not available at a provider location.`);
    }
  }

  const coverageEnabled = serviceMode === 'home' && await isCoverageEnabled();
  let coordinates = null;
  let coverageAreas = [];
  if (serviceMode === 'home' && (coverageEnabled || input.latitude != null || input.longitude != null ||
      input.userLat != null || input.userLng != null)) {
    try {
      coordinates = parseCoordinates(input.latitude ?? input.userLat, input.longitude ?? input.userLng);
    } catch (_) {
      throw ApiError.badRequest('Provide valid latitude and longitude to check home visit availability.');
    }
  }
  if (coverageEnabled && coordinates) {
    coverageAreas = await findCoveringAreas(coordinates.latitude, coordinates.longitude);
  }
  if (input.skipProviderAvailability) {
    return {
      ...selection,
      date,
      bookingType,
      serviceMode,
      city,
      coverageEnabled,
      coordinates,
      coverageAreas,
      providers: [],
      bookings: [],
      serviceDurations: new Map(),
    };
  }

  const providerServiceIds = selection.items
    .filter((item) => !item.service.tags?.includes(FREE_TEST_TAG))
    .map((item) => item.service._id);
  const providerFilter = { status: { $in: ['active', 'approved'] } };
  if (providerServiceIds.length) providerFilter.servicesOffered = { $all: providerServiceIds };
  if (bookingType === 'instant') {
    providerFilter.isOnline = true;
    providerFilter.isAvailable = true;
  }
  if (coverageEnabled) {
    if (!coordinates) throw ApiError.badRequest('Pin your exact location to check home visit availability.');
    if (!coverageAreas.length) {
      return { ...selection, date, bookingType, serviceMode, city, coverageEnabled, coordinates, coverageAreas, providers: [] };
    }
  }
  if (serviceMode === 'home' && coordinates) {
    providerFilter.location = {
      $near: {
        $geometry: {
          type: 'Point',
          coordinates: [coordinates.longitude, coordinates.latitude],
        },
        $maxDistance: 20_000,
      },
    };
  }
  if (input.providerId && !isFreeTestBooking) {
    if (!/^[a-f\d]{24}$/i.test(String(input.providerId))) {
      throw ApiError.badRequest('providerId must be a valid provider ID.');
    }
    providerFilter._id = String(input.providerId).toLowerCase();
  }

  const providerQuery = Provider.find(providerFilter)
    .select('_id user servicesOffered workingHours');
  if (serviceMode !== 'home' || !coordinates) providerQuery.sort({ _id: 1 });
  const providers = await providerQuery.lean();
  if (!providers.length) {
    return { ...selection, date, bookingType, serviceMode, city, coverageEnabled, coordinates, coverageAreas, providers: [] };
  }

  const bookings = await Booking.find({
    date,
    status: { $in: ACTIVE_BOOKING_STATUSES },
    $or: [
      { provider: { $in: providers.map((provider) => provider._id) } },
      { provider: null, status: 'pending' },
    ],
  }).select('provider service services time status').lean();

  const serviceIds = new Set();
  for (const booking of bookings) {
    if (booking.service) serviceIds.add(String(booking.service));
    for (const item of booking.services || []) {
      if (item.service) serviceIds.add(String(item.service));
    }
  }
  const serviceDurations = new Map();
  if (serviceIds.size) {
    const bookedServices = await Service.find({ _id: { $in: [...serviceIds] } })
      .select('_id duration').lean();
    for (const service of bookedServices) serviceDurations.set(String(service._id), Number(service.duration));
  }

  return {
    ...selection,
    date,
    bookingType,
    serviceMode,
    city,
    coverageEnabled,
    coordinates,
    coverageAreas,
    providers,
    bookings,
    serviceDurations,
  };
}

function slotsByProvider(context, date, now = new Date()) {
  const { providers = [], bookings = [], totalDuration, serviceDurations = new Map() } = context;
  return providers.flatMap((provider) =>
    getProviderSlots({
      provider,
      bookings,
      date,
      duration: totalDuration,
      now,
      serviceDurations,
    }).map((time) => ({ slot: time, time, providerId: String(provider._id), available: true }))
  ).sort((a, b) => parseTime(a.time) - parseTime(b.time) || a.providerId.localeCompare(b.providerId));
}

function uniqueSlotsByTime(context, date) {
  const providersByTime = new Map();
  for (const slot of slotsByProvider(context, date)) {
    providersByTime.set(slot.time, (providersByTime.get(slot.time) || 0) + 1);
  }
  return [...providersByTime]
    .sort(([timeA], [timeB]) => parseTime(timeA) - parseTime(timeB))
    .map(([time, providerCount]) => ({ slot: time, time, providerCount, available: true }));
}

const partnerMoney = require('../services/partnerMoney');

const ACTIVE_FOR_CUSTOMER_CODE = ['confirmed', 'in-progress', 'reached'];
// The booking code is given at the START of the service. A home visit starts
// when the professional arrives ("reached"); a salon visit at "in-progress".
// What keeps a partner busy right now: an instant booking from the moment it is
// accepted, a scheduled one only once they set off. A scheduled booking for
// later never blocks new ones; its own time slot is reserved separately.
const busyNowFilter = (providerId) => ({
  provider: providerId,
  $or: [
    { status: { $in: ['in-progress', 'reached'] } },
    { status: 'confirmed', bookingType: 'instant' },
  ],
});
// Accepting an instant home visit means setting off at once.
const isTravelling = (booking) => booking.serviceMode === 'home' && !booking.serviceStartedAt
  && (booking.status === 'in-progress' || (booking.status === 'confirmed' && booking.bookingType === 'instant'));
// Town and state only, before a partner accepts: no house, street or PIN code.
const areaOf = (address) => String(address).split(',').map((p) => p.trim())
  .filter((p) => p && !/^\d{6}$/.test(p) && !/^india$/i.test(p)).slice(-2).join(', ');
const serviceStartStatus = (booking) => (booking.serviceMode === 'home' ? 'reached' : 'in-progress');
const serviceHasStarted = (booking) => !!booking.serviceStartedAt;
// The customer sees the code only until the service starts.
const customerCodeVisible = (booking) => ACTIVE_FOR_CUSTOMER_CODE.includes(booking.status) && !serviceHasStarted(booking);
const totalServiceMinutes = (booking) => {
  const list = Array.isArray(booking.services) ? booking.services : [];
  const sum = list.reduce((total, line) => total + Number(line.duration || line.service?.duration || 0) * Number(line.quantity || 1), 0);
  return sum || Number(booking.service?.duration || 0) || 0;
};
const serviceCode = require('../services/serviceCode');
const { tripRoute } = require('../services/tripRoute');
const rupees = (paise) => Math.round(Number(paise || 0)) / 100;

/**
 * What a partner sees of a booking. Open requests (not yet theirs) hide the
 * customer's phone, surname and exact address; finished jobs hide the phone.
 * Partners see their own earning, never Macaw's share.
 */
function forPartner(booking, providerId) {
  const b = booking.toObject ? booking.toObject() : { ...booking };
  const mine = b.provider && String(b.provider._id || b.provider) === String(providerId);
  const earning = b.money?.partnerEarningPaise;
  const cashJob = b.paymentStatus !== 'paid';
  delete b.money;
  delete b.completionCode;
  delete b.completionCodeAttempts;
  delete b.notifiedProviders;
  delete b.declinedBy;
  if (earning != null) b.yourEarning = rupees(earning);
  else if (b.amount != null) b.yourEarning = b.amount;
  if (b.amount != null) b.collectFromCustomer = cashJob ? b.amount : 0;
  if (b.user && typeof b.user === 'object') {
    b.user = { ...b.user };
    if (!mine) {
      delete b.user.phone;
      delete b.user.lastName;
      if (b.homeAddress) b.homeAddress = areaOf(b.homeAddress);
      if (b.address) b.address = String(b.address).split(',').slice(-2).join(',').trim();
    } else if (['completed', 'cancelled'].includes(b.status)) {
      delete b.user.phone;
    }
  }
  return b;
}

/** Customer: their fixed service code, and changing it. */
exports.getMyServiceCode = asyncHandler(async (req, res) => ok(res, { code: await serviceCode.codeFor(req.user._id) }, 'Start code'));
exports.changeMyServiceCode = asyncHandler(async (req, res) => ok(res, { code: await serviceCode.changeCode(req.user._id) }, 'Start code changed'));

exports.getAvailability = asyncHandler(async (req, res) => {
  const context = await getAvailabilityContext(req.query);
  const slots = uniqueSlotsByTime(context, context.date);
  return ok(res, {
    date: context.date,
    bookingType: context.bookingType,
    serviceMode: context.serviceMode,
    serviceIds: context.items.map((item) => String(item.service._id)),
    duration: context.totalDuration,
    amount: context.totalAmount,
    currency: context.items[0]?.service.currency || 'INR',
    slots,
    available: slots.length > 0,
    reason: slots.length ? null : 'No provider is available for the selected treatments, date, and location.',
  }, 'Availability checked');
});

exports.createBooking = asyncHandler(async (req, res) => {
  const {
    service, services, serviceItems, stylist, date, time, address, notes,
    serviceMode, bookingType, homeAddress, paymentMode,
    userLat, userLng,  // customer GPS from mobile app
  } = req.body;
  const selectedServiceMode = serviceMode || 'salon';
  const selectedBookingType = bookingType || 'scheduled';
  const bookingDate = selectedBookingType === 'instant' ? getTodayAndTime().date : date;
  const groupedItems = services ?? serviceItems;
  const groupedRequest = Array.isArray(groupedItems) ||
    (typeof groupedItems === 'string' && groupedItems.trim().startsWith('['));
  const requestedItems = groupedRequest
    ? requestedServiceItems(groupedItems)
    : requestedServiceItems(service);
  const selection = await getSelectedServices(requestedItems);
  const isFreeTestBooking = selection.items.some((item) => item.service.tags?.includes(FREE_TEST_TAG));
  const primaryService = selection.items[0].service;
  const bookingAmount = selection.totalAmount;
  const requestedTime = parseTime(time);
  if (!['instant', 'scheduled'].includes(selectedBookingType)) {
    throw ApiError.badRequest('bookingType must be instant or scheduled.');
  }
  if (selectedBookingType === 'instant' && date && date !== bookingDate) {
    throw ApiError.conflict('Instant bookings are only available for today. Refresh availability and try again.');
  }
  if (!parseDate(bookingDate) || requestedTime === null) {
    throw ApiError.badRequest('A valid date (YYYY-MM-DD) and time are required.');
  }
  assertFutureBooking(bookingDate, time);
  if (!['home', 'salon'].includes(selectedServiceMode)) {
    throw ApiError.badRequest('serviceMode must be home or salon.');
  }

  const requestFingerprint = groupedRequest
    ? getRequestFingerprint({
        userId: req.user._id,
        items: selection.items,
        date: bookingDate,
        time: requestedTime,
        serviceMode: selectedServiceMode,
        bookingType: selectedBookingType,
        body: req.body,
      })
    : undefined;
  if (groupedRequest) {
    const duplicate = await Booking.findOne({
      user: req.user._id,
      requestFingerprint,
      status: { $in: ACTIVE_BOOKING_STATUSES },
    })
      .populate('service', 'name price image images duration category')
      .populate('services.service', 'name price image images duration category')
      .populate('provider', 'displayName avatar');
    if (duplicate) return ok(res, duplicate, 'This booking has already been submitted');
  }

  let availabilityContext = null;
  let chosenProvider = null;
  let dispatchProviders = [];
  const bookingId = groupedRequest ? new mongoose.Types.ObjectId() : undefined;
  if (groupedRequest) {
    availabilityContext = await getAvailabilityContext({
      date: bookingDate,
      bookingType: selectedBookingType,
      serviceItems: groupedItems,
      serviceMode: selectedServiceMode,
      city: req.body.city,
      latitude: req.body.latitude ?? userLat,
      longitude: req.body.longitude ?? userLng,
      providerId: isFreeTestBooking ? undefined : req.body.providerId,
      skipProviderAvailability: isFreeTestBooking || !req.body.providerId,
    });
    if (selectedServiceMode === 'home' && availabilityContext.coverageEnabled &&
        !availabilityContext.coverageAreas.length) {
      throw ApiError.badRequest('Home visits are not available at this location.');
    }
    if (req.body.providerId && !isFreeTestBooking) {
      const allSlots = slotsByProvider(availabilityContext, bookingDate);
      const matchingSlots = allSlots.filter((slot) => parseTime(slot.time) === requestedTime);
      if (!matchingSlots.length) {
        throw ApiError.conflict('That time is no longer available. Refresh availability and choose another slot.');
      }
      if (selectedBookingType === 'instant') {
        const earliestTime = Math.min(...allSlots.map((slot) => parseTime(slot.time)));
        if (requestedTime !== earliestTime) {
          throw ApiError.conflict('The earliest instant slot has changed. Refresh availability and try again.');
        }
      }
      const matchingProviderIds = new Set(matchingSlots.map((slot) => slot.providerId));
      dispatchProviders = availabilityContext.providers.filter((provider) =>
        matchingProviderIds.has(String(provider._id))
      );
      for (const candidate of dispatchProviders) {
        const reservation = await reserveProviderTime({
          providerId: candidate._id,
          date: bookingDate,
          bookingId,
          requestFingerprint,
          startMinute: requestedTime,
          endMinute: requestedTime + selection.totalDuration,
        });
        if (reservation.reserved) {
          chosenProvider = candidate;
          break;
        }
        if (reservation.duplicateBookingId) {
          const duplicate = await Booking.findById(reservation.duplicateBookingId)
            .populate('service', 'name price image images duration category')
            .populate('services.service', 'name price image images duration category')
            .populate('provider', 'displayName avatar');
          if (duplicate) return ok(res, duplicate, 'This booking has already been submitted');
          throw ApiError.conflict('This booking request is already being processed. Refresh your bookings shortly.');
        }
      }
      if (!chosenProvider) {
        throw ApiError.conflict('That time was just booked. Refresh availability and choose another slot.');
      }
    }
  }

  let coverageAreas = availabilityContext?.coverageAreas || [];
  const coverageEnabled = availabilityContext?.coverageEnabled ??
    (selectedServiceMode === 'home' ? await isCoverageEnabled() : false);
  let homeCoordinates;
  if (groupedRequest) {
    homeCoordinates = availabilityContext.coordinates;
  } else if (coverageEnabled && selectedServiceMode === 'home') {
    try {
      homeCoordinates = parseCoordinates(req.body.latitude ?? userLat, req.body.longitude ?? userLng);
    } catch (_) {
      throw ApiError.badRequest('Pin your exact location on the map to check home visit availability.');
    }
    coverageAreas = await findCoveringAreas(homeCoordinates.latitude, homeCoordinates.longitude);
    if (!coverageAreas.length) {
      throw ApiError.badRequest('Home visits are not available at this location.');
    }
  } else if ((req.body.latitude ?? userLat) != null || (req.body.longitude ?? userLng) != null) {
    try {
      homeCoordinates = parseCoordinates(req.body.latitude ?? userLat, req.body.longitude ?? userLng);
    } catch (_) {
      throw ApiError.badRequest('Provide valid latitude and longitude to check home visit availability.');
    }
  }

  // Fix the money split now, so later changes to a service's share never
  // change this booking. Online bookings wait for payment before partners see them.
  const money = await partnerMoney.computeSplit(
    selection.items.map((item) => ({ serviceId: item.service._id, unitPrice: item.unitPrice, quantity: item.quantity })),
    bookingAmount,
  );
  const awaitingPayment = paymentMode === 'pay_online' && bookingAmount > 0;

  let booking;
  let previousFeePaise = 0;
  try {
    // A cancellation fee the customer still owes is added here. All of it is
    // Macaw's, so the partner's earning stays the same.
    previousFeePaise = bookingAmount > 0 ? await bookingCancel.claimDues(req.user._id, req.body.acceptDuesPaise) : 0;
    booking = await Booking.create({
    money: {
      ...money,
      grossPaise: money.grossPaise + previousFeePaise,
      platformSharePaise: money.platformSharePaise + previousFeePaise,
      reservedPaise: 0, settledAs: null, settledAt: null,
    },
    previousFeePaise,
    awaitingPayment,
    ...(groupedRequest ? { _id: bookingId, requestFingerprint } : {}),
    user: req.user._id,
    service: primaryService._id,
    services: groupedRequest
      ? selection.items.map((item) => ({
          service: item.service._id,
          quantity: item.quantity,
          unitPrice: item.unitPrice,
          duration: item.duration,
        }))
      : undefined,
    provider: chosenProvider?._id || null,
    stylist: stylist || null,
    date: bookingDate,
    time,
    amount: bookingAmount + previousFeePaise / 100,
    address: homeAddress || address,
    homeAddress: homeAddress || undefined,
    notes,
    serviceMode: selectedServiceMode,
    bookingType: selectedBookingType,
    paymentMode: paymentMode || 'pay_at_salon',
    userLocation: homeCoordinates
      ? { type: 'Point', coordinates: [homeCoordinates.longitude, homeCoordinates.latitude] }
      : ((req.body.latitude ?? userLat) != null && (req.body.longitude ?? userLng) != null)
        ? { type: 'Point', coordinates: [Number(req.body.longitude ?? userLng), Number(req.body.latitude ?? userLat)] }
        : undefined,
    ...(selectedServiceMode === 'home' && homeCoordinates
      ? { dispatchStage: 0, dispatchRadiusKm: 0, dispatchLastNotifiedAt: new Date() }
      : {}),
    });
  } catch (error) {
    if (previousFeePaise) {
      await User.updateOne({ _id: req.user._id }, { $inc: { cancellationDuesPaise: previousFeePaise } }).catch(() => {});
    }
    if (chosenProvider) {
      await releaseProviderTime(chosenProvider._id, bookingDate, bookingId).catch(() => {});
    }
    throw error;
  }
  await booking.populate([
    { path: 'service', select: 'name price image images duration category' },
    { path: 'services.service', select: 'name price image images duration category' },
    { path: 'provider', select: 'displayName avatar' },
    { path: 'stylist', select: 'name profileImage' },
  ]);

  try {
    await Notif.bookingReceived(req.user._id, {
      bookingId: booking._id.toString(),
      serviceName: groupedRequest
        ? selection.items.map((item) => item.service.name).join(', ')
        : booking.service?.name || 'your treatment',
      date: bookingDate,
      time,
      bookingType: selectedBookingType,
    });
  } catch (e) { logger.warn('[Booking] User notification failed:', e.message); }

  // ── Nearest-provider matching ───────────────────────────────────────────
  // Online bookings are sent to partners once paid (paymentController).
  if (!awaitingPayment) try {
    let providers = [];
    const locationLat = req.body.latitude ?? userLat;
    const locationLng = req.body.longitude ?? userLng;
    const providerServiceIds = selection.items
      .filter((item) => !item.service.tags?.includes(FREE_TEST_TAG))
      .map((item) => item.service._id);
    const providerServiceFilter = providerServiceIds.length
      ? { servicesOffered: { $all: providerServiceIds } }
      : {};
    // Pay-after-service: only partners who can cover Macaw's share get it.
    const cashCover = partnerMoney.coverFilter(money.platformSharePaise);
    const payload = {
      bookingId: booking._id.toString(),
      serviceName: groupedRequest
        ? selection.items.map((item) => item.service.name).join(', ')
        : booking.service?.name || 'a treatment',
      userFirstName: req.user.firstName || 'Customer',
      date: bookingDate,
      time,
      bookingType: selectedBookingType,
      userLat: locationLat ?? null,
      userLng: locationLng ?? null,
    };

    if (chosenProvider) {
      providers = [chosenProvider];
    } else if (selectedServiceMode === 'home' && booking.userLocation?.coordinates?.length === 2) {
      await dispatchBooking(booking, payload, {
        eligibleServiceIds: providerServiceIds,
        cashSharePaise: money.platformSharePaise,
      });
    } else if (groupedRequest) {
      providers = await Provider.find({
        isOnline: true,
        isAvailable: true,
        status: { $in: ['active', 'approved'] },
        ...providerServiceFilter,
        ...cashCover,
      }).select('user').lean();
      logger.info(`[Booking] No GPS — notifying all ${providers.length} online providers`);
    } else if (selectedServiceMode === 'home' && locationLat != null && locationLng != null) {
      const lat = Number(locationLat), lng = Number(locationLng);
      providers = await Provider.find({
        isOnline: true,
        isAvailable: true,
        status: 'active',
        ...providerServiceFilter,
        ...cashCover,
        location: { $near: { $geometry: { type: 'Point', coordinates: [lng, lat] }, $maxDistance: 20_000 } },
      }).select('user displayName').lean();
    } else {
      providers = await Provider.find({
        isOnline: true,
        isAvailable: true,
        status: 'active',
        ...providerServiceFilter,
        ...cashCover,
      }).select('user').lean();
      logger.info(`[Booking] No GPS — notifying all ${providers.length} online providers`);
    }

    if (providers && providers.length > 0) {
      await Promise.allSettled(providers.map(p => Notif.newBookingRequest(p.user, payload).catch(() => {})));
    }
  } catch (e) { logger.warn('[Booking] Provider notification failed:', e.message); }

  const prevCount = await Booking.countDocuments({ user: req.user._id, _id: { $ne: booking._id } });
  if (prevCount === 0) {
    loyalty.earnBonus(req.user._id, 'first_booking', booking._id).catch((e) => logger.warn('[Loyalty] first_booking bonus failed:', e.message));
  }
  return created(res, booking, 'Booking request sent');
});

exports.getUserBookings = asyncHandler(async (req, res) => {
  const { status, page = 1, limit = 20 } = req.query;
  const filter = { user: req.user._id };
  if (status) filter.status = status;
  const bookings = await Booking.find(filter)
    .select('+completionCode +partnerCancels')
    .populate('service', 'name price image images duration category')
    .populate('services.service', 'name price image images duration category')
    .populate('stylist', 'name profileImage rating')
    .populate('provider', 'displayName avatar rating totalReviews')
    .sort({ createdAt: -1 }).limit(+limit).skip((+page - 1) * +limit);
  const out = bookings.map((b) => {
    const o = b.toObject();
    if (!customerCodeVisible(o)) delete o.completionCode;
    // The professional who accepted had to cancel, and we are asking others.
    o.partnerDroppedOut = o.status === 'pending' && (o.partnerCancels || []).length > 0;
    delete o.partnerCancels; // their reason and fee stay private
    return o;
  });
  return ok(res, out, 'Bookings fetched');
});

// Live tracking for the customer's booking screen: the professional's last
// shared position while they are on the way (confirmed) or at the door.
// Only the booking's own customer can read it, and only while it is active.
const TRACKABLE = ['confirmed', 'reached', 'in-progress'];
const LOCATION_FRESH_MS = 30 * 60 * 1000;
exports.getBookingTracking = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw ApiError.badRequest('Invalid booking id');
  const booking = await Booking.findOne({ _id: req.params.id, user: req.user._id })
    .select('userLocation +completionCode status bookingType serviceMode serviceStartedAt serviceMinutes provider date time updatedAt')
    .lean();
  if (!booking) throw ApiError.notFound('Booking not found');
  let provider = null;
  let providerLocation = null;
  if (booking.provider) {
    const p = await Provider.findById(booking.provider)
      .select('displayName avatar rating totalReviews location locationUpdatedAt').lean();
    if (p) {
      provider = { name: p.displayName || '', avatar: p.avatar || '', rating: p.rating || 0, totalReviews: p.totalReviews || 0 };
      const [lng, lat] = p.location?.coordinates || [];
      const fresh = p.locationUpdatedAt && Date.now() - new Date(p.locationUpdatedAt).getTime() < LOCATION_FRESH_MS;
      if (isTravelling(booking) && fresh && (lat || lng)) {
        providerLocation = { lat, lng, updatedAt: p.locationUpdatedAt };
      }
    }
  }
  const [uLng, uLat] = booking.userLocation?.coordinates || [];
  return ok(res, {
    status: booking.status,
    serviceMode: booking.serviceMode || 'salon',
    bookingType: booking.bookingType || 'scheduled',
    provider,
    providerLocation,
    customerLocation: (uLat || uLng) ? { lat: uLat, lng: uLng } : null,
    completionCode: customerCodeVisible(booking) ? booking.completionCode || null : null,
    serviceStartedAt: booking.serviceStartedAt || null,
    serviceMinutes: booking.serviceMinutes || null,
    updatedAt: booking.updatedAt,
  }, 'Booking tracking');
});

// The road, distance and drive time for the live map. For the booking's own
// customer and its own partner, and only while the partner is on the way.
exports.getBookingRoute = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw ApiError.badRequest('Invalid booking id');
  const booking = await Booking.findById(req.params.id)
    .select('userLocation user status bookingType serviceMode serviceStartedAt provider').lean();
  const partner = booking?.provider
    ? await Provider.findById(booking.provider).select('user location locationUpdatedAt').lean() : null;
  const me = String(req.user._id);
  if (!booking || (String(booking.user) !== me && String(partner?.user) !== me)) throw ApiError.notFound('Booking not found');

  const [lng, lat] = partner?.location?.coordinates || [];
  const [toLng, toLat] = booking.userLocation?.coordinates || [];
  const fresh = partner?.locationUpdatedAt && Date.now() - new Date(partner.locationUpdatedAt).getTime() < LOCATION_FRESH_MS;
  const route = isTravelling(booking) && fresh && (lat || lng) && (toLat || toLng)
    ? await tripRoute(booking._id, { lat, lng }, { lat: toLat, lng: toLng }) : null;
  return ok(res, route, 'Booking route');
});

exports.getProviderBookings = asyncHandler(async (req, res) => {
  const { status } = req.query;
  const provider = await Provider.findOne({ user: req.user._id });
  if (!provider) throw ApiError.notFound('Provider profile not found');
  if (status) {
    const assignedBookings = await Booking.find({ provider: provider._id, status })
      .populate('user', 'firstName lastName phone avatar')
      .populate('service', 'name price image duration category')
      .populate('services.service', 'name price image duration category')
      .populate('provider', 'displayName avatar')
      .select('+homeAddress +userLocation +address +serviceMode +notes +money')
      .sort({ createdAt: -1 }).limit(50);
    return ok(res, assignedBookings.map((b) => forPartner(b, provider._id)), 'Provider bookings fetched');
  }

  const testServices = await Service.find({ tags: FREE_TEST_TAG })
    .select('_id')
    .lean();
  const testServiceIds = testServices.map((service) => service._id);
  const testServiceIdSet = new Set(testServiceIds.map(String));
  const pendingBase = {
    provider: null,
    status: 'pending',
    awaitingPayment: { $ne: true },
    declinedBy: { $ne: provider._id },
  };
  const cover = partnerMoney.position(provider).coverPaise;
  const serviceFilters = testServiceIds.length
    ? [
        { service: { $nin: testServiceIds } },
        { service: { $in: testServiceIds } },
      ]
    : [{}];
  const loadBookings = (filter, { near = false, limit = 50 } = {}) => {
    let query = Booking.find(filter)
      .populate('user', 'firstName lastName phone avatar')
      .populate('service', 'name price image duration category')
      .populate('services.service', 'name price image duration category')
      .populate('provider', 'displayName avatar')
      .select('+homeAddress +userLocation +address +serviceMode +notes +money');
    if (!near) query = query.sort({ createdAt: -1 });
    return query.limit(limit).lean();
  };

  const location = provider.location?.coordinates;
  const hasProviderLocation = Array.isArray(location) && location.length === 2 &&
    Number.isFinite(Number(location[0])) && Number.isFinite(Number(location[1]));
  const pendingQueries = serviceFilters.flatMap((serviceFilter) => {
    const queries = [
      loadBookings({
        ...pendingBase,
        serviceMode: { $ne: 'home' },
        ...serviceFilter,
      }),
    ];
    if (hasProviderLocation) {
      const homeFilter = {
        ...pendingBase,
        serviceMode: 'home',
        userLocation: {
          $near: {
            $geometry: { type: 'Point', coordinates: [Number(location[0]), Number(location[1])] },
            $maxDistance: 20_000,
          },
        },
        ...serviceFilter,
      };
      queries.push(Promise.resolve(loadBookings(homeFilter, { near: true, limit: 100 }))
        .catch((error) => {
          if (!isMissingGeoIndexError(error)) throw error;
          logger.warn(`[Provider bookings] Geo index unavailable; scanning recent bookings: ${error.message}`);
          const fallbackFilter = { ...homeFilter };
          delete fallbackFilter.userLocation;
          return loadBookings(fallbackFilter, { limit: 500 });
        }));
    }
    return queries;
  });
  const [assignedBookings, ...pendingGroups] = await Promise.all([
    loadBookings({ provider: provider._id }),
    ...pendingQueries,
  ]);
  const offeredServiceIds = Array.isArray(provider.servicesOffered)
    ? new Set(provider.servicesOffered.map(String))
    : null;
  const homePendingBookings = pendingGroups
    .flat()
    .filter((booking) => {
      const requestedServiceIds = (booking.services || [])
        .map((item) => item.service?._id || item.service)
        .filter(Boolean)
        .map(String);
      if (!requestedServiceIds.length && booking.service) {
        requestedServiceIds.push(String(booking.service._id || booking.service));
      }
      if (offeredServiceIds) {
        const standardServiceIds = requestedServiceIds.filter((serviceId) =>
          !testServiceIdSet.has(serviceId)
        );
        if (!standardServiceIds.every((serviceId) => offeredServiceIds.has(serviceId))) return false;
      }
      // Pay-after-service requests they can't cover go to other partners.
      if (booking.paymentStatus !== 'paid' && partnerMoney.coverShare(booking) > cover) return false;
      if (booking.serviceMode !== 'home' || !hasProviderLocation) return true;
      if (booking.dispatchStage != null && booking.dispatchStage < 1) return false;
      const coordinates = booking.userLocation?.coordinates;
      if (!Array.isArray(coordinates) || coordinates.length !== 2) return false;
      const radiusKm = Number(booking.dispatchRadiusKm) || 20;
      const distance = distanceMetres(
        Number(location[1]),
        Number(location[0]),
        Number(coordinates[1]),
        Number(coordinates[0])
      );
      return distance <= radiusKm * 1000;
    });
  const bookings = [...assignedBookings, ...homePendingBookings]
    .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))
    .slice(0, 50)
    .map((b) => forPartner(b, provider._id));
  return ok(res, bookings, 'Provider bookings fetched');
});

exports.acceptBooking = asyncHandler(async (req, res) => {
  const provider = await Provider.findOne({ user: req.user._id, status: 'active' });
  if (!provider) throw ApiError.forbidden('Only active providers can accept bookings');

  // ── One-active-order rule ─────────────────────────────────────────────────
  const alreadyActive = await Booking.findOne(busyNowFilter(provider._id));
  if (alreadyActive) {
    throw ApiError.conflict('You already have an active booking. Complete it before accepting a new one.');
  }

  const pendingBooking = await Booking.findById(req.params.id);
  if (!pendingBooking || pendingBooking.status !== 'pending' ||
      (pendingBooking.provider && pendingBooking.provider.toString() !== provider._id.toString())) {
    throw ApiError.notFound('Booking not found, already assigned, or not pending');
  }
  if (pendingBooking.awaitingPayment) {
    throw ApiError.notFound('Booking not found, already assigned, or not pending');
  }
  const requestedServiceIds = (pendingBooking.services || [])
    .map((item) => item.service?._id || item.service)
    .filter(Boolean)
    .map(String);
  if (!requestedServiceIds.length && pendingBooking.service) {
    requestedServiceIds.push(String(pendingBooking.service._id || pendingBooking.service));
  }
  const freeTestServices = await Service.find({
    _id: { $in: requestedServiceIds },
    tags: FREE_TEST_TAG,
  }).select('_id').lean();
  const offeredServices = new Set((provider.servicesOffered || []).map(String));
  const freeTestServiceIds = new Set(freeTestServices.map((service) => String(service._id)));
  const standardServiceIds = requestedServiceIds.filter((serviceId) => !freeTestServiceIds.has(serviceId));
  if (!standardServiceIds.every((serviceId) => offeredServices.has(serviceId))) {
    throw ApiError.forbidden('You are not assigned to provide every treatment in this booking.');
  }
  assertFutureBooking(pendingBooking.date, pendingBooking.time);
  if (pendingBooking.serviceMode === 'home') {
    const coordinates = pendingBooking.userLocation?.coordinates;
    if (!Array.isArray(coordinates) || coordinates.length !== 2 ||
        !Number.isFinite(coordinates[0]) || !Number.isFinite(coordinates[1])) {
      throw ApiError.badRequest('This home booking has no valid pinned location.');
    }
    if (await isCoverageEnabled()) {
      const activeAreas = await findCoveringAreas(coordinates[1], coordinates[0]);
      if (!activeAreas.length) {
        throw ApiError.forbidden('Home visits are not available at this customer location.');
      }
    }

    const providerCoordinates = provider.location?.coordinates;
    if (!Array.isArray(providerCoordinates) || providerCoordinates.length !== 2 ||
        !Number.isFinite(Number(providerCoordinates[0])) || !Number.isFinite(Number(providerCoordinates[1]))) {
      throw ApiError.forbidden('Your current location is required to accept this home booking.');
    }
    const distance = distanceMetres(
      Number(providerCoordinates[1]),
      Number(providerCoordinates[0]),
      Number(coordinates[1]),
      Number(coordinates[0])
    );
    const dispatchRadiusKm = Number(pendingBooking.dispatchRadiusKm) || 20;
    if (distance > dispatchRadiusKm * 1000) {
      throw ApiError.forbidden(`This booking is currently dispatched within ${dispatchRadiusKm} km of the customer.`);
    }
  }

  const duration = await getPersistedBookingDuration(pendingBooking);
  const interval = assertBookableInterval(pendingBooking.date, pendingBooking.time, duration);
  const slotReservation = await reserveProviderTime({
    providerId: provider._id,
    date: pendingBooking.date,
    bookingId: pendingBooking._id,
    requestFingerprint: pendingBooking.requestFingerprint,
    ...interval,
  });
  if (!slotReservation.reserved) {
    throw ApiError.conflict('This provider already has a booking that overlaps this time.');
  }

  // Pay-after-service: hold Macaw's share against what the partner has with Macaw.
  const covered = await partnerMoney.reserveCover(provider._id, pendingBooking._id);
  if (!covered) {
    if (!slotReservation.existing) {
      await releaseProviderTime(provider._id, pendingBooking.date, pendingBooking._id).catch(() => {});
    }
    throw ApiError.forbidden('To take pay-after-visit bookings, clear your dues or add a security deposit in Earnings.');
  }

  const booking = await Booking.findOneAndUpdate(
    {
      _id: req.params.id,
      status: 'pending',
      awaitingPayment: { $ne: true },
      declinedBy: { $ne: provider._id },
      $or: [{ provider: null }, { provider: provider._id }],
    },
    { provider: provider._id, status: 'confirmed', acceptedAt: new Date(), completionCode: await serviceCode.codeFor(pendingBooking.user), completionCodeAttempts: 0 }, { new: true }
  ).populate('user', 'firstName lastName phone')
   .populate('service', 'name price duration image')
   .populate('services.service', 'name price duration image')
   .populate('provider', 'displayName avatar');
  if (!booking) {
    await partnerMoney.releaseCover(pendingBooking._id, provider._id).catch(() => {});
    if (!slotReservation.existing) {
      await releaseProviderTime(provider._id, pendingBooking.date, pendingBooking._id).catch(() => {});
    }
    throw ApiError.notFound('Booking not found, already assigned, or not pending');
  }
  try {
    if (isTravelling(booking)) {
      await Notif.providerOnTheWay(booking.user._id, {
        bookingId: booking._id.toString(),
        providerName: provider.displayName || 'Your professional',
        eta: `by ${booking.time}`,
      });
    } else {
      await Notif.bookingConfirmed(booking.user._id, {
        bookingId: booking._id.toString(),
        serviceName: bookingServiceName(booking),
        date: booking.date,
      });
    }
  } catch (_) {}
  const bookingMoney = await partnerMoney.moneyOf(booking._id);
  const plain = typeof booking.toObject === 'function' ? booking.toObject() : booking;
  return ok(res, forPartner({ ...plain, money: bookingMoney }, provider._id), 'Booking accepted');
});

const REACHED_RADIUS_M = 50; // metres — provider must be within 50 m of user

exports.updateProviderBookingStatus = asyncHandler(async (req, res) => {
  const { status, providerLat, providerLng } = req.body;
  const allowed = ['in-progress', 'reached', 'completed'];
  if (!allowed.includes(status)) throw ApiError.badRequest('Status must be one of: ' + allowed.join(', '));

  const provider = await Provider.findOne({ user: req.user._id, status: 'active' });
  if (!provider) throw ApiError.forbidden('Only active providers can update booking status');

  const currentBooking = await Booking.findOne({ _id: req.params.id, provider: provider._id });
  if (!currentBooking) throw ApiError.notFound('Booking not found or not assigned to you');

  const isHomeVisit = currentBooking.serviceMode === 'home';
  if (status === 'reached' && !isHomeVisit) {
    throw ApiError.badRequest('Only home-visit bookings can be marked as reached');
  }
  if (
    currentBooking.status === status ||
    (status === 'in-progress' && currentBooking.status === 'in_progress')
  ) {
    return ok(res, currentBooking, 'Booking already marked as ' + status);
  }

  let expectedStatuses;
  if (status === 'in-progress') {
    expectedStatuses = [currentBooking.status === 'accepted' ? 'accepted' : 'confirmed'];
  } else if (status === 'reached') {
    // Verified arrival also recovers home bookings whose older client missed the start-state update.
    expectedStatuses = ['confirmed', 'accepted', 'in-progress', 'in_progress'];
  } else {
    expectedStatuses = isHomeVisit ? ['reached'] : ['in-progress', 'in_progress'];
  }
  if (!expectedStatuses.includes(currentBooking.status)) {
    throw ApiError.conflict(`Cannot mark this booking as ${status} from its current status.`);
  }

  if (status === 'in-progress') {
    const other = await Booking.findOne({ ...busyNowFilter(provider._id), _id: { $ne: currentBooking._id } });
    if (other && String(other._id) !== String(currentBooking._id)) throw ApiError.conflict('Finish the booking you are on first, then start this one.');
  }

  // Home-visit arrival is GPS-gated when the customer pinned a location.
  if (status === 'reached') {
    const userCoords = currentBooking.userLocation?.coordinates;
    if (userCoords?.length === 2) {
      const lat = Number(providerLat);
      const lng = Number(providerLng);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
        throw ApiError.badRequest('Provider location is required to confirm arrival.');
      }
      const [userLng, userLat] = userCoords; // GeoJSON: [lng, lat]
      const dist = distanceMetres(lat, lng, userLat, userLng);
      if (dist > REACHED_RADIUS_M) {
        throw ApiError.badRequest(`You are ${Math.round(dist)} m away. You must be within ${REACHED_RADIUS_M} m of the customer to mark as Reached.`);
      }
    }
  }

  // The customer's code is checked once, when the service starts. Partner App
  // 1.0.1 and older ask for it at the end instead: they mark the arrival without
  // a code, so the start is not recorded and finishing needs the code.
  const cfg = await partnerMoney.settings();
  const sentCode = String(req.body.startCode || req.body.completionCode || '').trim();
  const codeAtTheEnd = cfg.requireCompletionCode && req.body.startCode === undefined && !sentCode
    && status === serviceStartStatus(currentBooking);
  const startsService = status === serviceStartStatus(currentBooking) && !codeAtTheEnd;
  if (startsService || (status === 'completed' && !serviceHasStarted(currentBooking))) {
    // With the setting on, the code is required; with it off, a code that is
    // sent is still checked (and counted), so guessing never helps.
    const given = sentCode;
    if (cfg.requireCompletionCode || given) {
      const result = await serviceCode.checkCode(currentBooking._id, given);
      if (!result.ok) {
        if (result.locked) throw ApiError.tooMany('Too many wrong codes. Please call Macaw support to start this job.');
        throw ApiError.badRequest(given
          ? `That code is wrong. ${result.left} ${result.left === 1 ? 'try' : 'tries'} left. Ask the customer for the code in their Macaw app.`
          : 'Ask the customer for the 4-digit code shown in their app to start this job.');
      }
    }
  }
  let statusUpdate = { status };
  if (status === 'in-progress' && isHomeVisit) statusUpdate = { status, onTheWayAt: new Date() };
  if (status === 'completed') statusUpdate = { status, completedAt: new Date() };
  else if (startsService) {
    let minutes = totalServiceMinutes(currentBooking);
    if (!minutes && currentBooking.service) {
      const main = await Service.findById(currentBooking.service).select('duration').lean().catch(() => null);
      minutes = Number(main?.duration || 0);
    }
    statusUpdate = { status, serviceStartedAt: new Date(), serviceMinutes: minutes };
  }

  const expectedStatusFilter = expectedStatuses.length === 1
    ? expectedStatuses[0]
    : { $in: expectedStatuses };
  const booking = await Booking.findOneAndUpdate(
    { _id: req.params.id, provider: provider._id, status: expectedStatusFilter },
    statusUpdate,
    { new: true }
  ).populate('user', 'firstName lastName phone')
   .populate('service', 'name price')
   .populate('services.service', 'name price duration');
  if (!booking) throw ApiError.conflict('Booking status changed. Refresh and try again.');

  if (status === 'completed') {
    await releaseProviderTimeSafely(provider._id, currentBooking.date, currentBooking._id);
    await partnerMoney.settleCompletedBooking(booking._id);
    Notif.serviceCompleted(booking.user._id, {
      bookingId: booking._id,
      serviceName: bookingServiceName(booking),
    }).catch(() => {});
    if (booking.amount > 0) {
      loyalty.earnFromBooking(booking.user._id, booking._id, booking.amount, 'basic')
        .catch((err) => logger.warn('[Loyalty] earn failed:', err.message));
    }
  } else if (status === 'in-progress') {
    Notif.providerOnTheWay(booking.user._id, { bookingId: booking._id, providerName: provider.displayName || 'Your provider', eta: '30 minutes' }).catch(() => {});
  } else if (status === 'reached') {
    // Arrived, and with the code entered the appointment has begun.
    Notif.sendToUser(booking.user._id, {
      title: booking.serviceStartedAt ? 'Your appointment has started' : 'Your professional has arrived',
      body:  booking.serviceStartedAt
        ? `${provider.displayName || 'Your professional'} has begun. Sit back and relax.`
        : `${provider.displayName || 'Your professional'} is at your address.`,
      data:  { bookingId: booking._id.toString() },
    }).catch(() => {});
  }
  const bookingMoney = await partnerMoney.moneyOf(booking._id);
  const plain = typeof booking.toObject === 'function' ? booking.toObject() : booking;
  return ok(res, forPartner({ ...plain, money: bookingMoney }, provider._id), 'Booking marked as ' + status);
});

exports.assignProvider = asyncHandler(async (req, res) => {
  const { providerId } = req.body;
  if (!providerId) throw ApiError.badRequest('providerId is required');
  const provider = await Provider.findById(providerId);
  if (!provider) throw ApiError.notFound('Provider not found');
  const pendingBooking = await Booking.findById(req.params.id);
  if (!pendingBooking) throw ApiError.notFound('Booking not found');
  if (!['pending', 'confirmed'].includes(pendingBooking.status)) {
    throw ApiError.conflict('Only pending or confirmed bookings can be assigned.');
  }
  const duration = await getPersistedBookingDuration(pendingBooking);
  const interval = assertBookableInterval(pendingBooking.date, pendingBooking.time, duration);
  const slotReservation = await reserveProviderTime({
    providerId: provider._id,
    date: pendingBooking.date,
    bookingId: pendingBooking._id,
    requestFingerprint: pendingBooking.requestFingerprint,
    ...interval,
  });
  if (!slotReservation.reserved) {
    throw ApiError.conflict('This provider already has a booking that overlaps this time.');
  }
  if (pendingBooking.provider && String(pendingBooking.provider) !== String(provider._id)) {
    await partnerMoney.releaseCover(pendingBooking._id, pendingBooking.provider);
  }
  const covered = await partnerMoney.reserveCover(provider._id, pendingBooking._id);
  if (!covered && !req.body.overrideCover) {
    if (!slotReservation.existing) {
      await releaseProviderTime(provider._id, pendingBooking.date, pendingBooking._id).catch(() => {});
    }
    throw ApiError.conflict('This partner does not have enough with Macaw to cover a pay-after-visit booking. Choose another partner, or assign anyway (overrideCover).');
  }
  const booking = await Booking.findOneAndUpdate(
    { _id: pendingBooking._id, provider: pendingBooking.provider || null, status: pendingBooking.status },
    { provider: providerId, status: 'confirmed', acceptedAt: new Date(), awaitingPayment: false, ...(pendingBooking.status === 'pending' ? { completionCode: await serviceCode.codeFor(pendingBooking.user), completionCodeAttempts: 0 } : {}) },
    { new: true }
  ).populate('user', 'firstName lastName phone')
   .populate('service', 'name price')
   .populate('services.service', 'name price duration')
   .populate('provider', 'displayName avatar');
  if (!booking) {
    if (!slotReservation.existing) {
      await releaseProviderTime(provider._id, pendingBooking.date, pendingBooking._id).catch(() => {});
    }
    throw ApiError.conflict('Booking assignment changed. Refresh and try again.');
  }
  if (pendingBooking.provider &&
      String(pendingBooking.provider) !== String(provider._id)) {
    await releaseProviderTimeSafely(pendingBooking.provider, pendingBooking.date, pendingBooking._id);
  }
  return ok(res, booking, 'Provider assigned');
});

exports.rejectBooking = asyncHandler(async (req, res) => {
  const provider = await Provider.findOne({ user: req.user._id, status: 'active' });
  if (!provider) throw ApiError.forbidden('Only active providers can reject bookings');
  const booking = await Booking.findById(req.params.id);
  if (!booking) throw ApiError.notFound('Booking not found');
  if (booking.status === 'confirmed' && booking.provider?.toString() === provider._id.toString()) {
    // Close to the visit the customer can't easily be re-matched: support handles it.
    const cfg = await partnerMoney.settings();
    const startMinute = parseTime(booking.time);
    const today = getTodayAndTime();
    const dayGap = (Date.parse(`${booking.date}T00:00:00Z`) - Date.parse(`${today.date}T00:00:00Z`)) / 864e5;
    const minutesToStart = dayGap * 1440 + (startMinute ?? 0) - today.minutes;
    if (Number.isFinite(minutesToStart) && minutesToStart < cfg.partnerReleaseCutoffHours * 60) {
      throw ApiError.badRequest(`You can't drop a booking less than ${cfg.partnerReleaseCutoffHours} hours before it starts. Please contact Macaw support.`);
    }
    const released = await Booking.findOneAndUpdate(
      { _id: booking._id, provider: provider._id, status: 'confirmed' },
      {
        $set: { provider: null, status: 'pending' },
        $addToSet: { declinedBy: provider._id },
      },
      { new: true }
    );
    if (!released) throw ApiError.conflict('Booking status changed. Refresh and try again.');
    await releaseProviderTimeSafely(provider._id, booking.date, booking._id);
    await partnerMoney.releaseCover(booking._id, provider._id);
    return ok(res, forPartner(released, provider._id), 'Booking released — re-queued');
  }
  if (booking.status === 'pending' &&
      (!booking.provider || booking.provider.toString() === provider._id.toString())) {
    const skipped = await Booking.findOneAndUpdate(
      { _id: booking._id, provider: booking.provider || null, status: 'pending' },
      booking.provider
        ? { $set: { provider: null }, $addToSet: { declinedBy: provider._id } }
        : { $addToSet: { declinedBy: provider._id } },
      { new: true }
    );
    if (!skipped) throw ApiError.conflict('Booking status changed. Refresh and try again.');
    if (booking.provider) {
      await releaseProviderTimeSafely(provider._id, booking.date, booking._id);
    }
    return ok(res, skipped, 'Booking skipped');
  }
  throw ApiError.badRequest('Cannot reject this booking in its current state');
});

exports.getAllBookings = asyncHandler(async (req, res) => {
  const { status } = req.query;
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 50));
  const filter = {};
  if (status) filter.status = String(status);
  const [total, byStatus] = await Promise.all([
    Booking.countDocuments(filter),
    Booking.aggregate([{ $group: { _id: '$status', n: { $sum: 1 } } }]),
  ]);
  const counts = Object.fromEntries(byStatus.map((s) => [s._id, s.n]));
  const bookings = await Booking.find(filter)
    .populate('user', 'firstName lastName email phone')
    .populate('service', 'name price')
    .populate('services.service', 'name price duration')
    .populate('stylist', 'name profileImage')
    .populate('provider', 'displayName avatar')
    .sort({ createdAt: -1 }).limit(limit).skip((page - 1) * limit);
  return ok(res, { total, counts, data: bookings }, 'All bookings fetched');
});

exports.updateBookingStatus = asyncHandler(async (req, res) => {
  const { status, cancelReason } = req.body;
  const STATUSES = ['pending', 'confirmed', 'in-progress', 'reached', 'completed', 'cancelled'];
  if (!STATUSES.includes(status)) throw ApiError.badRequest('Unknown booking status.');
  const before = await Booking.findById(req.params.id).select('status paymentStatus amount previousFeePaise');
  if (!before) throw ApiError.notFound('Booking not found');
  if (['completed', 'cancelled'].includes(before.status) && before.status !== status) {
    throw ApiError.conflict(`This booking is already ${before.status} and can't be changed.`);
  }
  const update = { status };
  if (cancelReason) update.cancelReason = String(cancelReason).slice(0, 300);
  if (status === 'cancelled') {
    update.cancelledBy = 'admin';
    if (before.paymentStatus === 'paid') {
      update.refundStatus = 'pending';
      update.refundAmountPaise = bookingCancel.refundPaise(before);
    }
  }
  if (status === 'completed') update.completedAt = new Date();
  const booking = await Booking.findByIdAndUpdate(req.params.id, update, { new: true })
    .populate('service', 'name price')
    .populate('services.service', 'name price duration')
    .populate('user', 'firstName lastName email phone')
    .populate('provider', 'displayName');
  if (!booking) throw ApiError.notFound('Booking not found');
  if (['cancelled', 'completed'].includes(status) && booking.provider) {
    await releaseProviderTimeSafely(booking.provider._id || booking.provider, booking.date, booking._id);
  }
  if (status === 'completed') await partnerMoney.settleCompletedBooking(booking._id);
  if (status === 'cancelled') {
    await partnerMoney.releaseCover(booking._id);
    await bookingCancel.restoreDues(booking._id);
  }
  return ok(res, booking, 'Booking status updated');
});

// A cancellation fee still owed; it goes on the next booking.
exports.getMyDues = asyncHandler(async (req, res) => {
  const user = await User.findById(req.user._id).select('cancellationDuesPaise').lean();
  const duesPaise = user?.cancellationDuesPaise || 0;
  return ok(res, { duesPaise, duesRupees: duesPaise / 100 }, 'Dues');
});

// What cancelling costs right now, for the customer or the professional on it.
exports.getCancelTerms = asyncHandler(async (req, res) => {
  const booking = await Booking.findById(req.params.id)
    .select('user provider status serviceMode bookingType acceptedAt updatedAt serviceStartedAt').lean();
  if (!booking) throw ApiError.notFound('Booking not found');
  let who = String(booking.user) === String(req.user._id) ? 'customer' : null;
  if (!who && booking.provider) {
    const provider = await Provider.findOne({ user: req.user._id }).select('_id').lean();
    if (provider && String(provider._id) === String(booking.provider)) who = 'partner';
  }
  if (!who) throw ApiError.notFound('Booking not found');
  return ok(res, await bookingCancel.termsFor(booking, who), 'Cancel terms');
});

// The app shows the fee first and sends back the amount the person agreed
// to, so nobody is charged a fee they did not see.
function checkFeeAgreed(terms, body) {
  if (!terms.canCancel) throw ApiError.badRequest(terms.message);
  if (terms.feePaise && Number(body?.acceptFeePaise) !== terms.feePaise) throw ApiError.conflict(terms.message);
}

exports.cancelBooking = asyncHandler(async (req, res) => {
  const booking = await Booking.findOne({ _id: req.params.id, user: req.user._id });
  if (!booking) throw ApiError.notFound('Booking not found');
  if (booking.status === 'cancelled') return ok(res, booking, 'Booking already cancelled');
  if (booking.status === 'completed') throw ApiError.badRequest('Cannot cancel a completed booking');
  const terms = await bookingCancel.termsFor(booking, 'customer');
  checkFeeAgreed(terms, req.body);
  const fee = terms.feePaise;
  const paid = booking.paymentStatus === 'paid';
  const set = {
    status: 'cancelled', cancelledBy: 'customer', awaitingPayment: false,
    cancelReason: String(req.body.reason || 'Cancelled by user').slice(0, 300),
    cancellationFeePaise: fee, cancellationFeeBy: fee ? 'customer' : null,
  };
  if (paid) { set.refundStatus = 'pending'; set.refundAmountPaise = bookingCancel.refundPaise(booking, fee); }
  // Only if nothing changed meanwhile (the professional may have just arrived or started).
  const cancelled = await Booking.findOneAndUpdate(
    { _id: booking._id, user: req.user._id, status: booking.status, serviceStartedAt: booking.serviceStartedAt || null },
    { $set: set }, { new: true },
  );
  if (!cancelled) throw ApiError.conflict('Your booking just changed. Please check it and try again.');
  // A pay-after customer has paid nothing yet, so the fee is kept on their account.
  if (fee && !paid) await User.updateOne({ _id: booking.user }, { $inc: { cancellationDuesPaise: fee } });
  await bookingCancel.restoreDues(cancelled._id);
  if (cancelled.provider) {
    await releaseProviderTimeSafely(cancelled.provider, cancelled.date, cancelled._id);
    const partner = await Provider.findById(cancelled.provider).select('user').lean();
    if (partner?.user) {
      Notif.sendToUser(partner.user, {
        title: 'Booking cancelled',
        body: `The customer cancelled ${bookingServiceName(cancelled)}. You don\u2019t need to go.`,
        data: { screen: 'ProviderBookings', bookingId: String(cancelled._id), type: 'booking_cancelled' },
        channel: CH.PROVIDER, priority: 'high',
      }).catch(() => {});
    }
  }
  await partnerMoney.releaseCover(cancelled._id, cancelled.provider);
  Notif.bookingCancelled(cancelled.user, {
    bookingId: cancelled._id, serviceName: bookingServiceName(cancelled), reason: cancelled.cancelReason,
  }).catch(() => {});
  return ok(res, cancelled, fee ? `Booking cancelled. A \u20b9${fee / 100} cancellation fee applies.` : 'Booking cancelled');
});

// The professional drops a booking they accepted. The customer keeps it: it
// goes back to finding another professional.
exports.partnerCancelBooking = asyncHandler(async (req, res) => {
  const provider = await Provider.findOne({ user: req.user._id, status: 'active' });
  if (!provider) throw ApiError.forbidden('Only active partners can cancel bookings');
  const booking = await Booking.findOne({ _id: req.params.id, provider: provider._id });
  if (!booking) throw ApiError.notFound('Booking not found or not assigned to you');
  if (booking.status === 'pending') throw ApiError.badRequest('You have not accepted this booking.');
  const terms = await bookingCancel.termsFor(booking, 'partner');
  checkFeeAgreed(terms, req.body);
  const { declinedBy = [] } = await Booking.findById(booking._id).select('+declinedBy').lean();
  const refused = [...declinedBy, provider._id];
  const released = await Booking.findOneAndUpdate(
    { _id: booking._id, provider: provider._id, status: booking.status, serviceStartedAt: booking.serviceStartedAt || null },
    {
      // Everyone nearby is asked again, except those who said no.
      $set: {
        provider: null, status: 'pending', acceptedAt: null, onTheWayAt: null,
        dispatchStage: 0, dispatchRadiusKm: 0, dispatchLastNotifiedAt: new Date(), notifiedProviders: refused,
      },
      $addToSet: { declinedBy: provider._id },
      $push: { partnerCancels: { provider: provider._id, feePaise: terms.feePaise, reason: String(req.body.reason || '').slice(0, 300), at: new Date() } },
    },
    { new: true },
  );
  if (!released) throw ApiError.conflict('Booking status changed. Refresh and try again.');
  await releaseProviderTimeSafely(provider._id, booking.date, booking._id);
  await partnerMoney.releaseCover(booking._id, provider._id);
  if (terms.feePaise) {
    await partnerMoney.post(provider._id, {
      type: 'cancel_fee', amountPaise: -terms.feePaise, key: `cancel-fee:${booking._id}:${provider._id}`,
      booking: booking._id, note: 'Cancelled after setting off',
    });
  }
  sendToPartners(booking._id).catch((e) => logger.warn('[Booking] asking other partners failed:', e.message));
  Notif.sendToUser(booking.user, {
    title: 'Finding you another professional',
    body: `Your professional can\u2019t make it. We\u2019re finding you another one for ${bookingServiceName(booking)}.`,
    data: { screen: 'Tracking', bookingId: String(booking._id) }, channel: CH.BOOKINGS, priority: 'high',
  }).catch(() => {});
  return ok(res, forPartner(released, provider._id), terms.feePaise ? `Booking cancelled. \u20b9${terms.feePaise / 100} will be taken from your balance.` : 'Booking cancelled');
});

exports.getRebookingSuggestions = asyncHandler(async (req, res) => {
  const bookings = await Booking.find({ user: req.user._id, status: 'completed' })
    .sort({ createdAt: -1 }).limit(3)
    .populate('service', 'name price thumbnail category').lean();
  return ok(res, bookings, 'Rebooking suggestions');
});

exports.submitReview = asyncHandler(async (req, res) => {
  const { rating, comment } = req.body;
  if (!rating || rating < 1 || rating > 5) throw ApiError.badRequest('Rating must be a number between 1 and 5');
  const booking = await Booking.findOne({ _id: req.params.id, user: req.user._id });
  if (!booking) throw ApiError.notFound('Booking not found');
  if (booking.status !== 'completed') throw ApiError.badRequest('You can only review a completed booking');
  if (booking.review && booking.review.rating) throw ApiError.conflict('You have already submitted a review for this booking');
  booking.review = { rating: Number(rating), comment: (comment || '').trim().slice(0, 500), createdAt: new Date() };
  await booking.save();
  // The professional's stars come from every review they have.
  if (booking.provider) {
    try {
      const [r] = await Booking.aggregate([
        { $match: { provider: booking.provider, status: 'completed', 'review.rating': { $gte: 1 } } },
        { $group: { _id: null, average: { $avg: '$review.rating' }, count: { $sum: 1 } } },
      ]);
      if (r) await Provider.updateOne({ _id: booking.provider }, { $set: { rating: Math.round(r.average * 10) / 10, totalReviews: r.count } });
    } catch (e) {
      logger.warn('[Reviews] rating not updated:', e.message);
    }
  }
  // Award loyalty bonus for writing a review (fire-and-forget)
  loyalty.earnBonus(req.user._id, 'write_review', booking._id).catch((e) => logger.warn('[Loyalty] review bonus failed:', e.message));
  return ok(res, booking.review, 'Review submitted successfully');
});
