const { MongoClient, ObjectId } = require('mongodb');
const bcrypt = require('bcrypt');
const crypto = require('crypto');
const nodemailer = require('nodemailer');

const MONGODB_URI = process.env.MONGODB_URI;
// Invite code members must enter to sign up. If it isn't set in Netlify, sign-up is closed.
const SIGNUP_CODE = process.env.SIGNUP_CODE;
const SALT_ROUNDS = 10;
const RESET_TOKEN_MINUTES = 60;
const SESSION_DAYS = 30;
const SITE_URL = process.env.URL || 'http://localhost:8888';

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// Names show on the leaderboard, so keep them to plain characters
const NAME_PATTERN = /^[A-Za-z0-9 .'-]{2,30}$/;

// Actions anyone can call without being logged in
const PUBLIC_ACTIONS = ['login', 'signup', 'requestPasswordReset', 'resetPassword'];

function normalizeEmail(email) {
  return (email || '').trim().toLowerCase();
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

// Compares two strings without leaking how many characters matched
function safeEqual(a, b) {
  const bufA = Buffer.from(hashToken(String(a)));
  const bufB = Buffer.from(hashToken(String(b)));
  return crypto.timingSafeEqual(bufA, bufB);
}

let cachedClient = null;

async function connectDB() {
  if (cachedClient) return cachedClient;

  const client = new MongoClient(MONGODB_URI);
  await client.connect();
  cachedClient = client;
  return client;
}

async function getDB() {
  const client = await connectDB();
  return client.db('bookball');
}

// Creates a login session and returns the token the browser keeps.
// Only a hash of the token is stored, so a database leak can't be used to log in.
async function createSession(db, username) {
  const token = crypto.randomBytes(32).toString('hex');
  await db.collection('sessions').insertOne({
    tokenHash: hashToken(token),
    username,
    expiresAt: new Date(Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000)
  });
  return token;
}

// Returns the username for a valid token, or null
async function getSessionUser(db, token) {
  if (!token || typeof token !== 'string') return null;
  const session = await db.collection('sessions').findOne({
    tokenHash: hashToken(token),
    expiresAt: { $gt: new Date() }
  });
  return session ? session.username : null;
}

exports.handler = async (event) => {
  const headers = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Content-Type': 'application/json'
  };

  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 200, headers, body: '' };
  }

  try {
    const { action, token, ...data } = JSON.parse(event.body || '{}');
    const db = await getDB();

    // Every action except the public ones requires a valid login
    let username = null;
    if (!PUBLIC_ACTIONS.includes(action)) {
      username = await getSessionUser(db, token);
      if (!username) {
        return {
          statusCode: 401,
          headers,
          body: JSON.stringify({ error: 'Please log in again' })
        };
      }
    }

    let result;

    switch (action) {
      case 'login':
        result = await handleLogin(db, data);
        break;
      case 'signup':
        result = await handleSignup(db, data);
        break;
      case 'requestPasswordReset':
        result = await handleRequestPasswordReset(db, data);
        break;
      case 'resetPassword':
        result = await handleResetPassword(db, data);
        break;
      case 'logout':
        result = await handleLogout(db, token);
        break;
      case 'addBook':
        result = await handleAddBook(db, username, data);
        break;
      case 'getUserBooks':
        result = await handleGetUserBooks(db, username);
        break;
      case 'getAllBooks':
        result = await handleGetAllBooks(db);
        break;
      case 'getLeaderboard':
        result = await handleGetLeaderboard(db);
        break;
      case 'deleteBook':
        result = await handleDeleteBook(db, username, data);
        break;
      default:
        return {
          statusCode: 400,
          headers,
          body: JSON.stringify({ error: 'Unknown action' })
        };
    }

    return {
      statusCode: 200,
      headers,
      body: JSON.stringify(result)
    };
  } catch (error) {
    // Full details go to the Netlify function log; visitors get a generic message
    console.error('Error:', error);
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({ error: 'Something went wrong. Please try again.' })
    };
  }
};

async function handleLogin(db, { email, password }) {
  email = normalizeEmail(email);
  if (!email || !password) {
    return { error: 'Email and password required' };
  }

  const user = await db.collection('users').findOne({ email });

  if (!user) {
    return { error: 'Invalid email or password' };
  }

  const passwordMatch = await bcrypt.compare(password, user.passwordHash);
  if (!passwordMatch) {
    return { error: 'Invalid email or password' };
  }

  await db.collection('loginLog').insertOne({
    username: user.username,
    timestamp: new Date()
  });

  const token = await createSession(db, user.username);
  return { username: user.username, token };
}

async function handleSignup(db, { name, email, password, inviteCode }) {
  if (!SIGNUP_CODE) {
    return { error: 'Sign-up is closed right now' };
  }
  if (!inviteCode || !safeEqual(inviteCode.trim(), SIGNUP_CODE)) {
    return { error: 'That invite code isn\'t right. Ask the group for the current code.' };
  }

  name = (name || '').trim();
  email = normalizeEmail(email);

  if (!name || !email || !password) {
    return { error: 'Name, email and password are required' };
  }
  if (!NAME_PATTERN.test(name)) {
    return { error: 'Name must be 2-30 characters: letters, numbers, spaces, periods, apostrophes or hyphens' };
  }
  if (!EMAIL_PATTERN.test(email)) {
    return { error: 'Enter a valid email address' };
  }
  if (password.length < 8) {
    return { error: 'Password must be at least 8 characters' };
  }

  if (await db.collection('users').findOne({ email })) {
    return { error: 'An account with that email already exists' };
  }
  if (await db.collection('users').findOne({ username: name })) {
    return { error: 'That name is already taken. Try adding a last initial.' };
  }

  const passwordHash = await bcrypt.hash(password, SALT_ROUNDS);

  await db.collection('users').insertOne({
    username: name,
    email,
    passwordHash,
    createdAt: new Date().toISOString()
  });

  const token = await createSession(db, name);
  return { username: name, token };
}

