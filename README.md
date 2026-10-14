# Pixelwall : un mur de pixels collaboratif sur Kubernetes

## Binôme

- Elliott MOIROUD
- (nom du deuxième membre du binôme à compléter)

## L'application

Pixelwall est un mur de 80 x 80 pixels, façon r/place : tous les visiteurs dessinent sur la même grille et voient les modifications des autres en direct. À côté du mur, un dashboard montre le cluster Kubernetes en temps réel (pods, CPU, autoscaler) avec deux boutons de démo :

- **Tuer un pod au hasard** (chaos monkey) : le backend supprime un de ses propres pods via l'API Kubernetes. On voit le pod disparaître, un nouveau naître, et les clients WebSocket se reconnecter sans perdre le dessin.
- **Stresser le cluster** : génère de la charge CPU, le HPA ajoute des pods (jusqu'à 8) puis les retire une fois le calme revenu.

Un pod du dashboard clignote à chaque pixel qu'il traite, et le pod qui te sert est marqué "TOI".

### Architecture

```
navigateur --WebSocket/HTTP--> Ingress nginx --> Service backend --> pods backend (2 à 8, HPA)
                                                                        |        |
                                                                  pub/sub+cooldown  persistance
                                                                        v        v
                                                                     Redis     MongoDB (StatefulSet + PVC)
```

| Composant | Rôle |
|-----------|------|
| `backend` (Node.js, Express, ws) | sert la page, gère les WebSocket, lit l'API Kubernetes |
| `redis` | pub/sub pour répercuter un pixel sur tous les pods, cooldown partagé par utilisateur |
| `mongo` | persistance des pixels, un nouveau pod recharge le mur depuis mongo au démarrage |

Un pixel suit toujours le même chemin : WebSocket vers un pod, écriture dans mongo, publication sur Redis, puis chaque pod (y compris celui d'origine) met à jour sa grille et prévient ses propres clients.

### Structure du dépôt

```
app/                  sources du backend, page web, Dockerfile
k8s/                  manifestes Kubernetes (kustomize)
docker-compose.yml    test local sans Kubernetes (le panneau cluster est vide)
```

## Déploiement sur Kubernetes

Testé avec minikube (driver docker). Prérequis : docker, kubectl, minikube.

### 1. Démarrer le cluster

```bash
minikube start --driver=docker
minikube addons enable ingress
minikube addons enable metrics-server
```

`metrics-server` est nécessaire pour que le HPA et les barres de CPU fonctionnent.

### 2. Construire l'image et la charger dans le cluster

```bash
docker build -t pixelwall:2.0 app
minikube image load pixelwall:2.0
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

Puis http://localhost:8080. Attention : un port-forward reste collé à un seul pod, donc si le chaos monkey tue ce pod la connexion tombe, il suffit de relancer la commande.

Avec l'Ingress (répartit réellement sur tous les pods) : ajouter `127.0.0.1 pixelwall.local` au fichier hosts, lancer `minikube tunnel`, puis ouvrir http://pixelwall.local.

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
| `20-rbac.yaml` | ServiceAccount, Role et RoleBinding : le backend peut lister/supprimer les pods de son namespace, lire les métriques et le HPA, rien d'autre |
| `21-backend.yaml` | ConfigMap, Deployment (rolling update sans coupure, startup/readiness/liveness probes, preStop, topologySpread, requests/limits) et Service |
| `22-ingress.yaml` | Ingress nginx avec timeouts longs pour les WebSocket |
| `30-scaling.yaml` | HPA v2 (2 à 8 pods, cible 50% CPU, comportement de scale up/down réglé pour la démo) et PodDisruptionBudget |
| `31-networkpolicy.yaml` | mongo et redis ne sont joignables que depuis le backend |

## Scénarios de démo

1. **Temps réel multi-pods** : ouvrir la page dans deux onglets, dessiner dans l'un, le pixel apparaît dans l'autre même si les pods sont différents.
2. **Auto-réparation** : cliquer sur "Tuer un pod", observer le nouveau pod passer d'orange (démarrage) à vert (prêt). Le dessin reste intact.
3. **Autoscaling** : cliquer sur "Stresser le cluster", le CPU dépasse la cible et le HPA passe de 2 à 6 pods en une minute. Il redescend après l'arrêt de la charge.
4. **Persistance** : `kubectl -n pixelwall delete pod mongo-0`, le mur est toujours là une fois le pod recréé.
5. **Mise à jour sans coupure** : modifier l'image puis `kubectl -n pixelwall rollout restart deploy/backend`, les clients se reconnectent automatiquement.
