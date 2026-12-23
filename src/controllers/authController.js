const User = require('../models/User');
const PhoneOtpChallenge = require('../models/PhoneOtpChallenge');
const PhoneOtpSend = require('../models/PhoneOtpSend');
const ApiError = require('../utils/ApiError');
const ApiResponse = require('../utils/ApiResponse');
const asyncHandler = require('../utils/asyncHandler');
const { sanitizeUser } = require('../utils/helpers');
const config = require('../config/env');
const crypto = require('crypto');
const { sendWhatsAppOtp } = require('../services/whatsappNotify');
const { isSmsOtpConfigured, canSmsOtp, sendSmsOtp } = require('../services/smsOtp');

const escapeRegex = (value = '') => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const OTP_TTL_MS = 5 * 60 * 1000;
const OTP_RESEND_DELAY_MS = 30 * 1000;
const OTP_MAX_ATTEMPTS = 5;
const OTP_MAX_SENDS_PER_HOUR = 6;

const normalizeE164Phone = (value) => {
  const phone = String(value || '').trim().replace(/[()\s-]/g, '');
  if (!/^\+[1-9]\d{9,14}$/.test(phone)) {
    throw ApiError.badRequest('Enter a valid phone number with country code.');
  }
  return phone;
};

const otpChallengeKey = (phone, purpose, userId) => (
  `${purpose}:${userId || 'public'}:${phone}`
);

const hashPhoneOtp = (key, otp) => crypto
  .createHmac('sha256', config.jwt.secret)
  .update(`${key}:${otp}`)
  .digest('hex');

/**
 * Sends a new code and returns the channel it went out on. WhatsApp is the
 * first choice (cheapest); if WhatsApp refuses, the code goes by SMS instead.
 */
async function createPhoneOtpChallenge(phone, purpose, userId = null, channel = 'whatsapp') {
  const smsPossible = smsAvailable(phone);
  if (channel === 'sms' && !smsPossible) {
    // 501 tells the app that this server cannot send SMS at all.
    if (!isSmsOtpConfigured()) throw new ApiError('SMS codes are not available right now. Try WhatsApp instead.', 501);
    throw ApiError.badRequest('SMS codes work with Indian mobile numbers only. Try WhatsApp instead.');
  }
  const key = otpChallengeKey(phone, purpose, userId);
  const now = new Date();
  const previous = await PhoneOtpChallenge.findOne({ key });
  // Changing from WhatsApp to SMS (or back) does not have to wait.
  if (previous && (previous.channel || 'whatsapp') === channel && now.getTime() - previous.lastSentAt.getTime() < OTP_RESEND_DELAY_MS) {
    throw ApiError.tooMany('Please wait before requesting another code.');
  }
  if (await PhoneOtpSend.countDocuments({ phone, at: { $gt: new Date(now.getTime() - 3600000) } }) >= OTP_MAX_SENDS_PER_HOUR) {
    throw ApiError.tooMany('Too many codes were sent to this number. Please try again in an hour.');
  }

  const otp = crypto.randomInt(100000, 1000000).toString();
  await PhoneOtpChallenge.findOneAndUpdate(
    { key },
    {
      key,
      phone,
      otpHash: hashPhoneOtp(key, otp),
      attempts: 0,
      channel,
      lastSentAt: now,
      expiresAt: new Date(now.getTime() + OTP_TTL_MS),
    },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );

  let sentOn = channel;
  try {
    if (channel === 'sms') {
      await sendSmsOtp(phone, otp);
    } else {
      await sendWhatsAppOtp(phone, otp).catch(async (whatsAppError) => {
        if (!smsPossible) throw whatsAppError;
        await sendSmsOtp(phone, otp);
        sentOn = 'sms';
        await PhoneOtpChallenge.updateOne({ key }, { channel: 'sms' });
      });
    }
  } catch (sendError) {
    await PhoneOtpChallenge.deleteOne({ key });
    throw new ApiError(sendError.message || 'The verification code could not be sent.', 503);
  }
  await PhoneOtpSend.create({ phone, at: now });
  return sentOn;
}

// Tells the apps whether to offer "Send by SMS".
const smsAvailable = (phone) => isSmsOtpConfigured() && canSmsOtp(phone);
const otpSentMessage = (channel) => (channel === 'sms'
  ? 'A verification code has been sent by SMS.'
  : 'A verification code has been sent to your WhatsApp.');

async function consumePhoneOtpChallenge(phone, otpValue, purpose, userId = null) {
  const otp = String(otpValue || '').trim();
  if (!/^\d{6}$/.test(otp)) throw ApiError.badRequest('Enter the 6-digit verification code.');

  const key = otpChallengeKey(phone, purpose, userId);
  const challenge = await PhoneOtpChallenge.findOne({ key }).select('+otpHash');
  if (!challenge || challenge.expiresAt.getTime() <= Date.now()) {
    if (challenge) await PhoneOtpChallenge.deleteOne({ _id: challenge._id });
    throw ApiError.badRequest('This code has expired. Request a new one.');
  }
  if (challenge.attempts >= OTP_MAX_ATTEMPTS) {
    throw ApiError.tooMany('Too many incorrect codes. Request a new one.');
  }

  const expected = Buffer.from(challenge.otpHash, 'hex');
  const provided = Buffer.from(hashPhoneOtp(key, otp), 'hex');
  if (expected.length !== provided.length || !crypto.timingSafeEqual(expected, provided)) {
    challenge.attempts += 1;
    await challenge.save();
    throw ApiError.badRequest('The verification code is incorrect.');
  }

  await PhoneOtpChallenge.deleteOne({ _id: challenge._id });
}

