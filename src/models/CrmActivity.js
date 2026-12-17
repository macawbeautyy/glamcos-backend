/**
 * Timeline of a CRM lead: notes, calls, status changes, assignments.
 * Append-only, like the audit log: entries are never edited or deleted.
 */
const mongoose = require('mongoose');

const TYPES = ['created', 'note', 'call', 'whatsapp', 'email', 'meeting', 'status', 'assign', 'follow_up', 'source_update'];

const CrmActivitySchema = new mongoose.Schema({
  lead: { type: mongoose.Schema.Types.ObjectId, ref: 'CrmLead', required: true, index: true },
  type: { type: String, enum: TYPES, required: true },
  text: { type: String, trim: true, default: '', maxlength: 2000 },
  from: { type: String, default: null },
  to: { type: String, default: null },
  actor: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  actorName: { type: String, default: '' },
}, { timestamps: { createdAt: true, updatedAt: false } });

CrmActivitySchema.index({ lead: 1, createdAt: -1 });

function refuse(next) { next(new Error('CRM timeline entries cannot be changed or deleted.')); }
['updateOne', 'updateMany', 'findOneAndUpdate', 'replaceOne', 'deleteOne', 'deleteMany', 'findOneAndDelete']
  .forEach((op) => CrmActivitySchema.pre(op, refuse));

module.exports = mongoose.model('CrmActivity', CrmActivitySchema);
module.exports.TYPES = TYPES;
