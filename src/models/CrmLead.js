/**
 * One row per enquiry or lead, whatever form it came from.
 *
 * Website and app forms keep their own collections (FranchiseInquiry,
 * SalonSpaceInquiry, ...). Each new record there is copied here once
 * (services/crm.js) so the team works from one list with owners, follow-ups
 * and a timeline. `source` + `sourceId` link back to the original record.
 */
const mongoose = require('mongoose');

// closed = closed without a recorded outcome (e.g. on the older enquiry pages).
const STATUSES = ['new', 'contacted', 'follow_up', 'qualified', 'won', 'lost', 'closed'];
const OPEN_STATUSES = ['new', 'contacted', 'follow_up', 'qualified'];
const SOURCES = ['franchise', 'salon_space', 'partner_lead', 'partner_application', 'support', 'manual'];
const PRIORITIES = ['low', 'normal', 'high'];

const CrmLeadSchema = new mongoose.Schema({
  source: { type: String, enum: SOURCES, required: true },
  sourceId: { type: mongoose.Schema.Types.ObjectId, default: null },

  name: { type: String, trim: true, required: true, maxlength: 120 },
  phone: { type: String, trim: true, default: '', maxlength: 20 },
  email: { type: String, trim: true, lowercase: true, default: '', maxlength: 160 },
  city: { type: String, trim: true, default: '', maxlength: 80 },
  subject: { type: String, trim: true, default: '', maxlength: 160 }, // e.g. the franchise or space asked about
  message: { type: String, trim: true, default: '', maxlength: 2000 },
  details: { type: mongoose.Schema.Types.Mixed, default: {} },        // small source-specific facts (budget, intent)
  customer: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },

  status: { type: String, enum: STATUSES, default: 'new' },
  priority: { type: String, enum: PRIORITIES, default: 'normal' },
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  followUpAt: { type: Date, default: null },
  lostReason: { type: String, trim: true, default: '', maxlength: 300 },
  closedAt: { type: Date, default: null },
  lastActivityAt: { type: Date, default: Date.now },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
}, { timestamps: true });

CrmLeadSchema.index(
  { source: 1, sourceId: 1 },
  { unique: true, partialFilterExpression: { sourceId: { $type: 'objectId' } } },
);
CrmLeadSchema.index({ status: 1, createdAt: -1 });
CrmLeadSchema.index({ owner: 1, status: 1, followUpAt: 1 });
CrmLeadSchema.index({ phone: 1 });

module.exports = mongoose.model('CrmLead', CrmLeadSchema);
module.exports.STATUSES = STATUSES;
module.exports.OPEN_STATUSES = OPEN_STATUSES;
module.exports.SOURCES = SOURCES;
module.exports.PRIORITIES = PRIORITIES;
