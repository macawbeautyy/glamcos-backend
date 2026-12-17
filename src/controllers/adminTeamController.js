/**
 * Team and access: Admin Panel sign-in, employees, roles and the audit log.
 *
 * Rules enforced here (not only in the Admin Panel):
 *  - Only staff (admin / superadmin) can sign in to the Admin Panel.
 *  - Five wrong passwords lock a staff account for 15 minutes.
 *  - Nobody changes their own role, status or permissions.
 *  - Only Super Admins create, change or remove Super Admins; there can be
 *    several, but the last active one cannot be removed.
 *  - Nobody grants a permission they do not hold themselves.
 *  - Every change is written to the audit log.
 */
const mongoose = require('mongoose');
const User = require('../models/User');
const AdminRole = require('../models/AdminRole');
const AuditLog = require('../models/AuditLog');
const ApiError = require('../utils/ApiError');
const ApiResponse = require('../utils/ApiResponse');
const asyncHandler = require('../utils/asyncHandler');
const { audit } = require('../utils/audit');
const { clearAdminRoleCache } = require('../middleware/auth');
const {
  PERMISSION_GROUPS, PERMISSION_SET, SCOPES, DEFAULT_ROLES, permissionsFor,
} = require('../config/adminPermissions');

const MAX_FAILED_LOGINS = 5;
const LOCK_MINUTES = 15;
const STAFF = ['admin', 'superadmin'];

const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const isId = (id) => mongoose.Types.ObjectId.isValid(String(id || ''));

async function ensureDefaultRoles() {
  const existing = new Set((await AdminRole.find({ key: { $in: DEFAULT_ROLES.map((r) => r.key) } }, 'key').lean()).map((r) => r.key));
  const missing = DEFAULT_ROLES.filter((r) => !existing.has(r.key));
  if (!missing.length) return;
  await Promise.all(missing.map((r) => AdminRole.updateOne(
    { key: r.key },
    { $setOnInsert: { ...r, isTemplate: true, description: `${r.department} template` } },
    { upsert: true },
  ).catch((err) => { if (err.code !== 11000) throw err; })));
}

function presentRole(role, memberCount) {
  if (!role) return null;
  return {
    id: String(role._id),
    key: role.key || null,
    name: role.name,
    description: role.description || '',
    department: role.department || '',
    permissions: (role.permissions || []).filter((p) => PERMISSION_SET.has(p)),
    scope: role.scope,
    isTemplate: Boolean(role.isTemplate),
    isActive: role.isActive !== false,
    memberCount: memberCount ?? undefined,
    updatedAt: role.updatedAt,
  };
}

function presentStaff(user, role) {
  const legacy = user.role === 'admin' && !user.adminRole;
  return {
    id: String(user._id),
    firstName: user.firstName,
    lastName: user.lastName,
    email: user.email,
    phone: user.phone || null,
    isSuperAdmin: user.role === 'superadmin',
    legacyFullAccess: legacy,
    role: user.role === 'superadmin' ? null : presentRole(role || (user.adminRole?.name ? user.adminRole : null)),
    department: user.department || role?.department || null,
    status: user.status,
    lastLogin: user.lastLogin || null,
    createdAt: user.createdAt,
  };
}

function meResponse(user) {
  const role = user._adminRoleDoc || null;
  return {
    user: presentStaff(user, role),
    permissions: permissionsFor(user),
    scope: user.role === 'superadmin' || !role ? 'all' : role.scope,
  };
}

/* ── Sign-in ─────────────────────────────────────────────────────────────── */

/**
 * @route POST /api/v1/auth/admin/login  (public, rate limited)
 * Staff only. Returns a 12-hour Admin Panel session.
 */
