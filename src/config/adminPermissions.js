/**
 * Admin Panel permissions.
 *
 * Staff accounts are Users with role 'admin' or 'superadmin'.
 *  - superadmin: every permission. There can be several.
 *  - admin with an adminRole: only that role's permissions.
 *  - admin without an adminRole ("legacy"): every permission except the
 *    super-admin-only ones, so existing admins keep working until a Super
 *    Admin gives them a role in Team and access.
 *
 * The backend checks these on every admin request (see middleware/auth.js);
 * hiding a button in the Admin Panel is only a convenience.
 */

const PERMISSION_GROUPS = [
  { key: 'dashboard', label: 'Dashboard', permissions: [
    ['dashboard.view', 'View dashboard and counts'],
  ] },
  { key: 'customers', label: 'Customers', permissions: [
    ['customers.view', 'View customers'],
    ['customers.manage', 'Suspend, reactivate and edit customers'],
    ['customers.reveal', 'See full phone numbers and emails'],
  ] },
  { key: 'partners', label: 'Partners', permissions: [
    ['partners.view', 'View partners and applications'],
    ['partners.manage', 'Edit partners, service areas and the partner page'],
    ['partners.approve', 'Approve, reject, suspend and reactivate partners'],
  ] },
  { key: 'salons', label: 'Salons', permissions: [
    ['salons.view', 'View salons'],
    ['salons.manage', 'Edit and delete salons'],
    ['salons.approve', 'Approve and reject salons'],
  ] },
  { key: 'enquiries', label: 'Enquiries and leads (CRM)', permissions: [
    ['enquiries.view', 'View enquiries and leads within their data scope'],
    ['enquiries.manage', 'Update enquiries, add notes and follow-ups, add leads'],
    ['enquiries.assign', 'Assign enquiries to other people'],
  ] },
  { key: 'catalog', label: 'Services and content', permissions: [
    ['catalog.view', 'View services, categories, coverage and home page'],
    ['catalog.manage', 'Edit services, categories, coverage and home page'],
  ] },
  { key: 'bookings', label: 'Bookings', permissions: [
    ['bookings.view', 'View bookings'],
    ['bookings.manage', 'Change booking status and assign partners'],
  ] },
  { key: 'commerce', label: 'Shop', permissions: [
    ['products.view', 'View products, reviews and sellers'],
    ['products.manage', 'Edit products and sellers, hide reviews'],
    ['orders.view', 'View orders'],
    ['orders.manage', 'Change order status'],
  ] },
  { key: 'finance', label: 'Finance', permissions: [
    ['finance.view', 'View payouts, ledgers and finance reports'],
    ['payouts.manage', 'Create wallet adjustments'],
    ['payouts.approve', 'Approve, reject and mark payouts paid'],
    ['bank.reveal', 'View and edit bank details'],
  ] },
  { key: 'engagement', label: 'Notifications and content', permissions: [
    ['notifications.view', 'View notification history and templates'],
    ['notifications.send', 'Send and schedule push notifications'],
    ['content.view', 'View banners, reels and the Shop page'],
    ['content.manage', 'Edit banners, reels and the Shop page'],
  ] },
  { key: 'support', label: 'Support', permissions: [
    ['support.view', 'View support conversations'],
    ['support.reply', 'Reply to customers'],
  ] },
  { key: 'jobs', label: 'Jobs portal', permissions: [
    ['jobs.view', 'View job seekers, employers and listings'],
    ['jobs.manage', 'Approve and edit jobs portal records'],
  ] },
  { key: 'admin', label: 'Administration', permissions: [
    ['reports.view', 'View reports'],
    ['settings.manage', 'Change platform settings'],
    ['audit.view', 'View the audit log'],
    ['team.view', 'View employees'],
    ['team.manage', 'Create employees and assign roles'],
    ['roles.manage', 'Create and edit roles'],
  ] },
];

const ALL_PERMISSIONS = PERMISSION_GROUPS.flatMap((g) => g.permissions.map(([key]) => key));
const PERMISSION_SET = new Set(ALL_PERMISSIONS);

