const Product = require('../models/Product');
const Category = require('../models/Category');
const User = require('../models/User');
const ApiError = require('../utils/ApiError');
const ApiResponse = require('../utils/ApiResponse');
const asyncHandler = require('../utils/asyncHandler');
const { parsePagination, parseSort } = require('../utils/helpers');
const { importProducts, MAX_ROWS, STATUSES } = require('../services/productImport');
const { productPageFields, syncSizes } = require('../utils/productPage');

/** The other categories a product shows in: real Shop categories, without its main one. */
const otherCategories = async (ids, main) => {
  const wanted = (Array.isArray(ids) ? ids : []).map((c) => String(c?._id || c)).filter((id) => /^[0-9a-f]{24}$/i.test(id) && id !== String(main?._id || main));
  if (!wanted.length) return [];
  return (await Category.find({ _id: { $in: wanted }, type: { $in: ['product', 'both'] } }).select('_id').lean()).map((c) => c._id);
};
const inCategory = (id) => ({ $or: [{ category: id }, { moreCategories: id }] });

/**
 * @desc    Get all products (public listing with filters)
 * @route   GET /api/v1/products
 * @access  Public
 */
const getProducts = asyncHandler(async (req, res) => {
  const { page, limit, skip } = parsePagination(req.query, 100);
  const sort = parseSort(req.query.sort, '-createdAt');

  // Build filter
  const filter = { status: { $in: ['active', 'out_of_stock'] }, isActive: true };

  if (req.query.category) filter.$and = [inCategory(String(req.query.category))];
  if (req.query.seller) filter.seller = req.query.seller;
  if (req.query.brand) filter.brand = new RegExp(req.query.brand, 'i');
  if (req.query.featured === 'true') filter.isFeatured = true;
  if (req.query.inStock === 'true') {
    filter.status = 'active';
    filter.$or = [{ stock: { $gt: 0 } }, { trackInventory: false }];
  }

  // Price range
  if (req.query.priceMin || req.query.priceMax) {
    filter.price = {};
    if (req.query.priceMin) filter.price.$gte = Number(req.query.priceMin);
    if (req.query.priceMax) filter.price.$lte = Number(req.query.priceMax);
  }

  // Rating filter
  if (req.query.rating) {
    filter.rating = { $gte: Number(req.query.rating) };
  }

  // Text search
  if (req.query.search) {
    filter.$text = { $search: req.query.search };
  }

  const [products, total] = await Promise.all([
    Product.find(filter)
      .sort(sort)
      .skip(skip)
      .limit(limit)
      .populate('category', 'name slug icon')
      .populate('seller', 'firstName lastName vendorProfile.shopName vendorProfile.rating'),
    Product.countDocuments(filter),
  ]);

  return ApiResponse.paginated(res, {
    data: products,
    page,
    limit,
    total,
    message: 'Products fetched successfully',
  });
});

/**
 * @desc    Get products for logged-in vendor (their own)
 * @route   GET /api/v1/products/my-products
 * @access  Private (Vendor)
 */
const getMyProducts = asyncHandler(async (req, res) => {
  const { page, limit, skip } = parsePagination(req.query);
  const sort = parseSort(req.query.sort, '-createdAt');

  const filter = { seller: req.user.id };

  if (req.query.status) filter.status = req.query.status;
  if (req.query.category) filter.$and = [inCategory(String(req.query.category))];
  if (req.query.lowStock === 'true') {
    filter.stock = { $gt: 0, $lte: 5 }; // Default threshold
  }

  const [products, total] = await Promise.all([
    Product.find(filter)
      .sort(sort)
      .skip(skip)
      .limit(limit)
      .populate('category', 'name slug'),
    Product.countDocuments(filter),
  ]);

  return ApiResponse.paginated(res, {
    data: products,
    page,
    limit,
    total,
    message: 'Your products fetched successfully',
  });
});

/**
 * @desc    Get single product by ID or slug
 * @route   GET /api/v1/products/:id
 * @access  Public
 */
