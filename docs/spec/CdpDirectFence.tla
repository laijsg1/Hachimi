--------------------------- MODULE CdpDirectFence ---------------------------
\* Focused model for cdp-direct headless per-scope fencing, screencast human
\* input, focus rollback, and CDP disconnect recovery.
\* Note: AcquireTakeover is modeled atomically (controlFence's early wake on
\* timeout resets the fence to "open", whereas controlFocus rollback keeps the
\* previous scope fenced without re-draining).
\* Note: WorkerAdmit clears humanInput = "sent" to scope NoHumanInputWorkerOverlap
\* to the synchronous dispatch check (no in-flight human-input drain grace).
EXTENDS Naturals
CONSTANT Fault
Scopes == {"A", "B"}
None == "none"

VARIABLES workerPhase, daemonFence, fencedScopeId, pendingFencedScopeId,
          cdpConnected, humanInput, leaseState, leaseTarget

fence == <<daemonFence, fencedScopeId, pendingFencedScopeId>>
lease == <<leaseState, leaseTarget>>
vars == <<workerPhase, fence, lease, cdpConnected, humanInput>>
ClearInput == [phase |-> None, scope |-> None]

Init ==
  /\ workerPhase = [s \in Scopes |-> "idle"]
  /\ daemonFence = "open" /\ fencedScopeId = None /\ pendingFencedScopeId = None
  /\ cdpConnected = TRUE
  /\ leaseState = None /\ leaseTarget = None /\ humanInput = ClearInput

WorkerRequest(s) ==
  /\ workerPhase[s] = "idle"
  /\ workerPhase' = [workerPhase EXCEPT ![s] = "waiting"]
  /\ UNCHANGED <<fence, lease, cdpConnected, humanInput>>

WorkerAdmit(s) ==
  /\ workerPhase[s] = "waiting" /\ cdpConnected /\ daemonFence # "cdp_suspended"
  /\ s \notin {fencedScopeId, pendingFencedScopeId}
  /\ workerPhase' = [workerPhase EXCEPT ![s] = "admitted"]
  \* 'sent' records a synchronous dispatch that completed before this admission.
  /\ humanInput' = IF humanInput.phase = "sent" THEN ClearInput ELSE humanInput
  /\ UNCHANGED <<fence, lease, cdpConnected>>

WorkerFinish(s) ==
  /\ workerPhase[s] = "admitted"
  /\ workerPhase' = [workerPhase EXCEPT ![s] = "idle"]
  /\ UNCHANGED <<fence, lease, cdpConnected, humanInput>>

AcquireTakeover(s) ==
  /\ leaseState = None /\ cdpConnected /\ daemonFence = "open" /\ workerPhase[s] # "admitted"
  /\ leaseTarget' = s /\ leaseState' = "connected"
  /\ daemonFence' = "fenced" /\ fencedScopeId' = s
  /\ UNCHANGED <<workerPhase, pendingFencedScopeId, cdpConnected, humanInput>>

FocusBegin(s) ==
  /\ leaseState = "connected" /\ s # leaseTarget
  /\ leaseState' = "focusing" /\ pendingFencedScopeId' = s
  /\ fencedScopeId' = IF Fault = "earlyWake" THEN s ELSE fencedScopeId
  /\ UNCHANGED <<workerPhase, daemonFence, leaseTarget, cdpConnected, humanInput>>

FocusCommit ==
  /\ leaseState = "focusing" /\ workerPhase[pendingFencedScopeId] # "admitted"
  /\ leaseState' = "connected" /\ leaseTarget' = pendingFencedScopeId
  /\ fencedScopeId' = pendingFencedScopeId /\ pendingFencedScopeId' = None
  /\ UNCHANGED <<workerPhase, daemonFence, cdpConnected, humanInput>>

FocusTimeout ==
  /\ leaseState = "focusing" /\ workerPhase[pendingFencedScopeId] = "admitted"
  /\ leaseState' = "grace" /\ fencedScopeId' = leaseTarget /\ pendingFencedScopeId' = None
  /\ UNCHANGED <<workerPhase, leaseTarget, daemonFence, cdpConnected, humanInput>>

DisconnectToGrace ==
  /\ leaseState = "connected" /\ leaseState' = "grace"
  /\ UNCHANGED <<workerPhase, leaseTarget, fence, cdpConnected, humanInput>>

ReattachRefocus ==
  /\ leaseState = "grace" /\ leaseTarget = fencedScopeId /\ leaseState' = "connected"
  /\ UNCHANGED <<workerPhase, leaseTarget, fence, cdpConnected, humanInput>>

HumanVerify ==
  /\ leaseState = "connected" /\ humanInput.phase # "verifying"
  /\ humanInput' = [phase |-> "verifying", scope |-> leaseTarget]
  /\ UNCHANGED <<workerPhase, lease, fence, cdpConnected>>

\* Daemon-side assertHumanFence() check (no gateway leaseState dependency).
HumanSend ==
  /\ humanInput.phase = "verifying"
  /\ Fault = "inputOverlap"
     \/ (cdpConnected /\ daemonFence = "fenced" /\ fencedScopeId = humanInput.scope)
  /\ humanInput' = [humanInput EXCEPT !.phase = "sent"]
  /\ UNCHANGED <<workerPhase, lease, fence, cdpConnected>>

Unfence ==
  /\ leaseState \in {"connected", "grace"}
  /\ daemonFence' = "open" /\ fencedScopeId' = None /\ leaseState' = None /\ leaseTarget' = None
  /\ UNCHANGED <<workerPhase, pendingFencedScopeId, cdpConnected, humanInput>>

\* Models local browser unexpected disconnect clearing active fence/lease cleanly.
CdpDisconnect ==
  /\ cdpConnected /\ leaseState = None /\ daemonFence = "open"
  /\ \A s \in Scopes : workerPhase[s] # "admitted"
  /\ cdpConnected' = FALSE /\ daemonFence' = "cdp_suspended"
  /\ UNCHANGED <<workerPhase, fencedScopeId, pendingFencedScopeId, lease, humanInput>>

\* Models ensureBrowserReady() re-launching when disconnected + reconcile opening fence.
Recover ==
  /\ daemonFence = "cdp_suspended" /\ ~cdpConnected
  /\ cdpConnected' = TRUE /\ daemonFence' = "open"
  /\ UNCHANGED <<workerPhase, fencedScopeId, pendingFencedScopeId, lease, humanInput>>

Next ==
  (\E s \in Scopes : WorkerRequest(s) \/ WorkerAdmit(s) \/ WorkerFinish(s) \/ AcquireTakeover(s) \/ FocusBegin(s))
  \/ FocusCommit \/ FocusTimeout \/ DisconnectToGrace \/ ReattachRefocus \/ HumanVerify
  \/ HumanSend \/ Unfence \/ CdpDisconnect \/ Recover

Spec == Init /\ [][Next]_vars /\ WF_vars(Recover)
NoWorkerOnHumanScope == \A s \in Scopes : (leaseState = "connected" /\ leaseTarget = s) => workerPhase[s] # "admitted"
NoHumanInputWorkerOverlap == humanInput.phase = "sent" => workerPhase[humanInput.scope] # "admitted"
Recovery == (daemonFence = "cdp_suspended") ~> (daemonFence = "open")
=============================================================================
