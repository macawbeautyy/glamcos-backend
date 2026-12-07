const express = require('express');
const router = express.Router();
const { protect } = require('../middleware/auth');
const {
  getServiceCart,
  addServiceItem,
  updateServiceItem,
  removeServiceItem,
  clearServiceCart,
} = require('../controllers/serviceCartController');

router.use(protect);
router.get('/', getServiceCart);
router.post('/items', addServiceItem);
router.patch('/items/:itemId', updateServiceItem);
router.delete('/items/:itemId', removeServiceItem);
router.delete('/', clearServiceCart);

module.exports = router;
