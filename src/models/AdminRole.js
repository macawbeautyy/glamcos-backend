/**
 * AdminRole: a named set of Admin Panel permissions given to employees.
 * Default templates are created on first use (see adminTeamController) and
 * can be edited by Super Admins. Super Admin itself is not a role here:
 * it is User.role === 'superadmin'.
 */
const mongoose = require('mongoose');
const { SCOPES } = require('../config/adminPermissions');

const AdminRoleSchema = new mongoose.Schema(
  {
    key:         { type: String, trim: true, lowercase: true, unique: true, sparse: true },
    name:        { type: String, required: true, trim: true, maxlength: 60 },
    description: { type: String, trim: true, maxlength: 300, default: '' },
    department:  { type: String, trim: true, maxlength: 60, default: '' },
    permissions: { type: [String], default: [] },
    // How much data the role may see once records carry owners (CRM, support).
    scope:       { type: String, enum: SCOPES, default: 'all' },
    isTemplate:  { type: Boolean, default: false },
    isActive:    { type: Boolean, default: true },
    createdBy:   { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    updatedBy:   { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true }
);

AdminRoleSchema.index({ name: 1 }, { unique: true, collation: { locale: 'en', strength: 2 } });

module.exports = mongoose.model('AdminRole', AdminRoleSchema);
