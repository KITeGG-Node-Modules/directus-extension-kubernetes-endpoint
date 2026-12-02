# KITeGG Kubernetes Endpoint

> K8S control interface for the LLP

## Services Endpoints

### Deploying a service

First, the service needs to be created in the collection `deployments` in the LLP API.

### Authorization

Mutating endpoints (deploying, restarting, scaling, deleting, secrets and
configs) verify that the requesting user owns the deployment before
performing any operation; admins always have access. Requests from other
users are rejected with `403`.

A user owns a deployment when any of the following match their user id:

- the deployment's `user_created` field (who created the item),
- the deployment's `user_updated` field (who last modified the item), or
- the deployment's `authors` M2M list of users who have rights on the
  deployment (junction rows exposing the user as `directus_users_id`;
  set `DEPLOYMENT_AUTHORS_FIELD` to use a different field name, or an
  empty value to skip this source).

- Set `ENFORCE_DEPLOYMENT_OWNERSHIP=false` to disable ownership enforcement
  (not recommended for production).

Pod-scoped endpoints (logs, events, pod deletion) additionally verify that
the requested pod actually belongs to the deployment; requests for foreign
or non-existent pods return `404`.

### Required Kubernetes RBAC

The extension performs every Kubernetes call with the credentials from
`K8S_USER_TOKEN`, so that account must be allowed to read **and write** the
extension's resources in the services namespace (`SERVICES_NAMESPACE`,
default `services`). A ready-to-apply manifest is provided in
[`k8s/rbac.yaml`](k8s/rbac.yaml).

Required verbs per resource (within the services namespace):

| Resource                            | Verbs                                                | Used by                                                                  |
| ----------------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------ |
| `apps/statefulsets`                 | `get`, `list`, `create`, `update`, `patch`, `delete` | deploy, re-deploy (`update`), restart hook (`patch`), state/info, delete |
| `apps/statefulsets/scale`           | `update`, `patch`                                    | scaling (`PATCH /deployments/:id?scale=…`)                               |
| `services`                          | `get`, `create`, `patch`                             | deploy (ports of an existing service are patched)                        |
| `networking.k8s.io/networkpolicies` | `get`, `list`, `create`, `update`, `delete`          | deploy (per-deployment ingress policy), delete                           |
| `configmaps`                        | `get`, `create`, `update`, `delete`                  | config endpoints, delete                                                 |
| `secrets`                           | `get`, `create`, `update`, `delete`                  | secret endpoints, delete                                                 |
| `persistentvolumeclaims`            | `list`, `delete`                                     | deployment info, delete                                                  |
| `pods`                              | `list`, `delete`                                     | state/info/logs/events, delete pod                                       |
| `pods/log`                          | `get`                                                | pod logs                                                                 |
| `events.k8s.io/events`              | `get`, `list`                                        | pod events                                                               |
| `metrics.k8s.io/pods`               | `get`, `list`                                        | deployment stats (container resource usage)                              |

> **Note:** verbs are evaluated per resource; permissions on `statefulsets`
> do **not** imply permissions on the `statefulsets/scale` subresource. A
> role that only grants read/create therefore still fails with `403` for
> scaling, restarting, re-deploying existing services, secret/config
> updates and deletion — while first-time deploys and all read endpoints
> keep working.

Additionally, `GET /kubernetes/capacity` and the volume part of
`GET /kubernetes/deployments/:id/stats` read cluster-scoped resources
(nodes, pods across all namespaces and the node proxy for the kubelet
stats summary) and need a `ClusterRole` (included in `k8s/rbac.yaml`).
Note that `nodes/proxy` grants access to every kubelet endpoint (exec,
logs, ...) — grant it only to trusted accounts.

### Network isolation

Deployed services are the least trusted workloads in the cluster. Isolation
is enforced by per-deployment NetworkPolicies that the extension creates
for every deployment (requires a CNI that enforces NetworkPolicy — this
cluster uses Calico). The policies select pods by the deployment's
`app: sd-<id>` label, which is present on every pod — including those of
deployments deployed before the isolation rollout. Applying the policies
therefore never changes a pod template and never restarts anything.

Each deployment's policy enforces:

- **Ingress:**

  - replicas of the deployment itself (any port),
  - **the ingress path** (Traefik in `traefik-v2` for direct routes, and
    the oauth2-proxy `service-proxy` pods fronting
    `*.service.kitegg.hs-mainz.de`), on the deployment's **declared
    service ports** only,
  - the **extra ingress namespaces** (`INGRESS_EXTRA_NAMESPACES`, default
    `jupyterhub` — the hub and user notebooks reach published services
    directly), the **Open WebUI instances** (`INGRESS_SYSTEM_POD_LABELS`)
    and **other user deployments** — also on the declared ports only.

  The Directus `status` of a deployment (e.g. `draft`) does not
  participate in the policies: it only controls visibility in the
  services overview, not network access.

  The wildcard domain has TWO entry points, and both work unchanged: the
  Traefik route above, and the NGINX TLS proxy (NodePort `:30443`, TLS
  termination) which forwards to the same `service-proxy` pods. Neither
  NGINX nor the service-proxy are policy-selected, so their hops are
  unrestricted; the only hop governed by policy is `service-proxy` → user
  pod, which is the allowed ingress-path peer. If NGINX ever proxied to
  user services directly (not via the service-proxy), it would need to be
  added to that peer rule.

