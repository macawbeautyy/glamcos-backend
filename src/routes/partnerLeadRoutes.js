const express = require('express');
const c = require('../controllers/partnerLeadController');
const { protect, authorize, optionalAuth } = require('../middleware/auth');
const { authLimiter } = require('../middleware/rateLimiter');

const router = express.Router();
const admin = [protect, authorize('admin', 'superadmin')];

// Customer app
router.get('/page', c.getPage);
router.post('/', authLimiter, optionalAuth, c.submitLead);
router.get('/mine', protect, c.getMyLead);

// Admin Panel
router.get('/admin/page', ...admin, c.adminGetPage);
router.put('/admin/page', ...admin, c.adminUpdatePage);
router.post('/admin/page/reset', ...admin, c.adminResetPage);
router.get('/admin', ...admin, c.adminList);
router.post('/admin/:id/approve', ...admin, c.adminApprove);
router.post('/admin/:id/reject', ...admin, c.adminReject);
router.post('/admin/:id/reopen', ...admin, c.adminReopen);

module.exports = router;
