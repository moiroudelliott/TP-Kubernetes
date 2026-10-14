// Pixelwall : mur de pixels collaboratif, tourne sur plusieurs pods.
// - WebSocket pour le temps reel
// - Redis (pub/sub) pour synchroniser les pods entre eux
// - MongoDB pour la persistance des pixels
const express = require('express');
const http = require('http');
const os = require('os');
const { WebSocketServer } = require('ws');
const { MongoClient } = require('mongodb');
const { createClient } = require('redis');

const PORT = process.env.PORT || 3000;
const MONGO_URL = process.env.MONGO_URL || 'mongodb://localhost:27017';
const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6379';
const DB_NAME = process.env.DB_NAME || 'pixelwall';
const W = 80;
const H = 80;
const NB_COULEURS = 16;
const HOST = os.hostname(); // nom du pod

// grille en memoire de chaque pod, -1 = case vide
const grid = new Int8Array(W * H).fill(-1);
let pixels = null;
let mongoReady = false;

const app = express();
app.use(express.static('public'));
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

const redis = createClient({ url: REDIS_URL });
const sub = redis.duplicate();
redis.on('error', (e) => console.log('redis:', e.message));
sub.on('error', (e) => console.log('redis sub:', e.message));

function broadcast(obj) {
  const msg = JSON.stringify(obj);
  for (const ws of wss.clients) if (ws.readyState === 1) ws.send(msg);
}

// liveness : le process tourne
app.get('/health', (req, res) => res.send('ok'));

// readiness : le pod ne recoit du trafic que si mongo et redis sont la
app.get('/ready', (req, res) => {
  if (mongoReady && redis.isReady && sub.isReady) return res.send('ok');
  res.status(503).send('dependances pas pretes');
});

// chaque pod publie son nombre de clients (cle avec expiration), on additionne pour avoir le total
setInterval(async () => {
  if (!redis.isReady) return;
  try {
    await redis.set('clients:' + HOST, String(wss.clients.size), { EX: 8 });
    if (wss.clients.size === 0) return;
    const keys = await redis.keys('clients:*');
    const vals = keys.length ? await redis.mGet(keys) : [];
    const online = vals.reduce((s, v) => s + parseInt(v || 0, 10), 0);
    const edits = parseInt((await redis.get('edits')) || 0, 10);
    broadcast({ t: 'stats', online, edits });
  } catch (e) { /* on retente au prochain tour */ }
}, 2000);

async function setPixel(x, y, c, uid) {
  // cooldown partage entre tous les pods grace a redis
  const ok = await redis.set('rl:' + uid, '1', { NX: true, PX: 200 });
  if (!ok) return false;
  await pixels.updateOne({ _id: y * W + x }, { $set: { c } }, { upsert: true });
  await redis.incr('edits');
  await redis.publish('px', JSON.stringify({ x, y, c }));
  return true;
}

function gridToString() {
  let s = '';
  for (let i = 0; i < grid.length; i++) s += grid[i] < 0 ? '.' : grid[i].toString(16);
  return s;
}

wss.on('connection', (ws) => {
  ws.send(JSON.stringify({ t: 'init', w: W, h: H, pod: HOST, grid: gridToString() }));
  ws.on('message', async (raw) => {
    let m;
    try { m = JSON.parse(raw); } catch (e) { return; }
    if (m.t !== 'px') return;
    const { x, y, c } = m;
    const valide = Number.isInteger(x) && Number.isInteger(y) && Number.isInteger(c);
    if (!valide || x < 0 || y < 0 || x >= W || y >= H || c < 0 || c >= NB_COULEURS) return;
    const uid = String(m.id || 'anon').slice(0, 40);
    try {
      const ok = await setPixel(x, y, c, uid);
      // refuse : on renvoie la vraie couleur pour que le client se recale
      if (!ok) ws.send(JSON.stringify({ t: 'px', x, y, c: grid[y * W + x] }));
    } catch (e) { console.log('erreur setPixel', e.message); }
  });
});

async function startMongo() {
  const client = new MongoClient(MONGO_URL, { serverSelectionTimeoutMS: 3000 });
  for (;;) {
    try {
      await client.connect();
      pixels = client.db(DB_NAME).collection('pixels');
      // on recharge tout le mur depuis mongo (utile quand un nouveau pod demarre)
      for await (const d of pixels.find()) grid[d._id] = d.c;
      mongoReady = true;
      console.log('mongo ok');
      return;
    } catch (e) {
      console.log('mongo pas pret, nouvel essai dans 2s');
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

async function start() {
  server.listen(PORT, () => console.log(`pod ${HOST} sur le port ${PORT}`));
  await redis.connect();
  await sub.connect();
  // chaque pod ecoute les pixels, y compris les siens : un seul chemin pour tout le monde
  await sub.subscribe('px', (msg) => {
    const p = JSON.parse(msg);
    grid[p.y * W + p.x] = p.c;
    broadcast({ t: 'px', ...p });
  });
  console.log('redis ok');
  await startMongo();
}
// si redis est injoignable au demarrage on quitte, kubernetes relancera le pod
start().catch((e) => {
  console.log('demarrage rate:', e.message);
  process.exit(1);
});

// arret propre sur SIGTERM : les clients se reconnectent tout seuls sur un autre pod
process.on('SIGTERM', () => {
  console.log('SIGTERM, arret propre');
  for (const ws of wss.clients) ws.close(1001, 'pod arrete');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000);
});
