const express = require('express');
const router  = express.Router();
const { protect, authorize, requireProvider } = require('../middleware/auth');
const {
  createBooking,
  getAvailability,
  getUserBookings,
  getProviderBookings,
  acceptBooking,
  rejectBooking,
  updateProviderBookingStatus,
  assignProvider,
  getAllBookings,
  updateBookingStatus,
  cancelBooking,
  getRebookingSuggestions,
  submitReview,
} = require('../controllers/bookingController');

// ── User routes ───────────────────────────────────────────────────────────────
router.post('/',                          protect, createBooking);
router.get('/availability',               protect, getAvailability);
router.get('/',                           protect, getUserBookings);
router.get('/rebooking-suggestions',      protect, getRebookingSuggestions);
router.get('/service-code',               protect, require('../controllers/bookingController').getMyServiceCode);
router.post('/service-code/change',       protect, require('../controllers/bookingController').changeMyServiceCode);
router.get('/:id/track',                  protect, require('../controllers/bookingController').getBookingTracking);
router.get('/:id/route',                  protect, require('../controllers/bookingController').getBookingRoute);
router.get('/dues',                       protect, require('../controllers/bookingController').getMyDues);
router.get('/:id/cancel-terms',           protect, require('../controllers/bookingController').getCancelTerms);
router.put('/:id/cancel',                 protect, cancelBooking);
router.post('/:id/review',                protect, submitReview);

// ── Provider routes ───────────────────────────────────────────────────────────
// Provider sees their assigned bookings + pending pool
router.get('/provider',              protect, requireProvider, getProviderBookings);
// Provider accepts a pending booking
router.put('/:id/accept',            protect, requireProvider, acceptBooking);
// Provider rejects/releases a booking
router.put('/:id/reject',            protect, requireProvider, rejectBooking);
router.put('/:id/partner-cancel',    protect, requireProvider, require('../controllers/bookingController').partnerCancelBooking);
// Provider updates job progress (in-progress, completed)
router.put('/:id/provider-status',   protect, requireProvider, updateProviderBookingStatus);

// ── Admin routes ──────────────────────────────────────────────────────────────
router.get('/admin',                 protect, authorize('admin', 'superadmin'), getAllBookings);
router.put('/:id/status',            protect, authorize('admin', 'superadmin'), updateBookingStatus);
router.put('/:id/assign-provider',   protect, authorize('admin', 'superadmin'), assignProvider);

module.exports = router;
