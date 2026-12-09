const mongoose = require('mongoose');
const { isValidPolygon } = require('../utils/polygon');

const serviceAreaSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true, maxlength: 80 },
  boundary: {
    type: mongoose.Schema.Types.Mixed,
    required: true,
    validate: {
      validator: isValidPolygon,
      message: 'Boundary must be a valid Polygon with contained, non-intersecting holes.',
    },
  },
  isActive: { type: Boolean, default: false, index: true },
}, { timestamps: true });

module.exports = mongoose.model('ServiceArea', serviceAreaSchema);
