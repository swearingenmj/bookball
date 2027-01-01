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
const SITE_URL = process.env.SITE_URL || process.env.URL || 'http://localhost:8888';

const TIME_ZONE = 'America/New_York';
const SEEN_UPDATE_HOURS = 12; // how often a member's last visit is saved
// Tries allowed before a short lockout
const LIMITS = {
  login: { max: 5, minutes: 15 },   // wrong passwords per email
  reset: { max: 3, minutes: 60 },   // reset emails per address
  signup: { max: 10, minutes: 60 }, // invite-code guesses per connection
};
// Only cover links from the book lookup are saved
const COVER_HOSTS = ['books.google.com', 'covers.openlibrary.org'];

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// Names show on the leaderboard, so keep them to plain characters
const NAME_PATTERN = /^[A-Za-z0-9 .'-]{2,40}$/;

// Actions anyone can call without being logged in
const PUBLIC_ACTIONS = ['login', 'signup', 'requestPasswordReset', 'resetPassword', 'getSeasonYear'];

// ---------- Season rules ----------
// SEASON is the only place the year is set. Every page, category name and date filter reads it.
// Only books logged during SEASON (Eastern time) count toward the standings.
const SEASON = 2027;

const BOOK_POINTS = 0.25;      // every book
const PAGE_POINTS = 0.005;     // per page
const MIN_PAGES = 50;          // shorter books can't be logged
const CHALLENGE_POINTS = 1;    // per finished challenge; not finishing costs nothing

// Every category can be claimed once. Points are tiered to reward reading outside your usual picks.
// minPages: the category only applies to books at least this long.
const CATEGORIES = [
  // Tier 1: 1 point
  { label: `A book published in ${SEASON}`, points: 1, max: 1 },
  { label: 'A book that is 500+ pages', points: 1, max: 1, minPages: 500 },
  { label: 'A book that is set outside of the USA', points: 1, max: 1 },
  { label: 'A book that changes or challenges your perspective', points: 1, max: 1 },
  { label: "A book you've been meaning to read forever", points: 1, max: 1 },
  { label: 'A book read and discussed with a fellow participant', points: 1, max: 1 },
  { label: 'A non-fiction book', points: 1, max: 1 },
  { label: 'A book you read for pure joy or silliness', points: 1, max: 1 },
  { label: 'A book for self-improvement or to learn a skill', points: 1, max: 1 },
  { label: 'The final book of a series (at least 3 books)', points: 1, max: 1 },
  { label: 'A book you read on vacation', points: 1, max: 1 },
  { label: 'A book that has been adapted into a TV show or movie', points: 1, max: 1 },
  { label: 'A book you borrowed from the library or a friend', points: 1, max: 1 },
  // Tier 2: 2 points
  { label: 'A book with a female main character and female author', points: 2, max: 1 },
  { label: 'A book about social justice or inclusion', points: 2, max: 1 },
  { label: 'A book by an author who identifies as LGBTQ+', points: 2, max: 1 },
  { label: 'A book by a woman of color, written after 2001', points: 2, max: 1 },
  { label: 'A book that is considered a "classic"', points: 2, max: 1 },
  { label: 'A book that was banned at some point', points: 2, max: 1 },
  { label: 'A book that is 750+ pages', points: 2, max: 1, minPages: 750 },
  // Tier 3: 3 points
  { label: 'A romance written by a person of color', points: 3, max: 1 },
  { label: 'A book published outside of the top 4 publishing countries', points: 3, max: 1 },
  { label: `A book that was a ${SEASON - 1} National Book Award finalist or winner`, points: 3, max: 1 },
  { label: 'A book read in or translated from another language', points: 3, max: 1 },
];

const CATEGORY_BY_LABEL = Object.fromEntries(CATEGORIES.map((c) => [c.label, c]));

// ---------- Helpers ----------
function normalizeEmail(email) {
  return (email || '').trim().toLowerCase();
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

// Turns full names into what everyone sees: the first name, plus just enough of the
// last name to tell people apart. Two Corys become "Cory B" and "Cory C"; two Cory Bs
// become "Cory Br" and "Cory Bu". A name without a last name shows as it was typed.
function displayNames(usernames) {
  const people = usernames.map((username) => {
    const words = username.trim().split(/\s+/);
    const last = words.length > 1 ? words[words.length - 1].replace(/\./g, '') : '';
    return { username, first: words[0], last };
  });

  const names = {};
  for (const person of people) {
    const sameFirst = people.filter((p) => p !== person && p.first.toLowerCase() === person.first.toLowerCase());
    if (!sameFirst.length || !person.last) {
      names[person.username] = person.first;
      continue;
    }
    let k = 1;
    const clash = () => sameFirst.some((p) => p.last.toLowerCase().startsWith(person.last.slice(0, k).toLowerCase()));
    while (clash() && k < person.last.length) k++;
    // Identical last names can't be told apart by letters, so those show the full name
    names[person.username] = clash() ? person.username : `${person.first} ${person.last.slice(0, k)}`;
  }
  return names;
}

// Sends email from the club Gmail account. EMAIL_USER and EMAIL_APP_PASSWORD are set in Netlify.
// One pooled connection is reused for every email, so sending many at once stays fast.
let transporter = null;

async function sendEmail(message) {
  transporter ??= nodemailer.createTransport({
    service: 'gmail',
    pool: true,
    auth: { user: process.env.EMAIL_USER, pass: process.env.EMAIL_APP_PASSWORD },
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

// This month and year in Eastern time
function easternToday() {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: TIME_ZONE, year: 'numeric', month: 'numeric' })
    .formatToParts(new Date());
  const get = (type) => Number(parts.find((p) => p.type === type).value);
  return { year: get('year'), month: get('month') };
}

// Books logged during the season, midnight to midnight Eastern.
// Jan 1 is always on standard time, when midnight Eastern is 05:00 UTC.
// addedAt is an ISO date string, so string comparison works.
function seasonBooksQuery(extra = {}) {
  return { ...extra, addedAt: { $gte: `${SEASON}-01-01T05:00:00.000Z`, $lt: `${SEASON + 1}-01-01T05:00:00.000Z` } };
}

// Returns a safe https cover link, or null
function cleanCover(url) {
  try {
    const link = new URL(String(url || '').replace(/^http:/, 'https:'));
    return link.protocol === 'https:' && COVER_HOSTS.includes(link.hostname) ? link.href.slice(0, 500) : null;
  } catch (error) {
    return null;
  }
}

// Counts recent tries. MongoDB deletes each one when it expires.
async function isLimited(db, kind, key) {
  const count = await db.collection('attempts').countDocuments({ kind, key, expiresAt: { $gt: new Date() } });
  return count >= LIMITS[kind].max;
}

async function recordAttempt(db, kind, key) {
  const expiresAt = new Date(Date.now() + LIMITS[kind].minutes * 60 * 1000);
  await db.collection('attempts').insertOne({ kind, key, expiresAt });
}

// ---------- Database ----------
let cachedDb = null;

async function getDB() {
  if (cachedDb) return cachedDb;

  const client = new MongoClient(MONGODB_URI);
  await client.connect();
  const db = client.db(process.env.DB_NAME || 'bookball');

  // MongoDB deletes expired sessions, reset links and login tries on its own. Safe to run repeatedly.
  await db.collection('sessions').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  await db.collection('passwordResets').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  await db.collection('attempts').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });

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
    seenAt: new Date(),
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

  // Saves the member's last visit at most every 12 hours, to keep database writes down.
  // Only visible in the database, never on the site.
  if (!session.seenAt || Date.now() - session.seenAt.getTime() > SEEN_UPDATE_HOURS * 60 * 60 * 1000) {
    const now = new Date();
    await Promise.all([
      db.collection('sessions').updateOne({ _id: session._id }, { $set: { seenAt: now } }),
      db.collection('users').updateOne({ username: session.username }, { $set: { lastSeenAt: now } }),
    ]);
  }
  return session.username;
}

// ---------- Request handler ----------
exports.handler = async (event) => {
  const headers = { 'Content-Type': 'application/json' };

  try {
    const { action, token, ...data } = JSON.parse(event.body || '{}');
    const db = await getDB();
    const ip = event.headers['x-nf-client-connection-ip'] || 'unknown';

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
        result = await handleSignup(db, data, ip);
        break;
      case 'requestPasswordReset':
        result = await handleRequestPasswordReset(db, data);
        break;
      case 'resetPassword':
  result = await handleResetPassword(db, { ...data, token });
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
      case 'deleteChallenge':
        result = await handleDeleteChallenge(db, username, data);
        break;
      case 'challengeEntry':
        result = await handleChallengeEntry(db, username, data);
        break;
      case 'addBook':
        result = await handleAddBook(db, username, data);
        break;
      case 'editBook':
        result = await handleEditBook(db, username, data);
        break;
      case 'deleteBook':
        result = await handleDeleteBook(db, username, data);
        break;
      case 'updateAccount':
        result = await handleUpdateAccount(db, username, token, data);
        break;
      case 'deleteAccount':
        result = await handleDeleteAccount(db, username, data);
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
  if (await isLimited(db, 'login', email)) {
    return { error: 'Too many tries. Wait 15 minutes, or reset your password.' };
  }

  const user = await db.collection('users').findOne({ email });
  if (!user || !(await bcrypt.compare(password, user.passwordHash))) {
    await recordAttempt(db, 'login', email);
    return { error: 'Invalid email or password' };
  }

  await db.collection('loginLog').insertOne({ username: user.username, timestamp: new Date() });
  await db.collection('users').updateOne({ _id: user._id }, { $set: { lastSeenAt: new Date() } });

  const token = await createSession(db, user.username);
  return { username: user.username, token };
}

async function handleSignup(db, { name, email, password, inviteCode }, ip) {
  if (!SIGNUP_CODE) {
    return { error: 'Sign-up is closed right now' };
  }
  if (await isLimited(db, 'signup', ip)) {
    return { error: 'Too many tries. Wait an hour, then try again.' };
  }
  if (!inviteCode || !safeEqual(inviteCode.trim(), SIGNUP_CODE)) {
    await recordAttempt(db, 'signup', ip);
    return { error: 'That invite code isn\'t right. Ask the group for the current code.' };
  }

  name = (name || '').trim().replace(/\s+/g, ' ');
  email = normalizeEmail(email);

  if (!name || !email || !password) {
    return { error: 'Name, email and password are required' };
  }
  if (!NAME_PATTERN.test(name)) {
    return { error: 'Name must be 2-40 characters: letters, numbers, spaces, periods, apostrophes or hyphens' };
  }
  if (name.split(' ').length < 2) {
  return { error: 'Enter your first and last name' };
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

// Changes name, email, password and the challenge-email setting
async function handleUpdateAccount(db, username, token, input) {
  const users = db.collection('users');
  const user = await users.findOne({ username });
  if (!user) return { error: 'Account not found' };

  const name = (input.name || '').trim().replace(/\s+/g, ' ');
  const email = normalizeEmail(input.email);
  const changes = {};

  if (name && name !== username) {
    if (!NAME_PATTERN.test(name)) {
      return { error: 'Name must be 2-40 characters: letters, numbers, spaces, periods, apostrophes or hyphens' };
    }
    if (name.split(' ').length < 2) {
      return { error: 'Enter your first and last name' };
    }
    const taken = await users.findOne(
      { username: name, _id: { $ne: user._id } },
      { collation: { locale: 'en', strength: 2 } }
    );
    if (taken) return { error: 'That name is already taken. Try adding a last initial.' };
    changes.username = name;
  }

  if (email && email !== user.email) {
    if (!EMAIL_PATTERN.test(email)) return { error: 'Enter a valid email address' };
    if (await users.findOne({ email })) return { error: 'An account with that email already exists' };
    changes.email = email;
  }

  if (input.newPassword && input.newPassword.length < 8) {
    return { error: 'Password must be at least 8 characters' };
  }

  // Changing the email or password needs the current password
  if (changes.email || input.newPassword) {
    if (await isLimited(db, 'login', user.email)) {
      return { error: 'Too many wrong passwords. Wait 15 minutes, then try again.' };
    }
    if (!input.currentPassword || !(await bcrypt.compare(input.currentPassword, user.passwordHash))) {
      await recordAttempt(db, 'login', user.email);
      return { error: 'Enter your current password to change your email or password' };
    }
  }
  if (input.newPassword) changes.passwordHash = await bcrypt.hash(input.newPassword, SALT_ROUNDS);

  if (typeof input.emailChallenges === 'boolean' && input.emailChallenges !== (user.emailChallenges !== false)) {
    changes.emailChallenges = input.emailChallenges;
  }

  const newName = changes.username || username;
  if (!Object.keys(changes).length) return { success: true, username };

  await users.updateOne({ _id: user._id }, { $set: changes });
  if (changes.username) await renameMember(db, username, newName);
  if (changes.email) await db.collection('passwordResets').deleteMany({ email: user.email });
  if (changes.passwordHash) {
    // Logs out every other device; this one stays logged in
    await db.collection('sessions').deleteMany({ username: newName, tokenHash: { $ne: hashToken(token) } });
  }
  return { success: true, username: newName };
}

// A name is stored on books, challenges and sessions, so a rename updates them all
async function renameMember(db, from, to) {
  await Promise.all([
    db.collection('books').updateMany({ reader: from }, { $set: { reader: to } }),
    db.collection('challenges').updateMany({ challenger: from }, { $set: { challenger: to } }),
    db.collection('challenges').updateMany(
      { 'participants.reader': from },
      { $set: { 'participants.$[p].reader': to } },
      { arrayFilters: [{ 'p.reader': from }] }
    ),
    db.collection('sessions').updateMany({ username: from }, { $set: { username: to } }),
    db.collection('loginLog').updateMany({ username: from }, { $set: { username: to } }),
  ]);
}

async function handleRequestPasswordReset(db, { email }) {
  email = normalizeEmail(email);
  // Same reply whether or not the account exists, so the form can't be used to look up members
  const reply = { success: true };

  if (!EMAIL_PATTERN.test(email)) return reply;

  // Counted whether or not the account exists, so the limit can't reveal who's a member
  if (await isLimited(db, 'reset', email)) {
    return { error: 'Several reset links were already sent to that address. Wait an hour, then try again.' };
  }
  await recordAttempt(db, 'reset', email);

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
    totals[user.username] = { username: user.username, points: 0, booksCount: 0, pagesCount: 0, challengesCompleted: 0 };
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

  // Each finished challenge earns CHALLENGE_POINTS. Not finishing costs nothing.
  for (const challenge of challenges) {
    for (const p of challenge.participants || []) {
      const reader = totals[p.reader];
      if (reader && p.status === 'completed') {
        reader.points += CHALLENGE_POINTS;
        reader.challengesCompleted += 1;
      }
    }
  }

  const leaderboard = Object.values(totals)
    .map((r) => ({ ...r, points: round(r.points) }))
    .sort((a, b) => b.points - a.points);

  return { leaderboard, books: scoredBooks.reverse() }; // books newest first
}

// Everything the dashboard needs, in one request
async function handleGetSeason(db, username) {
  const [users, books, challenges, me] = await Promise.all([
    db.collection('users').find({}, { projection: { _id: 0, username: 1 } }).toArray(),
    db.collection('books').find(seasonBooksQuery()).sort({ addedAt: 1 }).toArray(),
    db.collection('challenges').find({ year: SEASON }).toArray(),
    db.collection('users').findOne({ username }, { projection: { _id: 0, email: 1, emailChallenges: 1 } }),
  ]);

  const { leaderboard, books: scoredBooks } = scoreSeason(users, books, challenges);
  // Before the season starts, show January's challenge; after it ends, December's. Months follow Eastern time.
  const today = easternToday();
  const month = today.year < SEASON ? 1 : today.year > SEASON ? 12 : today.month;

  return {
    season: SEASON,
    month, // which month the challenges are for
    categories: CATEGORIES,
    leaderboard,
    names: displayNames(users.map((u) => u.username)), // what everyone sees, by account name
    books: scoredBooks,
    challenges: challenges.filter((c) => c.month === month),
    // Challenges this member posted, for any month, so they can edit them
    myChallenges: challenges.filter((c) => c.challenger === username).sort((a, b) => a.month - b.month),
    // Only the logged-in member's own settings, for the Account form
    me: { email: me?.email || '', emailChallenges: me?.emailChallenges !== false },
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
      coverUrl: cleanCover(input.coverUrl),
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

  return { challenge: { month, book, author, pages, theme, deadline, description, coverUrl: cleanCover(input.coverUrl) } };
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

// Tells members about a new challenge, except those who turned challenge emails off.
// Each member gets their own copy, addressed to them, which spam filters trust far more than one BCC'd email.
async function emailNewChallenge(db, username, c) {
  const members = await db.collection('users')
    .find({ emailChallenges: { $ne: false } }, { projection: { _id: 0, email: 1, username: 1 } }).toArray();
  const recipients = members.filter((m) => m.email);
  if (!recipients.length) return;

  const month = new Date(2000, c.month - 1).toLocaleString('en-US', { month: 'long' });
  const details = [
    c.author && `By ${c.author}`,
    c.pages && `${c.pages} pages`,
    c.theme && `Theme: ${c.theme}`,
    c.deadline && `Due ${c.deadline}`,
  ].filter(Boolean).join('\n');

  const results = await Promise.allSettled(recipients.map((m) => sendEmail({
    to: m.email,
    subject: `New Bookball challenge: ${c.book}`,
    text: `Hi ${m.username},\n\n${username} posted a challenge for ${month}: ${c.book}\n\n${details}${c.description ? `\n\n${c.description}` : ''}\n\nJoin it from the dashboard: ${SITE_URL}/dashboard.html\n\n---\nDon’t want challenge emails? Turn them off under Account: ${SITE_URL}/dashboard.html#account`,
  })));

  // A few failed emails don't stop the rest; the count goes to the Netlify function log
  const failed = results.filter((r) => r.status === 'rejected');
  if (failed.length) console.error(`${failed.length} challenge emails failed:`, failed[0].reason);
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

async function handleDeleteChallenge(db, username, { challengeId }) {
  if (!challengeId || !ObjectId.isValid(challengeId)) {
    return { error: 'Challenge ID required' };
  }

  // Only deletes the challenge if the logged-in person posted it
  const result = await db.collection('challenges').deleteOne(
    { _id: new ObjectId(challengeId), challenger: username, year: SEASON }
  );
  if (result.deletedCount === 0) {
    return { error: 'Challenge not found' };
  }

  return { success: true };
}

// Joins ('accepted'), finishes ('completed') or leaves ('none') a challenge
async function handleChallengeEntry(db, username, { challengeId, status }) {
  if (!challengeId || !ObjectId.isValid(challengeId)) {
    return { error: 'Challenge ID required' };
  }
  if (!['accepted', 'completed', 'none'].includes(status)) {
    return { error: 'Unknown status' };
  }
  const challenges = db.collection('challenges');
  const id = new ObjectId(challengeId);
  let result;

  if (status === 'none') {
    result = await challenges.updateOne({ _id: id, year: SEASON }, { $pull: { participants: { reader: username } } });
  } else {
    // Update the entry if they've joined; otherwise add one
    result = await challenges.updateOne(
      { _id: id, year: SEASON, 'participants.reader': username },
      { $set: { 'participants.$.status': status } }
    );
    if (result.matchedCount === 0) {
      result = await challenges.updateOne(
        { _id: id, year: SEASON, 'participants.reader': { $ne: username } },
        { $push: { participants: { reader: username, status } } }
      );
    }
  }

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