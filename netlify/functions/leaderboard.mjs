import { MongoClient } from 'mongodb';
import { calculateLeaderboard } from '../../lib/scoring.mjs';

const client = new MongoClient(process.env.MONGODB_URI);

export default async (req) => {
  // Which year's leaderboard to show, e.g. /leaderboard?year=2027 (defaults to the current year)
  const year = Number(new URL(req.url).searchParams.get('year')) || new Date().getFullYear();

  await client.connect();
  const db = client.db('bookball');

  // That year's scoring weights, rules, and categories
  const pointSettings = await db.collection('pointSettings').findOne({ year });
  if (!pointSettings) {
    return Response.json({ error: `No point settings found for ${year}` }, { status: 404 });
  }

  // Everyone playing that year, every book they logged, and every challenge
  const [readers, entries, challenges] = await Promise.all([
    db.collection('readers').find({ activeYears: year }).toArray(),
    db.collection('entries').find({ year }).toArray(),
    db.collection('challenges').find({ year }).toArray(),
  ]);

  const leaderboard = calculateLeaderboard({ pointSettings, readers, entries, challenges });
  return Response.json(leaderboard);
};