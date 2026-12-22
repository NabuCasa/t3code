# Docker Sandboxes and nested devcontainers

**Proposal for peer review · No runtime changes.** All names, addresses and UI examples below are illustrative.
For inline figures, open the rendered Markdown file on the PR branch. Each figure is also a standalone SVG.

A developer creates a named sandbox from an installed Kit, opens several repositories and works from one desktop.
Each repository can run directly in the sandbox or in its own devcontainer. Two projects can share a local
metrics stack while their agents have different access to desktop tools. Creating another sandbox gives the
developer a separate network boundary.

## Decisions for review

| Decision                                    | Consequence                                                                                     |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Each parent manages its immediate children. | Desktop can address a nested project without publishing the child's T3 port on the LAN.         |
| One devcontainer represents one repository. | Threads sit immediately under the devcontainer. Folder projects run on the parent server.       |
| One sandbox is one network trust boundary.  | All its projects can reach its services. Put workloads needing isolation in separate sandboxes. |
| Every parent limits delegated access.       | A child can narrow grants. Neither direct links nor agent requests can expand them.             |
| Users control start and stop.               | Restore the previous running set after reboot. Browsing a stopped project leaves it stopped.    |
| Kits own provisioning.                      | T3 selects an existing Kit. External tooling owns distribution, updates and services.           |

**Where feedback matters most**

1. Can the existing connection runtime carry a child route while keeping desktop administration and agent authority separate?
2. What can we guarantee about persistent homes, nested Docker volumes and adding host folders after creation on supported `sbx` versions?
3. Which providers support delegated sign-in without copying refresh tokens? Which need independent login?
4. Can an external network layer enforce cross-sandbox rules while preserving Docker's outbound policy and sandbox-owned VPNs?

