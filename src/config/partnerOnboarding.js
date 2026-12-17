/**
 * Defaults for partner onboarding. Admins can override every value from the
 * Admin Panel (stored on PlatformSetting.partnerOnboarding); these apply
 * only while nothing has been saved there.
 */
const DEFAULT_DOCUMENTS = [
  { key: 'profile_photo',      label: 'Profile photo',                    hint: 'A clear, recent photo of your face', required: true, active: true },
  { key: 'aadhaar_front',      label: 'Aadhaar card (front)',             hint: '', required: true, active: true },
  { key: 'aadhaar_back',       label: 'Aadhaar card (back)',              hint: '', required: true, active: true },
  { key: 'pan_card',           label: 'PAN card',                         hint: '', required: false, active: true },
  { key: 'bank_proof',         label: 'Cancelled cheque or passbook',     hint: 'Shows your name, account number and IFSC', required: false, active: true },
  { key: 'skill_certificate',  label: 'Training or skill certificate',    hint: '', required: false, active: true },
  { key: 'police_verification', label: 'Police verification certificate', hint: '', required: false, active: true },
];

const DEFAULT_TERMS_VERSION = '2026-12-15';
// No partner-specific terms page exists yet (glamcos.in/partner-terms is 404),
// so default to the site terms until the admin sets a partner terms URL.
const DEFAULT_TERMS_URL = 'https://glamcos.in/terms/';

// Sections the applicant fills, in order. Admin "request changes" picks from these.
// 'location' is no longer asked by the app; it stays saveable so older app
// builds keep working, but the admin cannot send it back for changes.
const SECTIONS = ['personal', 'professional', 'services', 'location', 'availability', 'bank', 'documents'];
const REVIEW_SECTIONS = SECTIONS.filter((s) => s !== 'location');

module.exports = { DEFAULT_DOCUMENTS, DEFAULT_TERMS_VERSION, DEFAULT_TERMS_URL, SECTIONS, REVIEW_SECTIONS };
