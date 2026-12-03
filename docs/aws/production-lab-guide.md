# Production-Style AWS Lab — ALB, Private K3s, and MongoDB

**Project:** Lab 11 — SmallSteps Mental Health Booking App  
**Purpose:** Build a production-*style* topology on AWS while staying in a lab budget  
**Region:** `us-east-1`  
**Entry point:** one internet-facing Application Load Balancer  
**Compute:** two K3s nodes in private app subnets + one MongoDB EC2 instance in a private data subnet  
**Status:** manifests and application changes are in the repository; **no AWS resource has been created by this repository or by an AI agent**

> **Read this first — what "production-style" means here.**
>
> This lab teaches the production *shape*: public/private subnets, NAT, an ALB,
> private compute, a private database, security-group chaining, SSM instead of
> SSH, health checks, rolling updates, and persistence.
>
> It is **not** a production SLA. It uses one NAT Gateway (single point of
> failure), one MongoDB instance (no replica set), and a two-node K3s cluster
> whose control plane is not highly available. Those gaps are listed honestly in
> Section 19.

> **Cost warning.** The ALB, NAT Gateway, two K3s instances, MongoDB instance,
> and EBS volumes bill while they exist. A rough 24/7 estimate is **USD
> 150–180/month**; see Section 16. Stop or delete the lab when you finish. The
> Phase 0 account gate still applies: verify credits, expiry, instance
> eligibility, AZ availability, and the demo completion date before creating
> anything.

> **Console-first rule.** Every AWS resource in this guide is created through
> the AWS Management Console. Operating-system and Kubernetes commands are run
> inside an **SSM Session Manager** shell on the private instances. Local
> command-line tools are limited to: Docker (or CodeBuild) to build and push
> images to Docker Hub, AWS CLI v2 for the optional SSM port-forwards in
> Section 9, and optionally `kubectl` if you prefer to apply manifests from your
> laptop. The optional port-forwards also need the **Session
> Manager plugin** for the AWS CLI. Everything else happens in the Console or in
> an SSM shell.

---

## 0. What you will build

```text
                              Internet
                                 |
                    +------------+------------+
                    |   Application Load Balancer |
                    |   public-1a / public-1b     |
                    +------+-------------+------+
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
        |                                                       |
        |   +---------------------+   +---------------------+   |
        |   | K3s server          |   | K3s agent           |   |
        |   | us-east-1a          |   | us-east-1b          |   |
        |   | Argo CD + pods      |   | pods                |   |
        |   +----------+----------+   +----------+----------+   |
        |              |                         |              |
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

**Billable resources created:** two K3s EC2 instances, one MongoDB EC2 instance,
three EBS volumes, one NAT Gateway + Elastic IP, one ALB + two target groups,
and public IPv4 addresses. Application images are hosted on Docker Hub.

**Not created:** EKS, RDS/DocumentDB, a bastion host, an Elastic IP for the app,
Route 53 (optional), WAF, CloudFront, Prometheus/Grafana, or a second NAT.

### 0.1 Application changes that make this topology valid

The original application kept doctors, users, and bookings in process memory.
That is incompatible with multiple replicas and a private database tier. The
repository now includes:

- `package.json` — the official `mongodb` Node.js driver.
- `src/db.js` — connection retry, indexes, seed data, atomic ID counters.
- `src/server.js` — all routes read/write MongoDB; `/api/health` returns `503`
  when MongoDB is unreachable; graceful shutdown on `SIGTERM`.
- A shared `JWT_SECRET` from the Kubernetes Secret, so any backend replica can
  validate a token issued by another.
- A partial unique index that prevents double-booking an active slot while
  still allowing a cancelled slot to be rebooked.

This is why the backend can now run two replicas behind the ALB. The
`ADMIN_PASSWORD` value in the Kubernetes Secret lets the MongoDB-backed app seed
the admin user on first start.

### 0.2 End-to-end deployment order

Follow this order once. Do not create the ALB before the target groups, and do
not sync Argo CD before the `smallsteps-secrets` Secret exists, or the backend
pods will fail with `CreateContainerConfigError`.

| # | Step | Where | Section |
|---|---|---|---|
| 1 | Build and push both images to Docker Hub | Laptop with Docker | 5 |
| 2 | Push the repository to GitHub (`main`) | Laptop | 11.1 |
| 3 | Create VPC, six subnets, IGW, NAT, route tables | AWS Console | 2 |
| 4 | Create the three security groups | AWS Console | 3 |
| 5 | Create the SSM IAM role and instance profile | AWS Console | 4 |
| 6 | Launch K3s server, then agent; label AZs | Console + SSM | 6–7 |
| 7 | Launch MongoDB EC2, install MongoDB, create users | Console + SSM | 8 |
| 8 | Create namespace and `smallsteps-secrets` | K3s server (SSM) | 10 |
| 9 | Install Argo CD and apply the Application | K3s server (SSM) | 11.3 |
| 10 | Wait for 2 backend + 2 frontend pods Ready | K3s server (SSM) | 11.4 |
| 11 | Create target groups, register nodes, create ALB | AWS Console | 12 |
| 12 | Test `/api/health` and the frontend through the ALB | Laptop | 12.6 |
| 13 | Run the verification checks, then clean up | Both | 13, 17 |

**Before step 1**, the two Docker Hub repositories must exist:

```text
mohanad898/smallsteps-backend
mohanad898/smallsteps-frontend
```

**Before step 9**, confirm the Git repository, branch, and image names:

```text
repo:   https://github.com/MohanadHesham98/SmallSteps-Mental-Health-Booking-App-Production-AWS-Lab.git
branch: main
images: docker.io/mohanad898/smallsteps-backend:1.0
        docker.io/mohanad898/smallsteps-frontend:1.0
```

The minimal deploy sequence on the K3s server, after steps 1–8 are complete and
Argo CD is installed (Section 11.3):

```bash
# Namespace and Secret (Section 10)
kubectl create namespace smallsteps

kubectl -n smallsteps create secret generic smallsteps-secrets \
  --from-literal=MONGODB_URI='mongodb://smallstepsApp:<APP_DB_PASSWORD>@<MONGO_PRIVATE_IP>:27017/smallsteps?authSource=smallsteps' \
  --from-literal=JWT_SECRET="$(openssl rand -hex 32)" \
  --from-literal=ADMIN_PASSWORD='<STRONG_ADMIN_PASSWORD>'

# GitOps path (Section 11.3). Use a clone of the repository on the server.
# If the repository is private, configure Argo CD repository credentials first.
git clone https://github.com/MohanadHesham98/SmallSteps-Mental-Health-Booking-App-Production-AWS-Lab.git
cd SmallSteps-Mental-Health-Booking-App-Production-AWS-Lab

