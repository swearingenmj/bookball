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
const PUBLIC_ACTIONS = ['login', 'signup', 'requestPasswordReset', 'resetPassword', 'getSeasonYear'];

// ---------- Season rules ----------
// SEASON is the only place the year is set. Every page, category name and date filter reads it.
// Only books logged during SEASON count toward the standings.
const SEASON = 2026;

const BOOK_POINTS = 0.25;      // every book
const PAGE_POINTS = 0.005;     // per page
const MIN_PAGES = 50;          // shorter books can't be logged
const CHALLENGE_POINTS = { completed: 1, failed: -1 };

// points: earned for each book in the category, up to max books.
// minPages: the category only applies to books at least this long.
const CATEGORIES = [
  { label: `A book published in ${SEASON}`, points: 1, max: 2 },
  { label: 'A book that was banned at some point', points: 1, max: 2 },
  { label: 'A book published outside of the top 4 publishing countries', points: 1, max: 2 },
  { label: `A book that was a ${SEASON - 1} National Book Award finalist or winner`, points: 1, max: 2 },
  { label: 'A book that is considered a "classic"', points: 1, max: 1 },
  { label: 'The final book of a series (at least 3 books)', points: 1, max: 1 },
  { label: 'A book that changes or challenges your perspective', points: 1, max: 2 },
  { label: "A book you've been meaning to read forever", points: 1, max: 2 },
  { label: 'A book with a female main character and female author', points: 2, max: 1 },
  { label: 'A book by a woman of color, written after 2001', points: 2, max: 1 },
  { label: 'A book by an author who identifies as LGBTQ+', points: 2, max: 1 },
  { label: 'A book you read for pure joy or silliness', points: 1, max: 1 },
  { label: 'A non-fiction book', points: 1, max: 1 },
  { label: 'A book about social justice or inclusion', points: 1, max: 1 },
  { label: 'A book that is set outside of the USA', points: 1, max: 2 },
  { label: 'A romance written by a person of color', points: 2, max: 1 },
  { label: 'A book for self-improvement or to learn a skill', points: 1, max: 1 },
  { label: 'A book read and discussed with a fellow participant', points: 1, max: 2 },
  { label: 'A book that is 500+ pages', points: 2, max: 2, minPages: 500 },
  { label: 'A book that is 750+ pages', points: 3, max: 2, minPages: 750 },
  { label: 'A book read in or translated from another language', points: 1, max: 2 },
];

const CATEGORY_BY_LABEL = Object.fromEntries(CATEGORIES.map((c) => [c.label, c]));

// ---------- Helpers ----------
function normalizeEmail(email) {
  return (email || '').trim().toLowerCase();
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

// Sends email from the club Gmail account. EMAIL_USER and EMAIL_APP_PASSWORD are set in Netlify.
async function sendEmail(message) {
  const transporter = nodemailer.createTransport({
    service: 'gmail',
    auth: { user: process.env.EMAIL_USER, pass: process.env.EMAIL_APP_PASSWORD }
  });
  await transporter.sendMail({ from: `Bookball <${process.env.EMAIL_USER}>`, ...message });
}

// Compares two strings without leaking how many characters matched
function safeEqual(a, b) {
  const bufA = Buffer.from(hashToken(String(a)));
  const bufB = Buffer.from(hashToken(String(b)));
  return crypto.timingSafeEqual(bufA, bufB);
}

const round = (n) => Math.round(n * 100) / 100;

// Books logged during the season. addedAt is an ISO date string, so string comparison works.
function seasonBooksQuery(extra = {}) {
  return { ...extra, addedAt: { $gte: `${SEASON}-01-01`, $lt: `${SEASON + 1}-01-01` } };
}

// ---------- Database ----------
let cachedDb = null;

async function getDB() {
  if (cachedDb) return cachedDb;

  const client = new MongoClient(MONGODB_URI);
  await client.connect();
  const db = client.db('bookball');

  // MongoDB deletes expired sessions and reset links on its own. Safe to run repeatedly.
  await db.collection('sessions').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  await db.collection('passwordResets').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });

  cachedDb = db;
  return db;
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
  if (!session) return null;

  // Records each member's last visit. Only visible in the database, never on the site.
  await db.collection('users').updateOne({ username: session.username }, { $set: { lastSeenAt: new Date() } });
  return session.username;
}