// Only Super Admins hold these; legacy admins without a role do not.
const SUPER_ONLY = new Set(['roles.manage', 'team.manage']);

const SCOPES = ['own', 'assigned', 'team', 'department', 'all'];

const views = (...mods) => mods.map((m) => `${m}.view`);

// Permission templates. Super Admins can edit them or add new roles.
const DEFAULT_ROLES = [
  { key: 'sales_manager', name: 'Sales Manager', department: 'Sales', scope: 'team', permissions: [
    'dashboard.view', ...views('customers', 'partners', 'salons', 'enquiries'), 'enquiries.manage', 'enquiries.assign',
    'partners.manage', 'catalog.view', 'bookings.view', 'reports.view', 'team.view',
  ] },
  { key: 'sales_executive', name: 'Sales Executive', department: 'Sales', scope: 'assigned', permissions: [
    'dashboard.view', ...views('partners', 'salons', 'enquiries'), 'enquiries.manage', 'catalog.view',
  ] },
  { key: 'operations_manager', name: 'Operations Manager', department: 'Operations', scope: 'all', permissions: [
    'dashboard.view', ...views('customers', 'partners', 'salons', 'catalog', 'bookings', 'orders', 'products', 'support'),
    'customers.manage', 'partners.manage', 'partners.approve', 'salons.manage', 'salons.approve',
    'catalog.manage', 'bookings.manage', 'orders.manage', 'support.reply', 'reports.view', 'team.view',
  ] },
  { key: 'operations_executive', name: 'Operations Executive', department: 'Operations', scope: 'assigned', permissions: [
    'dashboard.view', ...views('customers', 'partners', 'salons', 'catalog', 'bookings', 'orders'),
    'bookings.manage', 'orders.manage',
  ] },
  { key: 'finance_manager', name: 'Finance Manager', department: 'Finance', scope: 'all', permissions: [
    'dashboard.view', 'finance.view', 'payouts.manage', 'payouts.approve', 'bank.reveal',
    'orders.view', 'bookings.view', 'reports.view', 'settings.manage', 'audit.view',
  ] },
  { key: 'finance_executive', name: 'Finance Executive', department: 'Finance', scope: 'department', permissions: [
    'dashboard.view', 'finance.view', 'payouts.manage', 'orders.view', 'bookings.view', 'reports.view',
  ] },
  { key: 'customer_support', name: 'Customer Support', department: 'Support', scope: 'assigned', permissions: [
    'dashboard.view', 'customers.view', 'bookings.view', 'orders.view', 'support.view', 'support.reply',
  ] },
  { key: 'marketing_manager', name: 'Marketing Manager', department: 'Marketing', scope: 'all', permissions: [
    'dashboard.view', 'customers.view', 'notifications.view', 'notifications.send',
    'content.view', 'content.manage', 'catalog.view', 'catalog.manage', 'reports.view',
  ] },
  { key: 'marketing_executive', name: 'Marketing Executive', department: 'Marketing', scope: 'department', permissions: [
    'dashboard.view', 'notifications.view', 'content.view', 'content.manage', 'catalog.view',
  ] },
];

/* ── Which permission an admin request needs ─────────────────────────────── */