/**
 * @desc    Register a new user
 * @route   POST /api/v1/auth/register
 * @access  Public
 */
const register = asyncHandler(async (req, res) => {
  const { firstName, lastName, email, phone, password, role } = req.body;

  const existingUser = await User.findOne({
    $or: [{ email }, ...(phone ? [{ phone }] : [])],
  });

  if (existingUser) {
    throw ApiError.conflict(
      existingUser.email === email
        ? 'An account with this email already exists'
        : 'An account with this phone number already exists'
    );
  }

  const allowedRoles = ['user', 'provider', 'vendor'];
  const userRole = allowedRoles.includes(role) ? role : 'user';

  const user = await User.create({
    firstName,
    lastName,
    email,
    phone,
    password,
    authProvider: 'email',
    profileComplete: false,
    role: userRole,
    status: 'active',
  });

  if (userRole === 'user') {
    require('../services/whatsappNotify').sendWhatsAppAlert(
      `👤 New user signed up\n${firstName} ${lastName || ''}`.trim()
    ).catch(() => {});
  }

  sendTokenResponse(user, 201, 'Account created successfully', res);
});

/**
 * @desc    Login user
 * @route   POST /api/v1/auth/login
 * @access  Public
 */
const login = asyncHandler(async (req, res) => {
  const { email, password } = req.body;

  if (!email || !password) {
    throw ApiError.badRequest('Please provide email and password');
  }

  const user = await User.findOne({ email }).select('+password +failedLoginCount +lockUntil');

  if (!user) {
    throw ApiError.unauthorized('Invalid email or password');
  }

  // Staff accounts get the same lockout here as on the Admin Panel sign-in,
  // so this form cannot be used to guess an admin password.
  const staff = ['admin', 'superadmin'].includes(user.role);
  if (staff && user.lockUntil && user.lockUntil > new Date()) {
    throw ApiError.tooMany('Too many wrong attempts. Please try again later.');
  }

  const isMatch = await user.matchPassword(password);
  if (!isMatch) {
    if (staff) {
      const { MAX_FAILED_LOGINS } = require('./adminTeamController');
      const count = (user.failedLoginCount || 0) + 1;
      await User.updateOne({ _id: user._id }, {
        $set: count >= MAX_FAILED_LOGINS
          ? { failedLoginCount: 0, lockUntil: new Date(Date.now() + 15 * 60000) }
          : { failedLoginCount: count },
      });
      require('../utils/audit').audit(req, 'auth.login', { actor: user, result: 'failure', reason: 'wrong password' });
    }
    throw ApiError.unauthorized('Invalid email or password');
  }
  if (staff && (user.failedLoginCount || user.lockUntil)) {
    await User.updateOne({ _id: user._id }, { $set: { failedLoginCount: 0, lockUntil: null } });
  }

  if (user.status === 'suspended') {
    throw ApiError.forbidden('Your account has been suspended. Contact support.');
  }
  if (user.status === 'banned') {
    throw ApiError.forbidden('Your account has been permanently banned.');
  }

  user.lastLogin = new Date();
  user.loginCount += 1;
  await user.save({ validateBeforeSave: false });

  sendTokenResponse(user, 200, 'Login successful', res);
});

/**
 * @desc    Firebase Auth Login (Google Sign-In / Phone OTP)
 * @route   POST /api/v1/auth/firebase
 * @access  Public
 */
