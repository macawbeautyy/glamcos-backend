const mongoose = require('mongoose');

const ServiceCartItemSchema = new mongoose.Schema({
  service: { type: mongoose.Schema.Types.ObjectId, ref: 'Service', required: true },
  quantity: { type: Number, min: 1, max: 10, default: 1 },
  unitPrice: { type: Number, min: 0, required: true },
  city: { type: String, trim: true, maxlength: 80, default: '' },
  gender: { type: String, enum: ['women', 'men', 'both'], default: 'both' },
  addedAt: { type: Date, default: Date.now },
});

const ServiceCartSchema = new mongoose.Schema({
  user: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    unique: true,
  },
  items: { type: [ServiceCartItemSchema], default: [] },
}, { timestamps: true });

module.exports = mongoose.model('ServiceCart', ServiceCartSchema);
