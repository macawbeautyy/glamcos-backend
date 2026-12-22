const express = require('express');
const router = express.Router();

const {
  getProductReviews,
  getMyReviews,
  getAllReviews,
  setReviewStatus,
  createReview,
  updateReview,
  deleteReview,
  markHelpful,
} = require('../controllers/reviewController');

const { protect, optionalAuth, authorize } = require('../middleware/auth');

// Public: list reviews for a product
router.get('/product/:productId', optionalAuth, getProductReviews);

// Admin Panel
router.get('/admin',       protect, authorize('admin', 'superadmin'), getAllReviews);
router.patch('/admin/:id', protect, authorize('admin', 'superadmin'), setReviewStatus);

// Private: create / edit / delete
router.get('/mine',         protect, getMyReviews);
router.post('/',            protect, createReview);
router.put('/:id',          protect, updateReview);
router.delete('/:id',       protect, deleteReview);
router.post('/:id/helpful', protect, markHelpful);

module.exports = router;
