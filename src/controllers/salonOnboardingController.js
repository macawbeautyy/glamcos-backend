/**
 * Salon registration in the Partner app.
 *
 * A salon request approved in the Admin Panel opens a draft SalonPartner for
 * that phone. The owner proves the phone with an OTP (same application token
 * as professionals), fills the sections, uploads their ID and submits. An
 * admin then approves it in Salon partners, and the next sign-in (or the
 * status screen's refresh) hands over a normal session for the dashboard.
 */
const SalonPartner = require('../models/SalonPartner');
const PartnerLead = require('../models/PartnerLead');
const ApiError = require('../utils/ApiError');
const ApiResponse = require('../utils/ApiResponse');
const asyncHandler = require('../utils/asyncHandler');
const docs = require('../services/partnerDocumentStorage');
const pa = require('./partnerApplicationController');
const { ensureSalonDraft } = require('./partnerLeadController');

const EDITABLE = ['draft', 'changes_requested', 'rejected'];
const MAX_PHOTOS = 10;
const MAX_TEAM = 30;

const SALON_DOCUMENTS = [
  { key: 'owner_id', label: "Owner's ID (Aadhaar or PAN)", required: true },
  { key: 'gst_certificate', label: 'GST certificate', required: false },
];

const TREATMENTS = ['Hair', 'Beard / Shaving', 'Nails', 'Skin & Facial', 'Makeup', 'Mehendi', 'Spa & Massage', 'Threading'];

const str = (v, max) => (v === undefined || v === null ? undefined : String(v).trim().slice(0, max));
const int = (v, min, max) => {
  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) return NaN;
  return n;
};

/** Which sections still need something. Team is optional. */
// India's bounding box, so a pin dropped at 0,0 or abroad is refused.
const inIndia = (lat, lng) => lat >= 6 && lat <= 37.5 && lng >= 68 && lng <= 97.5;
const hasPin = (salon) => Number.isFinite(salon.lat) && Number.isFinite(salon.lng) && inIndia(salon.lat, salon.lng);

function missingSections(salon) {
  const missing = [];
  if (!salon.salonName || !salon.address || !salon.city || !/^\d{6}$/.test(salon.pincode || '')
    || !salon.seatingCapacity || !hasPin(salon)) missing.push('salon');
  if (!(salon.services && salon.services.length)) missing.push('treatments');
  if (!salon.openHours) missing.push('hours');
  if (!(salon.images && salon.images.length)) missing.push('photos');
  const uploaded = new Set((salon.documents || []).map((d) => d.key));
  if (SALON_DOCUMENTS.some((d) => d.required && !uploaded.has(d.key))
    || (salon.hasGst && !salon.gstNumber)) missing.push('documents');
  const bank = salon.bank || {};
  if (!bank.accountHolderName || !bank.ifscCode || !bank.accountNumber) missing.push('bank');
  return missing;
}

async function present(salon, { forAdmin = false } = {}) {
  const obj = salon.toObject ? salon.toObject() : { ...salon };
  const acct = obj.bank && obj.bank.accountNumber;
  const bank = {
    accountHolderName: obj.bank?.accountHolderName || '',
    bankName: obj.bank?.bankName || '',
    ifscCode: obj.bank?.ifscCode || '',
    hasAccountNumber: Boolean(acct),
    accountNumberLast4: acct ? String(acct).slice(-4) : '',
  };
  if (forAdmin && acct) bank.accountNumber = acct;
  const documents = await Promise.all((obj.documents || []).map(async (d) => ({
    key: d.key, label: d.label, uploadedAt: d.uploadedAt,
    url: await docs.signedUrl(d).catch(() => null),
  })));
  const view = {
    _id: obj._id,
    status: obj.status,
    ownerName: obj.ownerName,
    phone: obj.phone,
    email: obj.email || '',
    salonName: obj.salonName,
    description: obj.description || '',
    yearsOld: obj.yearsOld ?? null,
    seatingCapacity: obj.seatingCapacity ?? null,
    address: obj.address || '',
    area: obj.area || '',
    city: obj.city || '',
    pincode: obj.pincode || '',
    services: obj.services || [],
    openHours: obj.openHours || '',
    enableBooking: obj.enableBooking !== false,
    images: obj.images || [],
    staff: obj.staff || [],
    hasGst: !!obj.hasGst,
    gstNumber: obj.gstNumber || '',
    documents,
    bank,
    adminNote: obj.adminNote || '',
    submittedAt: obj.submittedAt || null,
    reviewedAt: obj.reviewedAt || null,
    createdAt: obj.createdAt,
  };
  view.missing = missingSections({ ...obj, bank: { ...bank, accountNumber: acct } });
  return view;
}