kubectl apply -f deploy/aws-production/argocd/application.yaml

# Wait for the sync and the pods
kubectl -n argocd get applications
kubectl -n smallsteps get pods -o wide -w
```

If you prefer direct manifests instead of Argo CD, replace the last two commands
with:

```bash
kubectl apply -f deploy/aws-production/k8s/
```

Then continue with Section 12 to create the ALB. The ALB is the only public entry
point; the NodePorts are not reachable from the internet.

---

## 1. CIDR and naming plan

Use these exact values unless they conflict with an existing VPC. If they
conflict, change the whole plan consistently (`10.21.0.0/16`, etc.).

| Resource | Name | CIDR / value | AZ |
|---|---|---|---|
| VPC | `smallsteps-prod-vpc` | `10.20.0.0/16` | — |
| Public subnet | `smallsteps-prod-public-1a` | `10.20.0.0/24` | `us-east-1a` |
| Public subnet | `smallsteps-prod-public-1b` | `10.20.1.0/24` | `us-east-1b` |
| Private app subnet | `smallsteps-prod-app-1a` | `10.20.10.0/24` | `us-east-1a` |
| Private app subnet | `smallsteps-prod-app-1b` | `10.20.11.0/24` | `us-east-1b` |
| Private data subnet | `smallsteps-prod-data-1a` | `10.20.20.0/24` | `us-east-1a` |
| Private data subnet | `smallsteps-prod-data-1b` | `10.20.21.0/24` | `us-east-1b` |
| Internet Gateway | `smallsteps-prod-igw` | attached to the VPC | — |
| NAT Gateway | `smallsteps-prod-nat-1a` | in `public-1a` + EIP | `us-east-1a` |
| Public route table | `smallsteps-prod-public-rt` | `0.0.0.0/0 → igw` | both public |
| Private route table | `smallsteps-prod-private-rt` | `0.0.0.0/0 → nat` | all four private |
| ALB security group | `smallsteps-prod-alb-sg` | 80/443 from internet | — |
| K3s security group | `smallsteps-prod-k3s-sg` | ALB → NodePorts; node-to-node | — |
| MongoDB security group | `smallsteps-prod-mongo-sg` | 27017 from K3s SG only | — |
| IAM role | `smallsteps-prod-ec2-role` | SSM core + CloudWatch agent | — |

Tag every resource:

```text
Project=smallsteps-prod
Environment=lab
Temporary=true
Owner=<your-name>
```

**Why two AZs?** The ALB needs at least two public subnets in different AZs, and
the application should survive one node/AZ failure. The data tier is intentionally
single-AZ in this lab; Section 19 explains the upgrade.

---

## 2. Console: VPC, subnets, NAT, and route tables

### 2.1 Create the VPC

`VPC console → Your VPCs → Create VPC`

| Field | Value |
|---|---|
| Resources to create | **VPC only** |
| Name tag | `smallsteps-prod-vpc` |
| IPv4 CIDR block | `10.20.0.0/16` |
| IPv6 CIDR block | No IPv6 CIDR block |
| Tenancy | Default |
| DNS hostnames | **Enable** |
| DNS resolution | **Enable** |

Choose **Create VPC**. Do not use "VPC and more"; it creates NAT gateways and
subnets with generated names that make the rest of this guide harder to follow.

Record the **VPC ID** (`vpc-...`).

### 2.2 Create the six subnets

`VPC console → Subnets → Create subnet` — repeat six times, choosing the VPC
each time.

| Subnet name | AZ | IPv4 CIDR |
|---|---|---|
| `smallsteps-prod-public-1a` | `us-east-1a` | `10.20.0.0/24` |
| `smallsteps-prod-public-1b` | `us-east-1b` | `10.20.1.0/24` |
| `smallsteps-prod-app-1a` | `us-east-1a` | `10.20.10.0/24` |
| `smallsteps-prod-app-1b` | `us-east-1b` | `10.20.11.0/24` |
| `smallsteps-prod-data-1a` | `us-east-1a` | `10.20.20.0/24` |
| `smallsteps-prod-data-1b` | `us-east-1b` | `10.20.21.0/24` |

Do **not** enable "Auto-assign public IPv4" on any subnet. No EC2 instance in
this design needs a public IP; the ALB and NAT get their own addresses.

### 2.3 Create and attach the Internet Gateway

`VPC console → Internet gateways → Create internet gateway`

- Name: `smallsteps-prod-igw`
- Create, then **Actions → Attach to VPC** → `smallsteps-prod-vpc`.

### 2.4 Create the NAT Gateway

`VPC console → NAT gateways → Create NAT gateway`

| Field | Value |
|---|---|
| Name | `smallsteps-prod-nat-1a` |
| Subnet | `smallsteps-prod-public-1a` |
| Connectivity type | Public |
| Elastic IP | **Allocate Elastic IP** |

Create it and wait until **Status = Available**. This is the single NAT for the
lab. In production you would create one NAT per AZ and one private route table
per AZ.

### 2.5 Create the route tables

**Public route table**

`VPC console → Route tables → Create route table`

- Name: `smallsteps-prod-public-rt`
- VPC: `smallsteps-prod-vpc`
- Create, then **Routes → Edit routes → Add route**:
  - Destination `0.0.0.0/0`, Target **Internet Gateway** → `smallsteps-prod-igw`
- **Subnet associations → Edit subnet associations**: select
  `smallsteps-prod-public-1a` and `smallsteps-prod-public-1b`.

**Private route table**

- Name: `smallsteps-prod-private-rt`
- Same VPC.
- Add route `0.0.0.0/0` → **NAT Gateway** → `smallsteps-prod-nat-1a`.
- Associate all four private subnets:
  `smallsteps-prod-app-1a`, `app-1b`, `data-1a`, `data-1b`.

The main route table stays unassociated. Do not delete it.

### 2.6 Verify

`VPC console → Subnets` should show:

| Subnet | Auto-assign public IPv4 | Route table |
|---|---|---|
| public-1a / public-1b | No | `smallsteps-prod-public-rt` |
| app-1a / app-1b / data-1a / data-1b | No | `smallsteps-prod-private-rt` |

`VPC console → NAT gateways` → `smallsteps-prod-nat-1a` is **Available**.

---

## 3. Security groups

Create three security groups in `smallsteps-prod-vpc`. Use **security-group
references** rather than CIDR blocks wherever the source is another tier.

### 3.1 ALB security group — `smallsteps-prod-alb-sg`

Inbound:

| Type | Protocol | Port | Source |
|---|---|---|---|
| HTTP | TCP | 80 | `0.0.0.0/0` |
| HTTPS | TCP | 443 | `0.0.0.0/0` |

Outbound:

| Type | Protocol | Port | Destination |
|---|---|---|---|
| Custom TCP | TCP | 30080 | `smallsteps-prod-k3s-sg` |
| Custom TCP | TCP | 30081 | `smallsteps-prod-k3s-sg` |

If you prefer, leave the default all-traffic outbound rule. The explicit rules
show the intended flow and are the better habit.

### 3.2 K3s security group — `smallsteps-prod-k3s-sg`

Inbound:

| Purpose | Protocol | Port | Source |
|---|---|---|---|
| Frontend NodePort | TCP | 30080 | `smallsteps-prod-alb-sg` |
| Backend NodePort | TCP | 30081 | `smallsteps-prod-alb-sg` |
| Kubernetes API / agent join | TCP | 6443 | `smallsteps-prod-k3s-sg` (self) |
| Kubelet / metrics | TCP | 10250 | `smallsteps-prod-k3s-sg` (self) |
| Flannel VXLAN | UDP | 8472 | `smallsteps-prod-k3s-sg` (self) |
| etcd (future multi-server) | TCP | 2379–2380 | `smallsteps-prod-k3s-sg` (self) |

Do **not** add inbound SSH (22). Administration is through SSM.

Outbound: allow all traffic. Private nodes need DNS, Docker Hub, operating-system
updates, and MongoDB on 27017. In a stricter production design you would narrow
this to 443 and the MongoDB security group.

### 3.3 MongoDB security group — `smallsteps-prod-mongo-sg`

Inbound:

| Type | Protocol | Port | Source |
|---|---|---|---|
| Custom TCP | TCP | 27017 | `smallsteps-prod-k3s-sg` |

Outbound: allow all traffic (operating-system updates and time sync). No inbound
SSH.

### 3.4 What is deliberately missing

- No `0.0.0.0/0` on 22, 6443, 27017, 30080, or 30081.
- No public IP on any EC2 instance.
- No database port open to the VPC CIDR; only the K3s security group can reach it.

---

## 4. IAM role for SSM (no bastion, no SSH keys)

`IAM console → Roles → Create role`

- Trusted entity: **AWS service → EC2**.
- Permissions: `AmazonSSMManagedInstanceCore`.
- Optional but useful: `CloudWatchAgentServerPolicy`.
- Role name: `smallsteps-prod-ec2-role`.

The instance profile is created with the role. Attach it to all three EC2
instances. SSM Agent connects outbound to the SSM service through the NAT
Gateway, so no inbound port is required.

**Why not SSH?** A bastion in a public subnet is another public attack surface
and another instance to patch. Session Manager gives audited shell access with
IAM, without opening 22.

---

## 5. Docker Hub repositories and application images

The lab uses **Docker Hub** account `mohanad898` so the private K3s nodes can
pull images over the NAT Gateway without storing a registry credential. The
images are public, which is acceptable for this portfolio app. The manifests
already reference:

```text
docker.io/mohanad898/smallsteps-backend:1.0
docker.io/mohanad898/smallsteps-frontend:1.0
```

### 5.1 Create the repositories

Sign in at `https://hub.docker.com` and create two **public** repositories:

