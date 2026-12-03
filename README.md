# SmallSteps — Production-Style AWS Lab

**Lab 11:** ALB → private K3s → private MongoDB, deployed with GitOps.

SmallSteps is a mental-health appointment booking app. This repository contains
the application, its container images, and the Kubernetes manifests for a
production-*style* AWS lab: an internet-facing Application Load Balancer, two
private K3s nodes, and a MongoDB instance that is reachable only from the
cluster.

> **Status:** the manifests and application code are complete, but **no AWS
> resource has been created** by this repository or by an AI agent. Every AWS
> value in the runbook is a placeholder until you build it. Costs are estimates.

> **What "production-style" means here:** public/private subnets, NAT egress,
> an ALB, private compute, a private database, security-group chaining, SSM
> instead of SSH, health checks, rolling updates, and persistence. It is **not**
> a high-availability or production-SLA deployment. See [Limitations](#limitations).

## Architecture

```text
                              Internet
                                 |
                    +------------+------------+
                    | Application Load Balancer|
                    | public subnets, 2 AZs    |
                    +------+-------------+-----+
                           |             |
             /api/*        |             |        /*
                           v             v
                 +----------------+  +----------------+
                 | backend TG     |  | frontend TG    |
                 | instance:30081 |  | instance:30080 |
                 +--------+-------+  +--------+-------+
                          |                   |
        +-----------------+-------------------+-----------------+
        |                                                       |
        |  private app subnets (10.20.10.0/24, 10.20.11.0/24)   |
        |   K3s server (1a)              K3s agent (1b)         |
        |   Argo CD + pods               pods                    |
        +--------------+-------------------------+--------------+
                       |                         |
                       |   27017 (SG-to-SG only) |
                       v                         v
        +------------------------------------------------------+
        |  private data subnet (10.20.20.0/24)                 |
        |  MongoDB EC2 — no public IP                          |
        +------------------------------------------------------+
                       |
                 NAT Gateway (public-1a)
                       |
                 Internet Gateway
```

**Billable resources:** two K3s EC2 instances, one MongoDB EC2 instance, three
EBS volumes, one NAT Gateway + Elastic IP, one ALB + two target groups, and
public IPv4 addresses. Container images are hosted on Docker Hub.

**Not created:** EKS, RDS/DocumentDB, a bastion host, Route 53, WAF, CloudFront,
a metrics stack, or a second NAT.

## Repository layout

```text
.
├── deploy/aws-production/
│   ├── README.md                     # Manifest overview and placeholders
│   ├── argocd/
│   │   └── application.yaml          # Argo CD Application → deploy/aws-production/k8s
│   └── k8s/
│       ├── 00-namespace.yaml
│       ├── 01-configmap.yaml         # Non-sensitive configuration
│       ├── 02-backend.yaml           # 2 replicas, NodePort 30081
│       ├── 03-frontend.yaml          # 2 replicas, NodePort 30080
│       ├── 04-pdb.yaml               # PodDisruptionBudgets minAvailable: 1
│       └── 05-smoke-test-job.yaml    # Argo CD PostSync hook
├── docker/
│   ├── Dockerfile                    # backend and frontend targets
│   └── nginx.conf                    # Frontend reverse proxy to the backend
├── docs/aws/
│   └── production-lab-guide.md       # Full Console-first runbook
├── public/                           # Static frontend
├── src/
│   ├── db.js                         # MongoDB connection, indexes, seed, counters
│   └── server.js                     # Express API, health check, graceful shutdown
├── package.json
└── package-lock.json
```

The **runbook** is [`docs/aws/production-lab-guide.md`](docs/aws/production-lab-guide.md).
The **manifest overview** is [`deploy/aws-production/README.md`](deploy/aws-production/README.md).

## Application

- Node.js 22 + Express backend, served as `node src/server.js`.
- Static HTML/CSS/JS frontend served by NGINX 1.28.
- MongoDB via the official `mongodb` Node.js driver.
- Doctors, users, and bookings are persisted in MongoDB, so the backend is
  stateless and can run more than one replica.
- `/api/health` returns `503` when MongoDB is unreachable.
- A partial unique index prevents double-booking an active slot while still
  allowing a cancelled slot to be rebooked.
- Atomic counters keep doctor and booking IDs unique across replicas.
- `SIGTERM` triggers a graceful shutdown so rolling updates drain cleanly.
- In production, `JWT_SECRET` is required; a random per-process secret is only
  used in development.

### Environment variables

| Variable | Source | Required | Notes |
|---|---|---|---|
| `PORT` | ConfigMap | No | Defaults to `3000`. |
| `NODE_ENV` | ConfigMap | No | Set to `production` in the lab. |
| `MONGODB_DB` | ConfigMap | No | Defaults to `smallsteps`. |
| `ADMIN_EMAIL` | ConfigMap | No | Defaults to `admin@smallsteps.com`. |
| `MONGODB_URI` | Secret | **Yes** | Full connection string, including `authSource`. |
| `JWT_SECRET` | Secret | **Yes** in production | Shared by every backend replica. |
| `ADMIN_PASSWORD` | Secret | **Yes** on first start | Seeds the initial admin user. |
| `MONGODB_CONNECT_ATTEMPTS` | Optional | No | Connection retry count; defaults to `30`. |
| `MONGODB_CONNECT_DELAY_MS` | Optional | No | Delay between retries; defaults to `2000`. |

The Secret is **not committed**. Create it on the cluster:

```bash
kubectl -n smallsteps create secret generic smallsteps-secrets \
  --from-literal=MONGODB_URI='mongodb://smallstepsApp:<APP_DB_PASSWORD>@<MONGO_PRIVATE_IP>:27017/smallsteps?authSource=smallsteps' \
  --from-literal=JWT_SECRET="$(openssl rand -hex 32)" \
  --from-literal=ADMIN_PASSWORD='<STRONG_ADMIN_PASSWORD>'
```

## Build and push images

Images are hosted on **Docker Hub** under the `mohanad898` account. Create two
public repositories (`mohanad898/smallsteps-backend` and
`mohanad898/smallsteps-frontend`) and push the two image targets.

```bash
export DOCKERHUB_USER=mohanad898
export IMAGE_TAG=1.0

docker login --username "$DOCKERHUB_USER"

docker build -f docker/Dockerfile --target backend \
  -t "$DOCKERHUB_USER/smallsteps-backend:$IMAGE_TAG" .

docker build -f docker/Dockerfile --target frontend \
  -t "$DOCKERHUB_USER/smallsteps-frontend:$IMAGE_TAG" .

docker push "$DOCKERHUB_USER/smallsteps-backend:$IMAGE_TAG"
docker push "$DOCKERHUB_USER/smallsteps-frontend:$IMAGE_TAG"
```

`npm ci` inside the image uses `package-lock.json`; keep the lockfile. Docker Hub
allows 100 anonymous pulls per 6 hours per IPv4 address, and both K3s nodes share
the NAT Gateway's single public IP. That is enough for this lab; for heavier use,
authenticate pulls with an image-pull Secret or use a private registry. A private
registry (including private ECR) is the production upgrade path.

## Deploy

### Deployment order

1. Build and push both images to Docker Hub (section above).
2. Push this repository to GitHub on branch `main`.
3. On the K3s server, create the namespace and `smallsteps-secrets` (below).
4. Apply the manifests directly, or apply the Argo CD Application.
5. Wait for 2 backend and 2 frontend pods to be `Ready`.
6. Create the target groups and the ALB (guide, Section 12). The ALB is the only
   public entry point.

```bash
# 3. Run on the K3s server (SSM)
kubectl create namespace smallsteps

kubectl -n smallsteps create secret generic smallsteps-secrets \
  --from-literal=MONGODB_URI='mongodb://smallstepsApp:<APP_DB_PASSWORD>@<MONGO_PRIVATE_IP>:27017/smallsteps?authSource=smallsteps' \
  --from-literal=JWT_SECRET="$(openssl rand -hex 32)" \
  --from-literal=ADMIN_PASSWORD='<STRONG_ADMIN_PASSWORD>'
```

Directly:

```bash
kubectl apply -f deploy/aws-production/k8s/
```

Or with GitOps (recommended). The Application already points at
`https://github.com/MohanadHesham98/SmallSteps-Mental-Health-Booking-App-Production-AWS-Lab.git`
on branch `main`. Run this from a clone of the repository on the K3s server:

```bash
git clone https://github.com/MohanadHesham98/SmallSteps-Mental-Health-Booking-App-Production-AWS-Lab.git
cd SmallSteps-Mental-Health-Booking-App-Production-AWS-Lab

kubectl apply -f deploy/aws-production/argocd/application.yaml
```

If the repository is private, add repository credentials in Argo CD first.
Argo CD points at `deploy/aws-production/k8s`, prunes removed resources, and
self-heals drift. Argo CD itself is never exposed publicly; reach its UI through
an SSM port-forward on the K3s server.

The complete 13-step sequence with section references is in the
[runbook](docs/aws/production-lab-guide.md#02-end-to-end-deployment-order).

### ALB mapping

| ALB listener rule | Target group | Instance port | Health check |
|---|---|---|---|
| `/api/*` | `smallsteps-prod-backend-tg` | `30081` | `/api/health` |
| default `/*` | `smallsteps-prod-frontend-tg` | `30080` | `/nginx-health` |

Both K3s nodes are registered in both target groups. Because K3s has no AWS
cloud provider in this lab, label the nodes with their AZs manually so the
services can spread across zones.

## Validation

The application was exercised against a real, ephemeral MongoDB instance
(MongoDB 7.0 with Node.js driver 6.22):

- `/api/health` reported the seeded four doctors and one admin user.
- Registration, login, and the shared JWT path worked.
- Creating a booking succeeded; a duplicate active slot returned `409`.
- Cancelling released the slot, and the same slot could be booked again.
- Doctor and booking ID counters continued after seeding instead of colliding.
- Unauthenticated and unauthorized requests returned `401` and `403`.

The runbook installs MongoDB 8.0; the same driver is compatible. This test
validates the application code, not the AWS topology.

## Cost

A rough 24/7 estimate for `us-east-1` on-demand is **USD 150–180/month**: two
`t3.medium` K3s nodes, one `t3.small` MongoDB instance, one NAT Gateway, one ALB,
three gp3 volumes, public IPv4 addresses, and light traffic. A short recording
session costs far less. Verify with the AWS Pricing Calculator before creating
anything. Delete the ALB and NAT Gateway first; they bill even when idle.

## Limitations

- **Single K3s control plane.** One server node. Production needs three servers
  with embedded etcd, or a managed control plane.
- **Single NAT Gateway.** A single-AZ dependency; production uses one per AZ.
- **Single MongoDB instance.** No replica set, automatic failover, TLS, or tested
  restore. Production uses a 3-member replica set or a managed service.
- **No autoscaling.** Two fixed replicas keep resource use predictable. An HPA is
  a valid next step, but it needs an Argo CD `ignoreDifferences` rule for
  `/spec/replicas`.
- **No WAF, Shield Advanced, or DDoS runbook.**
- **No centralized observability.** Metrics-server and `kubectl top` only.
- **No multi-region or disaster recovery.**
- **HTTP only** unless the optional ACM HTTPS step in the runbook is completed.

## Cleanup

Delete the ALB, target groups, NAT Gateway + Elastic IP, the three EC2
instances, security groups, route tables, Internet Gateway, subnets, and the VPC
— in that order. Docker Hub repositories are outside AWS and can stay. Deleting
the Kubernetes namespace or the Argo CD Application does **not** delete any AWS
resource. The ordered procedure is in the runbook, Section 17.
