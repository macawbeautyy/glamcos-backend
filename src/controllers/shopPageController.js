const crypto       = require('crypto');
const mongoose     = require('mongoose');
const asyncHandler = require('../utils/asyncHandler');
const ApiError     = require('../utils/ApiError');
const ApiResponse  = require('../utils/ApiResponse');
const ShopPage     = require('../models/ShopPage');
const defaults     = require('../config/shopPage');

const LIMITS = { concerns: 20, ingredients: 30, reels: 40 };

const read = async () => {
  const saved = await ShopPage.findOne({ key: 'shop' }).lean();
  const tiles = (list) => list.map((tile) => ({ image: '', products: [], isActive: true, ...tile }));
  return {
    show:        { ...defaults.show, ...saved?.show },
    concerns:    tiles(saved?.concerns || defaults.concerns),
    ingredients: tiles(saved?.ingredients || defaults.ingredients),
    reels:       saved?.reels || [],
    trust:       { title: saved?.trust?.title || defaults.trust.title, points: saved?.trust?.points || defaults.trust.points },
    help:        { ...defaults.help, ...saved?.help },
  };
};

// Phones refuse plain http in store builds, so live links must be https.
const link = (value, what, required) => {
  const url = String(value || '').trim();
  if (!url && !required) return '';
  const ok = process.env.NODE_ENV === 'production' ? /^https:\/\/\S+$/i : /^https?:\/\/\S+$/i;
  if (!ok.test(url) || url.length > 1000) throw ApiError.badRequest(`${what} must be a link that starts with https://`);
  return url;
};
const texts = (list, max) => [...new Set((Array.isArray(list) ? list : []).map((x) => String(x || '').trim()).filter(Boolean))].slice(0, max);
const ids = (list) => texts(list, 100).filter((id) => mongoose.isValidObjectId(id));
const keyed = (list) => {
  const used = new Set();
  return list.map((item) => {
    let key = String(item.key || '').trim();
    if (!key || used.has(key)) key = crypto.randomBytes(6).toString('hex');
    used.add(key);
    return { ...item, key };
  });
};

const tile = (item) => {
  const name = String(item?.name || '').trim();
  if (!name) throw ApiError.badRequest('Enter a name.');
  return {
    key: item.key, name, color: item.color || undefined, isActive: item.isActive !== false,
    image: link(item.image, 'The picture'), words: texts(item.words, 20), products: ids(item.products),
  };
};
const reel = (item) => {
  const title = String(item?.title || '').trim();
  if (!title) throw ApiError.badRequest('Enter a title for the reel.');
  const video = link(item.video, 'The video', true);
  // Cloudinary makes a still of any video when the ending is .jpg.
  const still = /res\.cloudinary\.com\/.+\/video\/upload\//i.test(video) ? video.replace(/\.\w{2,4}(\?.*)?$/, '.jpg') : '';
  return { key: item.key, title, video, cover: link(item.cover, 'The cover picture') || still, products: ids(item.products).slice(0, 5), isActive: item.isActive !== false };
};

// GET /api/v1/shop-page: what the app shows
exports.getShopPage = asyncHandler(async (req, res) => {
  const page = await read();
  const live = (list, on) => (on ? list.filter((item) => item.isActive !== false) : []);
  return ApiResponse.success(res, {
    data: {
      ...page,
      concerns: live(page.concerns, page.show.concerns),
      ingredients: live(page.ingredients, page.show.ingredients),
      reels: live(page.reels, page.show.reels),
    },
    message: 'Shop page fetched',
  });
});

// GET /api/v1/shop-page/admin: with hidden items too
exports.getShopPageAdmin = asyncHandler(async (req, res) => (
  ApiResponse.success(res, { data: await read(), message: 'Shop page fetched' })
));

// PUT /api/v1/shop-page/admin: replaces only the parts that are sent
exports.updateShopPage = asyncHandler(async (req, res) => {
  const set = {};
  Object.entries({ concerns: tile, ingredients: tile, reels: reel }).forEach(([part, clean]) => {
    const list = req.body[part];
    if (list === undefined) return;
    if (!Array.isArray(list)) throw ApiError.badRequest(`${part} must be a list.`);
    if (list.length > LIMITS[part]) throw ApiError.badRequest(`You can add up to ${LIMITS[part]}.`);
    set[part] = keyed(list.map(clean));
  });
  if (req.body.show) {
    Object.keys(defaults.show).forEach((part) => { if (typeof req.body.show[part] === 'boolean') set[`show.${part}`] = req.body.show[part]; });
  }
  if (req.body.trust) {
    set.trust = { title: String(req.body.trust.title || '').trim(), points: texts(req.body.trust.points, 4) };
    if (!set.trust.title) throw ApiError.badRequest('Enter the trust line.');
  }
  if (req.body.help) {
    set.help = { title: String(req.body.help.title || '').trim(), line: String(req.body.help.line || '').trim() };
    if (!set.help.title) throw ApiError.badRequest('Enter the help title.');
  }
  if (Object.keys(set).length === 0) throw ApiError.badRequest('Nothing to save.');
  await ShopPage.findOneAndUpdate({ key: 'shop' }, { $set: { ...set, updatedBy: req.user._id } }, { upsert: true, runValidators: true, setDefaultsOnInsert: true });
  return ApiResponse.success(res, { data: await read(), message: 'Shop page saved' });
});