- `mohanad898/smallsteps-backend`
- `mohanad898/smallsteps-frontend`

The repository names must match the image names in the manifests exactly.

### 5.2 Build and push from your laptop (Docker required)

Run from the repository root. The Dockerfile has `backend` and `frontend`
targets.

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

`npm ci` inside the build uses `package-lock.json`; the lockfile already includes
the MongoDB driver, so do not delete it.

If you change `IMAGE_TAG`, update the image tag in both Kubernetes manifests and
push the new tag. Do not keep moving the same tag silently.

### 5.3 Optional: build with CodeBuild (no local Docker)

If you do not have Docker locally, create a CodeBuild project in the Console:

- Source: your GitHub repository (connect via GitHub).
- Environment: managed image, Ubuntu, standard runtime, privileged mode **on**
  (Docker builds need it).
- Credentials: store the Docker Hub username and an **access token** (not your
  password) in Secrets Manager, and read them in the buildspec.
- Buildspec: add a `buildspec.yml` with the same login/build/push commands,
  parameterized by `DOCKERHUB_USER` and `IMAGE_TAG`.

CodeBuild is optional. The rest of the guide only needs the two pushed images.

### 5.4 Pull limits and production upgrade

Docker Hub allows **100 anonymous pulls per 6 hours per IPv4 address**. Both K3s
nodes share the NAT Gateway's single public IP, so they share that quota. A lab
deployment pulls only four images, which is well inside the limit, but frequent
pod restarts with `imagePullPolicy: Always` consume quota.

If you hit the limit, create a Docker Hub access token, create an image-pull
Secret, and add `imagePullSecrets` to both Deployments:

```bash
kubectl -n smallsteps create secret docker-registry dockerhub-registry \
  --docker-server=https://index.docker.io/v1/ \
  --docker-username=mohanad898 \
  --docker-password='<DOCKERHUB_ACCESS_TOKEN>'
```

For real production, use a private registry with immutable tags, a pull secret
or node credential provider, and a retention policy. Private Amazon ECR is one
valid option.

---

## 6. K3s server — private app subnet `1a`

### 6.1 Launch the instance

`EC2 console → Instances → Launch instance`

| Field | Value |
|---|---|
| Name | `smallsteps-prod-k3s-server` |
| AMI | Ubuntu Server 24.04 LTS (x86_64) |
| Instance type | `t3.medium` (2 vCPU / 4 GiB) |
| Key pair | **Proceed without a key pair** |
| VPC | `smallsteps-prod-vpc` |
| Subnet | `smallsteps-prod-app-1a` |
| Auto-assign public IP | **Disable** |
| Security group | `smallsteps-prod-k3s-sg` |
| IAM instance profile | `smallsteps-prod-ec2-role` |
| Storage | 30 GiB gp3, encrypted, delete on termination |
| Metadata version | **V2 only (IMDSv2)** |
| Termination protection | Optional, recommended after verification |

Tags: `Name=smallsteps-prod-k3s-server`, `Project=smallsteps-prod`,
`Environment=lab`, `Temporary=true`.

Launch and wait for **Running**. Record its **private IPv4 address**.

### 6.2 Connect through Session Manager

`EC2 console → select the instance → Connect → Session Manager → Connect`

If Session Manager is not available:

- Confirm the IAM role is attached.
- Confirm the instance is in a private subnet with the NAT route.
- Wait 1–2 minutes for the SSM Agent to register.
- Check `EC2 → Systems Manager` or the SSM Fleet Manager node list.

### 6.3 Prepare the host