const getProduct = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const isObjectId = /^[0-9a-fA-F]{24}$/.test(id);
  const filter = isObjectId ? { _id: id } : { slug: id };

  const product = await Product.findOne(filter)
    .populate('category', 'name slug icon')
    .populate('seller', 'firstName lastName avatar vendorProfile')
    .populate({ path: 'otherSizes', select: 'name price comparePrice volume weight stock trackInventory status', match: { status: { $in: ['active', 'out_of_stock'] }, isActive: true } });

  if (!product) {
    throw ApiError.notFound('Product not found');
  }

  // Non-public products visible only to owner or admin
  if (!['active', 'out_of_stock'].includes(product.status)) {
    const sellerId = product.seller?._id?.toString() ?? product.seller?.toString();
    const isOwner = req.user && sellerId && req.user.id === sellerId;
    const isAdmin = req.user && ['admin', 'superadmin'].includes(req.user.role);
    if (!isOwner && !isAdmin) {
      throw ApiError.notFound('Product not found');
    }
  }

  return ApiResponse.success(res, {
    data: product,
    message: 'Product fetched successfully',
  });
});

/**
 * @desc    Create a new product
 * @route   POST /api/v1/products
 * @access  Private (Vendor)
 */
const createProduct = asyncHandler(async (req, res) => {
  const {
    name, description, shortDescription, category, price,
    comparePrice, stock, sku, brand, images, thumbnail,
    tags, variants, specifications, shippingInfo,
    weight, dimensions, trackInventory, lowStockThreshold,
  } = req.body;

  // Validate category
  const cat = await Category.findById(category);
  if (!cat) {
    throw ApiError.badRequest('Category does not exist');
  }
  if (cat.type === 'service') {
    throw ApiError.badRequest('This category is for services only');
  }

  // Check for duplicate SKU
  if (sku) {
    const existing = await Product.findOne({ sku: sku.toUpperCase() });
    if (existing) {
      throw ApiError.conflict(`SKU '${sku}' already exists`);
    }
  }

  const product = await Product.create({
    name,
    description,
    shortDescription,
    category,
    seller: req.user.id,
    price,
    comparePrice,
    stock,
    sku,
    brand,
    images,
    thumbnail,
    tags,
    variants,
    specifications,
    shippingInfo,
    weight,
    dimensions,
    trackInventory,
    lowStockThreshold,
    status: 'pending_approval',
  });

  await product.populate('category', 'name slug');

  require('../services/whatsappNotify').sendWhatsAppAlert(
    `🛍️ New Product submitted for approval\n${name}${price ? ` · ₹${price}` : ''}`
  ).catch(() => {});

  return ApiResponse.created(res, {
    data: product,
    message: 'Product created and submitted for approval',
  });
});

/**
 * @desc    Update a product
 * @route   PUT /api/v1/products/:id
 * @access  Private (Owner Vendor)
 */
const updateProduct = asyncHandler(async (req, res) => {
  let product = await Product.findById(req.params.id);

  if (!product) {
    throw ApiError.notFound('Product not found');
  }

  const isAdminEditor = ['admin', 'superadmin'].includes(req.user.role);
  if (!isAdminEditor && product.seller.toString() !== req.user.id) {
    throw ApiError.forbidden('You can only update your own products');
  }

  const allowedFields = [
    'name', 'description', 'shortDescription', 'category', 'price',
    'comparePrice', 'stock', 'sku', 'brand', 'images', 'thumbnail',
    'tags', 'variants', 'specifications', 'shippingInfo', 'weight',
    'dimensions', 'trackInventory', 'lowStockThreshold', 'isActive',
    ...(isAdminEditor ? [
      'isFeatured', 'status', 'productStatus', 'moreCategories',
      'ingredients', 'activeIngredients', 'benefits', 'howToUse', 'safetyInstructions',
      'hsnCode', 'countryOfOrigin', 'manufacturerName', 'manufacturerAddress', 'expiryDate',
    ] : []),
  ];

  const updates = {};
  for (const field of allowedFields) {
    if (req.body[field] !== undefined) {
      updates[field] = req.body[field];
    }
  }

  const oldSizes = [...(product.otherSizes || [])];
  if (isAdminEditor) Object.assign(updates, productPageFields(req.body, product._id));

  // Validate category if changing
  if (updates.category) {
    const cat = await Category.findById(updates.category);
    if (!cat) throw ApiError.badRequest('Category does not exist');
    if (cat.type === 'service') throw ApiError.badRequest('This category is for services only');
  }

  // Check SKU uniqueness if changing
  if (updates.sku) {
    const existing = await Product.findOne({
      sku: updates.sku.toUpperCase(),
      _id: { $ne: req.params.id },
    });
    if (existing) throw ApiError.conflict(`SKU '${updates.sku}' already exists`);
  }

  // A vendor's major edits go back for approval. Macaw's own edits stay live.
  if (!isAdminEditor && product.status === 'active' && Object.keys(updates).some(
    (k) => ['name', 'description', 'price', 'category'].includes(k)
  )) {
    updates.status = 'pending_approval';
  }
  if (isAdminEditor && updates.price !== undefined && !(Number(updates.price) > 0)) {
    throw ApiError.badRequest('Enter a price');
  }
  if (updates.stock !== undefined) updates.stockQuantity = updates.stock;

  // save() keeps "out of stock" in step with the stock number.
  const oldCategories = [product.category, ...(product.moreCategories || [])];
  if (updates.moreCategories || updates.category) {
    updates.moreCategories = await otherCategories(updates.moreCategories || product.moreCategories, updates.category || product.category);
  }
  product.set(updates);
  await product.save();
  for (const id of oldCategories) await Product.recountCategory(id);
  if (updates.otherSizes) await syncSizes(Product, product, oldSizes);
  await product.populate('category', 'name slug');

  return ApiResponse.success(res, {
    data: product,
    message: 'Product updated successfully',
  });
});