These are feasibility questions. The [delivery plan](#delivery-plan) defines what to prove before exposing each capability.

## What the developer sees

![Sidebar with a sandbox, two devcontainers and a folder project beside a dialog for choosing where to run a repository.](./images/sandbox-projects.svg)

**Create or attach.** Give a sandbox a name and select an existing, locally available Docker Sandbox Kit.
Allow multiple instances of the same Kit. Also support attaching an existing compatible sandbox by its runtime
identity. Explain a missing prerequisite or incompatible mode before making changes. Preserve standalone
devcontainers, local folders and remote hosts.

**Open a project.** The sandbox menu offers **Open local folder**, **Open sandbox folder**, **Clone repository**
and **Attach devcontainer**. A local folder is a read/write host mount. Show the exact shared path before
approval. Clone into persistent sandbox storage for a sandbox-owned checkout. Resolve paths and run Git in
the selected environment. Never silently substitute a copy for a mount or move an existing checkout.

- With a devcontainer configuration, offer **Open as folder** and **Open as devcontainer**, preselecting the latter on first open.
  Let the developer choose among multiple configurations. Remember the choice per sandbox and checkout.
- Without a configuration, open a folder project. A folder thread uses the sandbox server. A devcontainer
  thread uses the server inside that container, including its terminal, tools, file browser and Git operations.
- Match existing containers by parent, checkout and configuration. Ask when ambiguous. Reuse a match,
  including a stopped one after an explicit start. Show configuration changes and offer a rebuild.
  Review setup commands before first execution or changed setup. Run the Dev Container CLI inside the sandbox.
- Keep existing project identities and threads when switching views. Changing the execution target does
  not silently move thread history or resume a running agent elsewhere.

The sandbox menu also provides terminal, file browsing, port forwards, host access, network settings and
lifecycle actions. Use the environment panel to show the route and effective permissions. No service inventory
or service controls belong in T3.

## Environment tree and routing

![Desktop connects to two sandboxes and a lab host. The first sandbox manages two child T3 servers and a folder on its own server.](./images/sandbox-routing.svg)

The current [desktop integration](../../apps/desktop/src/devcontainer/docker.ts) discovers containers, launches
guest servers and manages loopback routes. The [runtime adapter](../../apps/desktop/src/devcontainer/runtime.ts)
also recognizes running static-MCP sandboxes. Keep that compatibility boundary until dynamic MCP discovery
and its interaction with explicit tool approvals have been reviewed. Never convert an existing sandbox implicitly.

**Proposed split**

- Keep native folder picking, desktop credentials and local `sbx` operations at the desktop boundary.
  Extract the smallest reusable Docker discovery, launch and forwarding functions needed by a sandbox server.
  Keep Electron dependencies out of the guest. The sandbox controls its own Docker Engine.
- Each server reports its immediate children, supported operations and status through a versioned contract.
  Persist a logical environment ID, parent ID, expected runtime identity, paired server identity and desired state.
  Keep display names, IPs and forwarded ports out of identity decisions. Reject cycles, duplicate parents and
  unexpected identity changes. Older peers remain usable as leaves.
- Resolve a destination through authenticated parent connections. Start with the existing `sbx exec` and
  `docker exec` transports. Carry terminal streams, RPC, file transfers and explicit port forwards through
  the same verified path. Bind desktop forwards to loopback by default. Preserve the requested port on
  conflicts and expose a retry or remap action.
- Reuse the [connection supervisor](./09_connection-runtime.md) for retry ownership. Invalidate descendant
  routes when a parent disconnects. Revalidate identity and current grants before reconnecting. A broken
  route reports which hop failed. It must never redirect to a same-named environment.
- The owner can administer each linked server from the desktop, including provider defaults and permission
  modes. Use a separate, scoped agent session. An agent never receives the desktop's administrative credential.

**Example.** A thread in the Indexer devcontainer asks to start a supervised test on the Lab host.
Indexer sends the request through Studio to Desktop. Desktop checks the originating identity and effective
grant, then asks Lab to launch under Lab's own policy. A denial identifies the limiting environment.
Carry a request ID through the chain so a lost response cannot silently start a second thread.
This route requires no direct application network path between Indexer and Lab.

## Permission ceilings and credentials

![Studio allows a metrics tool and supervised Lab work. Indexer and Worker narrow those grants differently. A denied deployment grant stays denied throughout.](./images/sandbox-permissions.svg)

For each delegated resource, intersect the desktop assignment, every ancestor's limits, the child's selection
and the destination's own policy. Apply the most restrictive permitted execution mode. Authorize discovery
as well as use. The UI distinguishes a local choice from an inherited restriction and names the limiting
ancestor. Optional team restrictions may narrow the ceiling. Imported configuration cannot grant desktop access.

- **Orchestration.** Agents may discover and work across any authorized branch. Carry the original caller
  through each hop. Validate the requested target, project and mode at execution. A relay cannot substitute
  its own broader authority for the caller's.
- **MCP and GitHub.** Extend the [host bridge](../../apps/server/src/mcp/SharedMcpHost.ts) with explicit
  descendant grants. Keep upstream OAuth refresh on the desktop. Preserve approved server identities and
  restrict GitHub access to the selected account, host and repository scope. Prefer brokered operations.
  Document the remaining lifetime of any issued token that cannot be recalled.
- **Providers.** Default to named desktop-managed accounts where supported. Run the CLI in the project
  environment. Support independent sandbox or devcontainer sign-in within policy. If delegation is unavailable,
  explain the limitation and offer independent sign-in. Never copy rotating credentials between profiles
  or fall back to another account silently.
- **Revocation.** Block new requests immediately, cancel active delegated calls and streams, and persist
  revocations before attempting replacement grants. Reject stale retries and fail closed on unverifiable
  policy. Show persistence failures. Recheck policy after restart and before reconnecting a guest.

T3 controls delegated capabilities. A workload with Docker administration rights may access other workloads
inside that sandbox. Separately supplied credentials and reachable network services require their own controls.
Use separate sandboxes where developers need a stronger boundary.

## Kits and application networking

A team can publish a versioned infrastructure Kit with its tools, certificates, metrics collector and dashboard.
A host CLI or optional skill can fetch shared or personal Kits. Kit authoring, composition, registry management,
updates and service supervision stay outside T3. A Kit can bring up Grafana and Prometheus at stable private
addresses. Applications use their usual IP configuration regardless of where those services run.

![Two private sandbox subnets share one outbound LAN identity. Internal traffic is open and a separate rule controls access between the two subnets.](./images/sandbox-network.svg)

**Target topology.** Allocate non-overlapping private ranges per sandbox. Check for collisions with local
Docker, LAN and VPN routes. Share one outbound gateway using the host's existing LAN address. Devcontainers
consume no LAN leases. Allow package downloads and general internet access by default within the host's
approved policy. Never widen a host policy during setup. Allow all intra-sandbox traffic. Default to denying
LAN ingress, private LAN destinations and cross-sandbox traffic, with explicit directional exceptions by
subnet, host, port and protocol. For example, allow Test to query only Studio's metrics endpoint.

**Feasibility boundary.** Docker documents [isolated sandbox networks and proxied outbound traffic](https://docs.docker.com/sandboxes/security/isolation/).
A shared outbound address alone does not provide routed connectivity. Validate private addressing, a common
NAT gateway and conditional routes separately. Prefer an external network implementation with a small T3
integration. If unavailable, expose native isolation and mark custom routes unsupported. Do not claim a
policy is enforced until both allowed and denied paths have been tested.

T3 must neither require nor configure Tailscale for transport, discovery or routing. A sandbox can run its
own Tailscale client for workload access. Verify compatibility with the selected network and Docker policy.
Keep application networking independent of T3 pairing and orchestration.

## Lifecycle and data ownership

| Event                           | Expected behavior                                                                                          |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Close a thread or leave it idle | Leave runtimes running. No idle shutdown.                                                                  |
| Quit and reopen Desktop         | Leave workloads running and reconnect to verified instances.                                               |
| Stop one devcontainer           | Persist the explicit stop. Keep its project and thread list visible.                                       |
| Stop a sandbox                  | Record running children before stopping them. Keep the parent stopped across reboots.                      |
| Start that sandbox              | Start the parent, wait for Kit readiness, restore only the recorded children and reconnect routes.         |
| Open Desktop after reboot       | Restore the previously running set in dependency order. Limit concurrency and retry failures individually. |
| Remove a sandbox                | Disconnect routes and revoke grants. Offer data deletion as a separate, explicit operation.                |

Record successful starts, explicit stops and observed external changes durably. Distinguish host reboot from
an intentional stop while Desktop was closed. Reconcile with Docker before launching. If intent is ambiguous,
show the stopped state and offer resume. Never recreate a missing instance automatically. Restore tabs,
thread history, selected projects, grants and port mappings. Interrupted commands need an explicit outcome
or recovery action. Restoring a tab must never replay a command.

Persist the **entire sandbox home** per logical sandbox with documented, configurable exclusions for caches,
temporary files, sockets and runtime locks. Keep sandbox-owned repositories, uncommitted changes, dotfiles,
`.claude`, `.codex` and T3 state. Host mounts remain owned by the host. Inventory nested container homes,
Docker volumes, Kit data and T3 databases outside the sandbox home separately. Keep desktop secrets in
desktop storage. Protect independent guest credentials in their owning environment.

Before rebuild, show what will survive, quiesce writers, verify a recoverable backup and retain the previous
runtime or recovery data until validation succeeds. Block destructive replacement when persistence cannot
be verified. Rebind a changed identity only through a verified replacement operation. A matching name is
insufficient to inherit grants. An explicit reset lists the data to be discarded.

## Delivery plan

Each row is a proposed reviewable change. Validate storage and provider constraints early. Keep unsupported
features unavailable until their checks pass. Existing standalone workflows must remain usable throughout.

| Step                    | Change                                                                                                                                | Evidence required for review                                                                                                                       |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0 · Feasibility         | Use disposable fixtures to test installed Kit selection, nested Docker, host mounts, persistent storage and delegated authentication. | Record supported versions, missing capabilities and failure behavior. Preserve existing runtimes and policies.                                     |
| 1 · Environment tree    | Add parent metadata, capability negotiation, route resolution, authorization and sidebar grouping.                                    | A three-level fixture routes files, terminals and a supervised request. Reject cycles, wrong identities and privilege escalation.                  |
| 2 · Sandbox lifecycle   | Select an existing Kit, create or attach, persist identity and running state, start and stop manually.                                | Reopen after reboot with one running and one stopped sandbox. Verify no duplicate runtime or unexpected start.                                     |
| 3 · Projects            | Add both storage modes, configuration selection, container reuse, folder projects and nested forwards.                                | Open the same checkout twice. Verify one container, correct command location, working file links and preserved changes.                            |
| 4 · Delegation          | Extend account selection, host MCP, GitHub and orchestration across verified hops.                                                    | Test sibling isolation, active revocation, offline parents, failed writes, token rotation and independent sign-in.                                 |
| 5 · Recovery            | Add rebuild, backup verification, restore and separate data deletion.                                                                 | Inject a failed rebuild. Recover uncommitted edits, home files, volume data and thread history without restoring revoked access.                   |
| 6 · Optional networking | Integrate externally supplied routes where supported.                                                                                 | Confirm one LAN identity, internet downloads, internal reachability, denied paths and a single permitted exception. Verify T3 works without a VPN. |

Use additive contracts and a reversible catalog migration. Keep the original direct connection path for
existing entries. Gate new creation and routing independently so rollback can disable new work without
deleting guest data. Test supported client surfaces per [client parity](./18_client-parity.md), including
read-only or unavailable states where host-local controls require Desktop. Include translations, keyboard
navigation and accessible environment labels in each UI change.

**End-to-end acceptance.** From a fresh desktop profile, select a preinstalled Kit, create Studio, mount one
checkout, clone another and open one as a devcontainer and one as a folder. Attach a second devcontainer.
Verify the two containers can reach the Kit's metrics endpoint. Grant only one agent supervised Lab access,
exercise it, then revoke it during a call. Stop one container, reboot and reopen Desktop. Confirm the expected
running set, thread history, project data and revocation without manual pairing repairs or network changes.