const firebaseLogin = asyncHandler(async (req, res) => {
  // clientName/clientProvider come from the app itself — used for Apple Sign-In,
  // where Apple only ever hands the real name to the client (once, on first
  // authorization) and never propagates it into the Firebase token/claims.
  const { idToken, name: clientName, provider: clientProvider } = req.body;

  if (!idToken) {
    throw ApiError.badRequest('Firebase ID token is required');
  }

  // Verify the Firebase ID token
  let decoded;
  try {
    const admin = require('../config/firebase');
    decoded = await admin.auth().verifyIdToken(idToken);
  } catch (err) {
    console.error('[firebaseLogin] Token verification failed:', err.message);
    throw ApiError.unauthorized('Invalid or expired Firebase token');
  }

  let { uid, email, name, picture, phone_number } = decoded;

  // Apple Sign-In often omits email from token claims — fetch from Firebase user record
  if (!email) {
    try {
      const admin = require('../config/firebase');
      const firebaseUser = await admin.auth().getUser(uid);
      email   = firebaseUser.email   || email;
      name    = firebaseUser.displayName || name;
      picture = firebaseUser.photoURL    || picture;
    } catch (e) {
      console.warn('[firebaseLogin] getUser fallback failed:', e.message);
    }
  }

  // fallbackEmail is used both in lookup and creation so repeat sign-ins always find the same user
  const fallbackEmail = `${uid}@firebase.user`;

  // Find existing user by firebaseUid, email, phone, or the fallback email
  let user = await User.findOne({
    $or: [
      { firebaseUid: uid },
      ...(email        ? [{ email }]              : []),
      ...(phone_number ? [{ phone: phone_number }] : []),
      { email: fallbackEmail },
    ],
  });

  if (user) {
    // Link Firebase UID if not already linked
    if (!user.firebaseUid) {
      user.firebaseUid = uid;
    }
    // Update avatar from Google if not set
    if (picture && !user.avatar) {
      user.avatar = picture;
    }
    if (phone_number) user.isPhoneVerified = true;
    if (!user.authProvider) {
      user.authProvider = clientProvider || (phone_number ? 'phone' : 'google');
    }
    user.lastLogin = new Date();
    user.loginCount += 1;
    await user.save({ validateBeforeSave: false });
  } else {
    // Create new user from Firebase data
    // Google accounts sometimes only provide a single display name with no last name.
    // Prefer the client-supplied name (Apple Sign-In's one-time fullName) over the
    // Firebase token's name/displayName, which Apple sign-ins usually leave empty.
    const nameParts = (clientName || name || 'User').trim().split(/\s+/);
    const firstName = nameParts[0] || 'User';
    const lastName  = nameParts.slice(1).join(' ') || '';

    const newUser = new User({
      firebaseUid:  uid,
      firstName,
      lastName,
      email:        email           || fallbackEmail,
      phone:        phone_number    || undefined,   // undefined = field omitted entirely, sparse index ignores it
      avatar:       picture         || '',
      authProvider: clientProvider || (email ? 'google' : 'phone'),
      isPhoneVerified: Boolean(phone_number),
      profileComplete: false,
      role:         'user',
      status:       'active',
      isVerified:   true,
      password:     require('crypto').randomBytes(32).toString('hex'), // secure dummy
      lastLogin:    new Date(),
      loginCount:   1,
    });
    user = await newUser.save({ validateBeforeSave: false });
  }

  if (user.status === 'suspended') {
    throw ApiError.forbidden('Your account has been suspended. Contact support.');
  }
  if (user.status === 'banned') {
    throw ApiError.forbidden('Your account has been permanently banned.');
  }

  sendTokenResponse(user, 200, 'Login successful', res);
});

const sendWhatsAppLoginOtp = asyncHandler(async (req, res) => {
  if (req.body.whatsappConsent !== true) {
    throw ApiError.badRequest('Please agree to receive a WhatsApp verification code.');
  }
  const phone = normalizeE164Phone(req.body.phone);
  const channel = await createPhoneOtpChallenge(phone, 'login');
  return ApiResponse.success(res, { data: { sent: true, channel, smsAvailable: smsAvailable(phone) }, message: otpSentMessage(channel) });
});

// The code is checked by the same verify route as a WhatsApp code.
const sendSmsLoginOtp = asyncHandler(async (req, res) => {
  const phone = normalizeE164Phone(req.body.phone);
  const channel = await createPhoneOtpChallenge(phone, 'login', null, 'sms');
  return ApiResponse.success(res, { data: { sent: true, channel, smsAvailable: smsAvailable(phone) }, message: otpSentMessage(channel) });
});

const verifyWhatsAppLoginOtp = asyncHandler(async (req, res) => {
  const phone = normalizeE164Phone(req.body.phone);
  await consumePhoneOtpChallenge(phone, req.body.otp, 'login');

  let user = await User.findOne({ phone });
  if (!user) {
    const phoneDigits = phone.replace(/\D/g, '');
    user = await User.create({
      firstName: 'User',
      lastName: '',
      email: `phone-${phoneDigits}@users.macaw.invalid`,
      phone,
      password: crypto.randomBytes(32).toString('hex'),
      authProvider: 'whatsapp',
      isPhoneVerified: true,
      profileComplete: false,
      isVerified: true,
      role: 'user',
      status: 'active',
      lastLogin: new Date(),
      loginCount: 1,
    });
  } else {
    user.isPhoneVerified = true;
    user.lastLogin = new Date();
    user.loginCount += 1;
    await user.save({ validateBeforeSave: false });
  }

  if (user.status === 'suspended') {
    throw ApiError.forbidden('Your account has been suspended. Contact support.');
  }
  if (user.status === 'banned') {
    throw ApiError.forbidden('Your account has been permanently banned.');
  }

  sendTokenResponse(user, 200, 'Login successful', res);
});

const sendProfilePhoneOtp = asyncHandler(async (req, res) => {
  const phone = normalizeE164Phone(req.body.phone);
  const user = await User.findById(req.user.id);
  if (!user) throw ApiError.notFound('User not found.');

  if (user.phone === phone && user.isPhoneVerified) {
    return ApiResponse.success(res, {
      data: { alreadyVerified: true },
      message: 'This phone number is already verified.',
    });
  }

  const existingUser = await User.findOne({ phone, _id: { $ne: user._id } });
  if (existingUser) throw ApiError.conflict('This phone number is already linked to another account.');

  // No code any more: the profile form takes the number as typed. Older app
  // builds still call this from "Send code on WhatsApp"; answering
  // alreadyVerified lets them continue to the profile save without a code.
  user.phone = phone;
  await user.save({ validateBeforeSave: false });
  return ApiResponse.success(res, {
    data: { alreadyVerified: true, saved: true },
    message: 'Mobile number saved.',
  });
});