const adminLogin = asyncHandler(async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  if (!email || !password) throw ApiError.badRequest('Please enter your email and password.');

  const user = await User.findOne({ email }).select('+password +failedLoginCount +lockUntil');
  const fail = async (reason, actor) => {
    await audit(req, 'auth.admin_login', { actor, result: 'failure', reason, meta: { email } });
    throw ApiError.unauthorized('Incorrect email or password.');
  };

  // Same answer for unknown accounts and non-staff accounts, so the form
  // does not reveal who has admin access.
  if (!user || !STAFF.includes(user.role) || user.isDeleted) await fail('not staff or unknown', user || null);

  if (user.lockUntil && user.lockUntil > new Date()) {
    await audit(req, 'auth.admin_login', { actor: user, result: 'denied', reason: 'account locked' });
    const mins = Math.ceil((user.lockUntil - Date.now()) / 60000);
    throw ApiError.tooMany(`Too many wrong attempts. Try again in ${mins} minute${mins === 1 ? '' : 's'}.`);
  }

  const ok = await user.matchPassword(password);
  if (!ok) {
    const count = (user.failedLoginCount || 0) + 1;
    const update = { failedLoginCount: count };
    if (count >= MAX_FAILED_LOGINS) {
      update.lockUntil = new Date(Date.now() + LOCK_MINUTES * 60000);
      update.failedLoginCount = 0;
      await audit(req, 'auth.admin_locked', { actor: user, result: 'denied', reason: `${MAX_FAILED_LOGINS} wrong passwords` });
    }
    await User.updateOne({ _id: user._id }, { $set: update });
    await fail('wrong password', user);
  }

  if (user.status !== 'active') {
    await audit(req, 'auth.admin_login', { actor: user, result: 'denied', reason: `account ${user.status}` });
    throw ApiError.forbidden('This admin account is not active. Ask a Super Admin.');
  }

  if (user.role === 'admin' && user.adminRole) {
    user._adminRoleDoc = await AdminRole.findById(user.adminRole).lean();
    if (!user._adminRoleDoc || user._adminRoleDoc.isActive === false) {
      await audit(req, 'auth.admin_login', { actor: user, result: 'denied', reason: 'role inactive' });
      throw ApiError.forbidden('Your role is switched off. Ask a Super Admin.');
    }
  }

  await User.updateOne(
    { _id: user._id },
    { $set: { failedLoginCount: 0, lockUntil: null, lastLogin: new Date() }, $inc: { loginCount: 1 } },
  );
  await audit(req, 'auth.admin_login', { actor: user });

  return ApiResponse.success(res, {
    message: 'Signed in',
    data: { token: user.getAdminToken(), expiresIn: require('../config/env').jwt.adminExpire, ...meResponse(user) },
  });
});

/** @route GET /api/v1/admin/me */
const getMe = asyncHandler(async (req, res) => ApiResponse.success(res, { data: meResponse(req.user) }));

/** @route POST /api/v1/admin/logout  Ends every Admin Panel session of this account. */
const logout = asyncHandler(async (req, res) => {
  await User.updateOne({ _id: req.user._id }, { $inc: { adminSessionVersion: 1 } });
  await audit(req, 'auth.admin_logout');
  return ApiResponse.success(res, { message: 'Signed out' });
});

/* ── Permissions and roles ───────────────────────────────────────────────── */

const listPermissions = asyncHandler(async (_req, res) => ApiResponse.success(res, {
  data: {
    groups: PERMISSION_GROUPS.map((g) => ({
      key: g.key, label: g.label, permissions: g.permissions.map(([key, label]) => ({ key, label })),
    })),
    scopes: SCOPES,
  },
}));

const listRoles = asyncHandler(async (_req, res) => {
  await ensureDefaultRoles();
  const [roles, counts] = await Promise.all([
    AdminRole.find().sort({ department: 1, name: 1 }).lean(),
    User.aggregate([{ $match: { role: 'admin', adminRole: { $ne: null } } }, { $group: { _id: '$adminRole', n: { $sum: 1 } } }]),
  ]);
  const byRole = new Map(counts.map((c) => [String(c._id), c.n]));
  return ApiResponse.success(res, { data: roles.map((r) => presentRole(r, byRole.get(String(r._id)) || 0)) });
});

