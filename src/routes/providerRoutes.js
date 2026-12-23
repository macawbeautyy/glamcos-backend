const express = require('express');
const router  = express.Router();

const {
  applyAsProvider,
  submitKYC,
  submitBankDetails,
  getMyProviderProfile,
  updateMyProviderProfile,
  updateAvailability,
  updateWorkingHours,
  updateProviderLocation,
  getProviderDashboard,
  getProviderEarnings,
  getPendingProviders,
  getAllProviders,
  approveProvider,
  rejectProvider,
  suspendProvider,
  reactivateProvider,
  getProviderHistory,
  getProviderStatus,
  switchMode,
  acknowledgeProviderWelcome,
  getProviderReviews,
  updateServicesOffered,
  assignProviderServiceAreas,
  uploadPortfolioImage,
  deletePortfolioImage,
} = require('../controllers/providerController');

const { updateFCMToken } = require('../controllers/authController');
const { protect, authorize, requireProvider } = require('../middleware/auth');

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
router.put('/me',                  protect, requireProvider, updateMyProviderProfile);
router.put('/availability',        protect, requireProvider, updateAvailability);
router.put('/working-hours',       protect, requireProvider, updateWorkingHours);
router.put('/location',            protect, requireProvider, updateProviderLocation);
// Partner App 1.0.1 registers its phone for alerts here; newer ones use /auth/fcm-token.
router.post('/push-token',         protect, updateFCMToken);
router.put('/services',            protect, requireProvider, updateServicesOffered);
router.get('/dashboard',           protect, requireProvider, getProviderDashboard);
router.get('/earnings',            protect, requireProvider, getProviderEarnings);

// Money with Macaw: balance, payouts, paying dues or a security deposit.
const partnerMoneyCtl = require('../controllers/partnerMoneyController');
router.get('/money',               protect, requireProvider, partnerMoneyCtl.getMyMoney);
router.post('/money/pay-order',    protect, requireProvider, partnerMoneyCtl.createPaymentOrder);
router.post('/money/pay-verify',   protect, requireProvider, partnerMoneyCtl.verifyPayment);
router.post('/money/pay-link',     protect, requireProvider, partnerMoneyCtl.createPaymentLink);
router.post('/money/pay-check',    protect, requireProvider, partnerMoneyCtl.checkPaymentLink);

// ── Portfolio ──────────────────────────────────────────────────────────────────
router.post('/portfolio',          protect, requireProvider, portfolioUpload.single('image'), uploadPortfolioImage);
router.delete('/portfolio/:index', protect, requireProvider, deletePortfolioImage);

// ── Dual-Role System routes ───────────────────────────────────────────────────
router.get('/status',              protect, getProviderStatus);
router.get('/reviews',             protect, requireProvider, getProviderReviews);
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
router.put('/admin/:id/suspend',    protect, authorize('admin', 'superadmin'), suspendProvider);
router.put('/admin/:id/reactivate', protect, authorize('admin', 'superadmin'), reactivateProvider);
router.get('/admin/:id/history',    protect, authorize('admin', 'superadmin'), getProviderHistory);
router.put('/admin/:id/service-areas', protect, authorize('admin', 'superadmin'), assignProviderServiceAreas);

module.exports = router;