const verifyProfilePhoneOtp = asyncHandler(async (req, res) => {
  const phone = normalizeE164Phone(req.body.phone);
  const user = await User.findById(req.user.id);
  if (!user) throw ApiError.notFound('User not found.');

  await consumePhoneOtpChallenge(phone, req.body.otp, 'profile', user.id);
  const existingUser = await User.findOne({ phone, _id: { $ne: user._id } });
  if (existingUser) throw ApiError.conflict('This phone number is already linked to another account.');

  user.phone = phone;
  user.isPhoneVerified = true;
  await user.save({ validateBeforeSave: false });
  return ApiResponse.success(res, {
    data: { user: sanitizeUser(user) },
    message: 'Phone number verified successfully.',
  });
});

const completeProfile = asyncHandler(async (req, res) => {
  const user = await User.findById(req.user.id);
  if (!user) throw ApiError.notFound('User not found.');

  const fullName = String(req.body.fullName || '').trim().replace(/\s+/g, ' ');
  const gender = String(req.body.gender || '').trim();
  if (fullName.length < 2 || fullName.length > 100) {
    throw ApiError.badRequest('Enter your full name (2 to 100 characters).');
  }
  if (!['female', 'male', 'prefer_not_to_say'].includes(gender)) {
    throw ApiError.badRequest('Choose a gender option to continue.');
  }
  // A mobile number is required, but no code: accounts without one (Google
  // sign-in) type it in. A number already on the account is kept as it is.
  if (!user.phone) {
    const digits = String(req.body.phone || '').replace(/\D/g, '').replace(/^91(?=\d{10}$)/, '');
    if (!/^[6-9]\d{9}$/.test(digits)) {
      throw ApiError.badRequest('Enter a valid 10-digit mobile number.');
    }
    const phone = `+91${digits}`;
    const phoneOwner = await User.findOne({ phone, _id: { $ne: user._id } }).select('_id').lean();
    if (phoneOwner) throw ApiError.conflict('This mobile number is already linked to another account.');
    user.phone = phone;
    user.isPhoneVerified = false;
  }

  const email = String(req.body.email || '').trim().toLowerCase();
  if (email && !/^\S+@\S+\.\S+$/.test(email)) {
    throw ApiError.badRequest('Enter a valid email address.');
  }
  if (email && email !== user.email) {
    const emailOwner = await User.findOne({ email, _id: { $ne: user._id } });
    if (emailOwner) throw ApiError.conflict('This email is already linked to another account.');
    user.email = email;
  }

  const [firstName, ...lastNameParts] = fullName.split(' ');
  if (firstName.length > 50 || lastNameParts.join(' ').length > 50) {
    throw ApiError.badRequest('Please use a shorter name.');
  }
  user.firstName = firstName;
  user.lastName = lastNameParts.join(' ');
  user.gender = gender;
  user.referralCode = String(req.body.referralCode || '').trim().slice(0, 32) || null;
  user.profileComplete = true;
  await user.save({ validateBeforeSave: false });

  return ApiResponse.success(res, {
    data: { user: sanitizeUser(user) },
    message: 'Profile completed successfully.',
  });
});

/**
 * @desc    Refresh access token
 * @route   POST /api/v1/auth/refresh-token
 * @access  Public
 */
const refreshToken = asyncHandler(async (req, res) => {
  const { refreshToken: token } = req.body;

  if (!token) {
    throw ApiError.badRequest('Refresh token is required');
  }

  const jwt = require('jsonwebtoken');
  let decoded;

  try {
    decoded = jwt.verify(token, config.jwt.refreshSecret);
  } catch {
    throw ApiError.unauthorized('Invalid or expired refresh token');
  }

  const user = await User.findById(decoded.id).select('+refreshToken');

  if (!user || user.refreshToken !== token) {
    throw ApiError.unauthorized('Invalid refresh token');
  }

  sendTokenResponse(user, 200, 'Token refreshed', res);
});

/**
 * @desc    Get current logged-in user
 * @route   GET /api/v1/auth/me
 * @access  Private
 */
const getMe = asyncHandler(async (req, res) => {
  const user = await User.findById(req.user.id);

  return ApiResponse.success(res, {
    data: { user: sanitizeUser(user) },
    message: 'Profile fetched successfully',
  });
});

/**
 * @desc    Update user profile
 * @route   PUT /api/v1/auth/me
 * @access  Private
 */
const updateProfile = asyncHandler(async (req, res) => {
  const allowedFields = [
    'firstName', 'lastName', 'phone', 'avatar', 'address',
    'username', 'bio', 'socialLink', 'profileColor',
  ];

  const updates = {};
  for (const field of allowedFields) {
    if (req.body[field] !== undefined) {
      updates[field] = req.body[field];
    }
  }

  const user = await User.findByIdAndUpdate(req.user.id, updates, {
    new: true,
    runValidators: true,
  });

  return ApiResponse.success(res, {
    data: { user: sanitizeUser(user) },
    message: 'Profile updated successfully',
  });
});

/**
 * @desc    Upload avatar image (multipart/form-data, field: "avatar")
 * @route   POST /api/v1/auth/upload-avatar
 * @access  Private
 */
