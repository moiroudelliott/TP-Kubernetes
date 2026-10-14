# Pixelwall : un mur de pixels collaboratif sur Kubernetes

## Binôme

- Elliott MOIROUD
- (nom du deuxième membre du binôme à compléter)

## L'application

Pixelwall est un mur de 80 x 80 pixels, façon r/place. Chaque visiteur choisit une couleur dans la palette et dessine sur la grille. Tous les visiteurs voient les modifications des autres en direct, et le dessin est conservé : on le retrouve en revenant plus tard. Le compteur en haut affiche le nombre de pixels posés et le nombre de personnes en ligne.

Utilisation : ouvrir la page, cliquer sur une couleur, puis cliquer ou maintenir le clic sur le mur. Un petit délai entre deux pixels évite le spam.

### Architecture

```
navigateur --WebSocket/HTTP--> Ingress nginx --> Service backend --> pods backend (2 à 6, HPA)
                                                                        |        |
                                                                  pub/sub+cooldown  persistance
                                                                        v        v
                                                                     Redis     MongoDB (StatefulSet + PVC)
```

| Composant | Rôle |
|-----------|------|
| `backend` (Node.js, Express, ws) | sert la page et gère les WebSocket |
| `redis` | pub/sub pour répercuter un pixel sur tous les pods, cooldown partagé par utilisateur, compteurs |
| `mongo` | persistance des pixels, un nouveau pod recharge le mur depuis mongo au démarrage |

Un pixel suit toujours le même chemin : WebSocket vers un pod, écriture dans mongo, publication sur Redis, puis chaque pod (y compris celui d'origine) met à jour sa grille et prévient ses propres clients. C'est ce qui permet d'avoir plusieurs réplicas du backend sans perdre la synchronisation.

### Structure du dépôt

```
app/                  sources du backend, page web, Dockerfile
k8s/                  manifestes Kubernetes (kustomize)
docker-compose.yml    lancement local sans Kubernetes
```

### Test local rapide (sans Kubernetes)

```bash
docker compose up --build
```

Puis http://localhost:3000.

## Déploiement sur Kubernetes

Testé avec minikube (driver docker). Prérequis : docker, kubectl, minikube.

### 1. Démarrer le cluster

```bash
minikube start --driver=docker
minikube addons enable ingress
minikube addons enable metrics-server
```

`metrics-server` est nécessaire pour que le HPA fonctionne.

### 2. Construire l'image et la charger dans le cluster

```bash
docker build -t pixelwall:2.1 app
minikube image load pixelwall:2.1
```

L'image n'est pas poussée sur un registry, le Deployment utilise `imagePullPolicy: IfNotPresent`.

### 3. Déployer

```bash
kubectl apply -k k8s/
kubectl -n pixelwall get pods -w
```

Attendre que `mongo-0`, `redis` et les pods `backend` soient `Running` et `READY` (le premier démarrage télécharge les images mongo et redis).

### 4. Ouvrir l'application

```bash
kubectl -n pixelwall port-forward svc/backend 8080:80
```

Puis http://localhost:8080.

Avec l'Ingress : ajouter `127.0.0.1 pixelwall.local` au fichier hosts, lancer `minikube tunnel`, puis ouvrir http://pixelwall.local.

### 5. Nettoyer

```bash
kubectl delete -k k8s/
```

## Ce que contiennent les manifestes

| Fichier | Contenu |
|---------|---------|
| `00-namespace.yaml` | namespace `pixelwall` |
| `10-mongo.yaml` | Secret, service headless, StatefulSet avec PVC 1Gi, probes adaptées à mongosh |
| `11-redis.yaml` | Deployment + Service redis sans persistance |
| `21-backend.yaml` | ConfigMap, Deployment (rolling update sans coupure, startup/readiness/liveness probes, preStop, topologySpread, requests/limits) et Service |
| `22-ingress.yaml` | Ingress nginx avec timeouts longs pour les WebSocket |
| `30-scaling.yaml` | HPA v2 (2 à 6 pods, cible 70% CPU) et PodDisruptionBudget |
| `31-networkpolicy.yaml` | mongo et redis ne sont joignables que depuis le backend |

## Vérifier quelques propriétés

- **Persistance** : `kubectl -n pixelwall delete pod mongo-0`, le mur est toujours là une fois le pod recréé.
- **Haute disponibilité** : `kubectl -n pixelwall delete pod -l app=backend`, la page se reconnecte toute seule sur les nouveaux pods et le dessin est intact.
- **Mise à jour sans coupure** : `kubectl -n pixelwall rollout restart deploy/backend`.