function cleanRoleInput(body, actor, { partial = false } = {}) {
  const out = {};
  if (!partial || body.name !== undefined) {
    const name = String(body.name || '').trim();
    if (name.length < 2 || name.length > 60) throw ApiError.badRequest('Role name must be 2 to 60 characters.');
    out.name = name;
  }
  if (body.description !== undefined) out.description = String(body.description || '').trim().slice(0, 300);
  if (body.department !== undefined) out.department = String(body.department || '').trim().slice(0, 60);
  if (body.scope !== undefined) {
    if (!SCOPES.includes(body.scope)) throw ApiError.badRequest('Unknown data scope.');
    out.scope = body.scope;
  }
  if (body.isActive !== undefined) out.isActive = Boolean(body.isActive);
  if (!partial || body.permissions !== undefined) {
    if (!Array.isArray(body.permissions)) throw ApiError.badRequest('Permissions must be a list.');
    const perms = [...new Set(body.permissions.map(String))];
    const unknown = perms.filter((p) => !PERMISSION_SET.has(p));
    if (unknown.length) throw ApiError.badRequest(`Unknown permissions: ${unknown.join(', ')}`);
    const mine = new Set(permissionsFor(actor));
    const beyond = perms.filter((p) => !mine.has(p));
    if (beyond.length) throw ApiError.forbidden(`You cannot grant permissions you do not have: ${beyond.join(', ')}`);
    out.permissions = perms;
  }
  return out;
}

const createRole = asyncHandler(async (req, res) => {
  const input = cleanRoleInput(req.body || {}, req.user);
  let role;
  try {
    role = await AdminRole.create({ ...input, createdBy: req.user._id, updatedBy: req.user._id });
  } catch (err) {
    if (err.code === 11000) throw ApiError.conflict('A role with this name already exists.');
    throw err;
  }
  await audit(req, 'role.create', { target: role, after: presentRole(role) });
  return ApiResponse.created(res, { data: presentRole(role.toObject(), 0), message: 'Role created' });
});

const updateRole = asyncHandler(async (req, res) => {
  if (!isId(req.params.id)) throw ApiError.notFound('Role not found.');
  const role = await AdminRole.findById(req.params.id);
  if (!role) throw ApiError.notFound('Role not found.');
  if (req.user.role !== 'superadmin' && String(req.user.adminRole) === String(role._id)) {
    throw ApiError.forbidden('You cannot change your own role.');
  }
  const before = presentRole(role.toObject());
  const input = cleanRoleInput(req.body || {}, req.user, { partial: true });
  Object.assign(role, input, { updatedBy: req.user._id });
  try {
    await role.save();
  } catch (err) {
    if (err.code === 11000) throw ApiError.conflict('A role with this name already exists.');
    throw err;
  }
  clearAdminRoleCache();
  await audit(req, 'role.update', { target: role, before, after: presentRole(role.toObject()) });
  return ApiResponse.success(res, { data: presentRole(role.toObject()), message: 'Role saved' });
});

const deleteRole = asyncHandler(async (req, res) => {
  if (!isId(req.params.id)) throw ApiError.notFound('Role not found.');
  const role = await AdminRole.findById(req.params.id);
  if (!role) throw ApiError.notFound('Role not found.');
  const members = await User.countDocuments({ adminRole: role._id, role: 'admin' });
  if (members) throw ApiError.badRequest(`Move the ${members} employee${members === 1 ? '' : 's'} with this role to another role first.`);
  await AdminRole.deleteOne({ _id: role._id });
  clearAdminRoleCache();
  await audit(req, 'role.delete', { target: role, before: presentRole(role.toObject()) });
  return ApiResponse.success(res, { message: 'Role deleted' });
});

/* ── Employees ───────────────────────────────────────────────────────────── */

const listTeam = asyncHandler(async (req, res) => {
  const { search, status, roleId } = req.query;
  const filter = { role: { $in: STAFF }, isDeleted: { $ne: true } };
  if (status && status !== 'all') filter.status = status;
  if (roleId === 'super') filter.role = 'superadmin';
  else if (roleId === 'legacy') Object.assign(filter, { role: 'admin', adminRole: null });
  else if (roleId && isId(roleId)) Object.assign(filter, { role: 'admin', adminRole: roleId });
  if (search) {
    const rx = new RegExp(escapeRegex(String(search)).slice(0, 64), 'i');
    filter.$or = [{ firstName: rx }, { lastName: rx }, { email: rx }];
  }
  const users = await User.find(filter)
    .select('firstName lastName email phone role status adminRole department lastLogin createdAt')
    .populate('adminRole')
    .sort({ role: -1, firstName: 1 })
    .limit(500)
    .lean();
  return ApiResponse.success(res, { data: users.map((u) => presentStaff(u, u.adminRole)) });
});