- **Egress:** DNS, other user deployments' pods, and the public internet.
  System-internal services in the namespace (`cache`, `nginx`,
  `openwebui*`, `service-proxy`, `tty-server`), pods and services of any
  other namespace, node networks and the Kubernetes API are unreachable —
  including the public control-plane addresses (`134.93.175.62/.63`),
  which are blocked explicitly. Exceptions for the ingress path only: the
  public addresses are reachable on the web ports (TCP 80/443), and the
  Traefik pods (namespace `traefik-v2`) on their entrypoint ports
  (TCP 8000/8443) — kube-proxy DNATs connections to the public ingress IP
  into the Traefik pod _before_ the egress policy is evaluated, so the
  namespace rule is what actually carries that traffic. Every other port
  (notably the Kubernetes API on 6443) stays blocked on those addresses.

The Directus `status` of the `deployments` collection does not affect
network access (see [Network isolation](#network-isolation)): every
deployment is reachable from the ingress path on its declared service
ports, and other user deployments can connect via the headless service
`sd-<id>.services.svc.cluster.local`, which resolves to the pod IPs
(ClusterIPs are unreachable by the egress rules). The `status` only
controls visibility in the services overview. Undeclared ports
(admin interfaces, debug endpoints) are never reachable from outside the
deployment's replicas.

**Keeping the policies in sync:** the policies are regenerated whenever a
deployment is **deployed** via the extension endpoints, and — via the
bundled Directus hook (`src/hooks/sync-deployments.js`) — whenever a
`deployments` item is changed in Directus, so edits are reflected without
waiting for the next deploy:

- Port changes in the deployment YAML trigger a debounced sync of exactly
  the edited deployments (each policy depends only on its own item).
- A scheduled reconciliation (`*/10 * * * *`) runs a full sync as a
  safety net for everything the item hooks cannot see — out-of-band
  `kubectl` edits, drift.
- `POST /kubernetes/network-policies/backfill` remains the manual
  fallback (e.g. after cluster restores or as part of the rollout).

None of these paths require contacting users or re-deploying existing
deployments — policies select pods by the universal `app` label and apply
without touching a pod.

**Static hardening layer** ([`k8s/network-policy.yaml`](k8s/network-policy.yaml),
applied once by a cluster administrator): a second, admin-owned line of
defense selecting every pod in the namespace whose `app` label is not one
of the system-internal services — i.e. exactly the user workloads,
previously existing pods included (pods without an `app` label, such as
the kuberay-operator with its `app.kubernetes.io/*` labels, are not
selected). Ingress default-deny plus the same egress guardrails. If the
extension's account were compromised, its per-deployment policies could
be rewritten; these policies could not. MAINTENANCE: keep the manifest's
`NotIn` list in sync with `SYSTEM_APP_LABEL_VALUES`.

**Rollout / migration** (no user interaction, no interruptions — policies
are applied without touching any pod):

1. Apply `k8s/rbac.yaml` (adds `networkpolicies` verbs) and deploy the new
   extension version.
2. Run the backfill as an administrator — it creates the per-deployment
   policy and headless service for every existing deployment and is
   idempotent:

   ```sh
   curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" \
     https://<directus>/kubernetes/network-policies/backfill
   ```

3. Apply the static hardening manifest:

   ```sh
   kubectl apply -f k8s/rbac.yaml
   kubectl apply -f k8s/network-policy.yaml
   ```

4. Verify, e.g.:

   ```sh
   kubectl get networkpolicies -n services | head
   kubectl get pods -n services -o wide   # all still running
   ```

   Then smoke-test every ingress entry point against a published
   deployment's hostname (`*.service.kitegg.hs-mainz.de`), from outside
   the cluster:

   ```sh
   # via Traefik
   curl -I https://<name>.service.kitegg.hs-mainz.de
   # via the NGINX TLS proxy (NodePort)
   curl -I --resolve <name>.service.kitegg.hs-mainz.de:30443:<node-ip> \
     https://<name>.service.kitegg.hs-mainz.de:30443
   ```

   Both must answer (an auth redirect counts) on the declared service
   ports.

Maintenance: when a new system-internal service is added to the `services`
namespace, add its `app` label value to `SYSTEM_APP_LABEL_VALUES`
(`src/lib/constants.js`), redeploy the extension, and re-run the backfill
— otherwise user workloads may reach it.

**Cluster hardening manifests** (admin-owned, in [`k8s/`](k8s/), applied
independently of the extension):

1. [`k8s/pod-security.yaml`](k8s/pod-security.yaml) — Pod Security
   Admission on the namespace. Stage it: apply with
   `warn`/`audit: baseline`, check the stored-template scan from the
   manifest header stays empty, then uncomment `enforce: baseline`.
   (Audit-mode annotations land in the API server audit log, which this
   cluster does not run — the header documents the practical check.)
2. [`k8s/resource-quota.yaml`](k8s/resource-quota.yaml) — ResourceQuota
   - LimitRange bounding the namespace's total compute (sized at ~+50%
     over the measured ceiling) and object counts. The LimitRange is
     required next to the quota: it defaults CPU/memory requests for
     pods that declare none (the extension sets limits, requests only for
     GPUs). Applies to new pods only.
3. [`k8s/system-services-policy.yaml`](k8s/system-services-policy.yaml)
   — ingress protection for the system-internal services (`cache`,
   `service-proxy`, `nginx`, `openwebui*`, `tty-server`), closing the
   cluster-wide path to them (user pods were already denied via the
   policies above; other namespaces — e.g. jupyterhub — were not). The
   header documents the verified traffic matrix (oauth2-proxy sessions
   live in `cache`, Traefik/nginx are the ingress path, tty-server
   reaches user pods via the API). Egress of the system services is
   untouched; apply last and smoke-test the entry points immediately.
4. [`k8s/litellm-llp-allow.yaml`](k8s/litellm-llp-allow.yaml) — one-off
   ingress exception: opens the LiteLLM service of the deployment
   `sd-a53262dd-2d9c-44c0-83e2-e00d01cb2420` (port 4000) to the `llp`
   namespace. Purely additive to the policies above (which would
   otherwise deny `llp`); scoped to this single deployment and port.
   The header documents the URL breakdown, the llp-side egress caveat
   and the staleness risk if the deployment is re-created under a new
   id.
5. [`k8s/prometheus-allow.yaml`](k8s/prometheus-allow.yaml) — monitoring
   ingress: makes every pod in the `services` namespace (user deployments
   and the system-internal services alike) reachable from the
   `prometheus` namespace on all ports, so Prometheus can discover and
   scrape the whole namespace. Discovery itself (kubernetes_sd RBAC,
   CoreDNS) is egress/API business of the prometheus namespace; the
   header documents that split, the scope (including the system-services
   implication and the NotIn tightening option) and the rollout order
   against item 4 — apply this manifest first so the prometheus →
   LiteLLM flow moves over without a scrape gap.

MAINTENANCE: all five manifests encode live cluster facts (CIDRs,
traffic routes, sizing). Re-verify them when services, routes or
scales change — pointers are in each file's header.

To verify what the extension's account may do, run against the same cluster
and token:

```sh
kubectl auth can-i update secrets --namespace services \
  --server <cluster-url> --token "$K8S_USER_TOKEN"
kubectl auth can-i patch statefulsets/scale --namespace services \
  --server <cluster-url> --token "$K8S_USER_TOKEN"
```

A Kubernetes `403` surfaces in the error response `detail` as e.g.
`update secrets is forbidden: User "…" cannot update resource "secrets" in
API group "" in the namespace "services"` — this is distinct from the
extension's own ownership `403` (`api_errors.forbidden`).

### Container hardening

Deployed containers run under a hardened, non-negotiable-by-default
security context (see the YAML reference above for the user-facing
fields). Changes are part of the pod template, so they apply on each
deployment's **next redeploy** — running pods are never restarted by a
hardening rollout:

| Default                                                                                       | Opt-out (per container, in the YAML)                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No service account token mounted (`automountServiceAccountToken: false`)                      | none — user pods never reach the Kubernetes API (blocked by egress policies), the token would only be theft bait                                                                                                                                                                                                                                                                                                                                                                                |
| Seccomp profile `RuntimeDefault`                                                              | `seccomp: false` (e.g. for `strace`/`perf`)                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Linux capabilities: `drop: ['ALL']`, `add: [the Docker/containerd default set, ...requested]` | The Docker/containerd default capability set (`ALLOWED_CAPABILITIES` in `src/lib/constants.js`: `CHOWN`, `SETUID`, `SETGID`, `NET_BIND_SERVICE`, `NET_RAW`, …) is granted implicitly so standard images (built for plain Docker) keep working — e.g. nginx needs `CHOWN`/`SETUID`/`SETGID` for its cache directories and privilege drop. `capabilities: [...]` may request extras an admin has added to `ALLOWED_CAPABILITIES`; `SYS_ADMIN`, `NET_ADMIN`, `SYS_PTRACE` etc. are never available |

Containers run as non-root by default — the pod is rejected at admission
if an image's default user is root. Images whose entrypoint needs root
can opt out per container with `runAsRoot: true` (visible in the YAML,
easy to audit); an explicit `user`/`group` in the YAML overrides the
image default regardless.

Images must come from an allowed registry
(`DEFAULT_IMAGE_REGISTRIES` in `src/lib/constants.js`: docker.io,
ghcr.io, quay.io, nvcr.io, mcr.microsoft.com, registry.kitegg.de,
registry.motionbank.org). The env var `IMAGE_REGISTRY_ALLOWLIST`
(comma-separated) replaces the default list; `*` disables the check.
Bare image names resolve per the Docker reference rules
(`pytorch/pytorch`, `nginx:latest` and `ubuntu@sha256:…` all mean
docker.io). Deployments referencing other registries are rejected at
deploy time with the allowed list in the error message.

#### Private registry authentication

Deployments are never exposed to image-pull credential failures: the
endpoint injects `imagePullSecrets: [regcred]` (the credential for the
internal registry `registry.kitegg.de`) into every deployed StatefulSet's
pod template server-side (`IMAGE_PULL_SECRET_NAME` in
`src/lib/constants.js`). It is never included in any API response, and
the deployment payload offers no way to reference or override it.

For deployments created before this was introduced, pods can still be
recreated from their stored (credential-less) template by events the
endpoint does not control — node drains, evictions, pod deletion. Since
images are pulled with `imagePullPolicy: Always`, such a recreation would
fail once the registry requires authentication. The `default`
ServiceAccount in the `services` namespace therefore carries the same
`imagePullSecrets` reference as a zero-downtime safety net: Kubernetes
merges it into every newly created pod at admission, without restarting
running pods. See `k8s/serviceaccount-image-pull.yaml` for the one-time
patch and its caveats; it can be reverted once every stored template
converges (new deploys get the secret via
`src/lib/make-stateful-set.js`, a restart via
`src/endpoints/restart-deployment.js`).

Volume claims may only request access modes the configured storage class
(`SERVICES_STORAGE_CLASS`, default `longhorn`) actually provisions —
`DEFAULT_VOLUME_ACCESS_MODES` in `src/lib/constants.js`: `ReadWriteOnce`
and `ReadWriteMany` (Longhorn serves RWX via NFS on the worker nodes).
The env var `ALLOWED_VOLUME_ACCESS_MODES` (comma-separated) replaces the
default list; `*` allows any canonical access mode. Requests outside the
allowlist are rejected at deploy time: the API server would accept them,
but the claim would bind forever `Pending` and the pod would never
schedule.

**Admin playbook:**

- Audit what is deployed versus the defaults (expect these lists to
  start full and shrink as users redeploy):

  ```sh
  # containers running as root (runAsRoot: true opt-outs)
  kubectl get sts -n services -o json | jq -r '
    .items[] | .metadata.name as $sts |
    .spec.template.spec.containers[]?
    | select(.securityContext.runAsNonRoot == null)
    | "\($sts)/\(.name)"'
  # containers with capabilities beyond the default grant
  kubectl get sts -n services -o json | jq -r '
    .items[] | .metadata.name as $sts |
    .spec.template.spec.containers[]?
    | select(((.securityContext.capabilities.add // []) - ["AUDIT_WRITE","CHOWN","DAC_OVERRIDE","FOWNER","FSETID","KILL","MKNOD","NET_BIND_SERVICE","NET_RAW","SETFCAP","SETGID","SETPCAP","SETUID","SYS_CHROOT"]) | length > 0)
    | "\($sts)/\(.name)"'
  # containers without the seccomp profile / with the token mounted
  kubectl get sts -n services -o json | jq -r '
    .items[] | .metadata.name as $sts |
    .spec.template.spec.containers[]?
    | select(.securityContext.seccompProfile.type != "RuntimeDefault")
    | "\($sts)/\(.name)"'
  kubectl get sts -n services -o json | jq -r '
    .items[] | select(.spec.template.spec.automountServiceAccountToken != false)
    | .metadata.name'
  ```

- To allow a capability that is not in the Docker default grant, add it to
  `ALLOWED_CAPABILITIES`, rebuild and redeploy the extension — it takes
  effect on the requesting deployment's next redeploy (users must also
  request it via the container's `capabilities` field). Prefer builder
  alternatives where they exist (volume ownership via `fsUser`/
  `fsGroup` instead of `CHOWN`).

- Known-impossible requests, so you can answer them quickly: mounting
  external storage via FUSE (`rclone`, `sshfs`) needs `SYS_ADMIN` _and_
  a `/dev/fuse` device passthrough, which the deployment model does not
  offer — use PVCs/volumes instead; debuggers/profilers attaching to
  other processes (`SYS_PTRACE`) are not allowed — use logs and the pod
  events endpoints.

The required payload for the service is:

```json
{
  "title": "My NGINX Service",
  "data": "... valid YAML document (see below) ...",
  "exposed_service": "nginx",
  "exposed_port": 80,
  "exposed_hostname": "my-nginx-service"
}
```

The values for `exposed_service`, `exposed_port` and `exposed_hostname` (must be a unique, alphanumeric string allowing
only a dash as a special character) are optional and refer to the values in the YAML below.

The deployment's Directus `status` only controls its visibility in the
services overview — it has no effect on network access (see
[Network isolation](#network-isolation)).

The YAML describing the deployment is structured as follows:

```yaml
replicas: 1 # Allows scaling the service to multiple replicas (max. 16, with load-balancing)
restartPolicy: Never
containers:
  # Mandatory values
  - name: nginx
    image: "nginx:latest"
    ports:
      - name: default
        port: 80
    # Optional fields
    cpu: 8 # Allocate CPU cores (default is 4, maximum is 32; management: 256) — or a Kubernetes CPU quantity, e.g. '1500m'
    memory: 2 # Allocate memory in GiB (default is 32.0, maximum is 128.0; management: 512.0) — or a Kubernetes memory quantity, e.g. '2Gi'
    gpu: 'nvidia.com/gpu'  # Request a GPU resource (see below for valid options)
    command: '/bin/echo', # Override the container's command
    args: ['asdf', 'hello'], # Supply arguments to the container's command
    environment:
      - name: MY_ENV_VAR
        value: "asdf"
    # Set container runtime user and group, overriding defaults
    user: 1000
    group: 1000
    # Change filesystem ownership, overriding defaults
    fsUser: 1000
    fsGroup: 1000
    changeGroupOnMismatch: true # Optional

    # Container hardening (seccomp and capabilities are on by default)
    runAsRoot: false # true: run with the image's default user (opt-out; the pod runs non-root by default and is rejected at admission if the image's default user is root)
    seccomp: true # false: disable the default seccomp profile (e.g. for strace/perf)
    capabilities: [] # extra capabilities beyond the implicit Docker default
    # grant (CHOWN, SETUID, SETGID, NET_BIND_SERVICE, NET_RAW, ... — standard
    # images keep working without this); only needed if an admin extends
    # ALLOWED_CAPABILITIES
    # Images must come from an allowed registry (docker.io, ghcr.io, quay.io,
    # nvcr.io, mcr.microsoft.com, registry.kitegg.de, registry.motionbank.org;
    # IMAGE_REGISTRY_ALLOWLIST env overrides, '*' disables the check)

    # Health probes (optional; see the Kubernetes reference:
    # https://kubernetes.io/docs/tasks/configure-pod-container/configure-liveness-readiness-startup-probes/)
    # Each probe must set exactly one handler variant: command (exec), http,
    # tcp or grpc. Port values accept either a number or the name of a
    # container port declared above. All timing values are in seconds.
    livenessProbe: # Restarts the container when it fails
      tcp:
        port: 80
      initialDelaySeconds: 10
      periodSeconds: 5 # Check every 5 seconds (default: 10)
      timeoutSeconds: 2 # Default: 1
      failureThreshold: 3 # Consecutive failures before a restart (default: 3)
    readinessProbe: # Removes the pod from service endpoints when it fails
      http:
        path: /healthz
        port: 80
        scheme: HTTP # Optional, HTTP (default) or HTTPS
        # headers:               # Optional custom request headers
        #   - name: X-Health
        #     value: '1'
      periodSeconds: 5
      # Alternatives: command: ['/bin/sh', '-c', 'test -f /app/ready']
      # or grpc: { port: 9000, service: my.health.Service }

    # Volume mounts are optional as you can also deploy without persistence
    volumeMounts:
      - name: mydata
        mountPath: /mydata
        # Optional volume params
        readOnly: true
        type: 'ReadWriteOnce' # If used across replicas or services, use 'ReadWriteMany'
        # (restricted to the storage class's provisioned access modes;
        # ALLOWED_VOLUME_ACCESS_MODES env overrides, '*' allows any)

# The volumes section is only mandatory if mounts are specified (name has to match)
volumes:
  - name: mydata
    size: 1Gi  # This can be anything between 1-999 Gi or Mi (a plain number is Gi)
```

Capacity values (`cpu`, `memory` and volume `size`/`emptyDir.sizeLimit`) can be supplied either as plain numbers —
interpreted as cores (CPU), GiB (`memory` and volume `size`) or MiB (`emptyDir.sizeLimit`) — or as Kubernetes
quantity strings with an explicit unit (e.g. `cpu: '1500m'`, `memory: '512Mi'`, `size: '128Mi'`). The same
validation limits apply regardless of the form used.

These are the possible values for `gpu`:

```
nvidia.com/gpu
nvidia.com/mig-1g.10gb
nvidia.com/mig-2g.20gb
nvidia.com/mig-3g.40gb
```

After this has been successfully saved, the service can now be deployed with:

```
PUT /kubernetes/deployments/<service ID>
```

This should either return the deployment spec as JSON, or an error code with failed validation or other errors. To update
the deployment config, just send another PUT request after updating the collection.

Re-deploying updates the StatefulSet and rolls its pods. Note that the StatefulSet controller's rolling update never
touches a pod that never became Ready (`CreateContainerConfigError`, `CrashLoopBackOff`, `Pending`) — it would keep
running the old template forever. Re-deploying therefore also deletes that deployment's not-ready pods so the controller
recreates them from the new template immediately; pods that are Ready keep the controller's normal rolling update.

### Querying a deployment status

After a successful deployment, the service takes a moment to pull images, create volumes, etc. You can get the service
status by querying:

```
GET /kubernetes/deployments/<service ID>
```

This request returns an object in this format:

```json
{
  "replicas": 1,
  "currentReplicas": 1,
  "conditions": [
    {
      "type": "ReplicaFailure",
      "status": "True",
      "reason": "FailedCreate",
      "message": "create Pod sd-1-0 in StatefulSet sd-1 failed error: pods \"sd-1-0\" is forbidden: exceeded quota",
      "lastTransitionTime": "2026-11-05T10:01:00Z"
    }
  ],
  "pods": [
    {
      "name": "asdf-1234",
      "phase": "Pending",
      "containers": [
        {
          "name": "nginx",
          "ready": true,
          "started": true
        }
      ]
    }
  ],
  "volumes": [
    {
      "name": "mydata",
      "phase": "Bound",
      "capacity": "1Gi",
      "type": "ReadWriteOnce"
    }
  ]
}
```

`conditions` carries the StatefulSet's status conditions. Unlike pod errors, a
StatefulSet-level failure (e.g. an exceeded resource quota — the controller
cannot create the pod at all, so there is no failing pod) is only recorded here
(`ReplicaFailure` condition) and must be surfaced separately.

### Configs

Configs allow you to store variables to reference in your YAML deployment setup.

Using this endpoint:

```
PUT /kubernetes/deployments/<service ID>/config
```

and a payload like this:

```yaml
myVariable: asdf
otherVariable: ghjk
```

```json
{
  "data": "<YAML content>"
}
```

or just using a plain object:

```json
{
  "data": {
    "key": "value"
  }
}
```

Retrieving an existing config uses a `GET` method call to the same endpoint.

Configs can then be used as environment variables:

```yaml
containers:
  - name: example
    environment:
      - name: MY_ENV_VAR
        fromConfig: myConfigKey
```

### Secrets

Secrets allow you to store secret variables like API keys separately.

Using this endpoint:

```
PUT /kubernetes/deployments/<service ID>/secret
```

and a YAML payload like this:

```yaml
mySecretKey: asdf
otherValue: ghjk
```

```json
{
  "data": "<YAML content>"
}
```

or just using a plain object:

```json
{
  "data": {
    "key": "value"
  }
}
```

Retrieving an existing secret uses a `GET` method call to the same endpoint.

Secrets can then be used as environment variables:

```yaml
containers:
  - name: example
    environment:
      - name: MY_SECRET_ENV_VAR
        fromSecret: mySecretKey
```

### Deployment Hooks

#### Restart

To restart the deployment, you can access this hook:

```
POST /kubernetes/deployments/<service ID>/hooks/restart
```

### Scaling (stopping) a deployment

To change the scale of a deployment at runtime, call this endpoint:

```
PATCH /kubernetes/deployments/<service ID>?scale=<0-16>
```

The scale must be an integer between 0 and 16; other values are rejected with a
400 response.

Note: Using `0` is equivalent to stopping the deployment without removing resources.

### Deleting a deployment

To delete a deployment and all associated resources:

```
DELETE /kubernetes/deployments/<service ID>
```

**Deleting the Directus item also undeploys:** a bundled hook
(`src/hooks/undeploy-on-delete.js`) listens for `deployments.items.delete`
and runs the same cleanup as this endpoint the moment the item is removed —
item deletion alone is therefore enough to fully remove a service. If the
cleanup fails, the item deletion is aborted so nothing is left behind
silently; both the cleanup and the deletion are idempotent and can simply
be retried. The endpoint above remains for undeploying a service without
deleting its item.

### Getting logs for a deployment's pod

To return a Pod's log:

```
GET /kubernetes/deployments/<service ID>/logs/<pod name>
```

The pod name can be taken from the `pods.name` property of the deployment status. Only pods belonging to this deployment
can be accessed; pod names from other deployments return a 404 response.

Optionally, additional settings can be appended as query parameters:

```
container=<container name>    # If multiple containers are running in the pod
sinceSeconds=123              # Only fetch logs reaching back N seconds
previous=true                 # Get the logs for the previous crashed or killed pod
timestamps=true               # Adds timestamps to the log lines
```

### Getting events for a deployment's pod

To request events regarding the status of the deployment, poll this endpoint path:

```
GET /kubernetes/deployments/<deployment ID>/events/<pod name>
```

Only pods belonging to this deployment can be queried; pod names from other deployments return a 404 response.

An example output:

```json
[
  {
    "creationTimestamp": "2024-04-17T09:05:33.000Z",
    "note": "0/8 nodes are available: 3 node(s) didn't match Pod's node affinity/selector, 5 Insufficient nvidia/gpu. preemption: 0/8 nodes are available: 3 Preemption is not helpful for scheduling, 5 No preemption victims found for incoming pod.",
    "reason": "FailedScheduling",
    "type": "Warning"
  }
]
```

### Getting statistics for a deployment

To return current runtime statistics for a deployment's containers —
resource usage (the `kubectl top` / kubetop data from the metrics-server
API) and volume usage (PVC bytes and inodes as seen by the kubelet) —
poll this endpoint:

```
GET /kubernetes/deployments/<deployment ID>/stats
```

To limit the response to a single pod:

```
GET /kubernetes/deployments/<deployment ID>/stats/<pod name>
```

Only pods belonging to this deployment can be queried; pod names from
other deployments return a 404 response.

An example output:

```json
{
  "metricsAvailable": true,
  "volumeStatsAvailable": true,
  "pods": [
    {
      "name": "sd-1234-0",
      "phase": "Running",
      "node": "worker-1",
      "usage": {
        "cpuCores": 0.012,
        "memoryBytes": 271261696,
        "timestamp": "2026-11-04T14:00:00Z",
        "window": "30s"
      },
      "containers": [
        {
          "name": "nginx",
          "usage": {
            "cpu": "12m",
            "cpuCores": 0.012,
            "memory": "258Mi",
            "memoryBytes": 270600704
          },
          "limits": { "cpu": "4", "memory": "32Gi" }
        }
      ],
      "volumes": [
        {
          "name": "mydata-sd-1234-0",
          "claimName": "mydata-sd-1234-0",
          "mountPaths": ["/mydata"],
          "usedBytes": 1048576,
          "capacityBytes": 1073741824,
          "availableBytes": 1072693248,
          "inodesUsed": 12,
          "inodesTotal": 5242880,
          "time": "2026-11-04T14:00:00Z"
        }
      ],
      "gpus": [
        {
          "gpu": "0",
          "uuid": "GPU-abc",
          "gpuInstanceId": "3",
          "migProfile": "1g.10gb",
          "modelName": "NVIDIA A100",
          "utilizationPercent": 87,
          "memoryBytes": 4294967296,
          "capacityBytes": 10737418240
        }
      ],
      "gpuAllocation": [{ "resource": "nvidia.com/mig-1g.10gb", "count": 1 }],
      "network": {
        "receiveBytesPerSecond": 12800,
        "transmitBytesPerSecond": 3584,
        "receiveBytesTotal": 1048576,
        "transmitBytesTotal": 524288
      }
    }
  ]
}
```

Notes:

- Container `usage` carries the raw Kubernetes quantity strings (`cpu`,
  `memory`, as `kubectl top` prints them) plus the parsed base values
  (`cpuCores` in cores, `memoryBytes` in bytes). The pod-level `usage`
  aggregates its containers.
- `limits` are the resource limits the container was deployed with, so
  clients can display usage against the granted capacity.
- Volume statistics come from the kubelet stats summary of each pod's
  node (via the API server's node proxy) — the only source of actual
  bytes used, which the PVC status does not provide.
- `gpus` carries current GPU usage from dcgm-exporter metrics (instant
  Prometheus queries) — GPU utilization is invisible to the
  metrics-server. On MIG-partitioned GPUs the utilization derives from
  `DCGM_FI_PROF_GR_ENGINE_ACTIVE` (×100) when `DCGM_FI_DEV_GPU_UTIL` is
  not exposed. `gpuMetricsAvailable` is `false` when the Prometheus
  queries fail or dcgm-exporter is not deployed, or when the exporter
  lacks pod mapping; GPU-less deployments simply have an empty `gpus`.
- On MIG slices, `migProfile`/`gpuInstanceId` identify the allocated
  slice and `capacityBytes` is the slice's actual framebuffer size
  (`DCGM_FI_DEV_FB_USED + DCGM_FI_DEV_FB_FREE`) — so `memoryBytes` can
  be shown against the slice (e.g. 10 GiB for `1g.10gb`) instead of the
  whole GPU. `gpuAllocation` is the pod's own grant (the GPU resource
  limits of its containers), visible even without DCGM data.
- `network` carries the pod's inbound/outbound traffic from cAdvisor
  metrics (instant Prometheus queries): transfer rates in bytes/s
  (`receiveBytesPerSecond`/`transmitBytesPerSecond`, rate over a 5m
  window) plus the cumulative counters since pod start
  (`receiveBytesTotal`/`transmitBytesTotal`). `networkMetricsAvailable`
  is `false` when the Prometheus queries fail; pods without scrape data
  yet have null values.
- The sources degrade independently and never fail the endpoint:
  without a metrics-server `metricsAvailable` is `false` and usage is
  `null`; when the kubelet stats summary cannot be fetched (e.g. the
  `nodes/proxy` RBAC has not been applied yet) `volumeStatsAvailable`
  is `false` and `volumes` is empty, with the reason in `warnings`.

### Getting usage time series for a deployment

For usage charts over time, the deployment stats are also available as
Prometheus time series. The endpoint queries the Prometheus instance
that scrapes the `services` namespace (see
[`k8s/prometheus-allow.yaml`](k8s/prometheus-allow.yaml)) with range
queries — per-container CPU (`rate(container_cpu_usage_seconds_total)`,
the same source `kubectl top` derives its samples from) and memory
(`container_memory_working_set_bytes`, the metric the OOM killer is
based on), plus per-claim volume usage (`kubelet_volume_stats_used_bytes`):

```http
GET /kubernetes/deployments/<deployment ID>/stats/history?range=1h&step=5m
```

Optional parameters:

```text
range=<duration>   # window ending now, 1s to 30d (default '1h')
step=<duration>    # resolution, 15s to 15m (default: range/150, min 15s)
pod=<pod name>     # pin the series to one pod instead of the whole set
```

An example output:

```json
{
  "available": true,
  "rangeSeconds": 3600,
  "stepSeconds": 300,
  "start": 1794180000,
  "end": 1794183600,
  "containers": [
    {
      "name": "nginx",
      "cpuCores": [
        [1794180000, 0.012],
        [1794180300, 0.014]
      ],
      "memoryBytes": [
        [1794180000, 270600704],
        [1794180300, 271261696]
      ],
      "limits": { "cpu": "4", "memory": "32Gi" }
    }
  ],
  "volumes": [
    {
      "name": "mydata-sd-1234-0",
      "usedBytes": [
        [1794180000, 1048576],
        [1794180300, 1048576]
      ],
      "capacityBytes": [
        [1794180000, 1073741824],
        [1794180300, 1073741824]
      ]
    }
  ],
  "gpuMetricsAvailable": true,
  "gpus": [
    {
      "pod": "sd-1234-0",
      "gpu": "0",
      "uuid": "GPU-abc",
      "gpuInstanceId": "3",
      "migProfile": "1g.10gb",
      "modelName": "NVIDIA A100",
      "utilizationPercent": [
        [1794180000, 85],
        [1794180300, 91]
      ],
      "memoryBytes": [
        [1794180000, 4294967296],
        [1794180300, 4294967296]
      ],
      "capacityBytes": [
        [1794180000, 10737418240],
        [1794180300, 10737418240]
      ]
    }
  ],
  "networkMetricsAvailable": true,
  "networks": [
    {
      "pod": "sd-1234-0",
      "receiveBytesPerSecond": [
        [1794180000, 12800],
        [1794180300, 13000]
      ],
      "transmitBytesPerSecond": [
        [1794180000, 3584],
        [1794180300, 3400]
      ]
    }
  ]
}
```

Notes:

- Series values are `[unix timestamp (s), value]` pairs; CPU is in
  cores, memory and volume sizes in bytes, GPU utilization in percent
  (0-100) and GPU framebuffer usage in bytes, network rates in bytes/s.
- GPU time series come from dcgm-exporter metrics (`DCGM_FI_DEV_GPU_UTIL`,
  framebuffer `DCGM_FI_DEV_FB_USED`), one series per GPU device and
  attributed to pods via the exporter's kubernetes pod mapping. On
  MIG-partitioned GPUs the utilization derives from
  `DCGM_FI_PROF_GR_ENGINE_ACTIVE` (×100) when the whole-GPU metric is
  not exposed. `gpuMetricsAvailable` is `false` when dcgm-exporter is
  not deployed (or exposes no data for the deployment) — `gpus` is then
  empty while the CPU/memory/volume series continue. GPU series are
  grouped by device, not aggregated, and carry the owning pod.
- Network time series (`networks`) are per-pod transfer rates
  (`rate(container_network_receive_bytes_total)` /
  `container_network_transmit_bytes_total`, summed per pod), so a
  series also ends when its pod is removed.
  `networkMetricsAvailable` is `false` when the queries return no data.
- Each container series carries `limits` — the CPU/memory (and GPU)
  ceilings the container was deployed with, from the StatefulSet pod
  template — so usage can be displayed against the granted capacity.
- GPU device series carry the MIG context: `migProfile` (e.g.
  `1g.10gb`) and `gpuInstanceId` identify the slice (null on whole
  GPUs), and `capacityBytes` is the device's actual framebuffer size
  (`DCGM_FI_DEV_FB_USED + DCGM_FI_DEV_FB_FREE`) — for a MIG device that
  is the slice's size, so `memoryBytes` can be shown against the
  allocated slice rather than the whole GPU.
- Container series are aggregated per container name AND replica pod
  (`sum by (container, pod)`): a multi-container pod shows one series
  per container, a multi-replica deployment one series per replica, so
  the charts always show where the usage comes from. A series ends when
  its pod is removed; the replacement pod starts a fresh one. The
  optional `?pod=` parameter pins the queries to a single pod as
  before.
- The endpoint needs no extra Kubernetes RBAC — the extension talks to
  Prometheus' HTTP API directly. It targets
  `http://prometheus-operated.<PROMETHEUS_NAMESPACE>.svc:9090`
  (default namespace `prometheus`; override with `PROMETHEUS_URL`, or
  disable the endpoint with `PROMETHEUS_URL=''`). The Directus pod must
  be able to reach the prometheus namespace — with default-deny egress
  policies in place for Directus, an exception for this path is
  required.
- Like the stats endpoint, history degrades instead of failing: without
  a configured or reachable Prometheus the response is
  `{ "available": false, ... }` with the reason in `reason`/`warnings`.

### Jupyter notebook status and user folder volume

To show the requesting user whether their Jupyter notebook is running,
along with the usage of the notebook's user folder volume, call:

```http
GET /kubernetes/jupyter
```

The endpoint is scoped to the caller: the JupyterHub username is
resolved from the Directus user's Keycloak identity (`external_identifier`
→ Keycloak username — hub usernames match, the same mapping the
reservations-watcher relies on). A user only ever sees their own
notebook, admins included.

An example output for a running notebook:

```json
{
  "available": true,
  "running": true,
  "pending": null,
  "server": null,
  "pod": {
    "name": "jupyter-john",
    "phase": "Running",
    "startedAt": "2026-11-05T09:00:00Z",
    "ready": true
  },
  "volume": {
    "claimName": "claim-john",
    "capacityBytes": 10737418240,
    "usedBytes": 123,
    "availableBytes": 456
  }
}
```

Notes:

- The running state comes from the JupyterHub API
  (`servers[''].ready`), which also provides the actual pod name — no
  username-escaping guesswork. `pending` mirrors the hub's spawn/stop
  state; `server` is the (named) server, null for the default one.
- `capacityBytes` ("max") comes from the user folder claim's PVC status;
  `usedBytes`/`availableBytes` come from the kubelet stats summary of
  the node the notebook runs on. **Usage is only observable while the
  notebook holds the claim mounted** — a stopped notebook releases it,
  so a `running: false` response has `volume: null` (the folder and its
  configured 10 GiB capacity persist regardless).
- Configuration: `JUPYTERHUB_API_URL` and `JUPYTERHUB_API_TOKEN`; with
  `JUPYTERHUB_API_URL` unset the endpoint answers
  `{ "available": false }` instead of failing. The home mount path
  (default `/home/jovyan`) is `JUPYTERHUB_HOME_MOUNT_PATH`.
- Kubernetes reads (pod, claim, kubelet summary) run in the jupyterhub
  namespace — the pod/kubelet rules of the `kitegg-directus-capacity`
  ClusterRole already cover them; `persistentvolumeclaims` `get`/`list`
  was added to it for the claim status (see [`k8s/rbac.yaml`](k8s/rbac.yaml)).

### Delete a deployment's pod

To delete a pod and its containers within a deployment, call:

```
DELETE /kubernetes/deployments/<deployment ID>/pods/<pod name>
```

Note that the pod will be deleted, but a new one will immediately be created. This can be used to restart a deployment's
pod. Only pods belonging to this deployment can be deleted; pod names from other deployments return a 404 response.

## License

Licensed under the EUPL, Version 1.2 or — as soon they will be approved by the European Commission — subsequent versions of the EUPL (the "Licence").

You may not use this work except in compliance with the Licence.

You may obtain a copy of the Licence at:

https://joinup.ec.europa.eu/collection/eupl/eupl-text-eupl-12

A copy is also included in the [`LICENSE`](LICENSE) file.

Unless required by applicable law or agreed to in writing, software distributed under the Licence is distributed on an "AS IS" basis, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.

See the Licence for the specific language governing permissions and limitations under the Licence.
