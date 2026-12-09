const express = require('express');
const router  = express.Router();

const {
  applyAsProvider,
  submitKYC,
  submitBankDetails,
  getMyProviderProfile,
  updateAvailability,
  updateProviderLocation,
  getProviderDashboard,
  getProviderEarnings,
  getPendingProviders,
  getAllProviders,
  approveProvider,
  rejectProvider,
  getProviderStatus,
  switchMode,
  acknowledgeProviderWelcome,
  getProviderReviews,
  updateServicesOffered,
  assignProviderServiceAreas,
  uploadPortfolioImage,
  deletePortfolioImage,
} = require('../controllers/providerController');

const { protect, authorize } = require('../middleware/auth');

// Multer for portfolio image uploads (memory storage, max 5 MB)
const multer = require('multer');
const portfolioUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_, file, cb) => {
    if (file.mimetype.startsWith('image/')) cb(null, true);
    else cb(new Error('Only image files are allowed'));
  },
});

// ── User / Provider routes ────────────────────────────────────────────────────
router.post('/apply',              protect, applyAsProvider);
router.post('/kyc',                protect, submitKYC);
router.post('/bank',               protect, submitBankDetails);
router.get('/me',                  protect, getMyProviderProfile);
router.put('/availability',        protect, updateAvailability);
router.put('/location',            protect, updateProviderLocation); // GPS ping every 30s
router.put('/services',            protect, updateServicesOffered);
router.get('/dashboard',           protect, getProviderDashboard);
router.get('/earnings',            protect, getProviderEarnings);

// ── Portfolio ──────────────────────────────────────────────────────────────────
router.post('/portfolio',          protect, portfolioUpload.single('image'), uploadPortfolioImage);
router.delete('/portfolio/:index', protect, deletePortfolioImage);

// ── Dual-Role System routes ───────────────────────────────────────────────────
router.get('/status',              protect, getProviderStatus);
router.get('/reviews',             protect, getProviderReviews);
router.put('/switch-mode',         protect, switchMode);
router.put('/acknowledge-welcome', protect, acknowledgeProviderWelcome);

// ── Admin routes ──────────────────────────────────────────────────────────────
// GET /admin/pending  – only pending/kyc_pending (backward compat)
router.get('/admin/pending',       protect, authorize('admin', 'superadmin'), getPendingProviders);
// GET /admin/all      – all providers, filterable by ?status=pending|active|rejected|all
router.get('/admin/all',           protect, authorize('admin', 'superadmin'), getAllProviders);
// Approve / Reject
router.put('/admin/:id/approve',   protect, authorize('admin', 'superadmin'), approveProvider);
router.put('/admin/:id/reject',    protect, authorize('admin', 'superadmin'), rejectProvider);
router.put('/admin/:id/service-areas', protect, authorize('admin', 'superadmin'), assignProviderServiceAreas);

module.exports = router;
