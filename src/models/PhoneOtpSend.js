const mongoose = require('mongoose');

// One record per code sent, kept for an hour, to stop a number being flooded
// (and the bill running up).
const PhoneOtpSendSchema = new mongoose.Schema({
  phone: { type: String, required: true, index: true },
  at: { type: Date, default: Date.now, expires: 3600 },
});

module.exports = mongoose.model('PhoneOtpSend', PhoneOtpSendSchema);
