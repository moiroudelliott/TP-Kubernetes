// Pixelwall : mur de pixels collaboratif, distribue sur plusieurs pods.
// - WebSocket pour le temps reel
// - Redis (pub/sub) pour synchroniser les pods entre eux
// - MongoDB pour la persistance des pixels
// - API Kubernetes (via le ServiceAccount du pod) pour afficher l'etat du cluster
const express = require('express');
const http = require('http');
const https = require('https');
const fs = require('fs');
const os = require('os');
const { Worker } = require('worker_threads');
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
app.use(express.json());
app.use(express.static('public'));
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

// ---------- Redis ----------
const redis = createClient({ url: REDIS_URL });
const sub = redis.duplicate();
redis.on('error', (e) => console.log('redis:', e.message));
sub.on('error', (e) => console.log('redis sub:', e.message));

function broadcast(obj) {
  const msg = JSON.stringify(obj);
  for (const ws of wss.clients) if (ws.readyState === 1) ws.send(msg);
}

// ---------- API Kubernetes ----------
const SA = '/var/run/secrets/kubernetes.io/serviceaccount';
const inCluster = fs.existsSync(SA + '/token');
const NS = inCluster ? fs.readFileSync(SA + '/namespace', 'utf8').trim() : 'default';

// petit client https, le token est relu a chaque appel car Kubernetes le renouvelle
function kube(method, path) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: 'kubernetes.default.svc',
        path,
        method,
        ca: fs.readFileSync(SA + '/ca.crt'),
        headers: { Authorization: 'Bearer ' + fs.readFileSync(SA + '/token', 'utf8') },
        timeout: 3000,
      },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          try { resolve({ status: res.statusCode, body: data ? JSON.parse(data) : null }); }
          catch (e) { reject(e); }
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

// "12345n" ou "3m" ou "1" vers des millicores
function toMilli(q) {
  if (!q) return 0;
  const n = parseFloat(q);
  if (q.endsWith('n')) return n / 1e6;
  if (q.endsWith('u')) return n / 1e3;
  if (q.endsWith('m')) return n;
  return n * 1000;
}

function ageSec(iso) {
  return Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
}

async function clusterSnapshot() {
  const edits = parseInt((await redis.get('edits').catch(() => 0)) || 0, 10);
  if (!inCluster) return { local: true, me: HOST, pods: [], edits };

  const [p, m, h] = await Promise.all([
    kube('GET', `/api/v1/namespaces/${NS}/pods?labelSelector=part-of%3Dpixelwall`).catch(() => null),
    kube('GET', `/apis/metrics.k8s.io/v1beta1/namespaces/${NS}/pods`).catch(() => null),
    kube('GET', `/apis/autoscaling/v2/namespaces/${NS}/horizontalpodautoscalers/backend`).catch(() => null),
  ]);

  const cpu = {};
  if (m && m.body && m.body.items) {
    for (const it of m.body.items) {
      cpu[it.metadata.name] = it.containers.reduce((s, c) => s + toMilli(c.usage.cpu), 0);
    }
  }

  const items = (p && p.body && p.body.items) || [];
  const names = items.map((i) => i.metadata.name);
  const clients = names.length ? await redis.mGet(names.map((n) => 'clients:' + n)).catch(() => []) : [];

  const pods = items.map((i, idx) => {
    const cs = (i.status.containerStatuses || [])[0] || {};
    let phase = i.status.phase;
    if (i.metadata.deletionTimestamp) phase = 'Terminating';
    else if (phase === 'Running' && !cs.ready) phase = 'NotReady';
    else if (phase === 'Pending') phase = 'Starting';
    return {
      name: i.metadata.name,
      tier: i.metadata.labels.app,
      phase,
      restarts: cs.restartCount || 0,
      age: ageSec(i.metadata.creationTimestamp),
      cpu: Math.round(cpu[i.metadata.name] || 0),
      clients: parseInt(clients[idx] || 0, 10),
    };
  });

  let hpa = null;
  if (h && h.body && h.body.status) {
    const st = h.body.status;
    const metric = (st.currentMetrics || []).find((x) => x.type === 'Resource');
    hpa = {
      current: st.currentReplicas || 0,
      desired: st.desiredReplicas || 0,
      min: h.body.spec.minReplicas,
      max: h.body.spec.maxReplicas,
      cpuPercent: metric ? metric.resource.current.averageUtilization : null,
      target: 50,
    };
  }
  return { me: HOST, pods, hpa, edits };
}

