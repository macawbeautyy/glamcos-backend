const express = require('express');
const router  = express.Router();
const { notifyAdmin, notifyUser, registerAdminDevice, getConversations } = require('../controllers/supportController');
const { protect, authorize } = require('../middleware/auth');

// User sends a message → push FCM to admin
router.post('/notify',          protect, notifyAdmin);

// Admin sends a reply → push Expo notification to user's device
// Admin replies only: this pushes a message to the customer's phone.
router.post('/notify-user',     protect, authorize('admin', 'superadmin'), notifyUser);

// Admin registers their device for push notifications
router.post('/register-device', protect, authorize('admin', 'superadmin'), registerAdminDevice);

// Admin fetches all conversations (for web panel / fallback)
router.get('/conversations',    protect, authorize('admin', 'superadmin'), getConversations);

module.exports = router;