/** The salon registration for this verified phone, or null. */
async function findForPhone(phone) {
  const variants = pa._internal.phoneVariants(phone);
  let salon = await SalonPartner.findOne({ phone: { $in: variants }, status: { $ne: 'approved' } })
    .sort({ updatedAt: -1 }).select('+bank.accountNumber');
  if (!salon) {
    // Request approved before drafts existed: open one now.
    const lead = await PartnerLead.findOne({ phone: { $in: variants }, kind: 'salon', status: 'approved' }).sort({ createdAt: -1 });
    if (lead && !(await SalonPartner.exists({ phone: { $in: variants }, status: 'approved' }))) {
      await ensureSalonDraft(lead);
      salon = await SalonPartner.findOne({ phone: { $in: variants }, status: { $ne: 'approved' } }).select('+bank.accountNumber');
    }
  }
  return salon;
}

async function loadEditable(phone) {
  const salon = await findForPhone(phone);
  if (!salon) throw ApiError.notFound('No salon registration found for this number.');
  if (!EDITABLE.includes(salon.status)) {
    throw ApiError.conflict('Your salon is under review and cannot be edited right now.');
  }
  return salon;
}

async function getConfig() {
  const base = await pa._internal.getOnboardingConfig();
  return {
    documents: SALON_DOCUMENTS, treatments: TREATMENTS, maxPhotos: MAX_PHOTOS,
    termsUrl: base.termsUrl, termsVersion: base.termsVersion,
    support: { phone: base.supportPhone, email: base.supportEmail },
  };
}

// GET /salon-partners/onboarding/me
const getMine = asyncHandler(async (req, res) => {
  const phone = req.applicantPhone;
  const variants = pa._internal.phoneVariants(phone);
  let salon = await findForPhone(phone);
  let session = null;
  if (!salon) {
    // Approved while the owner waited on the status screen.
    const approved = await SalonPartner.findOne({ phone: { $in: variants }, status: 'approved' }).select('+bank.accountNumber');
    if (approved) {
      salon = approved;
      const resolved = await pa._internal.resolvePhone(phone);
      if (resolved.state === 'approved') session = { user: resolved.user, tokens: resolved.tokens, salon: resolved.salon };
    }
  }
  if (!salon) throw ApiError.notFound('No salon registration found for this number.');
  return ApiResponse.success(res, { data: { salon: await present(salon), config: await getConfig(), session } });
});

