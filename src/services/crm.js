/**
 * Keeps the CRM (CrmLead) in step with the forms enquiries arrive through.
 *
 * - attachSource(schema, source) is called by each source model before it is
 *   compiled. A new source record creates its lead; a status change made on
 *   the older admin pages is mirrored onto the lead.
 * - backfill() copies source records from before the CRM existed. It runs
 *   once per process, on the first CRM read, and is safe to repeat.
 * - sourceStatusFor() gives the status written back to the source record when
 *   the team moves a lead, so the customer's own "my enquiries" view stays right.
 *
 * None of this ever blocks or fails the customer's request: errors are logged.
 */
const logger = require('../utils/logger');

const MAPPERS = {
  franchise: (d) => ({
    subject: d.franchiseName || 'Franchise enquiry',
    details: { budget: d.budget || '', timeline: d.timeline || '', franchiseId: d.franchiseId || '' },
  }),
  salon_space: (d) => ({
    subject: d.spaceTitle || 'Salon space enquiry',
    details: { intent: d.intent || '', spaceId: d.spaceId || '' },
  }),
};

const SOURCE_MODELS = {
  franchise: () => require('../models/FranchiseInquiry'),
  salon_space: () => require('../models/SalonSpaceInquiry'),
};

// Source records only know new / contacted / closed.
const fromSourceStatus = (s) => (s === 'contacted' ? 'contacted' : s === 'closed' ? 'closed' : 'new');
function sourceStatusFor(leadStatus) {
  if (leadStatus === 'new') return 'new';
  if (['won', 'lost', 'closed'].includes(leadStatus)) return 'closed';
  return 'contacted';
}

function leadFields(source, doc) {
  const base = {
    source,
    sourceId: doc._id,
    name: String(doc.name || 'Unknown').slice(0, 120),
    phone: String(doc.phone || '').slice(0, 20),
    email: String(doc.email || '').toLowerCase().slice(0, 160),
    city: String(doc.city || '').slice(0, 80),
    message: String(doc.message || '').slice(0, 2000),
    customer: doc.user || null,
    status: fromSourceStatus(doc.status),
    ...MAPPERS[source](doc),
  };
  if (doc.createdAt) { base.createdAt = doc.createdAt; base.lastActivityAt = doc.createdAt; }
  if (base.status === 'closed') base.closedAt = doc.updatedAt || doc.createdAt || new Date();
  return base;
}

async function captureSource(source, doc) {
  const CrmLead = require('../models/CrmLead');
  const CrmActivity = require('../models/CrmActivity');
  const fields = leadFields(source, doc);
  const res = await CrmLead.updateOne(
    { source, sourceId: doc._id },
    { $setOnInsert: fields },
    { upsert: true, timestamps: false },
  );
  if (res.upsertedId) {
    await CrmActivity.create({ lead: res.upsertedId, type: 'created', text: `Came in through the ${source.replace('_', ' ')} form` });
  }
}

async function mirrorSourceStatus(source, doc) {
  if (!doc) return;
  const CrmLead = require('../models/CrmLead');
  const CrmActivity = require('../models/CrmActivity');
  const lead = await CrmLead.findOne({ source, sourceId: doc._id });
  if (!lead) return captureSource(source, doc);
  const target = fromSourceStatus(doc.status);
  // Leave the lead alone when the source still agrees with it.
  if (sourceStatusFor(lead.status) === doc.status) return;
  const from = lead.status;
  lead.status = target;
  lead.closedAt = target === 'closed' ? new Date() : null;
  lead.lastActivityAt = new Date();
  await lead.save();
  await CrmActivity.create({ lead: lead._id, type: 'source_update', from, to: target, text: 'Changed on the older enquiries page' });
}

function attachSource(schema, source) {
  schema.post('save', function onSave(doc) {
    // `this.$locals.crmNew` is set in pre('save') so only creations are captured here.
    if (!doc.$locals?.crmNew) return;
    captureSource(source, doc).catch((err) => logger.error(`CRM capture (${source}) failed: ${err.message}`));
  });
  schema.pre('save', function markNew(next) {
    this.$locals.crmNew = this.isNew;
    next();
  });
  schema.post('findOneAndUpdate', async function onUpdate(doc) {
    try {
      const fresh = doc ? await this.model.findById(doc._id).lean() : null;
      await mirrorSourceStatus(source, fresh);
    } catch (err) {
      logger.error(`CRM status mirror (${source}) failed: ${err.message}`);
    }
  });
}

let backfillPromise = null;
function backfill() {
  if (!backfillPromise) {
    backfillPromise = (async () => {
      const CrmLead = require('../models/CrmLead');
      let added = 0;
      for (const [source, getModel] of Object.entries(SOURCE_MODELS)) {
        const Model = getModel();
        const known = new Set((await CrmLead.distinct('sourceId', { source })).map(String));
        const missing = (await Model.find().lean()).filter((d) => !known.has(String(d._id)));
        for (const doc of missing) { await captureSource(source, doc); added += 1; }
      }
      if (added) logger.info(`CRM backfill added ${added} enquiries`);
      return added;
    })().catch((err) => { backfillPromise = null; throw err; });
  }
  return backfillPromise;
}

/** Writes the lead's status back to its source record; notifies the customer like the old pages did. */
async function syncSourceStatus(lead) {
  const getModel = SOURCE_MODELS[lead.source];
  if (!getModel || !lead.sourceId) return;
  const Model = getModel();
  const status = sourceStatusFor(lead.status);
  const res = await Model.updateOne({ _id: lead.sourceId, status: { $ne: status } }, { $set: { status } });
  if (!res.modifiedCount) return;
  const doc = await Model.findById(lead.sourceId).lean();
  if (doc?.user) {
    const { Notif } = require('./notifications');
    Notif.inquiryStatusUpdated(doc.user, { subject: doc.franchiseName || doc.spaceTitle, status }).catch(() => {});
  }
}

module.exports = { attachSource, backfill, syncSourceStatus, sourceStatusFor, _resetBackfill: () => { backfillPromise = null; } };
