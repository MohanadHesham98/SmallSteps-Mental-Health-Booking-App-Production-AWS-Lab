'use strict';

const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const cors = require('cors');
const path = require('path');
const crypto = require('crypto');
const store = require('./db');

const app = express();
const PORT = process.env.PORT || 3000;
const NODE_ENV = process.env.NODE_ENV || 'development';

const JWT_SECRET =
  process.env.JWT_SECRET || (NODE_ENV === 'production' ? '' : crypto.randomBytes(32).toString('hex'));

if (!JWT_SECRET) {
  console.error('FATAL: JWT_SECRET must be set when NODE_ENV=production');
  process.exit(1);
}
if (!process.env.JWT_SECRET) {
  console.warn(
    'WARNING: JWT_SECRET is not set; using a random per-process secret. Sessions will not survive a restart.'
  );
}

// --- Middleware ---
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Serve static frontend assets from the public directory
const PUBLIC_DIR = path.join(__dirname, '../public');
app.use(express.static(PUBLIC_DIR));

// --- Helpers ---
const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function toInt(value) {
  const parsed = Number.parseInt(value, 10);
  return Number.isNaN(parsed) ? null : parsed;
}

function publicUser(user) {
  return { id: user.id, name: user.name, email: user.email, role: user.role };
}

function cleanDoctor(doc) {
  if (!doc) return doc;
  const { _id, ...doctor } = doc;
  return doctor;
}

function cleanBooking(doc) {
  if (!doc) return doc;
  const { _id, active, ...booking } = doc;
  return booking;
}

function makeBookingRef() {
  return `BK-${Date.now().toString(36).toUpperCase()}-${crypto
    .randomBytes(2)
    .toString('hex')
    .toUpperCase()}`;
}

// --- Auth middleware ---
function authenticate(req, res, next) {
  const header = req.headers.authorization;
  if (!header) return res.status(401).json({ error: 'No token provided' });
  const token = header.replace('Bearer ', '');
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    return res.status(401).json({ error: 'Invalid token' });
  }
}

function requireAdmin(req, res, next) {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin access required' });
  next();
}

// --- API Routes ---

// AUTH: Register
app.post(
  '/api/auth/register',
  asyncHandler(async (req, res) => {
    const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
    const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const password = typeof req.body.password === 'string' ? req.body.password : '';

    if (!name || !email || !password) return res.status(400).json({ error: 'All fields required' });

    const users = store.getDb().collection('users');
    const existing = await users.findOne({ email });
    if (existing) return res.status(409).json({ error: 'Email already registered' });

    const user = {
      id: crypto.randomUUID(),
      name,
      email,
      password: bcrypt.hashSync(password, 10),
      role: 'patient',
    };

    try {
      await users.insertOne(user);
    } catch (err) {
      if (err && err.code === 11000) {
        return res.status(409).json({ error: 'Email already registered' });
      }
      throw err;
    }

    const token = jwt.sign(
      { id: user.id, email: user.email, role: user.role, name: user.name },
      JWT_SECRET,
      { expiresIn: '7d' }
    );
    res.json({ token, user: publicUser(user) });
  })
);

// AUTH: Login
app.post(
  '/api/auth/login',
  asyncHandler(async (req, res) => {
    const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const password = typeof req.body.password === 'string' ? req.body.password : '';

    if (!email || !password) return res.status(400).json({ error: 'Email and password required' });

    const user = await store.getDb().collection('users').findOne({ email });
    if (!user) return res.status(401).json({ error: 'Invalid credentials' });

    const valid = bcrypt.compareSync(password, user.password);
    if (!valid) return res.status(401).json({ error: 'Invalid credentials' });

    const token = jwt.sign(
      { id: user.id, email: user.email, role: user.role, name: user.name },
      JWT_SECRET,
      { expiresIn: '7d' }
    );
    res.json({ token, user: publicUser(user) });
  })
);

// AUTH: Verify
app.get(
  '/api/auth/verify',
  authenticate,
  asyncHandler(async (req, res) => {
    const user = await store.getDb().collection('users').findOne({ id: req.user.id });
    if (!user) return res.status(404).json({ error: 'User not found' });
    res.json({ user: publicUser(user) });
  })
);