/**
 * @desc    Update product stock only (quick inventory update)
 * @route   PATCH /api/v1/products/:id/stock
 * @access  Private (Owner Vendor)
 */
const updateStock = asyncHandler(async (req, res) => {
  const { stock } = req.body;

  if (stock === undefined || stock === null) {
    throw ApiError.badRequest('Stock value is required');
  }
  if (Number(stock) < 0) {
    throw ApiError.badRequest('Stock cannot be negative');
  }

  const product = await Product.findById(req.params.id);

  if (!product) {
    throw ApiError.notFound('Product not found');
  }

  if (product.seller.toString() !== req.user.id) {
    throw ApiError.forbidden('You can only update stock for your own products');
  }

  product.stock = Number(stock);
  product.stockQuantity = product.stock;
  await product.save(); // Triggers pre-save stock status logic

  return ApiResponse.success(res, {
    data: { _id: product._id, stock: product.stock, status: product.status },
    message: 'Stock updated successfully',
  });
});

/**
 * @desc    Delete a product
 * @route   DELETE /api/v1/products/:id
 * @access  Private (Owner Vendor, Admin)
 */
const deleteProduct = asyncHandler(async (req, res) => {
  const product = await Product.findById(req.params.id);

  if (!product) {
    throw ApiError.notFound('Product not found');
  }

  const isOwner = product.seller.toString() === req.user.id;
  const isAdmin = ['admin', 'superadmin'].includes(req.user.role);

  if (!isOwner && !isAdmin) {
    throw ApiError.forbidden('You can only delete your own products');
  }

  // Soft delete if has sales history
  if (product.totalSold > 0) {
    product.status = 'archived';
    product.isActive = false;
    await product.save();

    return ApiResponse.success(res, {
      data: null,
      message: 'Product archived (has sales history)',
    });
  }

  await Product.findByIdAndDelete(req.params.id);
  for (const id of [product.category, ...(product.moreCategories || [])]) await Product.recountCategory(id);

  return ApiResponse.success(res, {
    data: null,
    message: 'Product deleted successfully',
  });
});

/**
 * @desc    Approve a product (Admin)
 * @route   PUT /api/v1/products/:id/approve
 * @access  Private (Admin, Superadmin)
 */
const approveProduct = asyncHandler(async (req, res) => {
  // Atomic conditional update — prevents two admins from double-processing
  const product = await Product.findOneAndUpdate(
    { _id: req.params.id, status: 'pending_approval' },
    {
      $set: {
        status: 'active',
        approvedBy: req.user.id,
        approvedAt: new Date(),
        rejectionReason: null,
      },
    },
    { new: true, runValidators: true }
  );

  if (!product) {
    // Either doesn't exist or was already processed by someone else
    const existing = await Product.findById(req.params.id).select('status');
    if (!existing) throw ApiError.notFound('Product not found');
    throw ApiError.badRequest(`Cannot approve a product with status '${existing.status}'`);
  }

  if (product.seller) {
    const { Notif } = require('../services/notifications');
    Notif.productApproved(product.seller, { productName: product.name }).catch(() => {});
  }

  return ApiResponse.success(res, {
    data: product,
    message: 'Product approved successfully',
  });
});

/**
 * @desc    Reject a product (Admin)
 * @route   PUT /api/v1/products/:id/reject
 * @access  Private (Admin, Superadmin)
 */
