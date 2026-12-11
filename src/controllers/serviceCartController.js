const ServiceCart = require('../models/ServiceCart');
const Service = require('../models/Service');
const ApiError = require('../utils/ApiError');
const ApiResponse = require('../utils/ApiResponse');
const asyncHandler = require('../utils/asyncHandler');

const MAX_QUANTITY = 10;

async function getOrCreateCart(userId) {
  let cart = await ServiceCart.findOne({ user: userId });
  if (!cart) cart = await ServiceCart.create({ user: userId, items: [] });
  return cart;
}

async function populatedCart(userId) {
  return ServiceCart.findOne({ user: userId })
    .populate({
      path: 'items.service',
      select: 'name slug description shortDescription price comparePrice duration images thumbnail category status isActive isAvailable isPublished genderEligibility availableCities serviceArea rating totalReviews recommendedAddOns',
      populate: {
        path: 'recommendedAddOns',
        select: 'name price duration thumbnail images',
        match: { status: 'active', isActive: true, isAvailable: { $ne: false }, isPublished: { $ne: false } },
      },
    });
}

function normalizeGender(value) {
  const gender = String(value || '').trim().toLowerCase();
  if (['women', 'woman', 'female'].includes(gender)) return 'women';
  if (['men', 'man', 'male'].includes(gender)) return 'men';
  return 'both';
}

async function validateService(serviceId, genderInput, cityInput) {
  const service = await Service.findById(serviceId);
  if (!service || service.status !== 'active' || service.isActive === false ||
      service.isAvailable === false || service.isPublished === false) {
    throw ApiError.badRequest('This service is not currently available');
  }
  if (!['on_site', 'flexible'].includes(service.serviceArea)) {
    throw ApiError.badRequest('This service is not available at home');
  }

  const gender = normalizeGender(genderInput);
  if (service.genderEligibility !== 'both' && service.genderEligibility !== gender) {
    throw ApiError.badRequest('This service is not available for the selected gender');
  }

  const city = String(cityInput || '').trim().slice(0, 80);
  const cities = (service.availableCities || []).map((item) => String(item).toLowerCase());
  if (cities.length && (!city || !cities.includes(city.toLowerCase()))) {
    throw ApiError.badRequest(city
      ? 'This service is not available in the selected city'
      : 'Select a city to check service availability');
  }
  return { service, city, gender };
}

exports.getServiceCart = asyncHandler(async (req, res) => {
  await getOrCreateCart(req.user._id);
  const cart = await populatedCart(req.user._id);
  return ApiResponse.success(res, { data: cart, message: 'Service cart fetched' });
});

exports.addServiceItem = asyncHandler(async (req, res) => {
  const { serviceId, quantity = 1, city = '', gender = 'both' } = req.body;
  if (!serviceId) throw ApiError.badRequest('serviceId is required');
  const qty = Number(quantity);
  if (!Number.isInteger(qty) || qty < 1 || qty > MAX_QUANTITY) {
    throw ApiError.badRequest(`quantity must be between 1 and ${MAX_QUANTITY}`);
  }
  const { service, city: normalizedCity, gender: normalizedGender } =
    await validateService(serviceId, gender, city);
  const cart = await getOrCreateCart(req.user._id);
  const existing = cart.items.find((item) =>
    String(item.service) === String(service._id) &&
    String(item.city || '').toLowerCase() === normalizedCity.toLowerCase()
  );

  if (existing) {
    if (existing.quantity + qty > MAX_QUANTITY) {
      throw ApiError.badRequest(`A service can have at most ${MAX_QUANTITY} sessions in the cart`);
    }
    existing.quantity += qty;
    existing.unitPrice = service.price;
    existing.gender = normalizedGender;
  } else {
    cart.items.push({
      service: service._id,
      quantity: qty,
      unitPrice: service.price,
      city: normalizedCity,
      gender: normalizedGender,
    });
  }
  await cart.save();
  return ApiResponse.success(res, {
    data: await populatedCart(req.user._id),
    message: existing ? 'Service quantity updated in cart' : 'Service added to cart',
  });
});

exports.updateServiceItem = asyncHandler(async (req, res) => {
  const quantity = Number(req.body.quantity);
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) {
    throw ApiError.badRequest(`quantity must be between 1 and ${MAX_QUANTITY}`);
  }
  const cart = await ServiceCart.findOne({ user: req.user._id });
  if (!cart) throw ApiError.notFound('Service cart not found');
  const item = cart.items.id(req.params.itemId);
  if (!item) throw ApiError.notFound('Service cart item not found');

  const { service } = await validateService(item.service, item.gender, item.city);
  item.quantity = quantity;
  item.unitPrice = service.price;
  await cart.save();
  return ApiResponse.success(res, {
    data: await populatedCart(req.user._id),
    message: 'Service cart updated',
  });
});

exports.removeServiceItem = asyncHandler(async (req, res) => {
  const cart = await ServiceCart.findOne({ user: req.user._id });
  if (!cart) throw ApiError.notFound('Service cart not found');
  const item = cart.items.id(req.params.itemId);
  if (!item) throw ApiError.notFound('Service cart item not found');
  item.deleteOne();
  await cart.save();
  return ApiResponse.success(res, {
    data: await populatedCart(req.user._id),
    message: 'Service removed from cart',
  });
});

exports.clearServiceCart = asyncHandler(async (req, res) => {
  const cart = await getOrCreateCart(req.user._id);
  cart.items = [];
  await cart.save();
  return ApiResponse.success(res, { data: cart, message: 'Service cart cleared' });
});
