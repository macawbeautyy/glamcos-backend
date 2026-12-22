const mongoose = require('mongoose');
const Review = require('../models/Review');
const Order = require('../models/Order');
const Product = require('../models/Product');
const ApiError = require('../utils/ApiError');
const ApiResponse = require('../utils/ApiResponse');
const asyncHandler = require('../utils/asyncHandler');
const { parsePagination } = require('../utils/helpers');
const { hasPermission } = require('../config/adminPermissions');

/**
 * @desc    List reviews for a product
 * @route   GET /api/v1/reviews/product/:productId
 * @access  Public
 */
const getProductReviews = asyncHandler(async (req, res) => {
  const { page, limit, skip } = parsePagination(req.query);

  const filter = { product: req.params.productId, status: 'published' };
  if (req.query.rating) filter.rating = Number(req.query.rating);

  const [reviews, total] = await Promise.all([
    Review.find(filter)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .populate('user', 'firstName lastName avatar'),
    Review.countDocuments(filter),
  ]);

  // Overall rating distribution
  const stats = await Review.aggregate([
    { $match: { product: new mongoose.Types.ObjectId(req.params.productId), status: 'published' } },
    { $group: { _id: '$rating', count: { $sum: 1 } } },
  ]).catch(() => []);

  const distribution = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  for (const s of stats) distribution[s._id] = s.count;

  return ApiResponse.paginated(res, {
    data: reviews,
    page,
    limit,
    total,
    extra: { distribution },
    message: 'Reviews fetched',
  });
});

const ENDED = ['cancelled', 'returned', 'refunded'];
const MAX_PHOTOS = 5;

const isDelivered = (order, line) => !ENDED.includes(order.status) && !ENDED.includes(line.status)
  && (order.status === 'delivered' || line.status === 'delivered');

// Delivered orders of this customer, newest first, optionally with one product.
function deliveredOrders(userId, productId) {
  return Order.find({
    user: userId,
    status: { $nin: ENDED },
    $or: [{ status: 'delivered' }, { 'items.status': 'delivered' }],
    ...(productId && { 'items.product': productId }),
  }).select('orderNumber status items.product items.name items.image items.status createdAt').sort({ createdAt: -1 }).lean();
}