// ---------- Request handler ----------
exports.handler = async (event) => {
  const headers = { 'Content-Type': 'application/json' };

  try {
    const { action, token, ...data } = JSON.parse(event.body || '{}');
    const db = await getDB();

    // Every action except the public ones requires a valid login
    let username = null;
    if (!PUBLIC_ACTIONS.includes(action)) {
      username = await getSessionUser(db, token);
      if (!username) {
        return { statusCode: 401, headers, body: JSON.stringify({ error: 'Please log in again' }) };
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
      case 'getSeasonYear':
        result = { season: SEASON }; // lets the login pages show the year
        break;
      case 'getSeason':
        result = await handleGetSeason(db, username);
        break;
      case 'createChallenge':
        result = await handleCreateChallenge(db, username, data);
        break;
      case 'editChallenge':
        result = await handleEditChallenge(db, username, data);
        break;
      case 'addBook':
        result = await handleAddBook(db, username, data);
        break;
      case 'editBook':
        result = await handleEditBook(db, username, data);
        break;
      case 'deleteAccount':
        result = await handleDeleteAccount(db, username, data);
        break;
      case 'deleteBook':
        result = await handleDeleteBook(db, username, data);
        break;
      default:
        return { statusCode: 400, headers, body: JSON.stringify({ error: 'Unknown action' }) };
    }

    return { statusCode: 200, headers, body: JSON.stringify(result) };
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

// ---------- Accounts ----------
async function handleLogin(db, { email, password }) {
  email = normalizeEmail(email);
  if (!email || !password) {
    return { error: 'Email and password required' };
  }

  const user = await db.collection('users').findOne({ email });
  if (!user || !(await bcrypt.compare(password, user.passwordHash))) {
    return { error: 'Invalid email or password' };
  }

  await db.collection('loginLog').insertOne({ username: user.username, timestamp: new Date() });
  await db.collection('users').updateOne({ _id: user._id }, { $set: { lastSeenAt: new Date() } });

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
  // Case-insensitive, so "Missy S." and "missy s." can't both sign up
  const nameTaken = await db.collection('users').findOne(
    { username: name },
    { collation: { locale: 'en', strength: 2 } }
  );
  if (nameTaken) {
    return { error: 'That name is already taken. Try adding a last initial.' };
  }

  const passwordHash = await bcrypt.hash(password, SALT_ROUNDS);
  await db.collection('users').insertOne({
    username: name,
    email,
    passwordHash,
    createdAt: new Date().toISOString(),
    lastSeenAt: new Date()
  });

  const token = await createSession(db, name);
  return { username: name, token };
}

async function handleLogout(db, token) {
  if (typeof token === 'string') {
    await db.collection('sessions').deleteOne({ tokenHash: hashToken(token) });
  }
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
    await sendEmail({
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
  // Marking it used only succeeds once, so the same link can't be used twice at the same moment
  const claimed = reset && await db.collection('passwordResets').updateOne(
    { _id: reset._id, used: false },
    { $set: { used: true } }
  );

  if (!reset || claimed.modifiedCount === 0) {
    return { error: 'This reset link is invalid or has expired. Request a new one.' };
  }

  const user = await db.collection('users').findOne({ email: reset.email });
  if (!user) {
    return { error: 'This account no longer exists.' };
  }

  const passwordHash = await bcrypt.hash(newPassword, SALT_ROUNDS);
  await db.collection('users').updateOne({ email: reset.email }, { $set: { passwordHash } });

  // Log out every device that was signed in with the old password
  await db.collection('sessions').deleteMany({ username: user.username });

  return { success: true };
}

// ---------- Scoring ----------
// Scores are worked out from the books every time, so a rule change
// applies to every book, including ones logged before the change.
function scoreSeason(users, books, challenges) {
  const totals = {};
  for (const user of users) {
    totals[user.username] = { username: user.username, points: 0, booksCount: 0, pagesCount: 0 };
  }

  // Oldest first, so a category's limit goes to the earliest books in it
  // Books left behind by a deleted member are ignored
  const memberBooks = books.filter((book) => totals[book.reader]);

  const categoryUses = {};
  const scoredBooks = memberBooks.map((book) => {
    const reader = totals[book.reader];
    const uses = (categoryUses[book.reader] ??= {});

    let categoryPoints = 0;
    const category = CATEGORY_BY_LABEL[book.category];
    if (category && (uses[category.label] || 0) < category.max && book.pages >= (category.minPages || 0)) {
      categoryPoints = category.points;
      uses[category.label] = (uses[category.label] || 0) + 1;
    }

    const points = round(BOOK_POINTS + book.pages * PAGE_POINTS + categoryPoints);
    reader.points += points;
    reader.booksCount += 1;
    reader.pagesCount += book.pages;

    return { ...book, points };
  });

  for (const challenge of challenges) {
    for (const p of challenge.participants || []) {
      if (totals[p.reader]) totals[p.reader].points += CHALLENGE_POINTS[p.status] || 0;
    }
  }

  const leaderboard = Object.values(totals)
    .map((r) => ({ ...r, points: round(r.points) }))
    .sort((a, b) => b.points - a.points);

  return { leaderboard, books: scoredBooks.reverse() }; // books newest first
}

// Everything the dashboard needs, in one request
async function handleGetSeason(db, username) {
  const [users, books, challenges] = await Promise.all([
    db.collection('users').find({}, { projection: { _id: 0, username: 1 } }).toArray(),
    db.collection('books').find(seasonBooksQuery()).sort({ addedAt: 1 }).toArray(),
    db.collection('challenges').find({ year: SEASON }).toArray(),
  ]);

  const { leaderboard, books: scoredBooks } = scoreSeason(users, books, challenges);
  // Before the season starts, show January's challenge; after it ends, December's
  const today = new Date();
  const month = today.getFullYear() < SEASON ? 1 : today.getFullYear() > SEASON ? 12 : today.getMonth() + 1;

  return {
    season: SEASON,
    month, // which month the challenges are for
    categories: CATEGORIES,
    leaderboard,
    books: scoredBooks,
    challenges: challenges.filter((c) => c.month === month),
    // Challenges this member posted, for any month, so they can edit them
    myChallenges: challenges.filter((c) => c.challenger === username).sort((a, b) => a.month - b.month),
  };
}

// ---------- Books ----------
// Checks a book's details. Returns { error } or { book } with cleaned-up values.
// excludeId: when editing, the book being edited doesn't count against its own category limit.
async function validateBook(db, username, input, excludeId = null) {
  const title = (input.title || '').trim();
  const author = (input.author || '').trim();
  const pages = Number(input.pages);
  const category = input.category || null;

  if (!title || !author || !pages) {
    return { error: 'Title, author and pages are required' };
  }
  if (title.length > 200 || author.length > 200) {
    return { error: 'Title and author must be 200 characters or fewer' };
  }
  if (!Number.isInteger(pages) || pages < MIN_PAGES || pages > 10000) {
    return { error: `Pages must be a whole number between ${MIN_PAGES} and 10,000` };
  }

  if (category) {
    const rule = CATEGORY_BY_LABEL[category];
    if (!rule) {
      return { error: 'That category isn\'t on this year\'s list' };
    }
    if (rule.minPages && pages < rule.minPages) {
      return { error: `That category needs a book with at least ${rule.minPages} pages` };
    }
    const filter = seasonBooksQuery({ reader: username, category });
    if (excludeId) filter._id = { $ne: excludeId };
    if (await db.collection('books').countDocuments(filter) >= rule.max) {
      return { error: 'You\'ve already used that category the maximum number of times' };
    }
  }

  return {
    book: {
      title,
      author,
      pages,
      category,
      isAudiobook: input.isAudiobook === true,
      isGraphicNovel: input.isGraphicNovel === true,
    }
  };
}

async function handleAddBook(db, username, input) {
  const { error, book } = await validateBook(db, username, input);
  if (error) return { error };

  // Points aren't saved here; they're worked out in scoreSeason
  const result = await db.collection('books').insertOne({
    ...book,
    reader: username, // always the logged-in person, never a name sent by the browser
    addedAt: new Date().toISOString()
  });

  return { success: true, bookId: result.insertedId };
}

async function handleEditBook(db, username, { bookId, ...input }) {
  if (!bookId || !ObjectId.isValid(bookId)) {
    return { error: 'Book ID required' };
  }
  const id = new ObjectId(bookId);

  const { error, book } = await validateBook(db, username, input, id);
  if (error) return { error };

  // Only changes the book if it belongs to the logged-in person. addedAt stays the same.
  const result = await db.collection('books').updateOne({ _id: id, reader: username }, { $set: book });
  if (result.matchedCount === 0) {
    return { error: 'Book not found' };
  }

  return { success: true };
}

async function handleDeleteBook(db, username, { bookId }) {
  if (!bookId || !ObjectId.isValid(bookId)) {
    return { error: 'Book ID required' };
  }

  // Only deletes the book if it belongs to the logged-in person
  const result = await db.collection('books').deleteOne({ _id: new ObjectId(bookId), reader: username });
  if (result.deletedCount === 0) {
    return { error: 'Book not found' };
  }

  return { success: true };
}

// ---------- Challenges ----------
// Checks a challenge's details. Returns { error } or { challenge } with cleaned-up values.
function validateChallenge(input) {
  const clean = (value) => (typeof value === 'string' ? value.trim() : '');
  const month = Number(input.month);
  const book = clean(input.book);
  const author = clean(input.author);
  const theme = clean(input.theme);
  const deadline = clean(input.deadline);
  const description = clean(input.description);
  const pages = input.pages === null || input.pages === undefined || input.pages === '' ? null : Number(input.pages);

  if (!Number.isInteger(month) || month < 1 || month > 12) {
    return { error: 'Pick a month' };
  }
  if (!book) {
    return { error: 'Book is required' };
  }
  if (book.length > 200 || author.length > 200) {
    return { error: 'Book and author must be 200 characters or fewer' };
  }
  if (pages !== null && (!Number.isInteger(pages) || pages < 1 || pages > 10000)) {
    return { error: 'Pages must be a whole number between 1 and 10,000' };
  }
  if (theme.length > 100 || deadline.length > 40) {
    return { error: 'Theme must be 100 characters or fewer, and deadline 40 or fewer' };
  }
  if (description.length > 600) {
    return { error: 'Description must be 600 characters or fewer' };
  }

  return { challenge: { month, book, author, pages, theme, deadline, description } };
}

async function handleCreateChallenge(db, username, input) {
  const { error, challenge } = validateChallenge(input);
  if (error) return { error };

  const result = await db.collection('challenges').insertOne({
    year: SEASON,
    ...challenge,
    challenger: username, // always the logged-in person, never a name sent by the browser
    participants: [],
    createdAt: new Date().toISOString()
  });

  // A failed email doesn't undo the challenge; the error goes to the Netlify function log
  try {
    await emailNewChallenge(db, username, challenge);
  } catch (err) {
    console.error('Challenge email failed:', err);
  }

  return { success: true, challengeId: result.insertedId };
}

// Tells every member about a new challenge
async function emailNewChallenge(db, username, c) {
  const members = await db.collection('users').find({}, { projection: { _id: 0, email: 1 } }).toArray();
  const emails = members.map((m) => m.email).filter(Boolean);
  if (!emails.length) return;

  const month = new Date(2000, c.month - 1).toLocaleString('en-US', { month: 'long' });
  const details = [
    c.author && `By ${c.author}`,
    c.pages && `${c.pages} pages`,
    c.theme && `Theme: ${c.theme}`,
    c.deadline && `Due ${c.deadline}`,
  ].filter(Boolean).join('\n');

  await sendEmail({
    to: process.env.EMAIL_USER,
    bcc: emails, // everyone gets it, but nobody sees anyone else's address
    subject: `New Bookball challenge: ${c.book}`,
    text: `${username} posted a challenge for ${month}: ${c.book}\n\n${details}${c.description ? `\n\n${c.description}` : ''}\n\nJoin it from the dashboard: ${SITE_URL}/dashboard.html`
  });
}

async function handleEditChallenge(db, username, { challengeId, ...input }) {
  if (!challengeId || !ObjectId.isValid(challengeId)) {
    return { error: 'Challenge ID required' };
  }

  const { error, challenge } = validateChallenge(input);
  if (error) return { error };

  // Only changes the challenge if the logged-in person posted it. Participants stay the same.
  const result = await db.collection('challenges').updateOne(
    { _id: new ObjectId(challengeId), challenger: username, year: SEASON },
    { $set: challenge }
  );
  if (result.matchedCount === 0) {
    return { error: 'Challenge not found' };
  }

  return { success: true };
}

// ---------- Deleting an account ----------
// Asks for the password again, then removes the member and everything tied to them
async function handleDeleteAccount(db, username, { password }) {
  const user = await db.collection('users').findOne({ username });
  if (!user || !password || !(await bcrypt.compare(password, user.passwordHash))) {
    return { error: 'That password isn\'t right' };
  }

  await Promise.all([
    db.collection('books').deleteMany({ reader: username }),
    db.collection('sessions').deleteMany({ username }),
    db.collection('loginLog').deleteMany({ username }),
    db.collection('passwordResets').deleteMany({ email: user.email }),
    db.collection('challenges').updateMany({}, { $pull: { participants: { reader: username } } }),
  ]);
  await db.collection('users').deleteOne({ _id: user._id });

  return { success: true };
}