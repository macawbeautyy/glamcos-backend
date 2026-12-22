const express = require('express');
const router  = express.Router();
const { protect, authorize } = require('../middleware/auth');
const { getShopPage, getShopPageAdmin, updateShopPage } = require('../controllers/shopPageController');

router.get('/',      getShopPage);
router.get('/admin', protect, authorize('admin', 'superadmin'), getShopPageAdmin);
router.put('/admin', protect, authorize('admin', 'superadmin'), updateShopPage);

module.exports = router;