const rejectProduct = asyncHandler(async (req, res) => {
  const { reason } = req.body;

  if (!reason) {
    throw ApiError.badRequest('Rejection reason is required');
  }

  const product = await Product.findOneAndUpdate(
    { _id: req.params.id, status: 'pending_approval' },
    { $set: { status: 'rejected', rejectionReason: reason } },
    { new: true, runValidators: true }
  );

  if (!product) {
    const existing = await Product.findById(req.params.id).select('status');
    if (!existing) throw ApiError.notFound('Product not found');
    throw ApiError.badRequest(`Cannot reject a product with status '${existing.status}'`);
  }

  if (product.seller) {
    const { Notif } = require('../services/notifications');
    Notif.productRejected(product.seller, { productName: product.name, reason }).catch(() => {});
  }

  return ApiResponse.success(res, {
    data: product,
    message: 'Product rejected',
  });
});

/**
 * @desc    Get all products pending approval (Admin)
 * @route   GET /api/v1/products/pending
 * @access  Private (Admin, Superadmin)
 */
const getPendingProducts = asyncHandler(async (req, res) => {
  const { page, limit, skip } = parsePagination(req.query);

  const filter = { status: 'pending_approval' };

  const [products, total] = await Promise.all([
    Product.find(filter)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .populate('category', 'name slug')
      .populate('seller', 'firstName lastName email vendorProfile.shopName'),
    Product.countDocuments(filter),
  ]);

  return ApiResponse.paginated(res, {
    data: products,
    page,
    limit,
    total,
    message: 'Pending products fetched successfully',
  });
});

/**
 * @desc    Admin listing — every product regardless of status.
 * @route   GET /api/v1/products/admin/all
 * @access  Private (Admin, Superadmin)
 */
const getAllProductsAdmin = asyncHandler(async (req, res) => {
  const { page, limit, skip } = parsePagination(req.query, 200);
  const sort = parseSort(req.query.sort, '-createdAt');

  const filter = {};
  if (req.query.status)   filter.status   = req.query.status;
  if (req.query.category) filter.$and = [inCategory(String(req.query.category))];
  if (req.query.seller)   filter.seller   = req.query.seller;
  if (req.query.search)   filter.$text    = { $search: req.query.search };

  const [products, total] = await Promise.all([
    Product.find(filter)
      .sort(sort)
      .skip(skip)
      .limit(limit)
      .populate('category', 'name slug icon')
      .populate('seller',   'firstName lastName email vendorProfile.shopName'),
    Product.countDocuments(filter),
  ]);

  return ApiResponse.paginated(res, {
    data: products, page, limit, total,
    message: 'All products fetched (admin)',
  });
});


/**
 * @desc    Store stats for admin dashboard
 * @route   GET /api/v1/products/admin/stats
 * @access  Private (Admin)
 */
const getStoreStatsAdmin = asyncHandler(async (req, res) => {
  const [byStatus, totalSellers, recent] = await Promise.all([
    Product.aggregate([{ $group: { _id: '$productStatus', count: { $sum: 1 } } }]),
    Product.distinct('seller').then((s) => s.length),
    Product.find({})
      .sort({ createdAt: -1 })
      .limit(10)
      .populate('seller', 'name email')
      .select('name thumbnail images productStatus status price stock trackInventory seller createdAt sellerInfo'),
  ]);
  const Order = require('../models/Order');
  const [byShopStatus, lowStock, orderRows] = await Promise.all([
    Product.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]),
    Product.find({ status: 'active', trackInventory: true, stock: { $lte: 5 } }).sort({ stock: 1 }).limit(8).select('name thumbnail images stock price'),
    Order.aggregate([
      { $match: { $nor: [{ status: 'cancelled', 'payment.status': 'failed' }] } },
      { $group: { _id: '$status', count: { $sum: 1 } } },
    ]),
  ]);
  const shop = Object.fromEntries(byShopStatus.map((r) => [r._id, r.count]));
  const orders = Object.fromEntries(orderRows.map((r) => [r._id, r.count]));

  const counts = { draft: 0, submitted: 0, under_review: 0, approved: 0, rejected: 0, archived: 0 };
  let total = 0;
  for (const row of byStatus) {
    if (row._id in counts) counts[row._id] = row.count;
    total += row.count;
  }

  res.json(new ApiResponse(200, {
    total,
    counts,
    shop,
    orders,
    lowStock,
    pendingApprovals: counts.submitted + counts.under_review,
    totalSellers,
    recentSubmissions: recent,
  }, 'Store stats fetched successfully'));
});

