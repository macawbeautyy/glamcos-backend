/**
 * Storage for partner identity documents (Aadhaar, PAN, bank proof, ...).
 *
 * Primary: private Firebase Storage objects through the Admin SDK. Clients
 * never get a permanent URL; admins and the applicant receive short-lived
 * signed URLs generated on request.
 *
 * Fallback: when Firebase Admin is not initialised (local machines), the
 * shared Cloudinary uploader is used under an unguessable folder so local
 * testing still works. Production has Firebase Admin credentials.
 */
const crypto = require('crypto');
const admin = require('../config/firebase');
const { uploadToCloudinary } = require('../utils/cloudinaryUpload');

const SIGNED_URL_TTL_MS = 15 * 60 * 1000;

const firebaseReady = () => Boolean(admin.apps && admin.apps.length);

// The project's real bucket (google-services.json) is main-app-prod.firebasestorage.app;
// FIREBASE_STORAGE_BUCKET on the server wins when set.
const BUCKET = process.env.PARTNER_DOCS_BUCKET
  || process.env.FIREBASE_STORAGE_BUCKET
  || 'main-app-prod.firebasestorage.app';
const bucket = () => admin.storage().bucket(BUCKET);

const extensionFor = (mime = '') => {
  if (mime === 'image/png') return '.png';
  if (mime === 'image/webp') return '.webp';
  if (mime === 'image/heic' || mime === 'image/heif') return '.heic';
  return '.jpg';
};

async function saveDocument({ applicationId, key, buffer, mimetype }) {
  const nonce = crypto.randomBytes(8).toString('hex');
  if (firebaseReady()) {
    const path = `partner-documents/${applicationId}/${key}-${Date.now()}-${nonce}${extensionFor(mimetype)}`;
    try {
      await bucket().file(path).save(buffer, {
        resumable: false,
        contentType: mimetype || 'image/jpeg',
        metadata: { cacheControl: 'private, max-age=0' },
      });
      return { storage: 'firebase', path };
    } catch (err) {
      // Bucket missing or Storage not enabled: keep onboarding working.
      console.error(`[partnerDocuments] Firebase Storage upload failed (bucket ${BUCKET}), using Cloudinary:`, err.message);
    }
  }

  const url = await uploadToCloudinary(
    buffer,
    `${key}${extensionFor(mimetype)}`,
    applicationId,
    'image',
    `partner-documents/${applicationId}-${nonce}`,
  );
  return { storage: 'cloudinary', path: url };
}

async function signedUrl(doc) {
  if (!doc) return null;
  if (doc.storage === 'cloudinary') return doc.path;
  if (!firebaseReady()) return null;
  const [url] = await bucket().file(doc.path).getSignedUrl({
    action: 'read',
    expires: Date.now() + SIGNED_URL_TTL_MS,
  });
  return url;
}

async function deleteDocument(doc) {
  if (!doc || doc.storage !== 'firebase' || !firebaseReady()) return;
  try {
    await bucket().file(doc.path).delete({ ignoreNotFound: true });
  } catch (err) {
    console.warn('[partnerDocuments] delete skipped:', err.message);
  }
}

module.exports = { saveDocument, signedUrl, deleteDocument };
