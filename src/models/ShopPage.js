const mongoose = require('mongoose');

const { ObjectId } = mongoose.Schema.Types;

// A tile that opens a set of products: a concern or an ingredient.
const TileSchema = new mongoose.Schema({
  key:      { type: String, required: true, trim: true, maxlength: 60 },
  name:     { type: String, required: true, trim: true, maxlength: 40 },
  image:    { type: String, trim: true, default: '' },
  color:    { type: String, trim: true, default: '#8125A9', match: /^#[0-9a-f]{6}$/i },
  words:    [{ type: String, trim: true, maxlength: 40 }],
  products: [{ type: ObjectId, ref: 'Product' }], // shown as well, whatever their name
  isActive: { type: Boolean, default: true },
}, { _id: false });

const ReelSchema = new mongoose.Schema({
  key:      { type: String, required: true, trim: true, maxlength: 60 },
  title:    { type: String, required: true, trim: true, maxlength: 60 },
  video:    { type: String, required: true, trim: true },
  cover:    { type: String, trim: true, default: '' },
  products: [{ type: ObjectId, ref: 'Product' }],
  isActive: { type: Boolean, default: true },
}, { _id: false });

/** One document: everything on the Shop homepage that the Admin Panel edits as a list. */
const ShopPageSchema = new mongoose.Schema({
  key: { type: String, default: 'shop', unique: true },
  show: {
    concerns:    { type: Boolean, default: true },
    reels:       { type: Boolean, default: true },
    ingredients: { type: Boolean, default: true },
    trust:       { type: Boolean, default: true },
    help:        { type: Boolean, default: true },
  },
  concerns:    { type: [TileSchema], default: undefined },
  ingredients: { type: [TileSchema], default: undefined },
  reels:       [ReelSchema],
  trust: { title: { type: String, trim: true, maxlength: 80 }, points: { type: [{ type: String, trim: true, maxlength: 40 }], default: undefined } },
  help:  { title: { type: String, trim: true, maxlength: 40 }, line: { type: String, trim: true, maxlength: 80 } },
  updatedBy: { type: ObjectId, ref: 'User', default: null },
}, { timestamps: true });

module.exports = mongoose.model('ShopPage', ShopPageSchema);