/**
 * @desc    Admin creates a product for the Macaw store
 *          (optionally under another user when sellerEmail is given)
 * @route   POST /api/v1/products/admin-create
 * @access  Private (Admin / Superadmin)
 */
const adminCreateProduct = asyncHandler(async (req, res) => {
  const {
    sellerEmail,
    name, description, shortDescription, category, price,
    comparePrice, stock, sku, brand, images, thumbnail,
    tags, variants, specifications, moreCategories,
    status, trackInventory,
    ingredients, benefits, howToUse, safetyInstructions,
  } = req.body;

  // The Admin Panel publishes under the Macaw store (the signed-in admin).
  // sellerEmail is still accepted for older callers.
  let seller = req.user;
  if (sellerEmail) {
    seller = await User.findOne({ email: String(sellerEmail).toLowerCase().trim() });
    if (!seller) throw ApiError.badRequest(`No user found with email '${sellerEmail}'`);
  }

  const cat = await Category.findById(category);
  if (!cat) throw ApiError.badRequest('Category does not exist');
  if (cat.type === 'service') throw ApiError.badRequest('This category is for services only');

  if (sku) {
    const existing = await Product.findOne({ sku: sku.toUpperCase() });
    if (existing) throw ApiError.conflict(`SKU '${sku}' already exists`);
  }

  const pageFields = productPageFields(req.body);
  const product = await Product.create({
    name, description, shortDescription, category,
    moreCategories: await otherCategories(moreCategories, category),
    seller: seller._id,
    price, comparePrice, stock, sku: sku || undefined, brand, images, thumbnail,
    tags, variants, specifications, trackInventory,
    ingredients, benefits, howToUse, safetyInstructions,
    ...pageFields,
    status: status || 'active',   // admin-created products go live immediately
    ...(status ? {} : { productStatus: 'approved' }),
  });
  if (product.otherSizes.length) await syncSizes(Product, product, []);

  await product.populate('category', 'name slug');
  return ApiResponse.created(res, {
    data: product,
    message: sellerEmail ? `Product created under ${sellerEmail}` : 'Product added to the Macaw store',
  });
});

/**
 * @desc    Add products read from a website export (WooCommerce CSV)
 * @route   POST /api/v1/products/admin-import
 * @access  Private (Admin / Superadmin)
 */
const adminImportProducts = asyncHandler(async (req, res) => {
  const { rows, status = 'draft', onExisting = 'skip', copyImages = true, dryRun = false } = req.body;
  const max = dryRun ? 200 : MAX_ROWS;
  if (!Array.isArray(rows) || !rows.length || rows.length > max) throw ApiError.badRequest(`Send 1 to ${max} products at a time`);
  if (!STATUSES.includes(status)) throw ApiError.badRequest('Products can be added as drafts or live');
  if (!['skip', 'update'].includes(onExisting)) throw ApiError.badRequest('Choose what to do with products already in the Shop');

  const data = await importProducts({ rows, status, onExisting, copyImages: copyImages !== false, dryRun: dryRun === true, userId: req.user.id });
  return ApiResponse.success(res, { data, message: dryRun ? 'File checked' : 'Products saved' });
});

/**
 * @desc    Put several products live, or move them back to drafts
 * @route   PATCH /api/v1/products/admin/bulk-status
 * @access  Private (Admin / Superadmin)
 */
const adminBulkStatus = asyncHandler(async (req, res) => {
  const { ids, status } = req.body;
  if (!['active', 'draft'].includes(status)) throw ApiError.badRequest('Choose live or draft');
  if (!Array.isArray(ids) || !ids.length || ids.length > 200 || !ids.every((id) => /^[0-9a-f]{24}$/i.test(String(id)))) {
    throw ApiError.badRequest('Choose 1 to 200 products');
  }
  const products = await Product.find({ _id: { $in: ids } });
  let changed = 0;
  const noPrice = [];
  for (const product of products) {
    if (status === 'active' && !(product.price > 0)) { noPrice.push(product.name); continue; }
    product.status = status;
    if (status === 'active') product.isActive = true;
    await product.save();
    changed += 1;
  }
  return ApiResponse.success(res, { data: { changed, noPrice }, message: `${changed} products updated` });
});

module.exports = {
  adminImportProducts,
  adminBulkStatus,
  getProducts,
  getMyProducts,
  getProduct,
  createProduct,
  adminCreateProduct,
  updateProduct,
  updateStock,
  deleteProduct,
  approveProduct,
  rejectProduct,
  getPendingProducts,
  getAllProductsAdmin,
  getStoreStatsAdmin,
};
