const { MongoClient } = require('mongodb');
const bcrypt = require('bcrypt');

const MONGODB_URI = process.env.MONGODB_URI;
const SALT_ROUNDS = 10;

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

async function handleLogin({ username, password }) {
  if (!username || !password) {
    return { error: 'Username and password required' };
  }

  const db = await getDB();
  const user = await db.collection('users').findOne({ username });

  if (!user) {
    return { error: 'Invalid username or password' };
  }

  const passwordMatch = await bcrypt.compare(password, user.passwordHash);
  if (!passwordMatch) {
    return { error: 'Invalid username or password' };
  }

  // Log the login
  await db.collection('loginLog').insertOne({
    username,
    timestamp: new Date(),
    ip: 'logged'
  });

  return {
    username: user.username,
    isAdmin: user.isAdmin || false
  };
}

async function handleCreateUser({ username, password, isAdmin = false }) {
  if (!username || !password) {
    return { error: 'Username and password required' };
  }

  if (username.length < 3) {
    return { error: 'Username must be at least 3 characters' };
  }

  const db = await getDB();
  const existing = await db.collection('users').findOne({ username });

  if (existing) {
    return { error: 'Username already exists' };
  }

  const passwordHash = await bcrypt.hash(password, SALT_ROUNDS);

  await db.collection('users').insertOne({
    username,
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