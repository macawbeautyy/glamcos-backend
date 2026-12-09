const express = require('express');
const router = express.Router();
const { protect, authorize } = require('../middleware/auth');
const controller = require('../controllers/serviceAreaController');

router.get('/', controller.listActive);
router.post('/check', controller.checkCoverage);
router.get('/config', controller.getConfig);
router.get('/admin', protect, authorize('admin', 'superadmin'), controller.adminList);
router.get('/admin/config', protect, authorize('admin', 'superadmin'), controller.getConfig);
router.patch('/admin/config', protect, authorize('admin', 'superadmin'), controller.updateConfig);
router.post('/admin', protect, authorize('admin', 'superadmin'), controller.create);
router.put('/admin/:id', protect, authorize('admin', 'superadmin'), controller.update);
router.patch('/admin/:id/active', protect, authorize('admin', 'superadmin'), controller.setActive);
router.delete('/admin/:id', protect, authorize('admin', 'superadmin'), controller.remove);

module.exports = router;