const uploadAvatar = asyncHandler(async (req, res) => {
  if (!req.file) throw ApiError.badRequest('No image file provided');

  // Reuse Cloudinary uploader from reelController pattern
  const axios    = require('axios');
  const FormData = require('form-data');
  const path     = require('path');

  const cloudName    = process.env.CLOUDINARY_CLOUD_NAME;
  const uploadPreset = process.env.CLOUDINARY_UPLOAD_PRESET;
  const apiKey       = process.env.CLOUDINARY_API_KEY;
  const apiSecret    = process.env.CLOUDINARY_API_SECRET;

  if (!cloudName) throw ApiError.serviceUnavailable('Image storage not configured');

  const userId = req.user.id;
  const ext    = path.extname(req.file.originalname) || '.jpg';
  const folder = `avatars/${userId}`;
  const form   = new FormData();
  form.append('file', req.file.buffer, { filename: `avatar_${userId}_${Date.now()}${ext}`, contentType: 'image/jpeg' });
  form.append('resource_type', 'image');
  form.append('folder', folder);

  let avatarUrl;
  if (uploadPreset) {
    form.append('upload_preset', uploadPreset);
    const r = await axios.post(`https://api.cloudinary.com/v1_1/${cloudName}/image/upload`, form, {
      headers: form.getHeaders(), maxBodyLength: Infinity, timeout: 60_000,
    });
    avatarUrl = r.data.secure_url;
  } else if (apiKey && apiSecret) {
    const crypto    = require('crypto');
    const timestamp = Math.floor(Date.now() / 1000);
    const toSign    = `folder=${folder}&resource_type=image&timestamp=${timestamp}${apiSecret}`;
    const signature = crypto.createHash('sha1').update(toSign).digest('hex');
    form.append('api_key', apiKey);
    form.append('timestamp', String(timestamp));
    form.append('signature', signature);
    const r = await axios.post(`https://api.cloudinary.com/v1_1/${cloudName}/image/upload`, form, {
      headers: form.getHeaders(), maxBodyLength: Infinity, timeout: 60_000,
    });
    avatarUrl = r.data.secure_url;
  } else {
    throw ApiError.serviceUnavailable('Cloudinary credentials not configured');
  }

  const user = await User.findByIdAndUpdate(userId, { avatar: avatarUrl }, { new: true });
  return ApiResponse.success(res, {
    data: { avatarUrl, user: sanitizeUser(user) },
    message: 'Avatar uploaded successfully',
  });
});

/**
 * @desc    Change password
 * @route   PUT /api/v1/auth/change-password
 * @access  Private
 */
const changePassword = asyncHandler(async (req, res) => {
  const { currentPassword, newPassword } = req.body;

  if (!currentPassword || !newPassword) {
    throw ApiError.badRequest('Current password and new password are required');
  }

  const user = await User.findById(req.user.id).select('+password');

  const isMatch = await user.matchPassword(currentPassword);
  if (!isMatch) {
    throw ApiError.unauthorized('Current password is incorrect');
  }

  user.password = newPassword;
  await user.save();

  sendTokenResponse(user, 200, 'Password changed successfully', res);
});

/**
 * @desc    Logout
 * @route   POST /api/v1/auth/logout
 * @access  Private
 */
const logout = asyncHandler(async (req, res) => {
  await User.findByIdAndUpdate(req.user.id, { refreshToken: null });

  res.cookie('token', 'none', {
    expires: new Date(Date.now() + 5 * 1000),
    httpOnly: true,
  });

  return ApiResponse.success(res, {
    data: null,
    message: 'Logged out successfully',
  });
});

/**
 * @desc    Register / update Expo push notification token
 * @route   PUT /api/v1/auth/fcm-token
 * @access  Private
 */
const updateFCMToken = asyncHandler(async (req, res) => {
  const { token: fcmToken, deviceId } = req.body;
  if (!fcmToken) throw ApiError.badRequest('FCM token is required');

  const user = await User.findById(req.user.id);
  if (!user) throw ApiError.notFound('User not found');

  if (!user.fcmTokens.includes(fcmToken)) {
    user.fcmTokens.push(fcmToken);
  }

  if (deviceId) {
    const existing = user.deviceInfo.find((d) => d.deviceId === deviceId);
    if (existing) {
      existing.lastUsed = new Date();
    } else {
      user.deviceInfo.push({ deviceId, platform: req.body.platform || 'unknown', lastUsed: new Date() });
    }
  }

  await user.save({ validateBeforeSave: false });

  return ApiResponse.success(res, {
    data: null,
    message: 'FCM token registered',
  });
});

/**
 * @desc    Update notification preferences for the logged-in user.
 * @route   PUT /api/v1/auth/notif-prefs
 * @access  Private
 * @body    { booking_alerts?, payment_alerts?, order_alerts?, social_alerts?, provider_alerts?, promotions?, reminders? }
 */
const updateNotifPrefs = asyncHandler(async (req, res) => {
  const ALLOWED_KEYS = ['booking_alerts', 'payment_alerts', 'order_alerts', 'social_alerts', 'provider_alerts', 'promotions', 'reminders'];

  const user = await User.findById(req.user.id);
  if (!user) throw ApiError.notFound('User not found');

  if (!user.notifPrefs) user.notifPrefs = {};

  for (const key of ALLOWED_KEYS) {
    if (typeof req.body[key] === 'boolean') {
      user.notifPrefs[key] = req.body[key];
    }
  }
  user.markModified('notifPrefs');
  await user.save({ validateBeforeSave: false });

  return ApiResponse.success(res, {
    data: user.notifPrefs,
    message: 'Notification preferences updated',
  });
});

/**
 * @desc    Admin: Get all users (filterable by role / status)
 * @route   GET /api/v1/auth/admin/users
 * @access  Admin
 */
