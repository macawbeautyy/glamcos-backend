/**
 * Razorpay webhook: records payments even when the phone closed before the
 * app could confirm them.
 *
 * Off until RAZORPAY_WEBHOOK_SECRET is set on the server (and the same secret
 * is entered for the webhook in the Razorpay dashboard). Events handled:
 *   payment.captured   — a customer's "Pay now" booking order
 *   payment_link.paid  — a partner's dues or deposit payment link
 * Every event is checked against Razorpay's signature on the raw body, and
 * recording is idempotent, so retries are harmless.
 */
const crypto = require('crypto');
const Booking = require('../models/Booking');
const { markBookingPaid } = require('../services/bookingPayments');
const money = require('../services/partnerMoney');
const logger = require('../utils/logger');

function validSignature(raw, signature, secret) {
  if (!raw || !signature || !secret) return false;
  const expected = crypto.createHmac('sha256', secret).update(raw).digest('hex');
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(String(signature), 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function handleRazorpayWebhook(req, res) {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
  if (!secret) return res.status(503).json({ success: false, message: 'Webhook not configured' });
  if (!validSignature(req.body, req.get('x-razorpay-signature'), secret)) {
    return res.status(400).json({ success: false, message: 'Invalid signature' });
  }
  let event;
  try { event = JSON.parse(req.body.toString('utf8')); } catch (_) { return res.status(400).json({ success: false }); }

  try {
    if (event.event === 'payment.captured') {
      const payment = event.payload?.payment?.entity;
      if (payment?.order_id) {
        const booking = await Booking.findOne({ razorpayOrderId: payment.order_id });
        if (booking && Math.round(booking.amount * 100) === Number(payment.amount)) {
          await markBookingPaid(booking, { paymentId: payment.id });
        }
      }
    } else if (event.event === 'payment_link.paid') {
      const link = event.payload?.payment_link?.entity;
      const providerId = link?.notes?.providerId;
      if (link?.id && providerId && Number(link.amount_paid) > 0) {
        const type = link.notes.purpose === 'deposit' ? 'deposit' : 'dues_payment';
        await money.post(providerId, {
          type, amountPaise: Number(link.amount_paid), key: `rzplink:${link.id}`, reference: link.id,
          note: type === 'deposit' ? 'Security deposit' : 'Dues paid from the Partner App',
        });
      }
    }
  } catch (err) {
    logger.error(`[Razorpay webhook] ${event.event} failed: ${err.message}`);
    return res.status(500).json({ success: false }); // Razorpay retries
  }
  return res.json({ success: true });
}

module.exports = { handleRazorpayWebhook, validSignature };