```bash
sudo apt-get update
sudo apt-get upgrade -y
sudo apt-get install -y curl ca-certificates git
free -h
nproc
```

Expect roughly 4 GiB RAM and 2 vCPU. Do not add swap; Kubernetes best practice is
to keep it off, and the workload fits.

### 6.4 Install K3s server

Traefik and ServiceLB are disabled because the ALB owns ingress and the Services
are NodePorts:

```bash
curl -sfL https://get.k3s.io | \
  INSTALL_K3S_EXEC="server --disable traefik --disable servicelb" sh -
```

Set up kubectl for the `ubuntu` user:

```bash
mkdir -p ~/.kube
sudo cp /etc/rancher/k3s/k3s.yaml ~/.kube/config
sudo chown "$USER":"$USER" ~/.kube/config
chmod 600 ~/.kube/config

kubectl get nodes -o wide
kubectl get pods -n kube-system
```

Wait until the node is `Ready`.

### 6.5 Record the join token and server IP

```bash
hostname -I | awk '{print $1}'
sudo cat /var/lib/rancher/k3s/server/node-token
```

Keep both values for the next section. The token is a credential; do not commit
it or show it on camera.

---

## 7. K3s agent — private app subnet `1b`, then label zones

### 7.1 Launch the agent

Repeat the launch with these changes:

| Field | Value |
|---|---|
| Name | `smallsteps-prod-k3s-agent` |
| Subnet | `smallsteps-prod-app-1b` |
| Everything else | Same as the server (no public IP, same SG, same IAM role, 30 GiB gp3) |

Connect through Session Manager and prepare the host:

```bash
sudo apt-get update
sudo apt-get upgrade -y
sudo apt-get install -y curl ca-certificates
```

### 7.2 Join the cluster

```bash
export K3S_URL=https://<SERVER_PRIVATE_IP>:6443
export K3S_TOKEN=<TOKEN_FROM_SECTION_6.5>

curl -sfL https://get.k3s.io | \
  K3S_URL="$K3S_URL" K3S_TOKEN="$K3S_TOKEN" INSTALL_K3S_EXEC="agent" sh -
```

On the **server**, verify:

```bash
kubectl get nodes -o wide
```

Both nodes must be `Ready`. The agent may take a minute to register.

### 7.3 Label the AZs

K3s without the AWS cloud provider does not add zone labels automatically.
The manifests use `topology.kubernetes.io/zone` for spreading, so label the nodes
manually.

```bash
kubectl get nodes
```

Then, using the exact node names:

```bash
kubectl label node <server-node-name> topology.kubernetes.io/zone=us-east-1a --overwrite
kubectl label node <agent-node-name>  topology.kubernetes.io/zone=us-east-1b --overwrite

kubectl get nodes --show-labels
```

Expected: one node per zone. The application pods will prefer one replica per
zone.

### 7.4 Verify the cluster

```bash
kubectl get nodes -o wide
kubectl get pods -A
kubectl top nodes
```

`kubectl top` may need a minute while metrics-server starts.

---

## 8. MongoDB — private data subnet `1a`

MongoDB runs on a dedicated EC2 instance, not in Kubernetes. That keeps database
memory and disk outside the application nodes and matches the private data-tier
requirement. The trade-off (single instance, self-managed) is stated in
Section 19.

### 8.1 Launch the MongoDB instance

`EC2 console → Launch instance`

| Field | Value |
|---|---|
| Name | `smallsteps-prod-mongodb` |
| AMI | Ubuntu Server 24.04 LTS (x86_64) |
| Instance type | `t3.small` (2 vCPU / 2 GiB) |
| Key pair | **Proceed without a key pair** |
| VPC | `smallsteps-prod-vpc` |
| Subnet | `smallsteps-prod-data-1a` |
| Auto-assign public IP | **Disable** |
| Security group | `smallsteps-prod-mongo-sg` |
| IAM instance profile | `smallsteps-prod-ec2-role` |
| Root volume | 20 GiB gp3, encrypted, delete on termination |
| Data volume | 20 GiB gp3, encrypted, **delete on termination** for the lab |
| Metadata version | V2 only (IMDSv2) |

> For a real production database, set the data volume to **not** delete on
> termination and add EBS snapshots. This lab uses delete-on-termination so a
> forgotten instance does not leave a paid orphan volume.

Record the **private IPv4 address** (`MONGO_PRIVATE_IP`). It is stable across a
stop/start of the same instance.

### 8.2 Connect and prepare the data volume

Connect through **Session Manager**.

```bash
lsblk -o NAME,SIZE,TYPE,MOUNTPOINT
```

Identify the **20 GiB** disk with no mountpoint. On Nitro instances it is usually
`nvme1n1`; the root volume is `nvme0n1`. Confirm the size before formatting, and
never format the root device.

```bash
sudo mkfs.ext4 /dev/nvme1n1
sudo mkdir -p /var/lib/mongodb
sudo mount /dev/nvme1n1 /var/lib/mongodb
sudo blkid /dev/nvme1n1
```

Copy the UUID from `blkid` and add a persistent mount:

```bash
echo 'UUID=<UUID> /var/lib/mongodb ext4 defaults,nofail 0 2' | sudo tee -a /etc/fstab
sudo mount -a
df -h /var/lib/mongodb
```

> **Why `/var/lib/mongodb` and not `/data/mongodb`?** The Ubuntu package ships an
> AppArmor profile that only allows `mongod` to use `/var/lib/mongodb` and
> `/var/log/mongodb`. Mounting the EBS data volume at the default path keeps the
> confinement intact; a custom path requires editing the AppArmor profile and is
> an unnecessary failure mode in a lab.

### 8.3 Install MongoDB 8.0 Community

MongoDB 8.0 supports Ubuntu 24.04 (Noble).

```bash
sudo apt-get install -y gnupg curl

curl -fsSL https://pgp.mongodb.com/server-8.0.asc | \
  sudo gpg -o /usr/share/keyrings/mongodb-server-8.0.gpg --dearmor

echo "deb [ arch=amd64,arm64 signed-by=/usr/share/keyrings/mongodb-server-8.0.gpg ] https://repo.mongodb.org/apt/ubuntu noble/mongodb-org/8.0 multiverse" | \
  sudo tee /etc/apt/sources.list.d/mongodb-org-8.0.list

sudo apt-get update
sudo apt-get install -y mongodb-org
```

If `mongosh` is not present after the install, add it explicitly:

```bash
sudo apt-get install -y mongodb-mongosh
```

### 8.4 Configure MongoDB

Edit `/etc/mongod.conf` with `sudo nano /etc/mongod.conf`. The relevant parts
must look like this:

