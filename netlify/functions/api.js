const { MongoClient } = require('mongodb');

// MongoDB connection (will be set via environment variable on Netlify)
const MONGO_URI = process.env.MONGODB_URI;
let cachedClient = null;

async function connectToDatabase() {
  if (cachedClient) {
    return cachedClient;
  }
  
  const client = new MongoClient(MONGO_URI);
  await client.connect();
  cachedClient = client;
  return client;
}

async function getDatabase() {
  const client = await connectToDatabase();
  return client.db('bookball');
}

// Helper to calculate points
function calculatePoints(pages, hasCategory) {
  let points = 0.25 + (pages * 0.005);
  if (hasCategory) {
    points += 5;
  }
  return Math.round(points * 100) / 100;
}

// API Handler
exports.handler = async (event, context) => {
  context.callbackWaitsForEmptyEventLoop = false;

  // Enable CORS
  const headers = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Content-Type': 'application/json'
  };

  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 200, headers };
  }

  try {
    const db = await getDatabase();
    const body = JSON.parse(event.body || '{}');
    const action = body.action;

    // LOGIN - Check username and password
    if (action === 'login') {
      const { username, password } = body;
      const usersCollection = db.collection('users');
      const user = await usersCollection.findOne({ username });

      if (!user || user.password !== password) {
        return {
          statusCode: 401,
          headers,
          body: JSON.stringify({ error: 'Invalid credentials' })
        };
      }

      // Log login activity
      const logsCollection = db.collection('logs');
      await logsCollection.insertOne({
        username,
        timestamp: new Date().toLocaleString(),
        action: user.isAdmin ? 'admin_login' : 'login'
      });

      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({
          success: true,
          username: user.username,
          isAdmin: user.isAdmin || false
        })
      };
    }

    // CREATE USER - Admin only
    if (action === 'createUser') {
      const { username, password } = body;
      const usersCollection = db.collection('users');

      const existing = await usersCollection.findOne({ username });
      if (existing) {
        return {
          statusCode: 400,
          headers,
          body: JSON.stringify({ error: 'Username already exists' })
        };
      }

      await usersCollection.insertOne({
        username,
        password,
        isAdmin: false,
        createdAt: new Date().toLocaleString()
      });

      const logsCollection = db.collection('logs');
      await logsCollection.insertOne({
        username,
        timestamp: new Date().toLocaleString(),
        action: 'account_created'
      });

      return {
        statusCode: 201,
        headers,
        body: JSON.stringify({ success: true, message: 'User created' })
      };
    }

    // GET USERS - Admin only
    if (action === 'getUsers') {
      const usersCollection = db.collection('users');
      const users = await usersCollection.find({}).toArray();
      const usersList = users.map(u => ({
        username: u.username,
        isAdmin: u.isAdmin || false,
        createdAt: u.createdAt
      }));

      return {
        statusCode: 200,
        headers,
        body: JSON.stringify(usersList)
      };
    }

    // ADD BOOK
    if (action === 'addBook') {
      const { reader, title, author, pages, category, isAudiobook, isGraphicNovel } = body;
      const booksCollection = db.collection('books');

      const points = calculatePoints(pages, !!category);

      await booksCollection.insertOne({
        reader,
        title,
        author,
        pages: parseInt(pages),
        category: category || null,
        isAudiobook: !!isAudiobook,
        isGraphicNovel: !!isGraphicNovel,
        points,
        dateAdded: new Date().toLocaleString()
      });

      return {
        statusCode: 201,
        headers,
        body: JSON.stringify({ success: true, message: 'Book added' })
      };
    }

    // GET USER BOOKS
    if (action === 'getUserBooks') {
      const { reader } = body;
      const booksCollection = db.collection('books');
      const books = await booksCollection.find({ reader }).sort({ dateAdded: -1 }).toArray();

      return {
        statusCode: 200,
        headers,
        body: JSON.stringify(books)
      };
    }

    // GET ALL BOOKS
    if (action === 'getAllBooks') {
      const booksCollection = db.collection('books');
      const books = await booksCollection.find({}).sort({ dateAdded: -1 }).toArray();

      return {
        statusCode: 200,
        headers,
        body: JSON.stringify(books)
      };
    }

    // EDIT BOOK
    if (action === 'editBook') {
      const { bookId, title, author, pages, category, isAudiobook, isGraphicNovel } = body;
      const booksCollection = db.collection('books');
      const { ObjectId } = require('mongodb');

      const points = calculatePoints(pages, !!category);

      await booksCollection.updateOne(
        { _id: new ObjectId(bookId) },
        {
          $set: {
            title,
            author,
            pages: parseInt(pages),
            category: category || null,
            isAudiobook: !!isAudiobook,
            isGraphicNovel: !!isGraphicNovel,
            points
          }
        }
      );

      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({ success: true, message: 'Book updated' })
      };
    }

    // DELETE BOOK
    if (action === 'deleteBook') {
      const { bookId } = body;
      const booksCollection = db.collection('books');
      const { ObjectId } = require('mongodb');

      await booksCollection.deleteOne({ _id: new ObjectId(bookId) });

      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({ success: true, message: 'Book deleted' })
      };
    }

    // GET LEADERBOARD
    if (action === 'getLeaderboard') {
      const booksCollection = db.collection('books');
      const books = await booksCollection.find({}).toArray();

      const stats = {};
      books.forEach(book => {
        if (!stats[book.reader]) {
          stats[book.reader] = {
            username: book.reader,
            points: 0,
            booksCount: 0,
            pagesCount: 0
          };
        }
        stats[book.reader].points += book.points;
        stats[book.reader].booksCount += 1;
        stats[book.reader].pagesCount += book.pages;
      });

      const leaderboard = Object.values(stats).sort((a, b) => b.points - a.points);

      return {
        statusCode: 200,
        headers,
        body: JSON.stringify(leaderboard)
      };
    }

    // INVALID ACTION
    return {
      statusCode: 400,
      headers,
      body: JSON.stringify({ error: 'Invalid action' })
    };

  } catch (error) {
    console.error('Error:', error);
    return {
      statusCode: 500,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ error: error.message })
    };
  }
};