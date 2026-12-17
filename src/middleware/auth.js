const jwt = require('jsonwebtoken');
const config = require('../config/env');
const ApiError = require('../utils/ApiError');
const asyncHandler = require('../utils/asyncHandler');

// Import User model lazily to avoid circular dependency
let User;
const getUser = () => {
  if (!User) User = require('../models/User');
  return User;
};
let AdminRole;
const getAdminRole = () => {
  if (!AdminRole) AdminRole = require('../models/AdminRole');
  return AdminRole;
};
const {
  permissionForRequest, permissionsFor, hasPermission,
} = require('../config/adminPermissions');

const STAFF_ROLES = new Set(['admin', 'superadmin']);
const isStaff = (user) => Boolean(user && STAFF_ROLES.has(user.role));

// Staff roles are read on every admin request; cache them briefly.
const roleCache = new Map();
const ROLE_TTL_MS = 30 * 1000;
async function loadAdminRole(id) {
  const key = String(id);
  const hit = roleCache.get(key);
  if (hit && hit.at > Date.now() - ROLE_TTL_MS) return hit.role;
  const role = await getAdminRole().findById(id).lean();
  roleCache.set(key, { role, at: Date.now() });
  return role;
}
const clearAdminRoleCache = () => roleCache.clear();

let Provider;
const getProvider = () => {
  if (!Provider) Provider = require('../models/Provider');
  return Provider;
};

/**
 * Protect routes - verify JWT token
 */
const protect = asyncHandler(async (req, _res, next) => {
  let token;

  // Check Authorization header
  if (req.headers.authorization?.startsWith('Bearer')) {
    token = req.headers.authorization.split(' ')[1];
  }
  // Fallback to cookie
  else if (req.cookies?.token) {
    token = req.cookies.token;
  }

  if (!token) {
    throw ApiError.unauthorized('Access denied. No token provided.');
  }

  try {
    // Verify token
    const decoded = jwt.verify(token, config.jwt.secret);

    // Get user from DB (exclude password)
    const UserModel = getUser();
    const user = await UserModel.findById(decoded.id).select('-password -refreshToken');

    if (!user) {
      throw ApiError.unauthorized('User associated with this token no longer exists.');
    }

    // Check if account has been deleted
    if (user.isDeleted) {
      throw ApiError.unauthorized('This account has been deleted.');
    }

    // Check if user is active
    if (user.status === 'suspended' || user.status === 'banned') {
      throw ApiError.forbidden('Your account has been suspended. Contact support.');
    }

    // Admin Panel sessions end when the staff member's session version moves
    // (role change, deactivation, "sign out everywhere"), or if the account
    // is no longer staff.
    if (decoded.adm) {
      if (!isStaff(user) || (user.adminSessionVersion || 0) !== decoded.sv) {
        throw ApiError.unauthorized('Your admin session has ended. Please sign in again.');
      }
    }
    if (user.role === 'admin' && user.adminRole) {
      user._adminRoleDoc = (await loadAdminRole(user.adminRole)) || { permissions: [], isActive: false };
    }

    // Attach user to request
    req.user = user;
    req.authToken = decoded;
    next();
  } catch (error) {
    if (error.name === 'JsonWebTokenError' || error.name === 'TokenExpiredError') {
      throw error; // Let error handler format it
    }
    throw error;
  }
});

/**
 * Authorize by role(s)
 * Usage: authorize('admin', 'provider')
 */
const authorize = (...roles) => {
  return (req, _res, next) => {
    if (!req.user) {
      throw ApiError.unauthorized('Authentication required.');
    }

    if (!roles.includes(req.user.role)) {
      throw ApiError.forbidden(
        `Role '${req.user.role}' is not authorized to access this resource.`
      );
    }

    // Admin employees with a role also need the permission this route maps
    // to. Super Admins and legacy admins (no role yet) pass; routes that no
    // rule covers stay open only to them.
    if (req.user.role === 'admin' && req.user.adminRole) {
      const needed = permissionForRequest(req.method, req.originalUrl);
      if (!needed || !hasPermission(req.user, needed)) {
        throw ApiError.forbidden('You do not have permission to do this.');
      }
      req.permission = needed;
    }

    next();
  };
};

const requireProvider = asyncHandler(async (req, _res, next) => {
  if (!req.user) throw ApiError.unauthorized('Authentication required.');

  const provider = await getProvider().findOne({
    user: req.user._id,
    status: { $in: ['active', 'approved'] },
  });
  if (!provider) {
    throw ApiError.forbidden('An active provider profile is required to access this resource.');
  }

  req.provider = provider;
  next();
});

/**
 * Optional auth - attaches user if token present, continues if not
 */
const optionalAuth = asyncHandler(async (req, _res, next) => {
  let token;

  if (req.headers.authorization?.startsWith('Bearer')) {
    token = req.headers.authorization.split(' ')[1];
  }

  if (token) {
    try {
      const decoded = jwt.verify(token, config.jwt.secret);
      const UserModel = getUser();
      req.user = await UserModel.findById(decoded.id).select('-password -refreshToken');
    } catch {
      // Token invalid - continue without user
    }
  }

  next();
});

/**
 * Require specific Admin Panel permission(s): staff only; any one of the
 * listed permissions is enough. Use after protect.
 */
const requirePermission = (...permissions) => (req, _res, next) => {
  if (!req.user) throw ApiError.unauthorized('Authentication required.');
  if (!isStaff(req.user)) throw ApiError.forbidden('Admin access required.');
  if (!permissions.some((p) => hasPermission(req.user, p))) {
    throw ApiError.forbidden('You do not have permission to do this.');
  }
  next();
};

module.exports = {
  protect, authorize, requireProvider, optionalAuth,
  requirePermission, isStaff, permissionsFor, hasPermission, clearAdminRoleCache,
};
