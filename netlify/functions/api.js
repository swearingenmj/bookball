const { MongoClient } = require('mongodb');
const bcrypt = require('bcrypt');
const crypto = require('crypto');
const nodemailer = require('nodemailer');

const MONGODB_URI = process.env.MONGODB_URI;
const SALT_ROUNDS = 10;
const RESET_TOKEN_MINUTES = 60;
const SITE_URL = process.env.URL || 'http://localhost:8888';

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// Names show on the leaderboard, so keep them to plain characters
const NAME_PATTERN = /^[A-Za-z0-9 .'-]{2,30}$/;

function normalizeEmail(email) {
  return (email || '').trim().toLowerCase();
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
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
    const { action, ...data } = JSON.parse(event.body || '{}');

    let result;

    switch (action) {
      case 'login':
        result = await handleLogin(data);
        break;
      case 'signup':
        result = await handleSignup(data);
        break;
      case 'requestPasswordReset':
        result = await handleRequestPasswordReset(data);
        break;
      case 'resetPassword':
        result = await handleResetPassword(data);
        break;
      case 'createUser':
        result = await handleCreateUser(data);
        break;
      case 'getUsers':
        result = await handleGetUsers();
        break;
      case 'updateUser':
        result = await handleUpdateUser(data);
        break;
      case 'deleteUser':
        result = await handleDeleteUser(data);
        break;
      case 'addBook':
        result = await handleAddBook(data);
        break;
      case 'getUserBooks':
        result = await handleGetUserBooks(data);
        break;
      case 'getAllBooks':
        result = await handleGetAllBooks();
        break;
      case 'getLeaderboard':
        result = await handleGetLeaderboard();
        break;
      case 'deleteBook':
        result = await handleDeleteBook(data);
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
    console.error('Error:', error);
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({ error: error.message })
    };
  }
};

async function handleLogin({ email, password }) {
  email = normalizeEmail(email);
  if (!email || !password) {
    return { error: 'Email and password required' };
  }

  const db = await getDB();
  const user = await db.collection('users').findOne({ email });

  if (!user) {
    return { error: 'Invalid email or password' };
  }

  const passwordMatch = await bcrypt.compare(password, user.passwordHash);
  if (!passwordMatch) {
    return { error: 'Invalid email or password' };
  }

  // Log the login
  await db.collection('loginLog').insertOne({
    username: user.username,
    timestamp: new Date(),
    ip: 'logged'
  });

  return {
    username: user.username,
    isAdmin: user.isAdmin || false
  };
}

async function handleSignup({ name, email, password }) {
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

  const db = await getDB();
  if (await db.collection('users').findOne({ email })) {
    return { error: 'An account with that email already exists' };
  }
  if (await db.collection('users').findOne({ username: name })) {
    return { error: 'That name is already taken. Try adding a last initial.' };
  }

  const passwordHash = await bcrypt.hash(password, SALT_ROUNDS);

  // Public sign-ups are never admins
  await db.collection('users').insertOne({
    username: name,
    email,
    passwordHash,
    isAdmin: false,
    createdAt: new Date().toISOString()
  });

  return { username: name, isAdmin: false };
}

