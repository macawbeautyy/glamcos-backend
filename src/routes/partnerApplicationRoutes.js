const express = require('express');
const multer = require('multer');
const c = require('../controllers/partnerApplicationController');
const { protect, authorize } = require('../middleware/auth');
const { authLimiter } = require('../middleware/rateLimiter');
const ApiError = require('../utils/ApiError');

const router = express.Router();
const admin = [protect, authorize('admin', 'superadmin')];

const documentUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (/^image\/(jpeg|jpg|png|webp|heic|heif)$/.test(file.mimetype)) cb(null, true);
    else cb(ApiError.badRequest('Upload a photo (JPG, PNG or WebP).'));
  },
});

// Multer's size error is shared app-wide (and mentions videos); say 8 MB here.
const singleDocument = (req, res, next) => documentUpload.single('file')(req, res, (err) => {
  if (err && err.code === 'LIMIT_FILE_SIZE') return next(ApiError.badRequest('Photo is too large. Maximum size is 8 MB.'));
  return next(err);
});

// Applicant (Partner App, before an account exists)
router.get('/config', c.getConfig);
router.post('/otp/send', authLimiter, c.sendOtp);
router.post('/otp/verify', authLimiter, c.verifyOtp);
router.post('/firebase', authLimiter, c.verifyFirebase);
router.get('/me', c.protectApplication, c.getMyApplication);
router.put('/me', c.protectApplication, c.saveSection);
router.post('/me/documents/:key', c.protectApplication, singleDocument, c.uploadDocument);
router.post('/me/submit', c.protectApplication, c.submitApplication);

// Admin
router.get('/admin/settings', ...admin, c.adminGetSettings);
router.put('/admin/settings', ...admin, c.adminUpdateSettings);
router.get('/admin', ...admin, c.adminList);
router.get('/admin/:id', ...admin, c.adminGet);
router.post('/admin/:id/approve', ...admin, c.adminApprove);
router.post('/admin/:id/reject', ...admin, c.adminReject);
router.post('/admin/:id/request-changes', ...admin, c.adminRequestChanges);

module.exports = router;
