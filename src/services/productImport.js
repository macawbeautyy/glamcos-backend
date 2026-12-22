/**
 * Adds a batch of shop products read from a website export (WooCommerce CSV).
 *
 * The Admin Panel turns the file into plain rows; this checks each row, finds
 * products that are already in the shop, copies pictures into Macaw's own
 * storage and saves. One bad row never stops the others.
 */
const Product = require('../models/Product');
const Category = require('../models/Category');
const { uploadToCloudinary } = require('../utils/cloudinaryUpload');
const { generatedTextFilters } = require('./productDetailGenerator');

const MAX_ROWS = 10;
const STATUSES = ['draft', 'active'];

const text = (v, max) => String(v ?? '').trim().slice(0, max);
const amount = (v) => (v === '' || v === null || v === undefined ? null : Number(v));
const sameName = (v) => text(v, 300).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const isWebUrl = (v) => { try { return ['http:', 'https:'].includes(new URL(v).protocol); } catch { return false; } };

/** Checks one row. Returns { fields } ready to save, or { error }. */
function readRow(row, categoryIds) {
  const name = text(row.name, 150);
  if (name.length < 3) return { error: 'The product name is missing' };
  const price = amount(row.price);
  if (!(price > 0) || !Number.isFinite(price)) return { error: 'The price is missing' };
  if (!categoryIds.has(String(row.category))) return { error: 'Choose a Shop category for this product' };

  const mrp = amount(row.comparePrice);
  const trackInventory = row.trackInventory !== false;
  const stock = Math.max(0, Math.floor(amount(row.stock) || 0));
  const weight = amount(row.weightGrams);
  const list = (v, n, max) => (Array.isArray(v) ? v : []).map((x) => text(x, max)).filter(Boolean).slice(0, n);

  return {
    fields: {
      name,
      description: text(row.description, 10000) || name,
      shortDescription: text(row.shortDescription, 250),
      category: row.category,
      moreCategories: [...new Set(list(row.moreCategories, 20, 24))].filter((id) => categoryIds.has(id) && id !== String(row.category)),
      price,
      comparePrice: mrp > price ? mrp : null,
      stock: trackInventory ? stock : 0,
      stockQuantity: trackInventory ? stock : 0,
      trackInventory,
      sku: text(row.sku, 60).toUpperCase() || undefined,
      brand: text(row.brand, 80) || null,
      tags: list(row.tags, 20, 40),
      specifications: (Array.isArray(row.specifications) ? row.specifications : [])
        .map((s) => ({ key: text(s?.key, 60), value: text(s?.value, 200) }))
        .filter((s) => s.key && s.value).slice(0, 20),
      benefits: text(row.benefits, 3000) || null,
      activeIngredients: text(row.activeIngredients, 3000) || null,
      howToUse: text(row.howToUse, 3000) || null,
      hairType: list(row.hairType, 10, 40),
      ...(weight > 0 ? { weight: { value: weight, unit: 'g' } } : {}),
      ...(row.isFeatured === true ? { isFeatured: true } : {}),
    },
    images: list(row.images, 10, 1000).filter(isWebUrl),
  };
}

/** The product this row is about, if the shop already has it. */
async function findExisting(row, fields) {
  // The person importing said which Shop product this is.
  if (/^[0-9a-f]{24}$/i.test(String(row.productId || ''))) {
    const chosen = await Product.findById(row.productId);
    if (chosen) return chosen;
  }
  const externalId = text(row.externalId, 80);
  if (externalId) {
    const byId = await Product.findOne({ externalId });
    if (byId) return byId;
  }
  if (fields.sku) {
    const bySku = await Product.findOne({ sku: fields.sku });
    if (bySku) return bySku;
  }
  // Products typed in by hand have no code, so compare the name as well.
  const words = sameName(fields.name).split(' ').map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const byName = await Product.find({ name: new RegExp(`^[^\\p{L}\\p{N}]*${words.join('[^\\p{L}\\p{N}]+')}[^\\p{L}\\p{N}]*$`, 'iu') }).limit(2);
  return byName.length === 1 ? byName[0] : null;
}

/**
 * Standard texts the old "Auto-fill Details" button wrote are not this
 * product's real ingredients or claims, so correcting a product removes them.
 */
