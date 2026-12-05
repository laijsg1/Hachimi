--------------------------- MODULE CdpDirectFence ---------------------------
EXTENDS Naturals
CONSTANT Fault
Scopes == {"A", "B"}
None == "none"

VARIABLES workerPhase, daemonFence, fencedScopeId, pendingFencedScopeId,
          browserWideFence, browserMode, humanInput, leaseState, leaseTarget,
          idleTimerArmed

fence == <<daemonFence, fencedScopeId, pendingFencedScopeId, browserWideFence>>
lease == <<leaseState, leaseTarget>>
browser == <<browserMode, idleTimerArmed>>
vars == <<workerPhase, fence, lease, browser, humanInput>>
ClearInput == [phase |-> None, scope |-> None]

Init ==
  /\ workerPhase = [s \in Scopes |-> "idle"]
  /\ daemonFence = "open" /\ fencedScopeId = None /\ pendingFencedScopeId = None
  /\ browserWideFence = FALSE /\ browserMode = "headless" /\ idleTimerArmed = FALSE
  /\ leaseState = None /\ leaseTarget = None /\ humanInput = ClearInput

WorkerRequest(s) ==
  /\ workerPhase[s] = "idle"
  /\ workerPhase' = [workerPhase EXCEPT ![s] = "waiting"]
  /\ UNCHANGED <<fence, lease, browser, humanInput>>

WorkerAdmit(s) ==
  /\ workerPhase[s] = "waiting" /\ daemonFence # "cdp_suspended"
  /\ ~browserWideFence /\ s \notin {fencedScopeId, pendingFencedScopeId}
  /\ workerPhase' = [workerPhase EXCEPT ![s] = "admitted"]
  \* 'sent' records a dispatch, which completed before this admission.
  /\ humanInput' = IF humanInput.phase = "sent" THEN ClearInput ELSE humanInput
  /\ UNCHANGED <<fence, lease, browser>>

WorkerFinish(s) ==
  /\ workerPhase[s] = "admitted"
  /\ workerPhase' = [workerPhase EXCEPT ![s] = "idle"]
  /\ UNCHANGED <<fence, lease, browser, humanInput>>

AcquireTakeover(s) ==
  /\ leaseState = None /\ daemonFence = "open" /\ workerPhase[s] # "admitted"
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

HumanSend ==
  /\ humanInput.phase = "verifying"
  /\ Fault = "inputOverlap" \/ (daemonFence = "fenced" /\ leaseState = "connected"
                              /\ humanInput.scope = leaseTarget /\ (browserWideFence \/ fencedScopeId = leaseTarget))
  /\ humanInput' = [humanInput EXCEPT !.phase = "sent"]
  /\ UNCHANGED <<workerPhase, lease, fence, browser>>

Unfence ==
  /\ leaseState \in {"connected", "grace"}
  /\ daemonFence' = "open" /\ fencedScopeId' = None /\ leaseState' = None /\ leaseTarget' = None
  /\ UNCHANGED <<workerPhase, pendingFencedScopeId, browserWideFence, browser, humanInput>>

HeadedSwitch ==
  /\ leaseState = None /\ daemonFence = "open" /\ browserMode = "headless"
  /\ \A s \in Scopes : workerPhase[s] # "admitted"
  /\ browserMode' = "headed" /\ idleTimerArmed' = TRUE /\ browserWideFence' = TRUE
  /\ UNCHANGED <<workerPhase, daemonFence, fencedScopeId, pendingFencedScopeId, lease, humanInput>>

HeadedIdleFire ==
  /\ browserMode = "headed" /\ idleTimerArmed /\ daemonFence # "cdp_suspended"
  /\ Fault = "idleKill" \/ daemonFence # "fenced"
  /\ browserMode' = "headless" /\ idleTimerArmed' = FALSE /\ browserWideFence' = FALSE
  /\ daemonFence' = "open" /\ fencedScopeId' = None /\ pendingFencedScopeId' = None
  /\ UNCHANGED <<workerPhase, lease, humanInput>>

ModeSwitchFail ==
  /\ leaseState = None /\ daemonFence = "open"
  /\ daemonFence' = "cdp_suspended" /\ idleTimerArmed' = FALSE
  /\ browserWideFence' = (Fault = "modeWedge")
  /\ UNCHANGED <<workerPhase, lease, browserMode, fencedScopeId, pendingFencedScopeId, humanInput>>

Recover ==
  /\ daemonFence = "cdp_suspended" /\ ~browserWideFence
  /\ daemonFence' = "open" /\ browserWideFence' = (browserMode = "headed")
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