// PUT /salon-partners/onboarding/me  { section, data }
const saveSection = asyncHandler(async (req, res) => {
  const { section, data = {} } = req.body || {};
  const salon = await loadEditable(req.applicantPhone);

  switch (section) {
    case 'salon': {
      const name = str(data.salonName, 120);
      if (name !== undefined) {
        if (name.length < 2) throw ApiError.badRequest('Enter your salon name.');
        salon.salonName = name;
      }
      const owner = str(data.ownerName, 80);
      if (owner !== undefined) {
        if (owner.length < 2) throw ApiError.badRequest("Enter the owner's full name.");
        salon.ownerName = owner;
      }
      if (data.email !== undefined) {
        const email = str(data.email, 120).toLowerCase();
        if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw ApiError.badRequest('Enter a valid email address.');
        salon.email = email || undefined;
      }
      if (data.description !== undefined) salon.description = str(data.description, 500);
      if (data.address !== undefined) salon.address = str(data.address, 250);
      if (data.area !== undefined) salon.area = str(data.area, 120);
      if (data.city !== undefined) salon.city = str(data.city, 80);
      if (data.pincode !== undefined) {
        const pin = str(data.pincode, 6);
        if (pin && !/^\d{6}$/.test(pin)) throw ApiError.badRequest('Enter a 6-digit pincode.');
        salon.pincode = pin;
      }
      const seats = int(data.seatingCapacity, 1, 200);
      if (Number.isNaN(seats)) throw ApiError.badRequest('Enter the number of chairs (1 to 200).');
      if (seats !== undefined) salon.seatingCapacity = seats;
      if (data.lat !== undefined || data.lng !== undefined) {
        const lat = Number(data.lat); const lng = Number(data.lng);
        if (!Number.isFinite(lat) || !Number.isFinite(lng) || !inIndia(lat, lng)) {
          throw ApiError.badRequest('Pin your salon on the map.');
        }
        salon.lat = Math.round(lat * 1e6) / 1e6;
        salon.lng = Math.round(lng * 1e6) / 1e6;
      }
      const years = int(data.yearsOld, 0, 100);
      if (Number.isNaN(years)) throw ApiError.badRequest('Enter how many years the salon has been open.');
      if (years !== undefined) salon.yearsOld = years;
      break;
    }
    case 'treatments': {
      if (!Array.isArray(data.services)) throw ApiError.badRequest('Choose what your salon offers.');
      // The common ones from the list, plus up to 30 the owner typed themselves.
      const seen = new Set();
      const list = [];
      for (const raw of data.services) {
        const name = String(raw ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);
        if (name.length < 2 || seen.has(name.toLowerCase())) continue;
        seen.add(name.toLowerCase());
        list.push(TREATMENTS.find((t) => t.toLowerCase() === name.toLowerCase()) || name);
      }
      if (!list.length) throw ApiError.badRequest('Choose at least one thing your salon offers.');
      if (list.length > 30) throw ApiError.badRequest('You can add up to 30.');
      salon.services = list;
      break;
    }
    case 'hours': {
      const hours = str(data.openHours, 120);
      if (!hours) throw ApiError.badRequest('Choose your opening days and hours.');
      salon.openHours = hours;
      break;
    }
    case 'documents': {
      if (data.hasGst !== undefined) salon.hasGst = data.hasGst === true;
      if (data.gstNumber !== undefined) {
        const gst = String(data.gstNumber || '').trim().toUpperCase();
        if (gst && !/^\d{2}[A-Z]{5}\d{4}[A-Z][A-Z\d]Z[A-Z\d]$/.test(gst)) throw ApiError.badRequest('Enter a valid 15-character GST number.');
        salon.gstNumber = gst || undefined;
      }
      if (!salon.hasGst) salon.gstNumber = undefined;
      break;
    }
    case 'bank': {
      salon.bank = salon.bank || {};
      if (data.accountHolderName !== undefined) salon.bank.accountHolderName = str(data.accountHolderName, 120);
      if (data.bankName !== undefined) salon.bank.bankName = str(data.bankName, 120);
      if (data.accountNumber !== undefined && data.accountNumber !== '') {
        const acct = String(data.accountNumber).replace(/\s/g, '');
        if (!/^\d{9,18}$/.test(acct)) throw ApiError.badRequest('Enter a valid bank account number.');
        salon.bank.accountNumber = acct;
      }
      if (data.ifscCode !== undefined) {
        const ifsc = String(data.ifscCode).trim().toUpperCase();
        if (ifsc && !/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) throw ApiError.badRequest('Enter a valid IFSC code.');
        salon.bank.ifscCode = ifsc;
      }
      break;
    }
    default:
      throw ApiError.badRequest('Unknown section.');
  }
  await salon.save();
  return ApiResponse.success(res, { data: await present(salon), message: 'Saved' });
});

// POST /salon-partners/onboarding/me/photos  { image: base64 data URI }
const addPhoto = asyncHandler(async (req, res) => {
  const salon = await loadEditable(req.applicantPhone);
  const { image } = req.body || {};
  if (!image || typeof image !== 'string' || !/^data:image\/(jpeg|jpg|png|webp);base64,/.test(image)) {
    throw ApiError.badRequest('Choose a photo (JPG, PNG or WebP).');
  }
  if (image.length > 2 * 1024 * 1024) throw ApiError.badRequest('Photo is too large. Try a smaller one.');
  if ((salon.images || []).length >= MAX_PHOTOS) throw ApiError.badRequest(`You can add up to ${MAX_PHOTOS} photos.`);
  salon.images.push(image);
  await salon.save();
  return ApiResponse.success(res, { data: await present(salon), message: 'Photo added' });
});

// DELETE /salon-partners/onboarding/me/photos/:index
const removePhoto = asyncHandler(async (req, res) => {
  const salon = await loadEditable(req.applicantPhone);
  const i = parseInt(req.params.index, 10);
  if (!Number.isInteger(i) || i < 0 || i >= (salon.images || []).length) throw ApiError.badRequest('Photo not found.');
  salon.images.splice(i, 1);
  await salon.save();
  return ApiResponse.success(res, { data: await present(salon), message: 'Photo removed' });
});