async function activeSuperAdmins(excludeId) {
  return User.countDocuments({ role: 'superadmin', status: 'active', isDeleted: { $ne: true }, _id: { $ne: excludeId } });
}

async function resolveRole(roleId, actor) {
  if (!isId(roleId)) throw ApiError.badRequest('Choose a role.');
  const role = await AdminRole.findById(roleId).lean();
  if (!role) throw ApiError.badRequest('That role no longer exists.');
  const mine = new Set(permissionsFor(actor));
  const beyond = (role.permissions || []).filter((p) => !mine.has(p));
  if (beyond.length) throw ApiError.forbidden('You cannot give a role with more access than you have.');
  return role;
}

const createStaff = asyncHandler(async (req, res) => {
  const b = req.body || {};
  const firstName = String(b.firstName || '').trim();
  const lastName = String(b.lastName || '').trim();
  const email = String(b.email || '').trim().toLowerCase();
  const password = String(b.password || '');
  if (!firstName) throw ApiError.badRequest('First name is required.');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw ApiError.badRequest('Enter a valid email address.');
  if (password.length < 10 || !/[A-Za-z]/.test(password) || !/\d/.test(password)) {
    throw ApiError.badRequest('Temporary password must be at least 10 characters with letters and numbers.');
  }
  const makeSuper = Boolean(b.isSuperAdmin);
  if (makeSuper && req.user.role !== 'superadmin') throw ApiError.forbidden('Only a Super Admin can create a Super Admin.');
  const role = makeSuper ? null : await resolveRole(b.roleId, req.user);

  if (await User.exists({ email })) {
    throw ApiError.conflict('An account with this email already exists. Use a separate work email for admin access.');
  }

  const user = await User.create({
    firstName,
    lastName: lastName || '-',
    email,
    password,
    role: makeSuper ? 'superadmin' : 'admin',
    adminRole: role ? role._id : null,
    department: String(b.department || role?.department || '').trim() || null,
    status: 'active',
    isEmailVerified: true,
    staffCreatedBy: req.user._id,
  });
  const out = presentStaff(user.toObject(), role);
  await audit(req, 'team.create', { target: user, after: out });
  return ApiResponse.created(res, { data: out, message: 'Employee added' });
});