// DOCTORS: List all
app.get(
  '/api/doctors',
  asyncHandler(async (req, res) => {
    const doctors = await store
      .getDb()
      .collection('doctors')
      .find({}, { projection: { _id: 0 } })
      .sort({ id: 1 })
      .toArray();
    res.json(doctors);
  })
);

// DOCTORS: Create (admin only)
app.post(
  '/api/doctors',
  authenticate,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
    const specialty = typeof req.body.specialty === 'string' ? req.body.specialty.trim() : '';
    if (!name || !specialty) return res.status(400).json({ error: 'Name and specialty required' });

    const id = await store.nextSequence('doctors');
    const doctor = {
      id,
      name,
      specialty,
      experience: req.body.experience || 'Not specified',
      photo:
        req.body.photo ||
        'https://images.unsplash.com/photo-1537368910025-700350fe46c7?w=400&h=400&fit=crop',
      slots: Array.isArray(req.body.slots) && req.body.slots.length > 0
        ? req.body.slots
        : ['09:00', '11:00', '14:00'],
      bio: req.body.bio || '',
    };

    await store.getDb().collection('doctors').insertOne(doctor);
    res.json(cleanDoctor(doctor));
  })
);

// DOCTORS: Update (admin only)
app.put(
  '/api/doctors/:id',
  authenticate,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const id = toInt(req.params.id);
    if (id === null) return res.status(404).json({ error: 'Doctor not found' });

    const update = {};
    if (req.body.name !== undefined) update.name = req.body.name;
    if (req.body.specialty !== undefined) update.specialty = req.body.specialty;
    if (req.body.experience !== undefined) update.experience = req.body.experience;
    if (req.body.photo !== undefined) update.photo = req.body.photo;
    if (req.body.slots !== undefined) update.slots = req.body.slots;
    if (req.body.bio !== undefined) update.bio = req.body.bio;

    const updated = await store
      .getDb()
      .collection('doctors')
      .findOneAndUpdate(
        { id },
        { $set: update },
        { returnDocument: 'after', projection: { _id: 0 } }
      );

    const doctor = updated && updated.value ? updated.value : updated;
    if (!doctor) return res.status(404).json({ error: 'Doctor not found' });
    res.json(doctor);
  })
);

// DOCTORS: Delete (admin only)
app.delete(
  '/api/doctors/:id',
  authenticate,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const id = toInt(req.params.id);
    if (id === null) return res.status(404).json({ error: 'Doctor not found' });

    const result = await store.getDb().collection('doctors').deleteOne({ id });
    if (result.deletedCount === 0) return res.status(404).json({ error: 'Doctor not found' });
    res.json({ success: true });
  })
);

// BOOKINGS: List all (admin) or by user (patient)
app.get(
  '/api/bookings',
  authenticate,
  asyncHandler(async (req, res) => {
    const filter = req.user.role === 'admin' ? {} : { userId: req.user.id };
    const bookings = await store
      .getDb()
      .collection('bookings')
      .find(filter, { projection: { _id: 0, active: 0 } })
      .sort({ createdAt: -1 })
      .toArray();
    res.json(bookings);
  })
);

// BOOKINGS: Create
app.post(
  '/api/bookings',
  authenticate,
  asyncHandler(async (req, res) => {
    const doctorId = toInt(req.body.doctorId);
    const date = typeof req.body.date === 'string' ? req.body.date : '';
    const timeSlot = typeof req.body.timeSlot === 'string' ? req.body.timeSlot : '';

    if (doctorId === null || !date || !timeSlot) {
      return res.status(400).json({ error: 'Doctor, date, and time slot required' });
    }

    const database = store.getDb();
    const doctor = await database.collection('doctors').findOne({ id: doctorId });
    if (!doctor) return res.status(404).json({ error: 'Doctor not found' });

    const existing = await database
      .collection('bookings')
      .findOne({ doctorId, date, timeSlot, active: true });
    if (existing) return res.status(409).json({ error: 'That slot is already booked' });

    const id = await store.nextSequence('bookings');
    const booking = {
      id,
      bookingRef: makeBookingRef(),
      userId: req.user.id,
      userName: req.user.name,
      userEmail: req.user.email,
      doctorId,
      doctorName: doctor.name,
      specialty: doctor.specialty,
      date,
      timeSlot,
      notes: req.body.notes || '',
      status: 'Pending',
      active: true,
      createdAt: new Date().toISOString(),
    };

    try {
      await database.collection('bookings').insertOne(booking);
    } catch (err) {
      if (err && err.code === 11000) {
        return res.status(409).json({ error: 'That slot is already booked' });
      }
      throw err;
    }

    res.json(cleanBooking(booking));
  })
);

