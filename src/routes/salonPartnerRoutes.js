const express  = require('express');
const router   = express.Router();
const ctrl     = require('../controllers/salonPartnerController');
const { protect, authorize, optionalAuth } = require('../middleware/auth');
const multer   = require('multer');
const onboarding = require('../controllers/salonOnboardingController');
const { protectApplication } = require('../controllers/partnerApplicationController');
const ApiError = require('../utils/ApiError');

const documentUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (/^image\/(jpeg|jpg|png|webp|heic|heif)$/.test(file.mimetype)) cb(null, true);
    else cb(ApiError.badRequest('Upload a photo (JPG, PNG or WebP).'));
  },
});
const singleDocument = (req, res, next) => documentUpload.single('file')(req, res, (err) => {
  if (err && err.code === 'LIMIT_FILE_SIZE') return next(ApiError.badRequest('Photo is too large. Maximum size is 8 MB.'));
  return next(err);
});

// Salon registration in the Partner app (phone-verified application token)
router.get('/onboarding/me',                   protectApplication, onboarding.getMine);
router.put('/onboarding/me',                   protectApplication, onboarding.saveSection);
router.post('/onboarding/me/photos',           protectApplication, onboarding.addPhoto);
router.delete('/onboarding/me/photos/:index',  protectApplication, onboarding.removePhoto);
router.post('/onboarding/me/staff',            protectApplication, onboarding.addStaff);
router.delete('/onboarding/me/staff/:staffId', protectApplication, onboarding.removeStaff);
router.post('/onboarding/me/documents/:key',   protectApplication, singleDocument, onboarding.uploadDocument);
router.post('/onboarding/me/submit',           protectApplication, onboarding.submit);

// Applicant / owner routes
router.post('/',             optionalAuth, ctrl.apply);           // submit application
router.get('/my',            protect,      ctrl.myStatus);        // check own status
router.patch('/my',          protect,      ctrl.updateMyProfile); // owner updates own profile
router.post('/my/live-welcome-seen', protect, ctrl.liveWelcomeSeen); // "Your salon is live" shown once
router.post('/my/staff',     protect,      ctrl.addStaff);        // add staff member
router.delete('/my/staff/:staffId', protect, ctrl.removeStaff);  // remove staff member
router.post('/my/images',            protect,      ctrl.uploadImage);     // upload a photo (base64)
router.delete('/my/images/:index',   protect,      ctrl.deleteImage);     // delete a photo by index

// Admin routes
router.get('/',             protect, authorize('admin','superadmin'), ctrl.list);
router.patch('/:id/status', protect, authorize('admin','superadmin'), ctrl.updateStatus);
router.delete('/:id',       protect, authorize('admin','superadmin'), ctrl.remove);

module.exports = router;
