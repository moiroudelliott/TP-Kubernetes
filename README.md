# TP DevOps : Todo list sur Kubernetes

## Binôme

- Elliott MOIROUD
- (nom du deuxième membre du binôme à compléter)

## L'application

Une todo list web. On peut ajouter une tâche, la cocher, la supprimer. Le nom du pod qui a servi la page s'affiche en bas, ce qui permet de voir le load balancing entre les réplicas.

Deux conteneurs :

| Conteneur | Rôle |
|-----------|------|
| `backend` (Node.js + Express) | API REST `/api/tasks`, sert la page HTML, endpoints `/health` et `/ready` |
| `mongo` (MongoDB 7) | Stockage persistant des tâches |

Structure du dépôt :

```
app/                  sources du backend + Dockerfile
k8s/                  manifestes Kubernetes (kustomize)
docker-compose.yml    test local sans Kubernetes
```

### Test local rapide (sans Kubernetes)

```bash
docker compose up --build
```

Puis ouvrir http://localhost:3000.

## Déploiement sur Kubernetes

Testé avec minikube (driver docker). Prérequis : docker, kubectl, minikube.

### 1. Démarrer le cluster et activer l'ingress

```bash
minikube start --driver=docker
minikube addons enable ingress
minikube addons enable metrics-server
```

### 2. Construire l'image dans le cluster

L'image n'est pas poussée sur un registry, on la construit directement dans le Docker de minikube :

```bash
minikube image build -t tp-todo-backend:1.0 app
```

### 3. Déployer

```bash
kubectl apply -k k8s/
kubectl -n todo get pods -w
```

Attendre que `mongo-0` et les 3 pods `backend` soient `Running` et `READY`.

### 4. Accéder à l'application

Option simple (port-forward) :

```bash
kubectl -n todo port-forward svc/backend 8080:80
```

Puis http://localhost:8080.

Option ingress : ajouter `127.0.0.1 todo.local` au fichier hosts, lancer `minikube tunnel`, puis ouvrir http://todo.local.

### 5. Nettoyer

```bash
kubectl delete -k k8s/
```

Le PVC de mongo n'est pas supprimé automatiquement avec le StatefulSet : `kubectl -n todo delete pvc --all`.

## Ce que contiennent les manifestes

| Fichier | Contenu |
|---------|---------|
| `00-namespace.yaml` | namespace `todo` |
| `10-mongo-secret.yaml` | identifiants mongo (valeurs de démo) |
| `11-mongo-statefulset.yaml` | Mongo en StatefulSet avec volume persistant (PVC 1Gi) et service headless |
| `20-backend-configmap.yaml` | config non sensible du backend |
| `21-backend-deployment.yaml` | backend en 3 réplicas, rolling update sans coupure, probes, requests/limits |
| `22-backend-service.yaml` | Service ClusterIP du backend |
| `23-ingress.yaml` | exposition via `todo.local` |
| `30-hpa.yaml` | autoscaling du backend de 3 à 6 pods selon le CPU |
| `31-networkpolicy.yaml` | seul le backend peut joindre mongo |

## Vérifier la persistance

```bash
kubectl -n todo delete pod mongo-0
kubectl -n todo get pods -w
```

Une fois `mongo-0` recréé, les tâches sont toujours là grâce au PVC.
