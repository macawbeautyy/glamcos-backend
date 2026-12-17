/**
 * Records every admin change (POST, PUT, PATCH, DELETE by a staff account)
 * and every read of sensitive data, once the response is sent. Endpoints can
 * add detail of their own with utils/audit.js; this is the safety net that
 * makes sure nothing an admin changes goes unrecorded.
 */
const { AsyncLocalStorage } = require('node:async_hooks');
const { audit } = require('../utils/audit');

// Marks the current request once an endpoint has written its own audit entry
// (models/AuditLog.js sets `ownEntry`), so the safety net does not add a
// second, less detailed one.
const requestContext = new AsyncLocalStorage();

const STAFF = new Set(['admin', 'superadmin']);
const WRITE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const SENSITIVE_READ = /\/payouts\/admin\/bank-details|\/export|\/reveal/;
// Routes that write their own, richer audit entries, and housekeeping that
// changes no business data (clearing a sidebar badge).
const SKIP = /^\/api\/v\d+\/(auth\/(admin\/)?login|admin\/(team|roles|logout)|notifications\/admin-badge-counts)/;

function adminAudit(req, res, next) {
  const ctx = { ownEntry: false };
  res.on('finish', () => {
    if (ctx.ownEntry) return;
    const user = req.user;
    if (!user || !STAFF.has(user.role)) return;
    const path = req.originalUrl.split('?')[0];
    const write = WRITE.has(req.method);
    if (!write && !SENSITIVE_READ.test(path)) return;
    if (SKIP.test(path)) return;
    const route = `${req.baseUrl || ''}${req.route?.path || ''}`.replace(/^\/api\/v\d+/, '') || path;
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const status = res.statusCode;
    audit(req, `${req.method} ${route}`, {
      targetType: (route.split('/')[1] || null),
      targetId: req.params?.id || req.params?.userId || req.params?.sellerId || null,
      result: status < 400 ? 'success' : status === 401 || status === 403 ? 'denied' : 'failure',
      reason: body.reason || body.note || body.adminNote || body.rejectionReason || null,
      meta: { status, path, permission: req.permission || null, fields: Object.keys(body).slice(0, 30), body },
    });
  });
  requestContext.run(ctx, next);
}

module.exports = adminAudit;
module.exports.requestContext = requestContext;
