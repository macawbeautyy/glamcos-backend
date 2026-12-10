/**
 * Add Free Test Service
 * Usage: node src/utils/addTestService.js --confirm-production
 *
 * Adds a temporary, zero-total home service for testing booking notifications.
 */
const mongoose = require('mongoose');
const config   = require('../config/env');
const Service  = require('../models/Service');
const Category = require('../models/Category');
const User     = require('../models/User');
const TEST_TAG = 'free-test-booking';

async function run() {
  if (!process.argv.includes('--confirm-production')) {
    throw new Error('Pass --confirm-production to create this public production test service.');
  }

  const mongoUrl = new URL(config.mongoUri);
  if (['localhost', '127.0.0.1', '::1'].includes(mongoUrl.hostname)) {
    throw new Error('MONGO_URI points to a local database, not production.');
  }

  console.log(`Connecting to MongoDB host ${mongoUrl.hostname}`);
  await mongoose.connect(config.mongoUri);
  console.log('MongoDB connected');

  const category = await Category.findOne({
    isActive: true,
    type: { $in: ['service', 'both'] },
  }).lean();
  if (!category) {
    throw new Error('No active service category found.');
  }

  const admin = await User.findOne({
    role: { $in: ['superadmin', 'admin'] },
  }).select('_id').lean();
  if (!admin) throw new Error('No admin account found to own the test service.');

  const exists = await Service.findOne({ tags: TEST_TAG }).lean();
  if (exists) {
    console.log('Free test service already exists:', exists._id.toString());
    return;
  }

  const svc = await Service.create({
    name:        'Free Test Home Service',
    description: 'Temporary test-only home service. Total price is ₹0; deactivate after notification testing.',
    category:    category._id,
    provider:    admin._id,
    price:       0,
    duration:    30,
    serviceArea: 'on_site',
    status:      'active',
    isActive:    true,
    isAvailable: true,
    isPublished: true,
    isFeatured:  false,
    tags:        ['test', 'free', TEST_TAG],
  });

  console.log('');
  console.log('='.repeat(50));
  console.log('  TEMPORARY FREE TEST SERVICE CREATED');
  console.log('='.repeat(50));
  console.log('  Name  : Free Test Home Service');
  console.log('  ID    :', svc._id.toString());
  console.log('  Price : ₹0');
  console.log('='.repeat(50));
}

run()
  .catch((error) => {
    console.error('Could not create the free test service:', error.message);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());