async function handleRequestPasswordReset({ email }) {
  email = normalizeEmail(email);
  // Same reply whether or not the account exists, so the form can't be used to look up members
  const reply = { success: true };

  if (!EMAIL_PATTERN.test(email)) return reply;

  const db = await getDB();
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

async function handleResetPassword({ token, newPassword }) {
  if (!token || !newPassword) {
    return { error: 'Reset link and new password are required' };
  }
  if (newPassword.length < 8) {
    return { error: 'Password must be at least 8 characters' };
  }

  const db = await getDB();
  const reset = await db.collection('passwordResets').findOne({
    tokenHash: hashToken(token),
    used: false,
    expiresAt: { $gt: new Date() }
  });

  if (!reset) {
    return { error: 'This reset link is invalid or has expired. Request a new one.' };
  }

  const passwordHash = await bcrypt.hash(newPassword, SALT_ROUNDS);
  await db.collection('users').updateOne({ email: reset.email }, { $set: { passwordHash } });
  await db.collection('passwordResets').updateOne({ _id: reset._id }, { $set: { used: true } });

  return { success: true };
}

async function handleCreateUser({ username, email, password, isAdmin = false }) {
  email = normalizeEmail(email);
  if (!username || !email || !password) {
    return { error: 'Name, email and password required' };
  }

  if (!EMAIL_PATTERN.test(email)) {
    return { error: 'Enter a valid email address' };
  }

  if (username.length < 3) {
    return { error: 'Username must be at least 3 characters' };
  }

  const db = await getDB();
  const existing = await db.collection('users').findOne({ username });

  if (existing) {
    return { error: 'That name is already taken' };
  }

  if (await db.collection('users').findOne({ email })) {
    return { error: 'An account with that email already exists' };
  }

  const passwordHash = await bcrypt.hash(password, SALT_ROUNDS);

  await db.collection('users').insertOne({
    username,
    email,
    passwordHash,
    isAdmin,
    createdAt: new Date().toISOString()
  });

  return { success: true, username };
}

async function handleUpdateUser({ username, newPassword, isAdmin }) {
  if (!username) {
    return { error: 'Username required' };
  }

  const db = await getDB();
  const user = await db.collection('users').findOne({ username });

  if (!user) {
    return { error: 'User not found' };
  }

  const updateData = {};

  if (newPassword) {
    updateData.passwordHash = await bcrypt.hash(newPassword, SALT_ROUNDS);
  }

  if (isAdmin !== undefined) {
    updateData.isAdmin = isAdmin;
  }

  if (Object.keys(updateData).length === 0) {
    return { error: 'No updates provided' };
  }

  await db.collection('users').updateOne(
    { username },
    { $set: updateData }
  );

  return { success: true, username };
}

async function handleDeleteUser({ username }) {
  if (!username) {
    return { error: 'Username required' };
  }

  const db = await getDB();
  await db.collection('users').deleteOne({ username });

  return { success: true };
}

async function handleGetUsers() {
  const db = await getDB();
  const users = await db
    .collection('users')
    .find({}, { projection: { passwordHash: 0 } })
    .toArray();

  return users.map(user => ({
    username: user.username,
    email: user.email || '',
    isAdmin: user.isAdmin || false,
    createdAt: user.createdAt || 'N/A'
  }));
}

async function handleAddBook({
  reader,
  title,
  author,
  pages,
  category,
  isAudiobook,
  isGraphicNovel
}) {
  if (!reader || !title || !author || !pages) {
    return { error: 'Missing required fields' };
  }

  const db = await getDB();
  let points = 0.25 + pages * 0.005;
  if (category) points += 5;

  const book = {
    reader,
    title,
    author,
    pages: parseInt(pages),
    category: category || null,
    isAudiobook: isAudiobook || false,
    isGraphicNovel: isGraphicNovel || false,
    points: Math.round(points * 100) / 100,
    addedAt: new Date().toISOString()
  };

  const result = await db.collection('books').insertOne(book);

  return { success: true, bookId: result.insertedId };
}

async function handleGetUserBooks({ reader }) {
  if (!reader) {
    return { error: 'Reader required' };
  }

  const db = await getDB();
  const books = await db
    .collection('books')
    .find({ reader })
    .sort({ addedAt: -1 })
    .toArray();

  return books;
}

async function handleGetAllBooks() {
  const db = await getDB();
  const books = await db
    .collection('books')
    .find({})
    .sort({ addedAt: -1 })
    .toArray();

  return books;
}

async function handleGetLeaderboard() {
  const db = await getDB();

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
      {
        $sort: { points: -1 }
      }
    ])
    .toArray();

  return leaderboard.map(item => ({
    username: item._id,
    points: Math.round(item.points * 100) / 100,
    booksCount: item.booksCount,
    pagesCount: item.pagesCount
  }));
}

async function handleDeleteBook({ bookId }) {
  if (!bookId) {
    return { error: 'Book ID required' };
  }

  const db = await getDB();
  const { ObjectId } = require('mongodb');

  await db.collection('books').deleteOne({
    _id: new ObjectId(bookId)
  });

  return { success: true };
}