async function handleLogout(db, token) {
  await db.collection('sessions').deleteOne({ tokenHash: hashToken(token) });
  return { success: true };
}

async function handleRequestPasswordReset(db, { email }) {
  email = normalizeEmail(email);
  // Same reply whether or not the account exists, so the form can't be used to look up members
  const reply = { success: true };

  if (!EMAIL_PATTERN.test(email)) return reply;

  const user = await db.collection('users').findOne({ email });
  if (!user) return reply;

  const token = crypto.randomBytes(32).toString('hex');
  await db.collection('passwordResets').insertOne({
    email,
    tokenHash: hashToken(token),
    expiresAt: new Date(Date.now() + RESET_TOKEN_MINUTES * 60 * 1000),
    used: false
  });

  const link = `${SITE_URL}/reset-password.html?token=${token}`;
  const transporter = nodemailer.createTransport({
    service: 'gmail',
    auth: {
      user: process.env.EMAIL_USER,
      pass: process.env.EMAIL_APP_PASSWORD
    }
  });

  await transporter.sendMail({
    from: `Bookball <${process.env.EMAIL_USER}>`,
    to: email,
    subject: 'Reset your Bookball password',
    text: `Hi ${user.username},\n\nUse this link to set a new password. It expires in ${RESET_TOKEN_MINUTES} minutes:\n\n${link}\n\nIf you didn't ask for this, you can ignore this email.`
  });

  return reply;
}

async function handleResetPassword(db, { token, newPassword }) {
  if (!token || !newPassword) {
    return { error: 'Reset link and new password are required' };
  }
  if (newPassword.length < 8) {
    return { error: 'Password must be at least 8 characters' };
  }

  const reset = await db.collection('passwordResets').findOne({
    tokenHash: hashToken(token),
    used: false,
    expiresAt: { $gt: new Date() }
  });

  if (!reset) {
    return { error: 'This reset link is invalid or has expired. Request a new one.' };
  }

  const user = await db.collection('users').findOne({ email: reset.email });
  const passwordHash = await bcrypt.hash(newPassword, SALT_ROUNDS);
  await db.collection('users').updateOne({ email: reset.email }, { $set: { passwordHash } });
  await db.collection('passwordResets').updateOne({ _id: reset._id }, { $set: { used: true } });

  // Log out every device that was signed in with the old password
  if (user) {
    await db.collection('sessions').deleteMany({ username: user.username });
  }

  return { success: true };
}

async function handleAddBook(db, username, { title, author, pages, category, isAudiobook, isGraphicNovel }) {
  title = (title || '').trim();
  author = (author || '').trim();
  pages = parseInt(pages, 10);

  if (!title || !author || !pages) {
    return { error: 'Missing required fields' };
  }
  if (title.length > 200 || author.length > 200) {
    return { error: 'Title and author must be 200 characters or fewer' };
  }
  if (!Number.isInteger(pages) || pages < 1 || pages > 10000) {
    return { error: 'Pages must be a whole number between 1 and 10,000' };
  }

  let points = 0.25 + pages * 0.005;
  if (category) points += 5;

  const book = {
    // Always the logged-in person, never a name sent by the browser
    reader: username,
    title,
    author,
    pages,
    category: category || null,
    isAudiobook: isAudiobook === true,
    isGraphicNovel: isGraphicNovel === true,
    points: Math.round(points * 100) / 100,
    addedAt: new Date().toISOString()
  };

  const result = await db.collection('books').insertOne(book);

  return { success: true, bookId: result.insertedId };
}

async function handleGetUserBooks(db, username) {
  return db
    .collection('books')
    .find({ reader: username })
    .sort({ addedAt: -1 })
    .toArray();
}

async function handleGetAllBooks(db) {
  return db
    .collection('books')
    .find({})
    .sort({ addedAt: -1 })
    .toArray();
}

async function handleGetLeaderboard(db) {
  const leaderboard = await db
    .collection('books')
    .aggregate([
      {
        $group: {
          _id: '$reader',
          points: { $sum: '$points' },
          booksCount: { $sum: 1 },
          pagesCount: { $sum: '$pages' }
        }
      },
      { $sort: { points: -1 } }
    ])
    .toArray();

  return leaderboard.map(item => ({
    username: item._id,
    points: Math.round(item.points * 100) / 100,
    booksCount: item.booksCount,
    pagesCount: item.pagesCount
  }));
}

async function handleDeleteBook(db, username, { bookId }) {
  if (!bookId || !ObjectId.isValid(bookId)) {
    return { error: 'Book ID required' };
  }

  // Only deletes the book if it belongs to the logged-in person
  const result = await db.collection('books').deleteOne({
    _id: new ObjectId(bookId),
    reader: username
  });

  if (result.deletedCount === 0) {
    return { error: 'Book not found' };
  }

  return { success: true };
}