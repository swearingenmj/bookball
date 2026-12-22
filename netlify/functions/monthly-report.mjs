// Monthly report for the club account, sent early on the 1st, Eastern time.
// Netlify runs it on schedule, and only on the live site.
import { MongoClient } from 'mongodb';
import nodemailer from 'nodemailer';

// Netlify schedules run on UTC. 06:00 UTC on the 1st is 1 or 2 a.m. Eastern,
// so the month being reported has fully ended.
export const config = { schedule: '0 6 1 * *' };

const REPORT_TO = 'bookballclub@gmail.com';
const INACTIVE_DAYS = 90;
const FREE_TIER_MB = 512; // MongoDB Atlas free tier storage limit
const TIME_ZONE = 'America/New_York';

// A date's year, month and hour in Eastern time
function eastern(date) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: TIME_ZONE, year: 'numeric', month: 'numeric', hour: 'numeric', hourCycle: 'h23',
  }).formatToParts(date);
  const get = (type) => Number(parts.find((p) => p.type === type).value);
  return { year: get('year'), month: get('month'), hour: get('hour') };
}

// Midnight Eastern on the 1st of a month: 05:00 UTC in winter, 04:00 UTC in summer
function easternMonthStart(year, month) {
  return [4, 5].map((hour) => new Date(Date.UTC(year, month - 1, 1, hour))).find((d) => eastern(d).hour === 0);
}

export default async () => {
  const client = new MongoClient(process.env.MONGODB_URI);
  try {
    await client.connect();
    const db = client.db('bookball');

    // The month that just ended, in Eastern time
    const now = new Date();
    const today = eastern(now);
    const start = easternMonthStart(today.year, today.month - 1);
    const end = easternMonthStart(today.year, today.month);
    const inRange = { $gte: start.toISOString(), $lt: end.toISOString() }; // for dates saved as text
    const label = start.toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: TIME_ZONE });
    const inactiveBefore = new Date(now.getTime() - INACTIVE_DAYS * 24 * 60 * 60 * 1000);

    const users = db.collection('users');
    const [memberCount, newMembers, books, challengeCount, loginCount, visitedCount, inactive] = await Promise.all([
      users.countDocuments(),
      users.find({ createdAt: inRange }, { projection: { _id: 0, username: 1 } }).toArray(),
      db.collection('books').find({ addedAt: inRange }, { projection: { _id: 0, pages: 1 } }).toArray(),
      db.collection('challenges').countDocuments({ createdAt: inRange }),
      db.collection('loginLog').countDocuments({ timestamp: { $gte: start, $lt: end } }),
      users.countDocuments({ lastSeenAt: { $gte: start } }),
      users.find(
        { $or: [{ lastSeenAt: { $lt: inactiveBefore } }, { lastSeenAt: { $exists: false } }] },
        { projection: { _id: 0, username: 1, lastSeenAt: 1 } }
      ).toArray(),
    ]);

    let storage = 'unavailable';
    try {
      const stats = await db.stats();
      storage = `${((stats.storageSize + stats.indexSize) / 1024 / 1024).toFixed(1)} MB of ${FREE_TIER_MB} MB`;
    } catch (err) {
      console.error('Database stats failed:', err);
    }

    const pages = books.reduce((sum, b) => sum + (b.pages || 0), 0);
    const newList = newMembers.map((u) => `  - ${u.username}`).join('\n');
    const inactiveList = inactive.map((u) =>
      `  - ${u.username} (last visit: ${u.lastSeenAt ? u.lastSeenAt.toLocaleDateString('en-CA', { timeZone: TIME_ZONE }) : 'never'})`).join('\n');

    const text = [
      `Bookball report for ${label}`,
      '',
      'MEMBERS',
      `Total members: ${memberCount}`,
      `New members: ${newMembers.length}${newList ? '\n' + newList : ''}`,
      `Members who visited: ${visitedCount}`,
      `No visit in ${INACTIVE_DAYS}+ days: ${inactive.length}${inactiveList ? '\n' + inactiveList : ''}`,
      '',
      'ACTIVITY',
      `Books logged: ${books.length} (${pages.toLocaleString()} pages)`,
      `Challenges posted: ${challengeCount}`,
      `Logins: ${loginCount}`,
      '',
      'SERVER',
      `Database storage: ${storage} (MongoDB free tier)`,
      'Netlify credits aren’t included. Check them in the Netlify dashboard under Usage & billing.',
    ].join('\n');

    const transporter = nodemailer.createTransport({
      service: 'gmail',
      auth: { user: process.env.EMAIL_USER, pass: process.env.EMAIL_APP_PASSWORD }
    });
    await transporter.sendMail({
      from: `Bookball <${process.env.EMAIL_USER}>`,
      to: REPORT_TO,
      subject: `Bookball report: ${label}`,
      text
    });
  } catch (err) {
    console.error('Monthly report failed:', err);
  } finally {
    await client.close();
  }
};