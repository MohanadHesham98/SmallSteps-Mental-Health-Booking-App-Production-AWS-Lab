'use strict';

/**
 * MongoDB connection + persistence helpers.
 *
 * The application originally kept doctors, users, and bookings in process
 * memory. That made every restart destructive and made more than one backend
 * replica unsafe. This module moves that state into MongoDB so the backend can
 * run as a stateless, multi-replica Deployment.
 */

const { MongoClient } = require('mongodb');
const bcrypt = require('bcryptjs');

const MONGODB_URI = process.env.MONGODB_URI;
const MONGODB_DB = process.env.MONGODB_DB || 'smallsteps';
const NODE_ENV = process.env.NODE_ENV || 'development';

const SEED_DOCTORS = [
  {
    id: 1,
    name: 'Dr. Emily Carter',
    specialty: 'Cognitive Behavioral Therapy',
    experience: '12 years',
    photo: 'https://images.unsplash.com/photo-1559839734-3954cd162c01?w=400&h=400&fit=crop',
    slots: ['09:00', '11:00', '13:30', '15:00'],
    bio: 'Specializes in anxiety and depression management using evidence-based CBT techniques.',
  },
  {
    id: 2,
    name: 'Dr. Marcus Lee',
    specialty: 'Trauma & PTSD Therapy',
    experience: '8 years',
    photo: 'https://images.unsplash.com/photo-1612349317150-e413f6a5b16d?w=400&h=400&fit=crop',
    slots: ['10:00', '12:00', '14:00', '16:30'],
    bio: 'Dedicated to helping patients process and heal from traumatic experiences.',
  },
  {
    id: 3,
    name: 'Dr. Sofia Patel',
    specialty: 'Family & Relationship Counseling',
    experience: '15 years',
    photo: 'https://images.unsplash.com/photo-1594824476967-48c8b964273f?w=400&h=400&fit=crop',
    slots: ['08:30', '10:30', '14:30', '17:00'],
    bio: 'Guides families and couples through conflict resolution and deeper connection.',
  },
  {
    id: 4,
    name: 'Dr. James Okafor',
    specialty: 'Adolescent Psychology',
    experience: '10 years',
    photo: 'https://images.unsplash.com/photo-1638202993928-7267aad4ae38?w=400&h=400&fit=crop',
    slots: ['09:30', '11:30', '13:00', '15:30'],
    bio: 'Passionate about supporting teens through academic stress and emotional growth.',
  },
];

let client = null;
let db = null;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function connect() {
  if (!MONGODB_URI) {
    throw new Error('MONGODB_URI is required');
  }

  const attempts = Math.max(1, Number(process.env.MONGODB_CONNECT_ATTEMPTS || 30));
  const delayMs = Math.max(250, Number(process.env.MONGODB_CONNECT_DELAY_MS || 2000));
  let lastError;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      client = new MongoClient(MONGODB_URI, {
        serverSelectionTimeoutMS: 5000,
        connectTimeoutMS: 5000,
        maxPoolSize: 20,
      });
      await client.connect();
      db = client.db(MONGODB_DB);
      await db.command({ ping: 1 });
      console.log(`MongoDB connected (db=${MONGODB_DB})`);
      return db;
    } catch (err) {
      lastError = err;
      if (client) {
        await client.close().catch(() => {});
        client = null;
        db = null;
      }
      console.error(`MongoDB connection attempt ${attempt}/${attempts} failed: ${err.message}`);
      if (attempt < attempts) await sleep(delayMs);
    }
  }

  throw new Error(`Could not connect to MongoDB: ${lastError ? lastError.message : 'unknown error'}`);
}

function getDb() {
  if (!db) throw new Error('MongoDB is not connected');
  return db;
}

/**
 * Atomic integer sequence used to preserve the original numeric `id` API.
 * `findOneAndUpdate` with `$inc` + `upsert` is atomic per counter document.
 */
async function nextSequence(name) {
  const counters = getDb().collection('counters');
  const result = await counters.findOneAndUpdate(
    { _id: name },
    { $inc: { seq: 1 } },
    { upsert: true, returnDocument: 'after' }
  );
  const doc = result && result.value ? result.value : result;
  if (!doc || typeof doc.seq !== 'number') {
    throw new Error(`Could not allocate sequence "${name}"`);
  }
  return doc.seq;
}

async function ensureIndexes() {
  const database = getDb();

  await database.collection('doctors').createIndex({ id: 1 }, { unique: true });
  await database.collection('users').createIndex({ id: 1 }, { unique: true });
  await database.collection('users').createIndex({ email: 1 }, { unique: true });
  await database.collection('bookings').createIndex({ id: 1 }, { unique: true });
  await database.collection('bookings').createIndex({ bookingRef: 1 }, { unique: true });
  await database.collection('bookings').createIndex({ userId: 1, createdAt: -1 });

  // Only one active (Pending/Confirmed) booking may occupy a doctor/date/slot.
  // Cancelled, Rejected, and Completed bookings set `active: false` so the slot
  // can be booked again. The partial index keeps history without blocking it.
  await database.collection('bookings').createIndex(
    { doctorId: 1, date: 1, timeSlot: 1 },
    {
      unique: true,
      partialFilterExpression: { active: true },
      name: 'uniq_active_slot',
    }
  );
}

async function seed() {
  const database = getDb();

  const doctors = database.collection('doctors');
  if ((await doctors.countDocuments()) === 0) {
    await doctors.insertMany(SEED_DOCTORS);
    console.log(`Seeded ${SEED_DOCTORS.length} doctors`);
  }

  const lastDoctor = await doctors
    .find({}, { projection: { id: 1 } })
    .sort({ id: -1 })
    .limit(1)
    .next();
  await database.collection('counters').updateOne(
    { _id: 'doctors' },
    { $max: { seq: lastDoctor ? lastDoctor.id : 0 } },
    { upsert: true }
  );

  const lastBooking = await database
    .collection('bookings')
    .find({}, { projection: { id: 1 } })
    .sort({ id: -1 })
    .limit(1)
    .next();
  await database.collection('counters').updateOne(
    { _id: 'bookings' },
    { $max: { seq: lastBooking ? lastBooking.id : 0 } },
    { upsert: true }
  );

  const users = database.collection('users');
  const adminEmail = (process.env.ADMIN_EMAIL || 'admin@smallsteps.com').toLowerCase();
  const existingAdmin = await users.findOne({ email: adminEmail });

  if (!existingAdmin) {
    let adminPassword = process.env.ADMIN_PASSWORD;
    if (!adminPassword && NODE_ENV === 'production') {
      console.warn(
        'ADMIN_PASSWORD is not set; skipping admin seed. Set it and restart to create the admin user.'
      );
      return;
    }
    if (!adminPassword) adminPassword = 'admin123';

    await users.insertOne({
      id: 'admin-001',
      name: 'Administrator',
      email: adminEmail,
      password: bcrypt.hashSync(adminPassword, 10),
      role: 'admin',
    });
    console.log(`Seeded admin user ${adminEmail}`);
  }
}

async function close() {
  if (client) {
    await client.close();
    client = null;
    db = null;
  }
}

module.exports = {
  connect,
  getDb,
  nextSequence,
  ensureIndexes,
  seed,
  close,
};