// chaque pod qui a des clients pousse l'etat du cluster toutes les 2s
setInterval(async () => {
  if (redis.isReady) {
    await redis.set('clients:' + HOST, String(wss.clients.size), { EX: 8 }).catch(() => {});
  }
  if (wss.clients.size === 0 || !redis.isReady) return;
  try { broadcast({ t: 'cluster', ...(await clusterSnapshot()) }); } catch (e) { /* on retente au prochain tour */ }
}, 2000);

// ---------- routes ----------
app.get('/health', (req, res) => res.send('ok'));

// le pod n'est "ready" que quand mongo et redis sont la
app.get('/ready', (req, res) => {
  if (mongoReady && redis.isReady && sub.isReady) return res.send('ok');
  res.status(503).send('dependances pas pretes');
});

// brule du CPU dans un worker pour ne pas bloquer l'event loop (sert a declencher le HPA)
app.post('/api/burn', (req, res) => {
  const ms = Math.min(parseInt(req.query.ms, 10) || 300, 1000);
  const w = new Worker(
    'const {workerData:ms}=require("worker_threads");const e=Date.now()+ms;while(Date.now()<e){}',
    { eval: true, workerData: ms }
  );
  w.on('exit', () => res.json({ pod: HOST, burned: ms }));
});

// chaos monkey : supprime un pod backend au hasard, Kubernetes le recree
app.post('/api/chaos', async (req, res) => {
  if (!inCluster) return res.status(400).json({ error: 'pas dans un cluster' });
  const ok = await redis.set('chaos', '1', { NX: true, EX: 3 });
  if (!ok) return res.status(429).json({ error: 'doucement' });
  const r = await kube('GET', `/api/v1/namespaces/${NS}/pods?labelSelector=app%3Dbackend`);
  const vivants = r.body.items.filter((i) => !i.metadata.deletionTimestamp);
  if (vivants.length === 0) return res.status(404).json({ error: 'aucun pod' });
  const cible = vivants[Math.floor(Math.random() * vivants.length)].metadata.name;
  await kube('DELETE', `/api/v1/namespaces/${NS}/pods/${cible}?gracePeriodSeconds=0`);
  await redis.publish('ev', JSON.stringify({ msg: `chaos monkey : ${cible} supprime`, kind: 'bad' }));
  res.json({ killed: cible });
});

// ---------- pixels ----------
async function setPixel(x, y, c, uid) {
  // cooldown partage entre tous les pods grace a redis
  const ok = await redis.set('rl:' + uid, '1', { NX: true, PX: 200 });
  if (!ok) return false;
  await pixels.updateOne({ _id: y * W + x }, { $set: { c } }, { upsert: true });
  await redis.incr('edits');
  await redis.publish('px', JSON.stringify({ x, y, c, pod: HOST }));
  return true;
}

function gridToString() {
  let s = '';
  for (let i = 0; i < grid.length; i++) s += grid[i] < 0 ? '.' : grid[i].toString(16);
  return s;
}

wss.on('connection', (ws) => {
  ws.send(JSON.stringify({ t: 'init', w: W, h: H, me: HOST, grid: gridToString() }));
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
      if (!ok) ws.send(JSON.stringify({ t: 'px', x, y, c: grid[y * W + x], pod: null }));
    } catch (e) { console.log('erreur setPixel', e.message); }
  });
});

// ---------- demarrage ----------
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
  await sub.subscribe('ev', (msg) => broadcast({ t: 'ev', ...JSON.parse(msg) }));
  console.log('redis ok');
  await startMongo();
}
start();

// arret propre sur SIGTERM : on previent les clients, ils se reconnectent sur un autre pod
process.on('SIGTERM', () => {
  console.log('SIGTERM, arret propre');
  for (const ws of wss.clients) ws.close(1001, 'pod arrete');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000);
});
