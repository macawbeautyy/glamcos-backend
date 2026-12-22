const mongoose = require('mongoose');
const ApiError = require('./ApiError');

/** The parts of a product's page that hold pictures or lists, edited in the Admin Panel. */
const PAGE_FIELDS = ['keyIngredients', 'steps', 'faqs', 'aboutImage', 'video', 'otherSizes'];

const text = (value, max, what) => {
  const s = String(value ?? '').trim();
  if (s.length > max) throw ApiError.badRequest(`${what} is too long. Use up to ${max} letters.`);
  return s;
};
// Phones refuse plain http in store builds, so live links must be https.
const link = (value, what) => {
  const url = String(value ?? '').trim();
  if (!url) return '';
  const ok = process.env.NODE_ENV === 'production' ? /^https:\/\/\S+$/i : /^https?:\/\/\S+$/i;
  if (!ok.test(url) || url.length > 1000) throw ApiError.badRequest(`${what} must be a link that starts with https://`);
  return url;
};
const list = (value, max, what) => {
  if (!Array.isArray(value)) throw ApiError.badRequest(`${what} could not be read.`);
  if (value.length > max) throw ApiError.badRequest(`${what}: add up to ${max}.`);
  return value;
};

/** Checks and tidies the product page parts present in `body`; other parts are left out. */
function productPageFields(body, productId) {
  const out = {};
  if (body.keyIngredients !== undefined) {
    out.keyIngredients = list(body.keyIngredients, 8, 'Key ingredients').map((x) => {
      const name = text(x?.name, 40, 'An ingredient name');
      if (!name) throw ApiError.badRequest('Enter a name for each key ingredient.');
      return { name, text: text(x.text, 160, 'An ingredient line'), image: link(x.image, 'An ingredient picture') };
    });
  }
  if (body.steps !== undefined) {
    out.steps = list(body.steps, 8, 'How to use steps').map((x) => {
      const line = text(x?.text, 200, 'A step');
      if (!line) throw ApiError.badRequest('Write what to do in each step.');
      return { text: line, image: link(x.image, 'A step picture') };
    });
  }
  if (body.faqs !== undefined) {
    out.faqs = list(body.faqs, 15, 'Questions').map((x) => {
      const question = text(x?.question, 200, 'A question');
      const answer = text(x?.answer, 1500, 'An answer');
      if (!question || !answer) throw ApiError.badRequest('Each question needs an answer.');
      return { question, answer };
    });
  }
  if (body.aboutImage !== undefined) out.aboutImage = link(body.aboutImage, 'The picture beside the description');
  if (body.video !== undefined) out.video = link(body.video, 'The video');
  if (body.otherSizes !== undefined) {
    out.otherSizes = [...new Set(list(body.otherSizes, 6, 'Other sizes').map((x) => String(x?._id || x)))]
      .filter((id) => mongoose.isValidObjectId(id) && id !== String(productId || ''));
  }
  return out;
}

/** Sizes point at each other: after one is saved, bring the rest of its set in line. */
async function syncSizes(Product, product, before) {
  const id = String(product._id);
  const now = product.otherSizes.map(String);
  const set = [id, ...now];
  for (const member of now) {
    // The member leaves any older set it was in.
    await Product.updateMany({ _id: { $nin: set }, otherSizes: member }, { $pull: { otherSizes: member } });
    await Product.updateOne({ _id: member }, { otherSizes: set.filter((x) => x !== member) });
  }
  const left = before.map(String).filter((x) => !now.includes(x));
  if (left.length) await Product.updateMany({ _id: { $in: left } }, { $pull: { otherSizes: { $in: set } } });
}

module.exports = { PAGE_FIELDS, productPageFields, syncSizes };
