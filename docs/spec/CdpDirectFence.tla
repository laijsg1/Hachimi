--------------------------- MODULE CdpDirectFence ---------------------------
\* Focused model for cdp-direct per-scope fencing, screencast human input,
\* headed idle timer, and mode-switch failure recovery.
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
          browserWideFence, browserMode, cdpConnected, humanInput,
          leaseState, leaseTarget, idleTimerArmed

fence == <<daemonFence, fencedScopeId, pendingFencedScopeId, browserWideFence>>
lease == <<leaseState, leaseTarget>>
browser == <<browserMode, cdpConnected, idleTimerArmed>>
vars == <<workerPhase, fence, lease, browser, humanInput>>
ClearInput == [phase |-> None, scope |-> None]

Init ==
  /\ workerPhase = [s \in Scopes |-> "idle"]
  /\ daemonFence = "open" /\ fencedScopeId = None /\ pendingFencedScopeId = None
  /\ browserWideFence = FALSE /\ browserMode = "headless" /\ cdpConnected = TRUE
  /\ idleTimerArmed = FALSE
  /\ leaseState = None /\ leaseTarget = None /\ humanInput = ClearInput

WorkerRequest(s) ==
  /\ workerPhase[s] = "idle"
  /\ workerPhase' = [workerPhase EXCEPT ![s] = "waiting"]
  /\ UNCHANGED <<fence, lease, browser, humanInput>>

WorkerAdmit(s) ==
  /\ workerPhase[s] = "waiting" /\ cdpConnected /\ daemonFence # "cdp_suspended"
  /\ ~browserWideFence /\ s \notin {fencedScopeId, pendingFencedScopeId}
  /\ workerPhase' = [workerPhase EXCEPT ![s] = "admitted"]
  \* 'sent' records a synchronous dispatch that completed before this admission.
  /\ humanInput' = IF humanInput.phase = "sent" THEN ClearInput ELSE humanInput
  /\ UNCHANGED <<fence, lease, browser>>

WorkerFinish(s) ==
  /\ workerPhase[s] = "admitted"
  /\ workerPhase' = [workerPhase EXCEPT ![s] = "idle"]
  /\ UNCHANGED <<fence, lease, browser, humanInput>>

AcquireTakeover(s) ==
  /\ leaseState = None /\ cdpConnected /\ daemonFence = "open" /\ workerPhase[s] # "admitted"
  /\ leaseTarget' = s /\ leaseState' = "connected"
  /\ daemonFence' = "fenced" /\ fencedScopeId' = s
  /\ UNCHANGED <<workerPhase, pendingFencedScopeId, browserWideFence, browser, humanInput>>

FocusBegin(s) ==
  /\ leaseState = "connected" /\ s # leaseTarget
  /\ leaseState' = "focusing" /\ pendingFencedScopeId' = s
  /\ fencedScopeId' = IF Fault = "earlyWake" THEN s ELSE fencedScopeId
  /\ UNCHANGED <<workerPhase, daemonFence, browserWideFence, leaseTarget, browser, humanInput>>

FocusCommit ==
  /\ leaseState = "focusing" /\ workerPhase[pendingFencedScopeId] # "admitted"
  /\ leaseState' = "connected" /\ leaseTarget' = pendingFencedScopeId
  /\ fencedScopeId' = pendingFencedScopeId /\ pendingFencedScopeId' = None
  /\ UNCHANGED <<workerPhase, daemonFence, browserWideFence, browser, humanInput>>

FocusTimeout ==
  /\ leaseState = "focusing" /\ workerPhase[pendingFencedScopeId] = "admitted"
  /\ leaseState' = "grace" /\ fencedScopeId' = leaseTarget /\ pendingFencedScopeId' = None
  /\ UNCHANGED <<workerPhase, leaseTarget, daemonFence, browserWideFence, browser, humanInput>>

DisconnectToGrace ==
  /\ leaseState = "connected" /\ leaseState' = "grace"
  /\ UNCHANGED <<workerPhase, leaseTarget, fence, browser, humanInput>>

ReattachRefocus ==
  /\ leaseState = "grace" /\ leaseTarget = fencedScopeId /\ leaseState' = "connected"
  /\ UNCHANGED <<workerPhase, leaseTarget, fence, browser, humanInput>>

