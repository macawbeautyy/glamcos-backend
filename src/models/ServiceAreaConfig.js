const mongoose = require('mongoose');

const serviceAreaConfigSchema = new mongoose.Schema({
  key: { type: String, default: 'launch', unique: true },
  isEnabled: { type: Boolean, default: false },
}, { timestamps: true });

module.exports = mongoose.model('ServiceAreaConfig', serviceAreaConfigSchema);