// Photos are shown to other customers, so only files uploaded through Macaw are accepted.
function isOwnPhoto(url) {
  if (typeof url !== 'string' || url.length > 500) return false;
  if (process.env.NODE_ENV !== 'production' && /^https?:\/\//.test(url)) return true;
  const cloud = process.env.CLOUDINARY_CLOUD_NAME;
  return Boolean(cloud) && url.startsWith(`https://res.cloudinary.com/${cloud}/`);
}

// The parts of a review the customer writes; only those that were sent.
function readReview(body) {
  const out = {};
  if (body.rating !== undefined) {
    out.rating = Number(body.rating);
    if (!Number.isInteger(out.rating) || out.rating < 1 || out.rating > 5) throw ApiError.badRequest('Choose a rating from 1 to 5 stars');
  }
  for (const [key, label, max] of [['title', 'title', 120], ['comment', 'review', 2000]]) {
    if (body[key] === undefined) continue;
    if (typeof body[key] !== 'string') throw ApiError.badRequest(`The ${label} must be text`);
    out[key] = body[key].trim();
    if (out[key].length > max) throw ApiError.badRequest(`The ${label} can have up to ${max} characters`);
  }
  if (body.images !== undefined) {
    if (!Array.isArray(body.images) || body.images.length > MAX_PHOTOS || !body.images.every(isOwnPhoto)) {
      throw ApiError.badRequest(`Add up to ${MAX_PHOTOS} photos`);
    }
    out.images = body.images;
  }
  return out;
}

/**
 * @desc    Products this customer has received, each with their review if they wrote one
 * @route   GET /api/v1/reviews/mine?productId=
 * @access  Private
 */
const getMyReviews = asyncHandler(async (req, res) => {
  const { productId } = req.query;
  if (productId !== undefined && !mongoose.isValidObjectId(productId)) throw ApiError.badRequest('Invalid productId');
  const [orders, reviews] = await Promise.all([
    deliveredOrders(req.user.id, productId),
    Review.find({ user: req.user.id, ...(productId && { product: productId }) }).lean(),
  ]);
  const reviewOf = new Map(reviews.map((review) => [String(review.product), review]));
  const found = new Map();
  for (const order of orders) {
    for (const line of order.items) {
      const id = String(line.product);
      if (found.has(id) || (productId && id !== productId) || !isDelivered(order, line)) continue;
      found.set(id, { product: id, name: line.name, image: line.image || '', orderNumber: order.orderNumber, review: reviewOf.get(id) || null });
    }
  }
  return ApiResponse.success(res, { data: [...found.values()], message: 'Your products to review' });
});

/**
 * @desc    Create a review. Only for a product that was delivered to this customer.
 * @route   POST /api/v1/reviews
 * @access  Private
 * @body    { productId, rating, title?, comment?, images? }
 */
const createReview = asyncHandler(async (req, res) => {
  const { productId } = req.body;
  if (!mongoose.isValidObjectId(productId)) throw ApiError.badRequest('productId is required');
  const parts = readReview(req.body);
  if (!parts.rating) throw ApiError.badRequest('Choose a rating from 1 to 5 stars');

  if (!(await Product.exists({ _id: productId }))) throw ApiError.notFound('Product not found');
  const order = (await deliveredOrders(req.user.id, productId))
    .find((one) => one.items.some((line) => String(line.product) === String(productId) && isDelivered(one, line)));
  if (!order) throw ApiError.forbidden('You can review a product once it has been delivered to you');

  let review;
  try {
    review = await Review.create({ ...parts, product: productId, user: req.user.id, order: order._id, isVerifiedPurchase: true });
  } catch (err) {
    if (err?.code === 11000) throw ApiError.conflict('You have already reviewed this product');
    throw err;
  }
  await review.populate('user', 'firstName lastName avatar');

  return ApiResponse.created(res, {
    data: review,
    message: 'Review posted',
  });
});

/**
 * @desc    Update your own review. One hidden by the team stays hidden.
 * @route   PUT /api/v1/reviews/:id
 * @access  Private (Owner)
 */
const updateReview = asyncHandler(async (req, res) => {
  const review = await Review.findById(req.params.id);
  if (!review) throw ApiError.notFound('Review not found');
  if (review.user.toString() !== req.user.id) {
    throw ApiError.forbidden('You can only edit your own review');
  }

  review.set(readReview(req.body));
  await review.save();
  return ApiResponse.success(res, { data: review, message: 'Review updated' });
});

/**
 * @desc    All product reviews, for the Admin Panel
 * @route   GET /api/v1/reviews/admin?status=&rating=&search=
 * @access  Admin
 */
const getAllReviews = asyncHandler(async (req, res) => {
  const { page, limit, skip } = parsePagination(req.query);
  const filter = {};
  if (['published', 'pending', 'hidden', 'flagged'].includes(req.query.status)) filter.status = req.query.status;
  if (/^[1-5]$/.test(String(req.query.rating || ''))) filter.rating = Number(req.query.rating);
  const search = String(req.query.search || '').trim().slice(0, 80);
  if (search) {
    const words = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    const products = await Product.find({ name: words }).select('_id').limit(500).lean();
    filter.$or = [{ title: words }, { comment: words }, { product: { $in: products.map((one) => one._id) } }];
  }
  const [reviews, total, counts] = await Promise.all([
    Review.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit)
      .populate('user', 'firstName lastName').populate('product', 'name thumbnail images').populate('order', 'orderNumber').lean(),
    Review.countDocuments(filter),
    Review.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]),
  ]);
  return ApiResponse.paginated(res, {
    data: reviews, page, limit, total, extra: { counts: Object.fromEntries(counts.map((one) => [one._id, one.count])) }, message: 'Reviews fetched',
  });
});

/**
 * @desc    Show or hide a review in the shop
 * @route   PATCH /api/v1/reviews/admin/:id
 * @access  Admin
 * @body    { status: 'published' | 'hidden' }
 */
const setReviewStatus = asyncHandler(async (req, res) => {
  const { status } = req.body;
  if (!['published', 'hidden'].includes(status)) throw ApiError.badRequest('status must be published or hidden');
  const review = await Review.findByIdAndUpdate(req.params.id, { status }, { new: true });
  if (!review) throw ApiError.notFound('Review not found');
  return ApiResponse.success(res, { data: review, message: status === 'hidden' ? 'Review hidden' : 'Review shown' });
});

/**
 * @desc    Delete a review (owner or admin)
 * @route   DELETE /api/v1/reviews/:id
 * @access  Private
 */
const deleteReview = asyncHandler(async (req, res) => {
  const review = await Review.findById(req.params.id);
  if (!review) throw ApiError.notFound('Review not found');

  const isOwner = review.user.toString() === req.user.id;
  const isAdmin = hasPermission(req.user, 'products.manage');
  if (!isOwner && !isAdmin) {
    throw ApiError.forbidden('Not allowed to delete this review');
  }

  await Review.findByIdAndDelete(review._id);

  return ApiResponse.success(res, { data: null, message: 'Review deleted' });
});

/**
 * @desc    Mark a review helpful / not helpful (increments counter)
 * @route   POST /api/v1/reviews/:id/helpful
 * @access  Private
 * @body    { helpful: true|false }
 */
const markHelpful = asyncHandler(async (req, res) => {
  const field = req.body?.helpful ? 'helpfulCount' : 'notHelpfulCount';
  const review = await Review.findByIdAndUpdate(
    req.params.id,
    { $inc: { [field]: 1 } },
    { new: true }
  );
  if (!review) throw ApiError.notFound('Review not found');

  return ApiResponse.success(res, {
    data: { id: review._id, [field]: review[field] },
    message: 'Thanks for the feedback',
  });
});

module.exports = {
  getProductReviews,
  getMyReviews,
  getAllReviews,
  setReviewStatus,
  createReview,
  updateReview,
  deleteReview,
  markHelpful,
};