// POST /salon-partners/onboarding/me/staff  { name, role }
const addStaff = asyncHandler(async (req, res) => {
  const salon = await loadEditable(req.applicantPhone);
  const name = str(req.body?.name, 60);
  if (!name || name.length < 2) throw ApiError.badRequest('Enter the team member\'s name.');
  if ((salon.staff || []).length >= MAX_TEAM) throw ApiError.badRequest(`You can add up to ${MAX_TEAM} team members.`);
  salon.staff.push({ name, role: str(req.body?.role, 40) || 'Stylist' });
  await salon.save();
  return ApiResponse.success(res, { data: await present(salon), message: 'Added' });
});

// DELETE /salon-partners/onboarding/me/staff/:staffId
const removeStaff = asyncHandler(async (req, res) => {
  const salon = await loadEditable(req.applicantPhone);
  const before = salon.staff.length;
  salon.staff = salon.staff.filter((s) => String(s._id) !== String(req.params.staffId));
  if (salon.staff.length === before) throw ApiError.notFound('Team member not found.');
  await salon.save();
  return ApiResponse.success(res, { data: await present(salon), message: 'Removed' });
});

// POST /salon-partners/onboarding/me/documents/:key  (multipart "file")
const uploadDocument = asyncHandler(async (req, res) => {
  const type = SALON_DOCUMENTS.find((d) => d.key === req.params.key);
  if (!type) throw ApiError.badRequest('This document type is not accepted.');
  if (!req.file) throw ApiError.badRequest('Choose a photo to upload.');
  const salon = await loadEditable(req.applicantPhone);
  const saved = await docs.saveDocument({
    applicationId: `salon-${salon._id}`, key: type.key, buffer: req.file.buffer, mimetype: req.file.mimetype,
  });
  const previous = (salon.documents || []).find((d) => d.key === type.key);
  salon.documents = (salon.documents || []).filter((d) => d.key !== type.key);
  salon.documents.push({
    key: type.key, label: type.label, storage: saved.storage, path: saved.path,
    contentType: req.file.mimetype, size: req.file.size, uploadedAt: new Date(),
  });
  await salon.save();
  if (previous) await docs.deleteDocument(previous);
  return ApiResponse.success(res, { data: await present(salon), message: 'Uploaded' });
});

// POST /salon-partners/onboarding/me/submit  { termsAccepted: true }
const submit = asyncHandler(async (req, res) => {
  const salon = await findForPhone(req.applicantPhone);
  if (!salon) throw ApiError.notFound('No salon registration found for this number.');
  if (salon.status === 'pending') return ApiResponse.success(res, { data: await present(salon), message: 'Already submitted' });
  if (!EDITABLE.includes(salon.status)) throw ApiError.conflict('This registration cannot be submitted.');
  if (req.body?.termsAccepted !== true) throw ApiError.badRequest('Accept the partner terms to submit.');
  const missing = (await present(salon)).missing;
  if (missing.length) throw ApiError.badRequest('Some details are still missing. Complete every step first.');

  salon.status = 'pending';
  salon.submittedAt = new Date();
  salon.terms = { acceptedAt: new Date(), version: String(req.body.termsVersion || '') };
  await salon.save();

  try {
    const { sendToAdmins } = require('../services/notifications');
    await sendToAdmins({
      title: 'Salon ready for review',
      body: `${salon.salonName}, ${salon.city || ''}`.replace(/, $/, ''),
      data: { screen: 'SalonPartners', salonId: String(salon._id) },
    });
  } catch (err) {
    console.warn('[salon-onboarding] admin push skipped:', err.message);
  }
  require('../services/whatsappNotify').sendWhatsAppAlert(
    `🏪 Salon ready for review\n${salon.salonName} (${salon.ownerName})\n📞 ${salon.phone}${salon.city ? `\n📍 ${salon.city}` : ''}`,
  ).catch(() => {});

  return ApiResponse.success(res, { data: await present(salon), message: 'Submitted' });
});

module.exports = {
  getMine, saveSection, addPhoto, removePhoto, addStaff, removeStaff, uploadDocument, submit,
  present, missingSections, SALON_DOCUMENTS,
};
