// Backend de la todo list : API REST + page statique, stockage dans MongoDB
const express = require('express');
const { MongoClient, ObjectId } = require('mongodb');
const os = require('os');

const PORT = process.env.PORT || 3000;
const MONGO_URL = process.env.MONGO_URL || 'mongodb://localhost:27017';
const DB_NAME = process.env.DB_NAME || 'todos';

const app = express();
app.use(express.json());
app.use(express.static('public'));

let tasks = null; // collection, initialisee apres la connexion
const client = new MongoClient(MONGO_URL, { serverSelectionTimeoutMS: 3000 });

// readiness : le pod ne recoit du trafic que si Mongo repond
app.get('/ready', async (req, res) => {
  try {
    await client.db(DB_NAME).command({ ping: 1 });
    res.send('ok');
  } catch (e) {
    res.status(503).send('mongo injoignable');
  }
});

// liveness : le process tourne
app.get('/health', (req, res) => res.send('ok'));

// renvoie le nom du pod, pratique pour voir le load balancing
app.get('/api/info', (req, res) => res.json({ pod: os.hostname() }));

app.get('/api/tasks', async (req, res) => {
  const list = await tasks.find().sort({ _id: -1 }).toArray();
  res.json(list);
});

app.post('/api/tasks', async (req, res) => {
  const title = (req.body.title || '').trim();
  if (!title) return res.status(400).json({ error: 'titre vide' });
  const r = await tasks.insertOne({ title, done: false, createdAt: new Date() });
  res.status(201).json({ _id: r.insertedId, title, done: false });
});

app.patch('/api/tasks/:id', async (req, res) => {
  await tasks.updateOne({ _id: new ObjectId(req.params.id) }, { $set: { done: !!req.body.done } });
  res.sendStatus(204);
});

app.delete('/api/tasks/:id', async (req, res) => {
  await tasks.deleteOne({ _id: new ObjectId(req.params.id) });
  res.sendStatus(204);
});

// on retente la connexion si Mongo n'est pas encore pret au demarrage
async function connect() {
  for (;;) {
    try {
      await client.connect();
      tasks = client.db(DB_NAME).collection('tasks');
      console.log('connecte a mongo');
      return;
    } catch (e) {
      console.log('mongo pas pret, nouvel essai dans 2s');
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

app.listen(PORT, () => console.log('ecoute sur le port ' + PORT));
connect();

// arret propre quand Kubernetes envoie SIGTERM
process.on('SIGTERM', async () => {
  await client.close();
  process.exit(0);
});