const updateStaff = asyncHandler(async (req, res) => {
  if (!isId(req.params.id)) throw ApiError.notFound('Employee not found.');
  if (String(req.params.id) === String(req.user._id)) {
    throw ApiError.forbidden('You cannot change your own access. Ask another Super Admin.');
  }
  const user = await User.findOne({ _id: req.params.id, role: { $in: STAFF }, isDeleted: { $ne: true } }).populate('adminRole');
  if (!user) throw ApiError.notFound('Employee not found.');
  const actorIsSuper = req.user.role === 'superadmin';
  if (user.role === 'superadmin' && !actorIsSuper) throw ApiError.forbidden('Only a Super Admin can change a Super Admin.');

  const before = presentStaff(user.toObject(), user.adminRole);
  const b = req.body || {};
  let endSessions = false;

  if (b.isSuperAdmin !== undefined) {
    if (!actorIsSuper) throw ApiError.forbidden('Only a Super Admin can change Super Admin access.');
    const wantSuper = Boolean(b.isSuperAdmin);
    if (!wantSuper && user.role === 'superadmin') {
      if (!(await activeSuperAdmins(user._id))) throw ApiError.badRequest('There must always be at least one active Super Admin.');
      if (!b.roleId) throw ApiError.badRequest('Choose the role this person will have instead.');
    }
    if (wantSuper !== (user.role === 'superadmin')) {
      user.role = wantSuper ? 'superadmin' : 'admin';
      if (wantSuper) user.adminRole = null;
      endSessions = true;
    }
  }
  if (b.roleId !== undefined && user.role === 'admin') {
    const role = await resolveRole(b.roleId, req.user);
    if (String(user.adminRole?._id || user.adminRole || '') !== String(role._id)) endSessions = true;
    user.adminRole = role._id;
    if (b.department === undefined && role.department) user.department = role.department;
  }
  if (b.department !== undefined) user.department = String(b.department || '').trim().slice(0, 60) || null;
  if (b.firstName !== undefined) user.firstName = String(b.firstName).trim() || user.firstName;
  if (b.lastName !== undefined) user.lastName = String(b.lastName).trim() || user.lastName;
  if (b.status !== undefined) {
    if (!['active', 'suspended'].includes(b.status)) throw ApiError.badRequest('Status must be active or suspended.');
    if (b.status !== 'active' && user.role === 'superadmin' && !(await activeSuperAdmins(user._id))) {
      throw ApiError.badRequest('There must always be at least one active Super Admin.');
    }
    if (b.status !== user.status) endSessions = true;
    user.status = b.status;
  }
  if (b.password !== undefined) {
    const pw = String(b.password);
    if (pw.length < 10 || !/[A-Za-z]/.test(pw) || !/\d/.test(pw)) {
      throw ApiError.badRequest('Temporary password must be at least 10 characters with letters and numbers.');
    }
    user.password = pw;
    endSessions = true;
  }
  if (endSessions) user.adminSessionVersion = (user.adminSessionVersion || 0) + 1;

  await user.save({ validateBeforeSave: false });
  clearAdminRoleCache();
  const fresh = await User.findById(user._id).populate('adminRole').lean();
  const after = presentStaff(fresh, fresh.adminRole);
  await audit(req, 'team.update', {
    target: user, before, after, reason: b.reason || null,
    meta: { passwordReset: b.password !== undefined, signedOut: endSessions },
  });
  return ApiResponse.success(res, { data: after, message: 'Saved' });
});

/** @route POST /api/v1/admin/team/:id/sign-out  Ends that person's Admin Panel sessions. */
const signOutStaff = asyncHandler(async (req, res) => {
  if (!isId(req.params.id)) throw ApiError.notFound('Employee not found.');
  const user = await User.findOne({ _id: req.params.id, role: { $in: STAFF } });
  if (!user) throw ApiError.notFound('Employee not found.');
  if (user.role === 'superadmin' && req.user.role !== 'superadmin') throw ApiError.forbidden('Only a Super Admin can do this.');
  await User.updateOne({ _id: user._id }, { $inc: { adminSessionVersion: 1 } });
  await audit(req, 'team.sign_out', { target: user });
  return ApiResponse.success(res, { message: 'Signed out of the Admin Panel' });
});

/* ── Audit log ───────────────────────────────────────────────────────────── */

const listAuditLogs = asyncHandler(async (req, res) => {
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 50));
  const filter = {};
  if (req.query.action) filter.action = { $regex: escapeRegex(String(req.query.action)).slice(0, 64), $options: 'i' };
  if (req.query.actor && isId(req.query.actor)) filter.actor = req.query.actor;
  if (req.query.targetId) filter.targetId = String(req.query.targetId).slice(0, 64);
  if (['success', 'failure', 'denied'].includes(req.query.result)) filter.result = req.query.result;
  const from = req.query.from ? new Date(req.query.from) : null;
  const to = req.query.to ? new Date(req.query.to) : null;
  if ((from && !Number.isNaN(+from)) || (to && !Number.isNaN(+to))) {
    filter.createdAt = {};
    if (from && !Number.isNaN(+from)) filter.createdAt.$gte = from;
    if (to && !Number.isNaN(+to)) filter.createdAt.$lte = to;
  }
  const [items, total] = await Promise.all([
    AuditLog.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit)
      .populate('actor', 'firstName lastName email role').lean(),
    AuditLog.countDocuments(filter),
  ]);
  return ApiResponse.success(res, { data: { items, total, page, limit } });
});

module.exports = {
  adminLogin, getMe, logout,
  listPermissions, listRoles, createRole, updateRole, deleteRole,
  listTeam, createStaff, updateStaff, signOutStaff,
  listAuditLogs, ensureDefaultRoles,
  MAX_FAILED_LOGINS,
};
