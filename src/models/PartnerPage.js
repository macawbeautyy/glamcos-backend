/**
 * PartnerPage — the "Become a Macaw Professional" page shown in the customer
 * app. A single document, edited from the Admin Panel. Empty fields fall
 * back to the defaults in config/partnerPage.js.
 */
const mongoose = require('mongoose');

const PartnerPageSchema = new mongoose.Schema(
  {
    key:       { type: String, default: 'global', unique: true },
    content:   { type: mongoose.Schema.Types.Mixed, default: {} },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true, minimize: false },
);

PartnerPageSchema.statics.get = async function get() {
  let doc = await this.findOne({ key: 'global' });
  if (!doc) {
    try {
      doc = await this.create({ key: 'global' });
    } catch (err) {
      if (err.code !== 11000) throw err;
      doc = await this.findOne({ key: 'global' });
    }
  }
  return doc;
};

module.exports = mongoose.model('PartnerPage', PartnerPageSchema);