const getAllUsers = asyncHandler(async (req, res) => {
  const {
    role,
    status,
    search,
    page    = 1,
    limit   = 50,
    sort    = '-createdAt',
  } = req.query;

  const filter = {};

  if (role   && role   !== 'all') filter.role   = role;
  if (status && status !== 'all') filter.status = status;

  if (search) {
    const safeSearch = escapeRegex(String(search)).slice(0, 64);
    const regex = new RegExp(safeSearch, 'i');
    filter.$or  = [
      { firstName: regex },
      { lastName:  regex },
      { email:     regex },
      { phone:     regex },
    ];
  }

  const skip  = (Number(page) - 1) * Number(limit);
  const total = await User.countDocuments(filter);

  const users = await User.find(filter)
    .select('-password -refreshToken -__v')
    .sort(sort)
    .skip(skip)
    .limit(Number(limit))
    .lean();

  // Full phone numbers and emails only for staff allowed to see them.
  const { hasPermission } = require('../config/adminPermissions');
  if (!hasPermission(req.user, 'customers.reveal')) {
    const maskPhone = (p) => (p ? `${String(p).slice(0, -10)}******${String(p).slice(-4)}` : p);
    const maskEmail = (e) => (e ? String(e).replace(/^(.)[^@]*(@.*)$/, '$1***$2') : e);
    for (const u of users) { u.phone = maskPhone(u.phone); u.email = maskEmail(u.email); u.masked = true; }
  }

  return ApiResponse.success(res, {
    data: {
      users,
      pagination: {
        total,
        page:       Number(page),
        limit:      Number(limit),
        totalPages: Math.ceil(total / Number(limit)),
      },
    },
    message: `${total} users found`,
  });
});

/**
 * @desc    Admin: Update user status (suspend / activate / ban)
 * @route   PUT /api/v1/auth/admin/users/:id/status
 * @access  Admin
 */
const updateUserStatus = asyncHandler(async (req, res) => {
  const { status, reason } = req.body;
  const allowed = ['active', 'inactive', 'suspended', 'banned'];

  if (!allowed.includes(status)) {
    throw ApiError.badRequest(`Status must be one of: ${allowed.join(', ')}`);
  }

  if (req.params.id === req.user.id.toString()) {
    throw ApiError.badRequest('You cannot change your own account status.');
  }

  const user = await User.findByIdAndUpdate(
    req.params.id,
    { status },
    { new: true }
  ).select('-password -refreshToken');

  if (!user) throw ApiError.notFound('User not found');

  const { Notif } = require('../services/notifications');
  if (status === 'suspended') Notif.accountSuspended(user._id, { reason }).catch(() => {});
  else if (status === 'banned') Notif.accountBanned(user._id, { reason }).catch(() => {});
  else if (status === 'active') Notif.accountReactivated(user._id).catch(() => {});

  return ApiResponse.success(res, {
    data: { user: sanitizeUser(user) },
    message: `User status updated to ${status}`,
  });
});

// ── Helper: Generate tokens and send response ─────────────────────────────────
const sendTokenResponse = async (user, statusCode, message, res) => {
  const accessToken     = user.getSignedToken();
  const newRefreshToken = user.getRefreshToken();

  user.refreshToken = newRefreshToken;
  await user.save({ validateBeforeSave: false });

  const cookieOptions = {
    expires:  new Date(Date.now() + config.jwt.cookieExpire * 24 * 60 * 60 * 1000),
    httpOnly: true,
    secure:   config.env === 'production',
    sameSite: 'strict',
  };

  return res
    .status(statusCode)
    .cookie('token', accessToken, cookieOptions)
    .json({
      success: true,
      status:  statusCode,
      message,
      data: {
        user: sanitizeUser(user),
        tokens: {
          accessToken,
          refreshToken: newRefreshToken,
          expiresIn:    config.jwt.expire,
        },
      },
    });
};

/**
 * @desc    Update user's current GPS location
 * @route   PUT /api/v1/auth/location
 * @access  Private
 */
const updateLocation = asyncHandler(async (req, res) => {
  const { latitude, longitude, state, city, platform } = req.body;

  if (latitude == null || longitude == null) {
    throw ApiError.badRequest('latitude and longitude are required');
  }

  const lng = parseFloat(longitude);
  const lat = parseFloat(latitude);

  const update = {
    location: {
      type:        'Point',
      coordinates: [lng, lat],
    },
  };

  // Only recorded when the on-device reverse geocode resolved a state/city —
  // this is what powers the "installs by state" admin report. Never touches
  // the user's manually-entered shipping address.
  if (state || city) {
    update.lastKnownLocation = {
      state:       state || null,
      city:        city || null,
      coordinates: [lng, lat],
      platform:    platform || null,
      updatedAt:   new Date(),
    };
  }

  await User.findByIdAndUpdate(req.user.id, update);

  return ApiResponse.success(res, {
    data: null,
    message: 'Location updated',
  });
});

/**
 * @desc    Request password reset OTP
 * @route   POST /api/v1/auth/forgot-password
 * @access  Public
 */