// Matched against the full path after /api/v1, first match wins.
// [method regex, path regex, read permission, write permission]
const RULES = [
  [/.*/, /^\/payouts\/admin\/requests\/[^/]+\/(approve|reject|paid)/, null, 'payouts.approve'],
  [/.*/, /^\/payouts\/admin\/(bank-details|sellers\/[^/]+\/bank)/, 'bank.reveal', 'bank.reveal'],
  [/.*/, /^\/payouts\/admin\/settings/, 'finance.view', 'settings.manage'],
  [/.*/, /^\/payouts\/admin\/audit-logs/, 'audit.view', 'audit.view'],
  [/.*/, /^\/payouts/, 'finance.view', 'payouts.manage'],
  [/.*/, /^\/auth\/admin\/analytics/, 'dashboard.view', 'dashboard.view'],
  [/.*/, /^\/auth\/admin\/users/, 'customers.view', 'customers.manage'],
  [/.*/, /^\/activity/, 'customers.view', 'customers.manage'],
  [/.*/, /^\/loyalty/, 'customers.view', 'customers.manage'],
  [/.*/, /^\/reviews/, 'products.view', 'products.manage'],
  [/.*/, /^\/providers\/admin\/[^/]+\/(approve|reject|suspend|reactivate)/, null, 'partners.approve'],
  [/.*/, /^\/stylists\/[^/]+\/(approve|reject)/, null, 'partners.approve'],
  [/.*/, /^\/partner-applications\/admin\/[^/]+\/(approve|reject|review)/, null, 'partners.approve'],
  [/.*/, /^\/partner-leads\/admin\/[^/]+\/(approve|reject|reopen)/, null, 'partners.approve'],
  [/.*/, /^\/(providers|stylists|partner-applications|partner-leads|partner-onboarding)/, 'partners.view', 'partners.manage'],
  [/.*/, /^\/salon-partners\/[^/]+\/status/, null, 'salons.approve'],
  [/.*/, /^\/(salon-partners|salon-appointments)/, 'salons.view', 'salons.manage'],
  [/.*/, /^\/(franchise|salon-spaces)/, 'enquiries.view', 'enquiries.manage'],
  [/.*/, /^\/(services|categories|home|service-areas|service-cart)/, 'catalog.view', 'catalog.manage'],
  [/.*/, /^\/bookings/, 'bookings.view', 'bookings.manage'],
  [/.*/, /^\/orders/, 'orders.view', 'orders.manage'],
  [/.*/, /^\/(products|sellers)/, 'products.view', 'products.manage'],
  [/.*/, /^\/admin-maintenance\/(generated-details|clear-generated-details)/, 'products.view', 'products.manage'],
  [/.*/, /^\/notifications\/admin-badge-counts/, 'dashboard.view', 'dashboard.view'],
  [/.*/, /^\/notifications/, 'notifications.view', 'notifications.send'],
  [/.*/, /^\/support/, 'support.view', 'support.reply'],
  [/.*/, /^\/(banners|reels|uploads|shop-page)/, 'content.view', 'content.manage'],
  [/.*/, /^\/(jobs|job-registration)/, 'jobs.view', 'jobs.manage'],
];

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Permission needed for an admin request, or null when no rule matches. */
function permissionForRequest(method, path) {
  const p = String(path || '').replace(/^\/api\/v\d+/, '').split('?')[0];
  const isRead = READ_METHODS.has(String(method).toUpperCase());
  for (const [m, re, read, write] of RULES) {
    if (!m.test(method) || !re.test(p)) continue;
    return (isRead ? read || write : write) || null;
  }
  return null;
}

/** Effective permission list for a staff user (role must be populated). */
function permissionsFor(user) {
  if (!user) return [];
  if (user.role === 'superadmin') return ALL_PERMISSIONS.slice();
  if (user.role !== 'admin') return [];
  const role = user._adminRoleDoc
    || (user.adminRole && Array.isArray(user.adminRole.permissions) ? user.adminRole : null);
  if (!user.adminRole) return ALL_PERMISSIONS.filter((p) => !SUPER_ONLY.has(p)); // legacy admin
  if (!role || role.isActive === false) return [];
  return (role.permissions || []).filter((p) => PERMISSION_SET.has(p));
}

/** Data scope for record-level filtering: Super Admins and legacy admins see all. */
function scopeFor(user) {
  if (!user || user.role === 'superadmin' || !user.adminRole) return 'all';
  const role = user._adminRoleDoc;
  return role && SCOPES.includes(role.scope) ? role.scope : 'own';
}

function hasPermission(user, permission) {
  if (!permission) return user?.role === 'superadmin';
  return permissionsFor(user).includes(permission);
}

module.exports = {
  PERMISSION_GROUPS,
  ALL_PERMISSIONS,
  PERMISSION_SET,
  SUPER_ONLY,
  SCOPES,
  DEFAULT_ROLES,
  permissionForRequest,
  permissionsFor,
  hasPermission,
  scopeFor,
};
