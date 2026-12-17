/**
 * A transfer of money from Macaw to a service partner's bank.
 *
 * Maker-checker: one person creates the payout run, a different person
 * approves each payout, and a different person again (or the creator, never
 * the approver) marks it paid with the bank reference. The amount is taken
 * off the partner's balance when the payout is created, so it can't be paid
 * twice; cancelling puts it back.
 */
const mongoose = require('mongoose');

const PartnerPayoutSchema = new mongoose.Schema({
  provider: { type: mongoose.Schema.Types.ObjectId, ref: 'Provider', required: true, index: true },
  amountPaise: { type: Number, required: true, min: 1 },
  status: { type: String, enum: ['pending_approval', 'approved', 'paid', 'cancelled'], default: 'pending_approval', index: true },
  bank: {
    accountHolderName: String,
    bankName: String,
    accountNumberLast4: String,
    ifscCode: String,
  },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  approvedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  approvedAt: { type: Date, default: null },
  paidBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  paidAt: { type: Date, default: null },
  reference: { type: String, trim: true, default: '' },
  cancelledBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  cancelReason: { type: String, trim: true, default: '' },
}, { timestamps: true });

PartnerPayoutSchema.index({ status: 1, createdAt: -1 });

module.exports = mongoose.model('PartnerPayout', PartnerPayoutSchema);