const forgotPassword = asyncHandler(async (req, res) => {
  const { email } = req.body;
  if (!email) throw ApiError.badRequest('Email address is required');

  const user = await User.findOne({ email: email.toLowerCase().trim() });

  if (!user) {
    return ApiResponse.success(res, {
      data: null,
      message: 'If this email is registered, an OTP has been sent.',
    });
  }

  const crypto = require('crypto');
  const otp    = Math.floor(100000 + Math.random() * 900000).toString();

  user.resetPasswordToken  = crypto.createHash('sha256').update(otp).digest('hex');
  user.resetPasswordExpire = Date.now() + 10 * 60 * 1000;
  await user.save({ validateBeforeSave: false });

  const { sendEmail } = require('../utils/mailer');
  const emailResult = await sendEmail({
    to:      user.email,
    subject: 'MACAW — Password Reset OTP',
    text: [
      `Hello ${user.firstName},`,
      ``,
      `Your password reset OTP is: ${otp}`,
      ``,
      `This OTP expires in 10 minutes.`,
      `If you didn't request a password reset, please ignore this email.`,
      ``,
      `— MACAW Beauty Team`,
    ].join('\n'),
    html: `
      <div style="font-family:sans-serif;max-width:400px;margin:auto;padding:24px">
        <h2 style="color:#7C3AED">Password Reset</h2>
        <p>Hello <strong>${user.firstName}</strong>,</p>
        <p>Use the OTP below to reset your password:</p>
        <div style="background:#F5F3FF;border-radius:12px;padding:20px;text-align:center;margin:20px 0">
          <span style="font-size:36px;font-weight:900;letter-spacing:10px;color:#7C3AED">${otp}</span>
        </div>
        <p style="color:#888;font-size:13px">This OTP expires in 10 minutes.</p>
        <p style="color:#888;font-size:13px">If you didn't request a password reset, ignore this email.</p>
      </div>
    `,
  });

  // SECURITY: Never expose OTP in API responses under any circumstances.
  // If SMTP is not configured, log server-side only so developers can check logs.
  if (!emailResult.success) {
    const logger = require('../utils/logger');
    logger.warn(`[forgotPassword] SMTP delivery failed for ${user.email}. Check mailer config.`);
  }

  return ApiResponse.success(res, {
    data: null,
    message: 'If this email is registered, an OTP has been sent.',
  });
});

/**
 * @desc    Reset password using OTP
 * @route   POST /api/v1/auth/reset-password
 * @access  Public
 */
const resetPassword = asyncHandler(async (req, res) => {
  const { email, otp, newPassword } = req.body;

  if (!email || !otp || !newPassword) {
    throw ApiError.badRequest('Email, OTP, and new password are all required');
  }
  if (newPassword.length < 8) {
    throw ApiError.badRequest('Password must be at least 8 characters');
  }

  const crypto    = require('crypto');
  const hashedOtp = crypto.createHash('sha256').update(otp.toString().trim()).digest('hex');

  const user = await User.findOne({
    email:               email.toLowerCase().trim(),
    resetPasswordToken:  hashedOtp,
    resetPasswordExpire: { $gt: Date.now() },
  });

  if (!user) {
    throw ApiError.badRequest('Invalid or expired OTP. Please request a new one.');
  }

  user.password            = newPassword;
  user.resetPasswordToken  = undefined;
  user.resetPasswordExpire = undefined;
  await user.save();

  return ApiResponse.success(res, {
    data: null,
    message: 'Password reset successfully. Please log in with your new password.',
  });
});

// ── Delete Account ────────────────────────────────────────────────────────────
const deleteAccount = asyncHandler(async (req, res) => {
  const userId = req.user._id || req.user.id;
  const { reason } = req.body || {};

  // A partner with a customer waiting must finish or cancel first. After
  // that they stop receiving bookings and their salon is no longer bookable.
  const Provider = require('../models/Provider');
  const partner = await Provider.findOne({ user: userId }).select('_id');
  if (partner) {
    const open = await require('../models/Booking').countDocuments({ provider: partner._id, status: { $in: ['confirmed', 'in-progress', 'reached'] } });
    if (open) throw ApiError.conflict('Finish or cancel your current bookings before deleting your account.');
    await Provider.updateOne({ _id: partner._id }, { $set: { isAvailable: false, status: 'suspended' } });
  }
  await require('../models/SalonPartner').updateMany({ userId }, { $set: { enableBooking: false } });

  // Soft-delete: anonymise PII, flag the account, and invalidate all tokens.
  // phone, username and firebaseUid have unique *sparse* indexes. Sparse
  // indexes skip missing fields but still index an explicit null, so setting
  // them to null made every deletion after the first fail with a duplicate
  // key error. They are removed with $unset instead. Removing firebaseUid
  // also lets the person sign up again later with the same Google account.
  const result = await User.updateOne(
    { _id: userId },
    {
      $set: {
        isDeleted:    true,
        deletedAt:    new Date(),
        deleteReason: String(reason || 'No reason given').slice(0, 200),
        status:       'inactive',
        email:        `deleted_${userId}@deleted.macaw`,
        firstName:    'Deleted',
        lastName:     'User',
        avatar:       null,
        fcmTokens:    [],        // clear push tokens
        refreshToken: null,      // invalidate refresh token
        bio:          null,
        socialLink:   null,
      },
      $unset: { phone: 1, username: 1, firebaseUid: 1 },
    },
    { strict: false }          // allow fields not yet in schema (safety net)
  );

  if (!result.matchedCount) {
    throw ApiError.notFound('Account not found.');
  }

  return ApiResponse.success(res, {
    data: null,
    message: 'Account deleted successfully.',
  });
});