```yaml
storage:
  dbPath: /var/lib/mongodb

systemLog:
  destination: file
  path: /var/log/mongodb/mongod.log
  logAppend: true

net:
  port: 27017
  # The security group is the network boundary. For stricter binding, use the
  # instance's private IP instead of 0.0.0.0.
  bindIp: 0.0.0.0

processManagement:
  timeZoneInfo: /usr/share/zoneinfo

security:
  authorization: enabled
```

Set ownership and start the service:

```bash
sudo chown -R mongodb:mongodb /var/lib/mongodb /var/log/mongodb
sudo systemctl daemon-reload
sudo systemctl enable --now mongod
sudo systemctl status mongod
```

If it fails, read `sudo tail -n 100 /var/log/mongodb/mongod.log`. Common causes
are a wrong `dbPath`, wrong ownership, a leftover `mongod.lock`, or an AppArmor
denial (`dmesg | grep -i apparmor`). The mount in Section 8.2 deliberately uses
the AppArmor-approved default path.

### 8.5 Create the database users

Generate URL-safe passwords (hex avoids percent-encoding problems in the URI):

```bash
openssl rand -hex 24   # ADMIN_DB_PASSWORD
openssl rand -hex 24   # APP_DB_PASSWORD
```

Connect locally with `mongosh`:

```bash
mongosh
```

Create the administrative user first (the localhost exception allows the first
user creation):

```js
use admin
db.createUser({
  user: "siteAdmin",
  pwd: "<ADMIN_DB_PASSWORD>",
  roles: [
    { role: "userAdminAnyDatabase", db: "admin" },
    { role: "readWriteAnyDatabase", db: "admin" }
  ]
})
```

Authenticate, then create the least-privilege application user:

```js
use admin
db.auth("siteAdmin", "<ADMIN_DB_PASSWORD>")

use smallsteps
db.createUser({
  user: "smallstepsApp",
  pwd: "<APP_DB_PASSWORD>",
  roles: [ { role: "readWrite", db: "smallsteps" } ]
})
```

Exit with `quit`.

Test the application URI locally:

```bash
mongosh "mongodb://smallstepsApp:<APP_DB_PASSWORD>@127.0.0.1:27017/smallsteps?authSource=smallsteps" \
  --eval 'db.runCommand({ ping: 1 })'
```

Expected: `{ ok: 1 }`.

### 8.6 Build the connection string

```text
mongodb://smallstepsApp:<APP_DB_PASSWORD>@<MONGO_PRIVATE_IP>:27017/smallsteps?authSource=smallsteps
```

- `authSource=smallsteps` is required because the application user is defined in
  the `smallsteps` database, not `admin`.
- If the password contains characters such as `@`, `:`, `/`, or `#`, percent-
  encode it. Hex passwords avoid this entirely.
- Do not put this URI in Git.

### 8.7 Optional: automated EBS snapshots

`EC2 console → Elastic Block Store → Lifecycle Manager → Create lifecycle policy`

- Target: the MongoDB data volume (tag it `Backup=daily` at launch).
- Schedule: daily.
- Retention: 7 days.

An EBS snapshot of a running MongoDB is crash-consistent. For a production
database, use `mongodump` or a replica set with a tested restore procedure.

---

## 9. Accessing kubectl and Argo CD through SSM

### 9.1 Simplest option: run kubectl on the server

Open an SSM session on the K3s server and run every `kubectl` command there.
This is the least error-prone path for the lab.

### 9.2 Optional: local kubectl over an SSM port-forward

On your laptop, start a port-forward to the server's Kubernetes API:

```bash
aws ssm start-session \
  --target <K3S_SERVER_INSTANCE_ID> \
  --document-name AWS-StartPortForwardingSession \
  --parameters '{"portNumber":["6443"],"localPortNumber":["6443"]}'
```

Copy `/etc/rancher/k3s/k3s.yaml` from the server (via an SSM session) to your
laptop, set:

```yaml
server: https://127.0.0.1:6443
```

and keep the embedded certificate authority and client certificate. K3s includes
`127.0.0.1` in the API certificate, so this works.

### 9.3 Argo CD UI (never expose it publicly)

In an SSM session on the server:

```bash
kubectl -n argocd port-forward svc/argocd-server 8080:443 --address 127.0.0.1
```

On your laptop, forward the same port through SSM:

```bash
aws ssm start-session \
  --target <K3S_SERVER_INSTANCE_ID> \
  --document-name AWS-StartPortForwardingSession \
  --parameters '{"portNumber":["8080"],"localPortNumber":["8080"]}'
```

Open `https://localhost:8080` and accept the self-signed certificate warning.

Initial admin password:

```bash
kubectl -n argocd get secret argocd-initial-admin-secret \
  -o jsonpath='{.data.password}' | base64 -d; echo
```

Change it after the first login.

---

## 10. Create the Kubernetes Secret

The Secret is intentionally **not** in Git. Create the namespace and the Secret
before Argo CD syncs, or the backend pods will fail with
`CreateContainerConfigError`.

Run on the K3s server (or from a laptop with working kubectl):

```bash
kubectl create namespace smallsteps

kubectl -n smallsteps create secret generic smallsteps-secrets \
  --from-literal=MONGODB_URI='mongodb://smallstepsApp:<APP_DB_PASSWORD>@<MONGO_PRIVATE_IP>:27017/smallsteps?authSource=smallsteps' \
  --from-literal=JWT_SECRET="$(openssl rand -hex 32)" \
  --from-literal=ADMIN_PASSWORD='<STRONG_ADMIN_PASSWORD>'
```

Verify the keys without printing the values:

```bash
kubectl -n smallsteps describe secret smallsteps-secrets
```

The output lists the key names and byte counts, not the values themselves.

The Secret must contain `MONGODB_URI`, `JWT_SECRET`, and `ADMIN_PASSWORD`.
`ADMIN_PASSWORD` seeds the first admin user (`admin@smallsteps.com` by default).
Change the admin password after the first login; the seed only runs when the
admin user does not already exist.

Do **not** commit this Secret. Argo CD does not manage it, so self-healing will
not delete it.

---

## 11. Deploy the application

### 11.1 Confirm images and repository

The image names and repository URL are already set for this lab. Confirm them
before pushing:

| Value | Files | Current setting |
|---|---|---|
| Docker Hub images | `deploy/aws-production/k8s/02-backend.yaml`, `deploy/aws-production/k8s/03-frontend.yaml` | `docker.io/mohanad898/smallsteps-backend:1.0` and `docker.io/mohanad898/smallsteps-frontend:1.0` |
| Git repository | `deploy/aws-production/argocd/application.yaml` | `https://github.com/MohanadHesham98/SmallSteps-Mental-Health-Booking-App-Production-AWS-Lab.git` |
| Git branch | `deploy/aws-production/argocd/application.yaml` | `main` |

