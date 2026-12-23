const mongoose = require('mongoose');

const PhoneOtpChallengeSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true },
  phone: { type: String, required: true, index: true },
  otpHash: { type: String, required: true, select: false },
  attempts: { type: Number, default: 0 },
  channel: { type: String, enum: ['whatsapp', 'sms'], default: 'whatsapp' },
  lastSentAt: { type: Date, required: true },
  expiresAt: { type: Date, required: true, expires: 0 },
});

module.exports = mongoose.model('PhoneOtpChallenge', PhoneOtpChallengeSchema);