function dropGeneratedText(product, filled) {
  for (const { field, match, empty } of generatedTextFilters()) {
    const now = product[field];
    if (filled[field] === undefined && now && (match instanceof RegExp ? match.test(now) : match.$in.includes(now))) filled[field] = empty;
  }
}

/**
 * Copies pictures into Macaw's storage. The storage service fetches the link
 * itself, so this server never opens an address from the file. A picture that
 * cannot be copied keeps its website link.
 */
async function copyPictures(urls, userId, state) {
  let kept = 0;
  const images = await Promise.all(urls.map(async (url) => {
    const link = url.replace(/^http:/, 'https:'); // phones refuse plain http pictures
    if (!state.copyImages || state.storageDown) { kept += 1; return link; }
    try {
      return await uploadToCloudinary(url, 'picture.jpg', userId, 'image', 'products');
    } catch (e) {
      const code = e?.response?.status || e.statusCode;
      if ([401, 403, 503].includes(code)) state.storageDown = true;
      kept += 1;
      return link;
    }
  }));
  return { images, kept };
}

async function importProducts({ rows: sent, status, onExisting, copyImages, dryRun, userId }) {
  const ids = (await Category.find({ type: { $in: ['product', 'both'] } }).select('_id').lean()).map((c) => String(c._id));
  const categoryIds = new Set(ids);
  const state = { copyImages, storageDown: false };
  const results = [];
  const rows = sent.map((r) => (r && typeof r === 'object' ? r : {}));

  for (const row of rows) {
    const out = { ref: text(row.ref, 80), name: text(row.name, 150) };
    results.push(out);
    try {
      const { fields, images, error } = readRow(row, categoryIds);
      // The first look happens before categories are chosen, so it only reports matches.
      if (dryRun) {
        const found = await findExisting(row, { name: out.name, sku: text(row.sku, 60).toUpperCase() });
        Object.assign(out, found ? { result: 'exists', id: found._id, existingName: found.name } : { result: 'new' });
        continue;
      }
      if (error) { Object.assign(out, { result: 'failed', message: error }); continue; }

      const existing = await findExisting(row, fields);
      if (existing && onExisting !== 'update') {
        Object.assign(out, { result: 'skipped', id: existing._id, message: 'Already in the Shop' });
        continue;
      }
      const externalId = text(row.externalId, 80) || undefined;
      if (existing && externalId && existing.externalId && existing.externalId !== externalId) {
        Object.assign(out, { result: 'failed', message: `${existing.name} already belongs to another website product` });
        continue;
      }
      const pictures = await copyPictures(images, userId, state);
      if (pictures.images.length) Object.assign(fields, { images: pictures.images, thumbnail: pictures.images[0] });
      out.picturesOnWebsite = pictures.kept;

      if (existing) {
        const oldCategories = [existing.category, ...(existing.moreCategories || [])];
        // Keep whether it is live, and keep details the file leaves empty.
        const filled = Object.fromEntries(Object.entries(fields).filter(([k, v]) => k === 'comparePrice'
          || !(v === null || v === undefined || v === '' || (Array.isArray(v) && !v.length))));
        if (!text(row.description, 20)) delete filled.description;
        // The website does not count this product, so the Shop's own count stays.
        if (!fields.trackInventory) ['trackInventory', 'stock', 'stockQuantity'].forEach((k) => delete filled[k]);
        dropGeneratedText(existing, filled);
        existing.set({ ...filled, ...(externalId ? { externalId } : {}) });
        await existing.save();
        for (const id of oldCategories) await Product.recountCategory(id);
        Object.assign(out, { result: 'updated', id: existing._id });
      } else {
        const made = await Product.create({ ...fields, externalId, seller: userId, status });
        Object.assign(out, { result: 'added', id: made._id });
      }
    } catch (e) {
      const first = e?.errors && Object.values(e.errors)[0]?.message;
      Object.assign(out, { result: 'failed', message: first || (e.code === 11000 ? 'This product is already in the Shop' : 'Could not be saved') });
    }
  }
  return { results, storageDown: state.storageDown };
}

module.exports = { importProducts, MAX_ROWS, STATUSES };