Commit and push so Argo CD can read the manifests:

```bash
git add deploy/aws-production src public package.json package-lock.json docker docs README.md
git commit -m "Add production-style AWS lab manifests and MongoDB persistence"
git push origin main
```

The repository must be reachable by Argo CD. A public repository is simplest for
a portfolio lab; for a private repository, configure Argo CD repository
credentials.

### 11.2 Option A — direct kubectl

Run this in an SSM session on the K3s server, or on a laptop that has the
kubeconfig from Section 9.2:

```bash
git clone https://github.com/MohanadHesham98/SmallSteps-Mental-Health-Booking-App-Production-AWS-Lab.git
cd SmallSteps-Mental-Health-Booking-App-Production-AWS-Lab

kubectl apply -f deploy/aws-production/k8s/
kubectl -n smallsteps get pods -o wide -w
```

Expected: two backend pods and two frontend pods, preferably one per node. The
smoke-test Job runs once (the Argo CD hook annotation is ignored by plain
kubectl) and stays for logs.

If the smoke-test Job fails while images are still pulling, delete and re-apply
it after the pods are Ready:

```bash
kubectl -n smallsteps delete job/smallsteps-smoke-test --ignore-not-found
kubectl apply -f deploy/aws-production/k8s/05-smoke-test-job.yaml
```

### 11.3 Option B — Argo CD (recommended for GitOps)

Install Argo CD:

```bash
kubectl create namespace argocd
kubectl apply -n argocd -f https://raw.githubusercontent.com/argoproj/argo-cd/stable/manifests/install.yaml
kubectl -n argocd get pods -w
```

Trim optional components and set explicit resources for the 4 GiB nodes:

```bash
kubectl -n argocd scale deployment/argocd-dex-server --replicas=0
kubectl -n argocd scale deployment/argocd-notifications-controller --replicas=0
kubectl -n argocd scale deployment/argocd-applicationset-controller --replicas=0

kubectl -n argocd set resources deployment/argocd-server \
  --requests=cpu=50m,memory=128Mi --limits=cpu=300m,memory=256Mi

kubectl -n argocd set resources deployment/argocd-repo-server \
  --requests=cpu=50m,memory=128Mi --limits=cpu=300m,memory=384Mi

# The application controller is a StatefulSet in the standard install.
kubectl -n argocd set resources statefulset/argocd-application-controller \
  --requests=cpu=100m,memory=256Mi --limits=cpu=500m,memory=512Mi

kubectl -n argocd set resources deployment/argocd-redis \
  --requests=cpu=25m,memory=64Mi --limits=cpu=200m,memory=128Mi

kubectl -n argocd set env statefulset/argocd-application-controller GOMEMLIMIT=384MiB
kubectl -n argocd set env deployment/argocd-repo-server GOMEMLIMIT=320MiB
```

Apply the Application:

```bash
kubectl apply -f deploy/aws-production/argocd/application.yaml
kubectl -n argocd get applications
kubectl -n smallsteps get pods -o wide -w
```

The Application points only at `deploy/aws-production/k8s`. It does not deploy
MongoDB, the ALB, or the Secret; those are AWS infrastructure and an imperative
credential.

### 11.4 Verify the Services

```bash
kubectl -n smallsteps get svc
```

Expected:

- `backend-service` — NodePort `30081`
- `frontend-service` — NodePort `30080`

Both are reachable from the ALB, not from the internet directly.

---

## 12. Create the Application Load Balancer

### 12.1 Create the target groups

`EC2 console → Target groups → Create target group` — twice.

**Frontend target group**

| Field | Value |
|---|---|
| Target type | Instances |
| Name | `smallsteps-prod-frontend-tg` |
| Protocol / port | HTTP / `30080` |
| VPC | `smallsteps-prod-vpc` |
| Protocol version | HTTP1 |
| Health check path | `/nginx-health` |
| Healthy threshold | 2 |
| Unhealthy threshold | 3 |
| Interval | 15 seconds |
| Timeout | 5 seconds |
| Success codes | `200` |
| Deregistration delay | 30 seconds |
| Stickiness | Off |

**Backend target group**

| Field | Value |
|---|---|
| Name | `smallsteps-prod-backend-tg` |
| Port | `30081` |
| Health check path | `/api/health` |
| Success codes | `200` |

The backend health check returns `200` only when MongoDB is reachable, so an
unhealthy target means the database path is broken too.

### 12.2 Register the K3s nodes

In each target group:

1. **Targets → Register targets**.
2. Select **both** K3s instances (`smallsteps-prod-k3s-server` and
   `smallsteps-prod-k3s-agent`).
3. Leave the port as the target-group port (`30080` or `30081`).
4. **Include as pending below → Register pending targets**.

Wait until both targets are **Healthy**. If they stay unhealthy, check the
troubleshooting table in Section 18.

### 12.3 Create the ALB

`EC2 console → Load balancers → Create load balancer → Application Load Balancer`

| Field | Value |
|---|---|
| Name | `smallsteps-prod-alb` |
| Scheme | Internet-facing |
| IP address type | IPv4 |
| VPC | `smallsteps-prod-vpc` |
| Mappings | `smallsteps-prod-public-1a`, `smallsteps-prod-public-1b` |
| Security group | `smallsteps-prod-alb-sg` |
| Listener | HTTP:80 |
| Default action | Forward to `smallsteps-prod-frontend-tg` |

Create it, then wait for **Active**.

### 12.4 Add the `/api/*` rule

`EC2 console → Load balancers → smallsteps-prod-alb → Listeners and rules → HTTP:80 → Manage rules → Add rule`

- Condition: **Path** — values `/api` and `/api/*`.
- Action: **Forward to** `smallsteps-prod-backend-tg`.
- Priority: `10` (anything before the default).

Save. The default rule still forwards everything else to the frontend.

### 12.5 Optional HTTPS

Only do this if you have a domain whose DNS you control and that supports CNAME
records (Route 53 is easiest). DuckDNS does not reliably support ACM DNS
validation.

1. `Certificate Manager → Request a public certificate` for your hostname.
2. Choose **DNS validation** and create the CNAME it gives you at your DNS
   provider.
3. Wait for **Issued**.
4. On the ALB, add an **HTTPS:443** listener with the certificate; default
   action forwards to the frontend target group.
5. Add the same `/api` and `/api/*` rule to the 443 listener.
6. Edit the HTTP:80 listener to **Redirect to HTTPS** (301).
7. Create a DNS CNAME/alias from your hostname to the ALB DNS name.

