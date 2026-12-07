const express = require('express');
const router = express.Router();
const { protect, authorize } = require('../middleware/auth');
const {
  getPublishedHomeSections,
  getHomeSectionsAdmin,
  createHomeSection,
  updateHomeSectionDraft,
  publishHomeSection,
  unpublishHomeSection,
  deleteHomeSection,
} = require('../controllers/homePageController');

router.get('/sections', getPublishedHomeSections);
router.get('/sections/admin/all', protect, authorize('admin', 'superadmin'), getHomeSectionsAdmin);
router.post('/sections/admin', protect, authorize('admin', 'superadmin'), createHomeSection);
router.put('/sections/admin/:id', protect, authorize('admin', 'superadmin'), updateHomeSectionDraft);
router.post('/sections/admin/:id/publish', protect, authorize('admin', 'superadmin'), publishHomeSection);
router.post('/sections/admin/:id/unpublish', protect, authorize('admin', 'superadmin'), unpublishHomeSection);
router.delete('/sections/admin/:id', protect, authorize('admin', 'superadmin'), deleteHomeSection);

module.exports = router;
