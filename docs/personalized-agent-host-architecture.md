# Agent Host: stock-client ABC architecture

Compatibility baseline: annotated tag `upstream-v2.2.0` (`40d3f5f`, commit `ad965c9`) and the fork's existing DSH ACP shared-channel adapter (`bcf3dcb`). The target is the stock DSH Go client, not a new client, management server or engine. See the [operator guide](../README.md).

## Activation and transport

- The standalone CLI and installed runner both enter `serve`. `personalOptions` supplies `appFeatures: 'ABC'` by default. `--personal off` removes that policy. A direct library caller opts in via `startAgentHost({hub: {appFeatures: 'ABC'}})`; the unconfigured library retains the upstream defaults.
- Neither the default CLI nor the library needs new commands to support the stock app. Preserve the upstream 68 shared command names, v1 request IDs, HTTP/WebSocket endpoints, feed paths, authentication, link operations and lifecycle. A dropped connection only detaches its listeners. No feature starts another web UI.
- `serve --personal <letters>` is a separate test/developer path. It requires explicit `--data` and a loopback listener, enables only those stock features, **and** enables their additional command groups. These actions are available to all authorized callers of this Host, including remote `agentBackends/call` through an existing transport. They are not client permissions. A frame cannot enable a feature. The library flags `personalRoutes`, `routePlanning` and `workRecovery` are boolean-only and independent of `appFeatures`.

## A — startup and route configuration

`AgentHub.#start` returns live sessions before channel work. Before capacity eviction, a new launch checks the selected single binding. Native-only and unbound profiles stay native; Pi's multiple providers are not treated as one binding. A shared entry must be unique, have a usable local credential, and fit the chosen backend. Reuse the registry's endpoint, header, slot, extra environment and fallback-list validators. DSH also needs a model and compatible protocol/auth pairing. Do not adopt profiles or probe the network during this check.

An otherwise valid cold gateway may be started by the ordinary gateway sync. After asynchronous launch preparation, check the binding, transport and fitness again immediately before backend open. Do not rewrite the user's active selection. This is not a lock on other processes, a remote health check or a guarantee that an account has quota. Existing gateway policies remain separate from personal recommendations.

The extra [route commands](../README.md#个人路由实验能力) use `routeId`, not the transport `id`, and one serialized `RouteStore` per Host. A missing/null `expectedUpdatedAt` on save is create-only. The Host allocates increasing versions and atomically persists a high-water mark across deletion, clock rollback and restart. A stale writer must re-read the row and seek a new decision. Store only non-secret metadata; never write credentials to the routing file. Route inspection can show a version even if the channel failed. This registry does not override the launch selection.

## B — suggestions without an automatic switch

`AgentHub.capabilities` decorates existing `models.options[].description` only. No new options, ranking changes, model changes or prompt analysis. Only the single shared binding observed at launch and still current is eligible. `model-hints.js` maps explicit note syntax and known capability names to a fixed label dictionary. A usable note wins, then the first eligible stored preference for each use. A model must be declared by that channel and offered in this session. For DSH match the exact shared provider/model tuple, not the display label or any other provider's model of the same name. Ignore unsupported tags and do not copy arbitrary notes onto cards. An unreadable preference store must not disable the ordinary picker.

The extra [planning commands](../README.md#按用途推荐只读实验) use explicit task tags (all required), optional ordered IDs and an optional minimum declared context. No price or performance claims are derived from policy limits. `route-recheck` pins backend, version and transport, then re-reads the version after asynchronous inspection. A check is not a launch authorization, a channel reservation or a fallback instruction.

## C — resume versus attach

The stock client's `attach` and preview never create a process. A new `open` requesting a resume goes through the normal opening queue; a live instance stays live and is never silently replaced. Fence attachment and feed snapshots by instance, including after asynchronous capability discovery. Concurrent wakes of the same session share the live result. The Host never submits a prompt while reconnecting.

`recent-work.json` is a bounded FIFO refreshed by successful client opens of Claude, Codex and DSH ACP. It stores at most 256 triples of SHA-256 equality checks for backend/session, absolute directory, and channel (source, ID, transport or null). It stores neither raw paths, IDs, chat text, titles, keys nor submission receipts. Hashes are not encryption. Unknown, old or retired references have no past binding to compare; they use the normal launch with a returned identity/folder check for these backends. A damaged index blocks a protected resume and is not silently overwritten. An unrecordable new session can still run; a write failure produces a generic warning.

For a known offline session, refuse a mismatching supplied folder or channel. Claude/Codex use native catalog information and recheck it before launch. DSH ACP with a matched explicit folder uses that reference and verifies the returned identity and directory, without starting another process to list all projects. Without a supplied folder DSH requires a discoverable catalog match. Refuse capacity eviction on a guarded resume. Do not apply a remembered permission override in that path. The index cannot detect all changes within the same channel, native account or model configuration. It cannot restore an interrupted process's in-memory queue.

The five extra [bookmark commands](../README.md#断线续接实验能力) instead use explicit `work-track`, an independent `work-index.json` (256 items), and `work-check` / `work-recover`. One current decision per item, single-use, 60 seconds. The work check never grants new authority. A real attach returns a normal session snapshot, which may contain private content. Probes are bounded to four outstanding calls, including timed-out helpers, with a 15-second response deadline per call. Never turn a failed attach into an implicit wake or retry acknowledged/uncertain input.

## Upgrade checks

Compare shared command names to the extracted tag, not another source checkout. Re-run all Node tests after changing `hub.js`, channel adapters, CLI or service packaging. Include the real CLI WebSocket handshake, a fresh DSH ACP profile with loopback test providers, cross-Host resume, lost connection, channel drift and stale decisions. A protocol test is not a physical-device UI test. Do not change the official version comparison, credentials, program installation or a running profile as part of the tests.