/**
 * @desc    Admin: Hard-delete a user + all linked data (cascade)
 * @route   DELETE /api/v1/auth/admin/users/:id
 * @access  Superadmin only
 */
const adminDeleteUser = asyncHandler(async (req, res) => {
  const { id } = req.params;

  const selfId = (req.user._id || req.user.id).toString();
  if (id === selfId) {
    throw ApiError.badRequest('You cannot delete your own account.');
  }

  const user = await User.findById(id);
  if (!user) throw ApiError.notFound('User not found');

  const SellerProfile      = require('../models/SellerProfile');
  const Product            = require('../models/Product');
  const Order              = require('../models/Order');
  const Cart               = require('../models/Cart');
  const Booking            = require('../models/Booking');
  const Review             = require('../models/Review');
  const Reel               = require('../models/Reel');
  const NotificationLog    = require('../models/NotificationLog');
  const Follow             = require('../models/Follow');
  const LoyaltyTransaction = require('../models/LoyaltyTransaction');
  const CategorySuggestion = require('../models/CategorySuggestion');
  const Provider           = require('../models/Provider');

  const uid = user._id;

  await Promise.all([
    Product.deleteMany({ seller: uid }),
    Order.deleteMany({ $or: [{ buyer: uid }, { user: uid }] }),
    Cart.deleteMany({ user: uid }),
    Booking.deleteMany({ user: uid }),
    Review.deleteMany({ user: uid }),
    Reel.deleteMany({ user: uid }),
    NotificationLog.deleteMany({ user: uid }),
    Follow.deleteMany({ $or: [{ follower: uid }, { following: uid }] }),
    LoyaltyTransaction.deleteMany({ user: uid }),
    CategorySuggestion.deleteMany({ user: uid }),
    Provider.deleteMany({ user: uid }),
    SellerProfile.deleteMany({ user: uid }),
  ]);

  await User.findByIdAndDelete(uid);

  return ApiResponse.success(res, {
    data: { deletedUserId: id },
    message: 'User and all linked data permanently deleted.',
  });
});

/**
 * @desc    Admin: Installs/signups over time (daily + cumulative, from the
 *          first ever user to today) plus a breakdown by state, sourced from
 *          on-device reverse-geocoded location (lastKnownLocation) with a
 *          fallback to any manually-entered address.state.
 * @route   GET /api/v1/auth/admin/analytics/installs
 * @access  Admin
 */
const getInstallsAnalytics = asyncHandler(async (req, res) => {
  const firstUser = await User.findOne({ isDeleted: { $ne: true } })
    .sort({ createdAt: 1 })
    .select('createdAt')
    .lean();

  const startDate = firstUser ? new Date(firstUser.createdAt) : new Date();
  startDate.setUTCHours(0, 0, 0, 0);

  const dailyAgg = await User.aggregate([
    { $match: { isDeleted: { $ne: true }, createdAt: { $gte: startDate } } },
    {
      $group: {
        _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: 'UTC' } },
        count: { $sum: 1 },
      },
    },
    { $sort: { _id: 1 } },
  ]);

  const countsByDay = new Map(dailyAgg.map((d) => [d._id, d.count]));

  // Fill in every day from the first signup to today (zero-filled gaps) so
  // the chart is a continuous line rather than skipping quiet days.
  const timeline = [];
  let cumulative = 0;
  const cursor = new Date(startDate);
  const today  = new Date();
  today.setUTCHours(0, 0, 0, 0);

  while (cursor <= today) {
    const key   = cursor.toISOString().slice(0, 10);
    const count = countsByDay.get(key) || 0;
    cumulative += count;
    timeline.push({ date: key, count, cumulative });
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }

  const stateAgg = await User.aggregate([
    { $match: { isDeleted: { $ne: true } } },
    {
      $project: {
        state: {
          $ifNull: ['$lastKnownLocation.state', '$address.state'],
        },
      },
    },
    { $match: { state: { $nin: [null, ''] } } },
    { $group: { _id: '$state', count: { $sum: 1 } } },
    { $sort: { count: -1 } },
    { $limit: 25 },
  ]);

  const totalUsers    = timeline.length ? timeline[timeline.length - 1].cumulative : 0;
  const totalWithState = stateAgg.reduce((s, r) => s + r.count, 0);

  return ApiResponse.success(res, {
    data: {
      timeline,
      totalUsers,
      byState: stateAgg.map((r) => ({ state: r._id, count: r.count })),
      totalWithState,
    },
    message: 'Installs analytics fetched',
  });
});

module.exports = {
  register,
  login,
  firebaseLogin,
  sendWhatsAppLoginOtp,
  sendSmsLoginOtp,
  otpSentMessage,
  smsAvailable,
  verifyWhatsAppLoginOtp,
  sendProfilePhoneOtp,
  verifyProfilePhoneOtp,
  completeProfile,
  refreshToken,
  getMe,
  updateProfile,
  uploadAvatar,
  changePassword,
  logout,
  updateFCMToken,
  updateNotifPrefs,
  updateLocation,
  getAllUsers,
  updateUserStatus,
  forgotPassword,
  resetPassword,
  deleteAccount,
  adminDeleteUser,
  getInstallsAnalytics,
  // Shared with partner onboarding (partnerApplicationController)
  normalizeE164Phone,
  createPhoneOtpChallenge,
  consumePhoneOtpChallenge,
  sendTokenResponse,
};