// BOOKINGS: Update status (admin)
app.patch(
  '/api/bookings/:id',
  authenticate,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const id = toInt(req.params.id);
    if (id === null) return res.status(404).json({ error: 'Booking not found' });

    const { status } = req.body;
    const valid = ['Pending', 'Confirmed', 'Cancelled', 'Completed', 'Rejected'];
    if (!valid.includes(status)) return res.status(400).json({ error: 'Invalid status' });

    const active = status === 'Pending' || status === 'Confirmed';

    try {
      const updated = await store
        .getDb()
        .collection('bookings')
        .findOneAndUpdate(
          { id },
          { $set: { status, active } },
          { returnDocument: 'after', projection: { _id: 0, active: 0 } }
        );

      const booking = updated && updated.value ? updated.value : updated;
      if (!booking) return res.status(404).json({ error: 'Booking not found' });
      res.json(booking);
    } catch (err) {
      if (err && err.code === 11000) {
        return res.status(409).json({ error: 'That slot is already booked' });
      }
      throw err;
    }
  })
);

// BOOKINGS: Cancel (patient can cancel own)
app.delete(
  '/api/bookings/:id',
  authenticate,
  asyncHandler(async (req, res) => {
    const id = toInt(req.params.id);
    if (id === null) return res.status(404).json({ error: 'Booking not found' });

    const database = store.getDb();
    const booking = await database.collection('bookings').findOne({ id });
    if (!booking) return res.status(404).json({ error: 'Booking not found' });
    if (req.user.role !== 'admin' && booking.userId !== req.user.id) {
      return res.status(403).json({ error: 'Not authorized' });
    }

    const updated = await database
      .collection('bookings')
      .findOneAndUpdate(
        { id },
        { $set: { status: 'Cancelled', active: false } },
        { returnDocument: 'after', projection: { _id: 0, active: 0 } }
      );

    const cancelled = updated && updated.value ? updated.value : updated;
    res.json({ success: true, booking: cancelled });
  })
);

// HEALTH check
app.get(
  '/api/health',
  asyncHandler(async (req, res) => {
    try {
      const database = store.getDb();
      await database.command({ ping: 1 });
      const [doctors, bookings, users] = await Promise.all([
        database.collection('doctors').countDocuments(),
        database.collection('bookings').countDocuments(),
        database.collection('users').countDocuments(),
      ]);
      res.json({ status: 'ok', db: 'connected', doctors, bookings, users });
    } catch (err) {
      console.error(`Health check failed: ${err.message}`);
      res.status(503).json({ status: 'error', db: 'disconnected' });
    }
  })
);

// SPA fallback. express.static above already serves every real file under
// public/. For any other non-API route, return index.html so client-side
// routing works. Do not build a filesystem path from req.path here: doing so
// would allow path traversal outside public/.
app.get('*', (req, res, next) => {
  if (req.path === '/api' || req.path.startsWith('/api/')) return next();
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

// Central error handler
app.use((err, req, res, next) => {
  console.error(err);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: 'Internal server error' });
});

async function start() {
  await store.connect();
  await store.ensureIndexes();
  await store.seed();

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on port ${PORT} (env=${NODE_ENV})`);
  });

  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`${signal} received; shutting down`);
    server.close(async () => {
      await store.close().catch(() => {});
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10000).unref();
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

start().catch((err) => {
  console.error('Failed to start application:', err);
  process.exit(1);
});
