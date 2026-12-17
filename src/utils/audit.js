/**
 * Record an audit event. Never throws: a failed audit write is logged and the
 * request carries on, so auditing cannot take the Admin Panel down.
 */
const AuditLog = require('../models/AuditLog');

const SECRET_KEYS = /pass(word)?|token|secret|otp|code|account(number)?|ifsc|pan|aadhaar|cvv/i;

/** Copy of a plain object without secret-looking fields, cut to a safe size. */
function redact(value, depth = 0) {
  if (value == null || depth > 3) return value == null ? value : '[nested]';
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => redact(v, depth + 1));
  if (typeof value === 'object') {
    if (value._bsontype === 'ObjectId' || value instanceof Date) return String(value);
    const out = {};
    for (const [k, v] of Object.entries(value).slice(0, 40)) {
      out[k] = SECRET_KEYS.test(k) ? '[hidden]' : redact(v, depth + 1);
    }
    return out;
  }
  if (typeof value === 'string' && value.length > 300) return `${value.slice(0, 300)}…`;
  return value;
}

function requestContext(req) {
  if (!req) return {};
  const fwd = String(req.headers?.['x-forwarded-for'] || '').split(',')[0].trim();
  return {
    ip: fwd || req.ip || null,
    userAgent: String(req.headers?.['user-agent'] || '').slice(0, 300) || null,
  };
}

async function audit(req, action, {
  actor, target, targetType, targetId, result = 'success', reason, before, after, meta,
} = {}) {
  try {
    const who = actor || req?.user || null;
    await AuditLog.create({
      action,
      actor: who?._id || null,
      actorRole: who?.role || null,
      actorEmail: who?.email || null,
      targetType: targetType || (target && target.constructor?.modelName) || null,
      targetId: targetId != null ? String(targetId) : (target?._id ? String(target._id) : null),
      result,
      reason: reason ? String(reason).slice(0, 500) : null,
      before: before ? redact(before) : undefined,
      after: after ? redact(after) : undefined,
      meta: redact(meta || {}),
      ...requestContext(req),
    });
  } catch (err) {
    console.error('[audit] could not record', action, err.message);
  }
}

module.exports = { audit, redact, requestContext };
