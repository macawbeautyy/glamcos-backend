/**
 * /api/v1/admin: Admin Panel session, Team and access, audit log.
 * Sign-in itself is POST /api/v1/auth/admin/login (see authRoutes).
 */
const express = require('express');
const { protect, requirePermission, isStaff } = require('../middleware/auth');
const ApiError = require('../utils/ApiError');
const { authLimiter } = require('../middleware/rateLimiter');
const c = require('../controllers/adminTeamController');

const router = express.Router();
// Any staff account, whatever its permissions.
const staffOnly = [protect, (req, _res, next) => {
  if (!isStaff(req.user)) throw ApiError.forbidden('Admin access required.');
  next();
}];

router.get('/me', ...staffOnly, c.getMe);
router.post('/logout', ...staffOnly, c.logout);

router.get('/permissions', ...staffOnly, c.listPermissions);

router.get('/roles', protect, requirePermission('team.view', 'roles.manage', 'team.manage'), c.listRoles);
router.post('/roles', protect, requirePermission('roles.manage'), c.createRole);
router.put('/roles/:id', protect, requirePermission('roles.manage'), c.updateRole);
router.delete('/roles/:id', protect, requirePermission('roles.manage'), c.deleteRole);

router.get('/team', protect, requirePermission('team.view', 'team.manage'), c.listTeam);
router.post('/team', authLimiter, protect, requirePermission('team.manage'), c.createStaff);
router.patch('/team/:id', protect, requirePermission('team.manage'), c.updateStaff);
router.post('/team/:id/sign-out', protect, requirePermission('team.manage'), c.signOutStaff);

// CRM: every enquiry and lead in one list (record-level scope in crmController).
const crmCtl = require('../controllers/crmController');
router.get('/crm/summary', protect, requirePermission('enquiries.view'), crmCtl.summary);
router.get('/crm/owners', protect, requirePermission('enquiries.manage', 'enquiries.assign'), crmCtl.listOwners);
router.get('/crm/leads', protect, requirePermission('enquiries.view'), crmCtl.listLeads);
router.post('/crm/leads', protect, requirePermission('enquiries.manage'), crmCtl.createLead);
router.get('/crm/leads/:id', protect, requirePermission('enquiries.view'), crmCtl.getLead);
router.patch('/crm/leads/:id', protect, requirePermission('enquiries.manage'), crmCtl.updateLead);
router.post('/crm/leads/:id/activities', protect, requirePermission('enquiries.manage'), crmCtl.addActivity);

// Firestore data for the Admin Panel, through the server (rules stay closed).
const fsAdmin = require('../controllers/adminFirestoreController');
router.get('/support/conversations', protect, requirePermission('support.view'), fsAdmin.listConversations);
router.get('/support/conversations/:id/messages', protect, requirePermission('support.view'), fsAdmin.conversationMessages);
router.post('/support/conversations/:id/messages', protect, requirePermission('support.reply'), fsAdmin.replyToConversation);
router.patch('/support/conversations/:id', protect, requirePermission('support.reply'), fsAdmin.setConversationStatus);
router.get('/live/:kind', protect, requirePermission('customers.view'), fsAdmin.liveData);
router.get('/app-update', protect, requirePermission('settings.manage'), fsAdmin.getAppUpdate);
router.put('/app-update', protect, requirePermission('settings.manage'), fsAdmin.updateAppUpdate);
router.post('/sync/:type', protect, requirePermission('catalog.manage', 'content.manage', 'products.manage'), fsAdmin.writeSyncSignal);

// Partner money: balances, ledger, payouts (maker-checker), refunds, rules.
const pm = require('../controllers/partnerMoneyController');
router.get('/partner-money/balances', protect, requirePermission('finance.view'), pm.listBalances);
router.get('/partner-money/partners/:id/ledger', protect, requirePermission('finance.view'), pm.partnerLedger);
router.post('/partner-money/partners/:id/adjustments', protect, requirePermission('payouts.manage'), pm.addAdjustment);
router.get('/partner-money/payouts', protect, requirePermission('finance.view'), pm.listPayouts);
router.post('/partner-money/payouts/generate', protect, requirePermission('payouts.manage'), pm.generatePayouts);
router.post('/partner-money/payouts/:id/approve', protect, requirePermission('payouts.approve'), pm.approvePayout);
router.post('/partner-money/payouts/:id/paid', protect, requirePermission('payouts.approve'), pm.markPayoutPaid);
router.post('/partner-money/payouts/:id/cancel', protect, requirePermission('payouts.manage', 'payouts.approve'), pm.cancelPayout);
router.get('/partner-money/refunds', protect, requirePermission('finance.view'), pm.listRefunds);
router.post('/partner-money/refunds/:id/done', protect, requirePermission('payouts.manage'), pm.markRefunded);
router.get('/partner-money/settings', protect, requirePermission('finance.view', 'settings.manage'), pm.getMoneySettings);
router.put('/partner-money/settings', protect, requirePermission('settings.manage'), pm.updateMoneySettings);

router.get('/metrics/overview', protect, requirePermission('dashboard.view'), require('../controllers/adminMetricsController').getOverview);

router.get('/audit-logs', protect, requirePermission('audit.view'), c.listAuditLogs);

module.exports = router;
