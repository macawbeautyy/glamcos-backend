/**
 * AuditLog: who did what, to which record, when, from where, and whether it
 * worked. Written by utils/audit.js and middleware/adminAudit.js.
 *
 * Append-only: the model refuses updates and deletes, and no route edits it.
 */
const mongoose = require('mongoose');

const AuditLogSchema = new mongoose.Schema(
  {
    action:   { type: String, required: true, index: true }, // e.g. payout.approve, auth.login
    // Empty only for sign-in attempts on unknown accounts.
    actor:      { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null, index: true },
    actorRole:  { type: String, default: null },
    actorEmail: { type: String, default: null },

    targetType: { type: String, default: null },  // PayoutRequest | User | Provider | ...
    targetId:   { type: String, default: null, index: true },

    result: { type: String, enum: ['success', 'failure', 'denied'], default: 'success', index: true },
    reason: { type: String, default: null, maxlength: 500 },
    before: { type: Object, default: undefined },
    after:  { type: Object, default: undefined },

    meta:      { type: Object, default: {} },
    ip:        { type: String, default: null },
    userAgent: { type: String, default: null },
  },
  { timestamps: true }
);

AuditLogSchema.index({ createdAt: -1 });
AuditLogSchema.index({ actor: 1, createdAt: -1 });

const refuse = function (next) {
  next(new Error('Audit log entries cannot be changed or deleted.'));
};
for (const op of ['updateOne', 'updateMany', 'findOneAndUpdate', 'replaceOne', 'findOneAndReplace',
  'deleteOne', 'deleteMany', 'findOneAndDelete']) {
  AuditLogSchema.pre(op, refuse);
}
AuditLogSchema.pre('save', function markRequest(next) {
  // Tell the admin audit safety net this request already has its own entry.
  const ctx = require('../middleware/adminAudit').requestContext.getStore();
  if (ctx) ctx.ownEntry = true;
  next();
});
AuditLogSchema.pre('save', function (next) {
  if (!this.isNew) return next(new Error('Audit log entries cannot be changed.'));
  next();
});

module.exports = mongoose.model('AuditLog', AuditLogSchema);
