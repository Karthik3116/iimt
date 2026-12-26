import { MongoClient } from 'mongodb';
import { origins } from '../src/origins.js';

export const config = { maxDuration: 90 };
let client;
const key = { _id: 'active' };

async function ready(name, timeout) {
  try {
    const response = await fetch(origins[name] + '/health/ready', {
      signal: AbortSignal.timeout(timeout), redirect: 'error'
    });
    return response.ok && (await response.json()).ready === true;
  } catch {
    return false;
  }
}

async function awaitDecision(db, current) {
  for (let i = 0; i < 40 && current.checking && current.checkAfter > new Date(); i++) {
    await new Promise(resolve => setTimeout(resolve, 2000));
    current = await db.findOne(key);
  }
  return current.active;
}

export async function resolveBackend(db, failed, probe = ready) {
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
  await db.updateOne(lease, { $set: changes, $inc: { revision: 1 } });
  return next;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'private, no-store');
  if (!['GET', 'POST'].includes(req.method)) return res.status(405).end();
  try {
    client ??= new MongoClient(process.env.MONGO_URI, { maxPoolSize: 3, serverSelectionTimeoutMS: 4000 });
    const active = await resolveBackend(client.db().collection('backendRouting'),
      req.method === 'POST' ? req.body?.failed : undefined);
    res.json({ active });
  } catch {
    res.status(503).json({ error: 'Backend selection unavailable' });
  }
}
