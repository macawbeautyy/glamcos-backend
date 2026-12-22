/**
 * Every rupee between Macaw and a service partner, one row per movement.
 * Amounts are signed paise from the partner's side: + Macaw owes them more,
 * - they owe Macaw more. Rows are never edited or deleted; mistakes are fixed
 * with a new adjustment or reversal row. `key` makes each event post once.
 *
 *   earning       + partner's earning on a job the customer paid online
 *   cash_dues     - Macaw's share of a job the partner was paid for in cash
 *   payout        - money Macaw sent to the partner's bank
 *   payout_cancel + a payout that was cancelled before it was paid
 *   dues_payment  + money the partner paid Macaw from the Partner App
 *   deposit       + security deposit paid (deposit bucket, not balance)
 *   deposit_refund- deposit returned (deposit bucket)
 *   adjustment    ± a correction by finance, with a reason
 *   reversal      ± undoes an earlier row (e.g. refund after the job)
 *   cancel_fee    - fee for cancelling a booking after setting off
 */
const mongoose = require('mongoose');

const TYPES = ['earning', 'cash_dues', 'payout', 'payout_cancel', 'dues_payment', 'deposit', 'deposit_refund', 'adjustment', 'reversal', 'cancel_fee'];
const DEPOSIT_TYPES = new Set(['deposit', 'deposit_refund']);

const PartnerLedgerEntrySchema = new mongoose.Schema({
  provider: { type: mongoose.Schema.Types.ObjectId, ref: 'Provider', required: true, index: true },
  type: { type: String, enum: TYPES, required: true },
  amountPaise: { type: Number, required: true },
  bucket: { type: String, enum: ['balance', 'deposit'], default: 'balance' },
  key: { type: String, required: true, unique: true },
  booking: { type: mongoose.Schema.Types.ObjectId, ref: 'Booking', default: null },
  payout: { type: mongoose.Schema.Types.ObjectId, ref: 'PartnerPayout', default: null },
  availableAt: { type: Date, default: null }, // earnings are held until this time
  note: { type: String, trim: true, default: '', maxlength: 300 },
  reference: { type: String, trim: true, default: '' }, // payment id, bank reference
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
}, { timestamps: { createdAt: true, updatedAt: false } });

PartnerLedgerEntrySchema.index({ provider: 1, createdAt: -1 });
PartnerLedgerEntrySchema.index({ provider: 1, availableAt: 1 });

function refuse(next) { next(new Error('Ledger entries cannot be changed or deleted.')); }
['updateOne', 'updateMany', 'findOneAndUpdate', 'replaceOne', 'deleteOne', 'deleteMany', 'findOneAndDelete']
  .forEach((op) => PartnerLedgerEntrySchema.pre(op, refuse));
PartnerLedgerEntrySchema.pre('save', function onlyNew(next) {
  if (!this.isNew) return next(new Error('Ledger entries cannot be changed.'));
  next();
});

module.exports = mongoose.model('PartnerLedgerEntry', PartnerLedgerEntrySchema);
module.exports.TYPES = TYPES;
module.exports.DEPOSIT_TYPES = DEPOSIT_TYPES;
