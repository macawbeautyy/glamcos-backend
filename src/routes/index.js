const express = require('express');
const router  = express.Router();
const aiRoutes = require('./aiRoutes');

// Record every admin change once its response is sent.
router.use(require('../middleware/adminAudit'));

router.use('/admin',      require('./adminRoutes'));
router.use('/auth',       require('./authRoutes'));
router.use('/categories', require('./categoryRoutes'));
router.use('/services',   require('./serviceRoutes'));
router.use('/home',       require('./homePageRoutes'));
router.use('/products',   require('./productRoutes'));
router.use('/health',     require('./healthRoutes'));
router.use('/bookings',   require('./bookingRoutes'));
router.use('/stylists',   require('./stylistRoutes'));
router.use('/banners',    require('./bannerRoutes'));
router.use('/shop-page',  require('./shopPageRoutes'));

// ── Phase 2 routes ──────────────────────────────────────────────────────────
router.use('/providers',  require('./providerRoutes'));
router.use('/partner-applications', require('./partnerApplicationRoutes'));
router.use('/partner-leads', require('./partnerLeadRoutes'));
router.use('/service-areas', require('./serviceAreaRoutes'));
router.use('/loyalty',    require('./loyaltyRoutes'));

// ── Phase 3 routes ──────────────────────────────────────────────────────────
router.use('/jobs',       require('./jobRoutes'));
router.use('/job-registration', require('./jobRegistrationRoutes'));

// ── Phase 4: Marketplace ─────────────────────────────────────────────────────
router.use('/cart',         require('./cartRoutes'));
router.use('/service-cart', require('./serviceCartRoutes'));
router.use('/orders',       require('./orderRoutes'));
router.use('/payments',     require('./paymentRoutes'));
router.use('/reviews',      require('./reviewRoutes'));
router.use('/sellers',      require('./sellerRoutes'));
router.use('/payouts',      require('./payoutRoutes'));
router.use('/ai', aiRoutes);

// ── Phase 5: Franchise & Salon Spaces ────────────────────────────────────────
router.use('/franchise',     require('./franchiseRoutes'));
router.use('/salon-spaces',  require('./salonSpaceRoutes'));

// ── Phase 6: Salon Partner Program ───────────────────────────────────────────
router.use('/salon-partners',      require('./salonPartnerRoutes'));
router.use('/salon-appointments',  require('./salonAppointmentRoutes'));

// ── Support Chat ──────────────────────────────────────────────────────────────
router.use('/support',             require('./supportRoutes'));

// ── Admin Notifications ───────────────────────────────────────────────────────
router.use('/notifications',       require('./notificationRoutes'));

// ── User activity tracking (screen views, taps) ────────────────────────────────
router.use('/activity',            require('./activityRoutes'));

// ── Phase 7: Explore / Reels ──────────────────────────────────────────────────
router.use('/reels',               require('./reelRoutes'));

// ── Generic authenticated file uploads (listing photos/videos etc.) ────────────
router.use('/uploads',             require('./uploadRoutes'));


// ── Admin maintenance (superadmin only) ──────────────────────────────────────────
router.use('/admin-maintenance',   require('./maintenanceRoutes'));

module.exports = router;
