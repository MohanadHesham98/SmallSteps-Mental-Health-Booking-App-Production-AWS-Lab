# Production-Style AWS Lab Manifests

These manifests implement the **production-style lab** topology:

- Internet-facing **ALB** in two public subnets.
- **K3s** (frontend + backend) on two private app nodes in two AZs.
- **MongoDB** on a dedicated EC2 instance in a private data subnet.
- One **NAT Gateway** for private-subnet egress.
- No public EC2 instances and no inbound SSH: administration is through **AWS Systems Manager Session Manager**.

This is the only deployment path in the repository. The backend is stateless because doctors, users, and bookings live in MongoDB, which is what allows two replicas behind the ALB. `ADMIN_PASSWORD` in the Kubernetes Secret lets the app seed the admin user on first start.

## Contents

```text
deploy/aws-production/
├── k8s/
│   ├── 00-namespace.yaml
│   ├── 01-configmap.yaml
│   ├── 02-backend.yaml          # 2 replicas, NodePort 30081
│   ├── 03-frontend.yaml         # 2 replicas, NodePort 30080
│   ├── 04-pdb.yaml              # PodDisruptionBudgets
│   └── 05-smoke-test-job.yaml   # Argo CD PostSync hook
└── argocd/
    └── application.yaml         # Points at deploy/aws-production/k8s
```

## ALB mapping

| ALB listener rule | Target group | Instance port | Health check |
|---|---|---|---|
| `/api/*` | `smallsteps-prod-backend-tg` | `30081` | `/api/health` |
| default `/*` | `smallsteps-prod-frontend-tg` | `30080` | `/nginx-health` |

Both K3s nodes are registered in both target groups.

## Values to confirm before applying

| Value | File | Current setting |
|---|---|---|
| Docker Hub images | `k8s/02-backend.yaml`, `k8s/03-frontend.yaml` | `docker.io/mohanad898/smallsteps-backend:1.0` and `docker.io/mohanad898/smallsteps-frontend:1.0` |
| Git repository | `argocd/application.yaml` | `https://github.com/MohanadHesham98/SmallSteps-Mental-Health-Booking-App-Production-AWS-Lab.git` |
| Git branch | `argocd/application.yaml` | `main` |

Change these only if the Docker Hub account, repository URL, or branch differ.
The Docker Hub repositories must exist and the images must be pushed before the
pods can start.

## Secret

These manifests reference a Secret named `smallsteps-secrets` with:

- `MONGODB_URI`
- `JWT_SECRET`
- `ADMIN_PASSWORD`

It is **not** committed. Create it on the cluster before syncing:

```bash
kubectl -n smallsteps create secret generic smallsteps-secrets \
  --from-literal=MONGODB_URI='mongodb://smallstepsApp:<APP_DB_PASSWORD>@<MONGO_PRIVATE_IP>:27017/smallsteps?authSource=smallsteps' \
  --from-literal=JWT_SECRET="$(openssl rand -hex 32)" \
  --from-literal=ADMIN_PASSWORD='<STRONG_ADMIN_PASSWORD>'
```

## Apply

```bash
kubectl apply -f deploy/aws-production/k8s/
```

Or point Argo CD at `deploy/aws-production/k8s` using `deploy/aws-production/argocd/application.yaml`.

The full Console-first runbook is [`docs/aws/production-lab-guide.md`](../../docs/aws/production-lab-guide.md).

## Validation performed

The application was exercised locally against a real, ephemeral MongoDB instance (MongoDB 7.0 with the official Node.js driver 6.22):

- `/api/health` reported the seeded four doctors and one admin user.
- Registration, login, and the shared JWT path worked.
- Creating a booking succeeded; a duplicate active slot returned `409`.
- Cancelling released the slot, and the same slot could be booked again (the partial unique index behaved correctly).
- Doctor and booking ID counters continued after seeding instead of colliding.

The guide installs MongoDB 8.0; the same driver is compatible with it. This test validates the application code, not the AWS topology. **No AWS resource has been created.**
