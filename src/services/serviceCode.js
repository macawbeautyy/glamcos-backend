/**
 * Each customer has one fixed 4-digit service code (like a ride OTP), shown
 * in their app. The professional enters it to finish a job, which proves the
 * customer was there.
 *
 * Because the code stays the same, a professional who served the customer
 * before already knows it. So the code is only one of the checks:
 * - a job can only be finished by the professional who accepted it, after
 *   starting it (and, for home visits, after the GPS-checked "reached" step);
 * - wrong guesses are limited per booking (MAX_ATTEMPTS), then support must help;
 * - the customer can change their code at any time in the app;
 * - online earnings are held for some days, so a false completion reported
 *   by the customer can be reversed before any payout.
 */
const crypto = require('crypto');
const User = require('../models/User');
const Booking = require('../models/Booking');

const MAX_ATTEMPTS = 5;
const ACTIVE = ['confirmed', 'in-progress', 'in_progress', 'reached'];
const newCode = () => String(crypto.randomInt(0, 10000)).padStart(4, '0');

/** The customer's code, created the first time it is needed. */
async function codeFor(userId) {
  const user = await User.findById(userId).select('+serviceCode').lean();
  if (!user) return null;
  if (user.serviceCode) return user.serviceCode;
  const code = newCode();
  await User.updateOne({ _id: userId, serviceCode: { $in: [null, ''] } }, { $set: { serviceCode: code } });
  const fresh = await User.findById(userId).select('+serviceCode').lean();
  return fresh?.serviceCode || code;
}

/** Give the customer a new code; their active bookings use it from now on. */
async function changeCode(userId) {
  let code = newCode();
  const current = await User.findById(userId).select('+serviceCode').lean();
  while (current?.serviceCode === code) code = newCode();
  await User.updateOne({ _id: userId }, { $set: { serviceCode: code } });
  await Booking.updateMany({ user: userId, status: { $in: ACTIVE } }, { $set: { completionCode: code, completionCodeAttempts: 0 } });
  return code;
}

/**
 * Check a code for a booking. Returns { ok } or { ok: false, locked, left }.
 * Counts wrong attempts; after MAX_ATTEMPTS the booking is locked for codes.
 */
async function checkCode(bookingId, given) {
  const booking = await Booking.findById(bookingId).select('+completionCode +completionCodeAttempts user').lean();
  if (!booking) return { ok: false, locked: false, left: 0 };
  const expected = booking.completionCode || await codeFor(booking.user);
  const attempts = booking.completionCodeAttempts || 0;
  if (attempts >= MAX_ATTEMPTS) return { ok: false, locked: true, left: 0 };
  const g = String(given || '').trim();
  const match = g.length === 4 && expected
    && crypto.timingSafeEqual(Buffer.from(g), Buffer.from(String(expected)));
  if (match) return { ok: true };
  const updated = await Booking.findOneAndUpdate(
    { _id: bookingId }, { $inc: { completionCodeAttempts: 1 } }, { new: true },
  ).select('+completionCodeAttempts').lean();
  const used = updated?.completionCodeAttempts || attempts + 1;
  return { ok: false, locked: used >= MAX_ATTEMPTS, left: Math.max(0, MAX_ATTEMPTS - used) };
}

module.exports = { codeFor, changeCode, checkCode, MAX_ATTEMPTS, ACTIVE };