HumanVerify ==
  /\ leaseState = "connected" /\ humanInput.phase # "verifying"
  /\ humanInput' = [phase |-> "verifying", scope |-> leaseTarget]
  /\ UNCHANGED <<workerPhase, lease, fence, browser>>

\* Daemon-side assertHumanFence() check (no gateway leaseState dependency).
HumanSend ==
  /\ humanInput.phase = "verifying"
  /\ Fault = "inputOverlap"
     \/ (cdpConnected /\ daemonFence = "fenced"
         /\ (browserWideFence \/ fencedScopeId = humanInput.scope))
  /\ humanInput' = [humanInput EXCEPT !.phase = "sent"]
  /\ UNCHANGED <<workerPhase, lease, fence, browser>>

Unfence ==
  /\ leaseState \in {"connected", "grace"}
  /\ daemonFence' = "open" /\ fencedScopeId' = None /\ leaseState' = None /\ leaseTarget' = None
  /\ UNCHANGED <<workerPhase, pendingFencedScopeId, browserWideFence, browser, humanInput>>

HeadedSwitch ==
  /\ leaseState = None /\ cdpConnected /\ daemonFence = "open" /\ browserMode = "headless"
  /\ \A s \in Scopes : workerPhase[s] # "admitted"
  /\ browserMode' = "headed" /\ idleTimerArmed' = TRUE /\ browserWideFence' = TRUE
  /\ UNCHANGED <<workerPhase, daemonFence, fencedScopeId, pendingFencedScopeId, lease, cdpConnected, humanInput>>

HeadedIdleFire ==
  /\ browserMode = "headed" /\ idleTimerArmed /\ cdpConnected /\ daemonFence # "cdp_suspended"
  /\ Fault = "idleKill" \/ daemonFence # "fenced"
  /\ browserMode' = "headless" /\ idleTimerArmed' = FALSE /\ browserWideFence' = FALSE
  /\ daemonFence' = "open" /\ fencedScopeId' = None /\ pendingFencedScopeId' = None
  /\ UNCHANGED <<workerPhase, lease, cdpConnected, humanInput>>

\* Naive modeWedge leaves cdpConnected = TRUE (dead context not cleared) and
\* browserWideFence = TRUE, causing ensureBrowserReady() to return early forever.
ModeSwitchFail ==
  /\ leaseState = None /\ cdpConnected /\ daemonFence = "open"
  /\ daemonFence' = "cdp_suspended" /\ idleTimerArmed' = FALSE
  /\ cdpConnected' = (Fault = "modeWedge")
  /\ browserWideFence' = (Fault = "modeWedge")
  /\ UNCHANGED <<workerPhase, lease, browserMode, fencedScopeId, pendingFencedScopeId, humanInput>>

\* Models ensureBrowserReady() re-launching when disconnected + reconcile opening fence.
Recover ==
  /\ daemonFence = "cdp_suspended" /\ ~cdpConnected /\ ~browserWideFence
  /\ cdpConnected' = TRUE /\ daemonFence' = "open"
  /\ browserWideFence' = (browserMode = "headed")
  /\ idleTimerArmed' = (browserMode = "headed")
  /\ UNCHANGED <<workerPhase, lease, browserMode, fencedScopeId, pendingFencedScopeId, humanInput>>

Next ==
  (\E s \in Scopes : WorkerRequest(s) \/ WorkerAdmit(s) \/ WorkerFinish(s) \/ AcquireTakeover(s) \/ FocusBegin(s))
  \/ FocusCommit \/ FocusTimeout \/ DisconnectToGrace \/ ReattachRefocus \/ HumanVerify
  \/ HumanSend \/ Unfence \/ HeadedSwitch \/ HeadedIdleFire \/ ModeSwitchFail \/ Recover

Spec == Init /\ [][Next]_vars /\ WF_vars(Recover)
NoWorkerOnHumanScope == \A s \in Scopes : (leaseState = "connected" /\ leaseTarget = s) => workerPhase[s] # "admitted"
NoHumanInputWorkerOverlap == humanInput.phase = "sent" => workerPhase[humanInput.scope] # "admitted"
NoFenceDroppedByIdle == leaseState # None => daemonFence = "fenced"
NoPermanentWideFenceWedge == daemonFence = "cdp_suspended" => ENABLED Recover
Recovery == (daemonFence = "cdp_suspended") ~> (daemonFence = "open")
=============================================================================