Without a domain, use the ALB DNS name over HTTP for the lab. State that
limitation honestly in the recording.

### 12.6 Test the ALB

Copy the ALB **DNS name**:

```bash
ALB_DNS=smallsteps-prod-alb-xxxxxxxx.us-east-1.elb.amazonaws.com

curl -sS "http://$ALB_DNS/api/health"
curl -sS "http://$ALB_DNS/api/doctors"
curl -sS -o /dev/null -w '%{http_code}\n' "http://$ALB_DNS/"
```

Expected health response:

```json
{"status":"ok","db":"connected","doctors":4,"bookings":0,"users":1}
```

Expected frontend: `200`.

If `/api/health` returns `503`, the backend is running but MongoDB is not
reachable. Check the Secret URI, the MongoDB security group, and `mongod`.

---

## 13. Verification and best-practice tests

### 13.1 Resource placement

```bash
kubectl -n smallsteps get pods -o wide
kubectl -n smallsteps get pdb
kubectl get nodes --show-labels
```

Expect:

- two backend pods and two frontend pods;
- one replica per node where possible (zone labels + anti-affinity);
- PDBs with `minAvailable: 1`.

### 13.2 Persistence

1. Open the ALB URL and register a patient.
2. Create a booking.
3. Restart both backend pods:

```bash
kubectl -n smallsteps rollout restart deployment/backend
kubectl -n smallsteps get pods -w
```

4. Log in again and confirm the booking still exists.

This proves the data is in MongoDB, not process memory. The user account also
survives, because users are persisted and the JWT secret is shared.

### 13.3 Rolling update with no intentional downtime

```bash
kubectl -n smallsteps rollout status deployment/backend
kubectl -n smallsteps rollout restart deployment/backend
kubectl -n smallsteps get pods -l app=backend -w
```

With `maxUnavailable: 0`, a new pod becomes Ready before an old one is removed.
The ALB health checks remove an unhealthy target automatically.

### 13.4 Multi-replica correctness

```bash
kubectl -n smallsteps scale deployment/backend --replicas=3
kubectl -n smallsteps get pods -l app=backend -o wide
```

Create a booking through the ALB, then refresh the bookings page several times.
The request may hit any replica, and the result must be identical because the
state is in MongoDB.

Scale back to two:

```bash
kubectl -n smallsteps scale deployment/backend --replicas=2
```

### 13.5 Failure tests (safe for a lab)

Readiness uses `/api/health`, so a MongoDB outage removes the backend target from
the ALB. Liveness uses a TCP socket, so the pods stay up and reconnect; they are
not restarted in a loop because the database is down.

| Test | Expected |
|---|---|
| Stop `mongod` on the DB instance | Backend health returns `503`; ALB marks backend targets unhealthy; restoring `mongod` recovers without redeploying |
| Drain the agent node | PDB keeps one backend/frontend available; pods reschedule if capacity allows |
| Stop one K3s node | ALB routes to the remaining healthy node; one replica per tier remains |
| Delete a backend pod | Deployment recreates it; the ALB keeps serving from the other |

Always run these with the ALB DNS and a browser open so you can see the behavior
you will describe in the recording.

### 13.6 Memory and pressure

```bash
kubectl top nodes
kubectl top pods -A --sort-by=memory
kubectl describe node <node> | sed -n '/Allocated resources/,/Events/p'
kubectl get events -A --field-selector reason=OOMKilling
kubectl get events -A --field-selector reason=Evicted
```

The two `t3.medium` nodes run K3s, Argo CD, two backend pods, and two frontend
pods. If `kubectl top` shows sustained pressure, lower Argo CD limits or remove
optional components. Do not add a third large instance just to hide a limit
problem.

---

## 14. Operations

### 14.1 Logs

```bash
kubectl -n smallsteps logs deployment/backend --tail=100
kubectl -n smallsteps logs deployment/frontend --tail=100
kubectl -n argocd logs statefulset/argocd-application-controller --tail=100
```

For centralized logs, install the CloudWatch agent on the EC2 instances (the IAM
role includes `CloudWatchAgentServerPolicy` if you added it) and send
`/var/log/syslog` and `journalctl` output to CloudWatch Logs. This is optional
for the lab.

### 14.2 Updates

1. Build and push a new image tag (for example `1.1`).
2. Update the image tag in `deploy/aws-production/k8s/02-backend.yaml` or
   `03-frontend.yaml`.
3. Commit and push.
4. Argo CD syncs; the Deployment performs a rolling update.

Do not use the mutable `latest` tag in a demo; use a version tag so the recorded
state is reproducible.

### 14.3 Backups

- EBS Data Lifecycle Manager snapshot of the MongoDB data volume (Section 8.7).
- Before a risky change, take a manual snapshot.
- Test a restore at least once: create a volume from the snapshot, attach it to a
  temporary instance, and start MongoDB against it.

### 14.4 Patching

- Ubuntu: `sudo apt-get update && sudo apt-get upgrade -y` through SSM, then
  reboot if the kernel changed.
- K3s: re-run the install script with the desired version, or use the K3s
  upgrade channel. Upgrade the server first, then the agent.
- Kubernetes manifests: change Git, let Argo CD reconcile.

### 14.5 Cost control

- Stop the two K3s instances and the MongoDB instance when you are not recording.
- NAT Gateway and ALB bill while they exist; delete them when the lab is over.
- EBS volumes bill even while instances are stopped.
- Use AWS Budgets for alerts, but remember a budget alert does not stop spending.

---

## 15. Security hardening checklist

- [ ] No EC2 instance has a public IPv4 address.
- [ ] No inbound SSH; SSM Session Manager only.
- [ ] IMDSv2 required on all instances.
- [ ] EBS volumes encrypted.
- [ ] Security groups reference each other; 27017 is reachable only from the K3s SG.
- [ ] MongoDB authentication enabled; app user has `readWrite` only on `smallsteps`.
- [ ] `MONGODB_URI`, `JWT_SECRET`, and `ADMIN_PASSWORD` are in a Kubernetes Secret, not Git.
- [ ] Argo CD is not exposed through the ALB; access is via SSM port-forward.
- [ ] ALB uses HTTPS with an ACM certificate if a domain is available.
- [ ] Backend and frontend run as non-root where the image allows it; backend drops all capabilities and uses a read-only root filesystem.
- [ ] PodDisruptionBudgets protect one replica per tier.
- [ ] Container images are tagged by version, not `latest`.
- [ ] MongoDB data volume has a snapshot policy and a tested restore.
- [ ] CloudTrail is enabled at the account level (usually on by default).
- [ ] Consider VPC Flow Logs, WAF, and Secrets Manager/External Secrets for a real production deployment.

