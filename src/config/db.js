import mongoose from 'mongoose';
import { logger } from './logger.js';

let isConnected = false;

export function getDbStatus() {
  return {
    connected: isConnected && mongoose.connection.readyState === 1,
    readyState: mongoose.connection.readyState,
  };
}

export async function connectDb(mongoUri) {
  if (!mongoUri) {
    logger.warn('MONGODB_URI is not set. Database-backed routes and candidate matching are unavailable.');
    return false;
  }

  mongoose.connection.on('connected', () => {
    isConnected = true;
    logger.info('MongoDB connected');
  });

  mongoose.connection.on('disconnected', () => {
    isConnected = false;
    logger.warn('MongoDB disconnected');
  });

  mongoose.connection.on('error', (err) => {
    isConnected = false;
    logger.error({ err: err.message }, 'MongoDB connection error');
  });

  await mongoose.connect(mongoUri, {
    serverSelectionTimeoutMS: 10000,
  });
  isConnected = true;
  return true;
}

export async function disconnectDb() {
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
    isConnected = false;
  }
}
