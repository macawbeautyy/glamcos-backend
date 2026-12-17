/**
 * POST /api/v1/auth/firebase-custom-token
 * Gives the signed-in app a Firebase custom token whose uid is the Macaw
 * account id. Firestore rules then allow a customer to read only the
 * support chat and booking chats that belong to that id.
 */
const admin = require('../config/firebase');
const ApiError = require('../utils/ApiError');
const ApiResponse = require('../utils/ApiResponse');
const asyncHandler = require('../utils/asyncHandler');

const createCustomToken = asyncHandler(async (req, res) => {
  if (!admin.apps.length) throw ApiError.internal('Chat sign-in is not available right now.');
  const uid = String(req.user._id);
  const token = await admin.auth().createCustomToken(uid, { macaw: true, role: req.user.role === 'provider' ? 'provider' : 'user' });
  return ApiResponse.success(res, { data: { token, uid } });
});

module.exports = { createCustomToken };