**Known lab gaps:** nginx runs as root inside its container (the upstream image
default), MongoDB has no TLS and no replica set, the NAT is single-AZ, and the
K3s control plane is a single server. Do not describe the lab as highly available
or production-grade.

---

## 16. Cost estimate (us-east-1, on-demand, approximate)

Prices change. Verify with the AWS Pricing Calculator and the Billing console.

| Item | Assumption | Approx. USD/month |
|---|---|---|
| 2 × `t3.medium` K3s nodes | $0.0416/hr each × 730 | 60.74 |
| 1 × `t3.small` MongoDB | $0.0208/hr × 730 | 15.18 |
| NAT Gateway | $0.045/hr × 730 | 32.85 |
| NAT data processing | Light lab traffic | 1–5 |
| ALB | $0.0225/hr × 730 | 16.43 |
| ALB LCU | Low traffic | 5–15 |
| EBS gp3 | ~100 GiB × $0.08 | 8.00 |
| Public IPv4 | NAT EIP + ALB addresses, ~3 × $0.005/hr × 730 | ~10.95 |
| Docker Hub | Public repositories | 0 |
| **Total** | 24/7, light use | **~150–165** |

A short recording session (a few hours) costs far less. Delete the NAT and ALB
first; they bill even with no traffic.

---

## 17. Cleanup (ordered)

Do not just delete the VPC. AWS refuses while dependencies exist, and orphan
resources keep billing.

1. **Delete the ALB**: `EC2 → Load balancers` → select `smallsteps-prod-alb` →
   Delete. Wait for it to disappear.
2. **Delete both target groups**.
3. **Delete the NAT Gateway** and **release its Elastic IP**.
4. **Terminate the three EC2 instances** (K3s server, K3s agent, MongoDB).
   Verify the EBS volumes are deleted (the lab sets delete-on-termination).
5. **Delete the Docker Hub repositories** from Docker Hub if you do not want to
   keep the images. They are outside AWS and do not affect AWS billing.
6. **Delete security groups** (ALB, K3s, MongoDB).
7. **Delete route tables** (public and private), then **detach and delete the
   Internet Gateway**.
8. **Delete the six subnets**, then the **VPC**.
9. Delete any CloudWatch log groups, EBS snapshots, and the DLM policy you
   created.
10. Verify in **Billing → Cost Explorer** that no unexpected resource remains.

Deleting the Kubernetes namespace or the Argo CD Application does **not** delete
the ALB, NAT Gateway, EC2 instances, or EBS volumes. Those are AWS resources and
must be removed separately.

---

## 18. Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| SSM session unavailable | IAM role missing, no NAT route, SSM agent not registered | Attach `smallsteps-prod-ec2-role`; verify the private route table; wait 1–2 minutes |
| ALB targets stay unhealthy | Wrong NodePort, SG missing ALB → node rule, pod not Ready | Check `kubectl get svc`, SG inbound 30080/30081 from the ALB SG, and `kubectl describe pod` |
| ALB returns 502/503 | No healthy target, or backend health is 503 because MongoDB is down | Check target health; `kubectl logs`; check MongoDB |
| Backend `CrashLoopBackOff` | Bad `MONGODB_URI`, wrong password, `authSource`, or SG | Read the pod logs; test the URI from the Mongo instance; check the Secret |
| `Authentication failed` from MongoDB | User created in a different database or wrong `authSource` | App user is in `smallsteps`; use `authSource=smallsteps` |
| `connect ECONNREFUSED` / timeout to MongoDB | `bindIp`, security group, wrong IP | `bindIp: 0.0.0.0`; 27017 from the K3s SG; verify the private IP |
| Agent will not join | Wrong token, wrong server IP, 6443 blocked | Recheck Section 6.5; allow 6443 from the K3s SG to itself |
| Pods `Pending` | Requests do not fit, or anti-affinity/zone labels | `kubectl describe pod`; check `kubectl top nodes`; verify zone labels |
| `ImagePullBackOff` | Wrong Docker Hub image name or tag, image not pushed, NAT egress broken, or Docker Hub rate limit | Fix the image/tag; test `curl https://registry-1.docker.io/v2/` from a node; authenticate pulls if rate-limited |
| `CreateContainerConfigError` | `smallsteps-secrets` missing or missing a key | Create the Secret with all three keys |
| 404 from the ALB on `/api/...` | `/api` rule missing or wrong target group | Check the listener rule priority and path |
| 404 from the ALB on `/` | Default rule points to the wrong target group | Fix the default action |
| Frontend loads but API fails | Backend target unhealthy | Check `/api/health` and backend logs |
| `kubectl top` fails | metrics-server not ready | Wait and retry |
| MongoDB data lost after replacing the instance | Data volume was delete-on-termination | For production, use a persistent volume + snapshots; restore from snapshot |
| HTTPS certificate not issued | DNS validation CNAME missing | Create the ACM CNAME at your DNS provider and wait |

---

## 19. What this lab does not prove

Be explicit in the README and the recording:

- **No highly available control plane.** One K3s server. A production cluster
  needs three server nodes with embedded etcd, or a managed control plane.
- **Single NAT Gateway.** It is a single-AZ dependency. Production uses one NAT
  per AZ.
- **Single MongoDB instance.** No replica set, no automatic failover, no TLS.
  Production uses a 3-member replica set or a managed service (DocumentDB) with
  TLS, backups, and tested restores.
- **No autoscaling.** The backend is stateless and *could* use an HPA, but this
  lab keeps two fixed replicas for predictable resource use. Adding an HPA is a
  valid next step; it also requires an Argo CD `ignoreDifferences` rule for
  `/spec/replicas`.
- **No WAF, Shield Advanced, or DDoS runbook.**
- **No centralized observability stack.** Metrics-server and `kubectl top` only.
- **No multi-region or disaster recovery.**
- **HTTP only unless you complete Section 12.5.**

If those gaps matter for the target role, say so and describe the upgrade path.
That is stronger than claiming production readiness you did not build.

---

## 20. Deliverables checklist

- [ ] Application code persists doctors, users, and bookings in MongoDB.
- [ ] `deploy/aws-production/k8s/` applied (or synced by Argo CD).
- [ ] Two backend and two frontend replicas healthy behind the ALB.
- [ ] MongoDB reachable only from the K3s security group.
- [ ] No public EC2 instances, no inbound SSH.
- [ ] Persistence demonstrated across a backend rollout.
- [ ] Rolling update demonstrated with `maxUnavailable: 0`.
- [ ] ALB health checks and target health captured.
- [ ] Cost estimate and cleanup completed (or scheduled).
- [ ] README updated with the architecture and the honest limitations.
