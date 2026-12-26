import { MongoClient } from 'mongodb';
import { origins } from '../src/origins.js';
import { discoverBackend, health } from '../src/backendHealth.js';
import process from 'node:process';

export const config = { maxDuration: 90 };
let client;
const key = { _id: 'active' };

async function awaitDecision(db, current) {
  for (let i = 0; i < 40 && current.checking && current.checkAfter > new Date(); i++) {
    await new Promise(resolve => setTimeout(resolve, 2000));
    current = await db.findOne(key);
  }
  return current.active;
}

export async function resolveBackend(db, failed, probe = health) {
  const current = await db.findOne(key);
  const active = current?.active ?? 'primary';
  if (failed !== active) return active;
  if (current?.checkAfter > new Date()) return awaitDecision(db, current);

  // Only one Vercel instance probes this generation at a time.
  if (!current) {
    await db.updateOne(key, { $setOnInsert: { active, revision: 0 } }, { upsert: true });
  }
  const revision = current?.revision ?? 0;
  const lease = { ...key, active, revision };
  const lock = await db.updateOne({
    ...lease, $or: [{ checkAfter: { $exists: false } }, { checkAfter: { $lte: new Date() } }]
  }, { $set: { checking: true, checkAfter: new Date(Date.now() + 95000) } });
  if (!lock.modifiedCount) return awaitDecision(db, await db.findOne(key));

  const alternate = active === 'primary' ? 'secondary' : 'primary';
  let next = active;
  if (!await probe(active, 20000) && await probe(alternate, 55000)) next = alternate;
  const changes = { checking: false, active: next, checkAfter: new Date(Date.now() + 10000) };
  if (next !== active) changes.switchedAt = new Date();
  const result = await db.updateOne(lease, { $set: changes, $inc: { revision: 1 } });
  return result.modifiedCount ? next : (await db.findOne(key)).active;
}

let lastActive;
let refreshAfter = 0;
let discovery;

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'private, no-store');
  if (!['GET', 'POST'].includes(req.method)) return res.status(405).end();
  const failed = req.method === 'POST' ? req.body?.failed : undefined;
  if (req.method === 'POST' && (typeof failed !== 'string' || !Object.hasOwn(origins, failed))) {
    return res.status(400).json({ error: 'Invalid backend' });
  }
  if (process.env.MONGO_URI) {
    try {
      client ??= new MongoClient(process.env.MONGO_URI, { maxPoolSize: 3, serverSelectionTimeoutMS: 4000 });
      lastActive = await resolveBackend(client.db().collection('backendRouting'), failed);
      return res.json({ active: lastActive });
    } catch (error) {
      console.warn('Backend routing database unavailable', error.name);
    }
  }
  // Render already has MongoDB access. Reuse a verified choice on warm
  // instances, and consult Render on cold starts or reported failures.
  if (Date.now() >= refreshAfter || failed) {
    discovery ??= discoverBackend(failed || lastActive || 'primary')
      .finally(() => { discovery = undefined; });
    const active = await discovery;
    if (!active) return res.status(503).json({ error: 'Neither backend is ready' });
    lastActive = active;
    refreshAfter = Date.now() + 300000;
  }
  return res.json({ active: lastActive });
}
