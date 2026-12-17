const mongoose = require('mongoose');
const logger = require('../utils/logger');

const connectDB = async () => {
  const config = require('./env');

  const options = {
    maxPoolSize: 10,
    serverSelectionTimeoutMS: 5000,
    socketTimeoutMS: 45000,
    family: 4, // Use IPv4
  };

  try {
    const conn = await mongoose.connect(config.mongoUri, options);

    logger.info(
      `MongoDB Connected: ${conn.connection.host}:${conn.connection.port}/${conn.connection.name}`
    );

    const geoIndexResults = await Promise.allSettled([
      conn.connection.collection('bookings').createIndex({ userLocation: '2dsphere' }),
      conn.connection.collection('providers').createIndex({ location: '2dsphere' }),
    ]);
    const geoIndexErrors = geoIndexResults
      .filter((result) => result.status === 'rejected')
      .map((result) => result.reason?.message || String(result.reason));
    if (geoIndexErrors.length) {
      logger.warn(`Could not ensure provider-dispatch geospatial indexes: ${geoIndexErrors.join('; ')}`);
    } else {
      logger.info('Provider-dispatch geospatial indexes are ready');
    }

    // Salon slots now take one booking per seat: drop the old
    // one-booking-per-slot index (it also blocked rebooking a cancelled slot),
    // then build the per-seat ones.
    try {
      await conn.connection.collection('salonappointments').dropIndex('partnerId_1_date_1_timeSlot_1');
      logger.info('Dropped old one-booking-per-salon-slot index');
    } catch (e) {
      // Already dropped or never existed
    }
    try {
      await require('../models/SalonAppointment').createIndexes();
    } catch (e) {
      logger.warn(`Could not ensure salon booking indexes: ${e.message}`);
    }

    // Fix: drop old non-sparse phone index so sparse:true takes effect
    try {
      await conn.connection.collection('users').dropIndex('phone_1');
      logger.info('Dropped old phone_1 index — will be recreated as sparse');
    } catch (e) {
      // Index already dropped or never existed — safe to ignore
    }

    // Connection event listeners
    mongoose.connection.on('error', (err) => {
      logger.error(`MongoDB connection error: ${err.message}`);
    });

    mongoose.connection.on('disconnected', () => {
      logger.warn('MongoDB disconnected. Attempting reconnection...');
    });

    mongoose.connection.on('reconnected', () => {
      logger.info('MongoDB reconnected successfully');
    });

    // Graceful shutdown
    const gracefulShutdown = async (signal) => {
      logger.info(`${signal} received. Closing MongoDB connection...`);
      await mongoose.connection.close();
      logger.info('MongoDB connection closed gracefully');
      process.exit(0);
    };

    process.on('SIGINT', () => gracefulShutdown('SIGINT'));
    process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

    return conn;
  } catch (error) {
    logger.error(`MongoDB connection failed: ${error.message}`);
    // Retry logic for production
    if (config.env === 'production') {
      logger.info('Retrying MongoDB connection in 5 seconds...');
      await new Promise((resolve) => setTimeout(resolve, 5000));
      return connectDB();
    }
    process.exit(1);
  }
};

module.exports = connectDB;
