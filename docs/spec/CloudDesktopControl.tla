------------------------- MODULE CloudDesktopControl -------------------------
(*
Formal concurrency specification (v3) for Hachimi's single-desktop, multi-window
cloud browser controller (Gateway DesktopLease + VNC RfbInputGate + Desk Daemon).

Grounded in empirical Linux Xtigervnc + Openbox + Chrome/158 measurements:
  P1. Background CDP clicks/navigations can raise that Chrome window and steal
      _NET_ACTIVE_WINDOW even with Openbox <focusNew>no</focusNew>.
  P2. An open VNC takeover path delivers RFB keystrokes to xFocused.
  P3. Target.createTarget({newWindow:true, background:true}) preserves xFocused;
      serialized data-URL bootstrap marker correlation binds (browserEpoch,
      cdpWindowId) <-> X11 XID even across identically titled windows and
      concurrent competing window creations.
  P4. Page.bringToFront() switches _NET_ACTIVE_WINDOW and keyboard delivery.
  P5. Desktop supervisor (`wait -n`) tears down the desktop group on Chrome
      exit (design assumption verified in Slice 4), while CDP-only disconnects
      can occur while Xvnc still lives and must independently close inputGate.

Key v3 upgrades closing all Round 3 sign-off gates:
  - Single daemon authority with monotonic controllerEpoch (gateway succession),
    controlSeq (orders fence/focus/unfence across same-lease switches),
    grantGen/scopeInc (rejects stale grant revoke/close), and cdpConnected.
  - Explicit ticket burn (consumed) separated from socket attachment (connected),
    plus independent monotonic socketGen and disconnectTimerGen per lease.
  - Distinct dispatch vs physical effect steps for Worker clicks, Vault fill vs
    submit, and Focus apply vs observation, carrying refGen and takeoverGen.
  - Mode-independent effect observers + 8 targeted single-fault negative controls
    + 4 fast exhaustive Fixed configs (including HealthyAcquireSucceeds!).
*)

EXTENDS Naturals, FiniteSets

CONSTANTS
  Fault,            \* "none" | "unfenced_bg" | "stale_unfence" | "stale_focus"
                    \* | "stale_gateway" | "consume_attach_race" | "same_lease_timer"
                    \* | "vault_race" | "moved_or_stale_ref" | "view_focus_race"
  AllowAbort,       \* BOOLEAN: FALSE in Fixed_Progress to prove healthy acquire succeeds
  AllowRestart,     \* BOOLEAN: enables ChromeRestart / CdpDisconnect / GatewaySuccession
  AllowViewFocus,   \* BOOLEAN: enables read-only ViewFocusBegin in ViewFocus configs
  Devices,          \* {"d1"} or {"d1","d2"}
  WorkerScopes,     \* {"A"} or {"A","B"}
  Targets,          \* {"t1"} or {"t1","t2"}
  MaxLeaseId,       \* 1..2
  MaxEpoch,         \* 1..2 (browserEpoch / controllerEpoch)
  MaxSeq,           \* 2..3 (controlSeq / timerGen / socketGen / refGen / docEpoch)
  MaxTargetInc      \* 1..2

AllScopes == {"main"} \cup WorkerScopes
TargetOrMain == {"main"} \cup Targets
None == "none"
MaxGen == IF MaxSeq > 2 THEN 2 ELSE MaxSeq

VARIABLES
  \* --- Physical Chrome / X11 / CDP state ---
  daemonEpoch,         \* 1..MaxEpoch (browser incarnation)
  cdpConnected,        \* BOOLEAN (can drop independently while Xvnc lives!)
  cdpDropped,          \* BOOLEAN (bounds CDP-only drop/reconnect cycle to 1)
  targetOwner,         \* [Targets -> {"free", "main"} \cup WorkerScopes]
  targetInc,           \* [Targets -> 0..MaxTargetInc]
  targetDoc,           \* [Targets -> 1..MaxSeq]
  targetRefGen,        \* [Targets -> 0..MaxSeq]
  xFocused,            \* TargetOrMain

  \* --- Single Daemon control authority ---
  daemonCtrlEpoch,     \* 1..MaxEpoch (active gateway incarnation recognized by daemon)
  daemonControlSeq,    \* 0..MaxSeq (highest accepted control sequence)
  daemonFence,         \* "open" | "fenced"
  daemonFenceOwner,    \* 0..MaxLeaseId
  daemonFenceEpoch,    \* 0..MaxEpoch
  daemonFenceCtrlEp,   \* 0..MaxEpoch
  takeoverGen,         \* 0..MaxLeaseId (monotonic counter bumped on every takeover)
  scopeGrantGen,       \* [WorkerScopes -> 1..MaxSeq]

  \* --- Split Worker dispatch -> effect & Vault inspect -> fill -> submit ---
  workerPhase,         \* [WorkerScopes -> {"idle", "dispatched", "vault_submitting"}]
  workerTarget,        \* [WorkerScopes -> Targets \cup {None}]
  workerCapInc,        \* [WorkerScopes -> 0..MaxTargetInc]
  workerCapRef,        \* [WorkerScopes -> 0..MaxSeq]
  workerCapDoc,        \* [WorkerScopes -> 0..MaxSeq]
  workerCapGrant,      \* [WorkerScopes -> 0..MaxSeq]
  workerCapEpoch,      \* [WorkerScopes -> 0..MaxEpoch]
  vaultToken,          \* {} or {<<s, t, inc, doc, epoch, tGen, gGen>>} (optimistic, no lock)

  \* --- Asynchronous delayed control messages in flight ---
  pendingUnfence,      \* {} or {<<ctrlEp, leaseId, brEp, seq>>}
  pendingFocus,        \* {} or {<<ctrlEp, mode, leaseId, dst, brEp, seq>>}
  pendingReconcile,    \* {} or {<<ctrlEp>>}

  \* --- Gateway Lease, Ticket Burn, Socket Attach, Independent Timer/Socket Gens ---
  gwCtrlEpoch,         \* 1..MaxEpoch (current live gateway incarnation)
  gwBrowserEpoch,      \* 1..MaxEpoch (gateway's reconciled browser epoch)
  gwControlSeq,        \* 0..MaxSeq
  principalActive,     \* [Devices -> BOOLEAN]
  leaseState,          \* "none"|"acquiring"|"ticketed"|"consumed"|"connected"|"switching"|"grace"
  leaseId,             \* 0..MaxLeaseId
  leaseDevice,         \* Devices \cup {None}
  leaseTarget,         \* TargetOrMain \cup {None}
  leaseExpectedOwner,  \* AllScopes \cup {None}
  leaseExpectedInc,    \* 0..MaxTargetInc
  pendingTarget,       \* TargetOrMain \cup {None}
  pendingSwitchSeq,    \* 0..MaxSeq
  vncConnected,        \* BOOLEAN
  activeSocketGen,     \* 0..MaxSeq
  staleSocketGen,      \* 0..MaxSeq (older socket detach callback in flight)
  activeTimerGen,      \* 0..MaxSeq (distinct per disconnect, NOT equal to leaseId!)
  staleTimerGen,       \* 0..MaxSeq (older disconnect grace timer in flight)
  inputGate,           \* "closed" | "open"
  staleRelease,        \* {} or {<<d, oldLeaseId>>}

  \* --- Independent effect-based safety observers ---
  realOverlapViolated, \* Actual Worker effect overlapped open human input
  staleUnfenceViolated,\* Old unfence opened a newer active fence
  staleFocusViolated,  \* Reversed/stale switch overwrote newer focus under same lease
  staleGwViolated,     \* Old gateway reconcile displaced newer gateway control
  attachRaceViolated,  \* Input opened after revoke/move/restart between consume & attach
  sameLeaseTimerViol,  \* Old timer/detach under same lease cleared newer socket/grace
  vaultViolated,       \* Vault fill after takeover/reload OR submit after navigation/move
  effectViolated       \* Worker effect landed on moved target / stale ref / old grant

vars == <<
  daemonEpoch, cdpConnected, cdpDropped, targetOwner, targetInc, targetDoc, targetRefGen, xFocused,
  daemonCtrlEpoch, daemonControlSeq, daemonFence, daemonFenceOwner, daemonFenceEpoch,
  daemonFenceCtrlEp, takeoverGen, scopeGrantGen,
  workerPhase, workerTarget, workerCapInc, workerCapRef, workerCapDoc, workerCapGrant, workerCapEpoch,
  vaultToken, pendingUnfence, pendingFocus, pendingReconcile,
  gwCtrlEpoch, gwBrowserEpoch, gwControlSeq, principalActive,
  leaseState, leaseId, leaseDevice, leaseTarget, leaseExpectedOwner, leaseExpectedInc,
  pendingTarget, pendingSwitchSeq, vncConnected, activeSocketGen, staleSocketGen,
  activeTimerGen, staleTimerGen, inputGate, staleRelease,
  realOverlapViolated, staleUnfenceViolated, staleFocusViolated, staleGwViolated,
  attachRaceViolated, sameLeaseTimerViol, vaultViolated, effectViolated
>>

-----------------------------------------------------------------------------
(* Helpers *)

AllWorkersIdle == \A s \in WorkerScopes : workerPhase[s] = "idle"
TakeoverActive == leaseState \in {"acquiring", "ticketed", "consumed", "connected", "switching", "grace"}
TargetAlive(x) == (x = "main") \/ (x \in Targets /\ targetOwner[x] /= "free")
OwnerOf(x) == IF x = "main" THEN "main" ELSE targetOwner[x]
IncOf(x) == IF x = "main" THEN 0 ELSE targetInc[x]

AdmissionAllowed(s) ==
  /\ cdpConnected
  /\ IF Fault = "unfenced_bg"
     THEN ~(leaseState \in {"acquiring", "ticketed", "consumed", "connected", "switching"}
            /\ leaseTarget \in Targets /\ targetOwner[leaseTarget] = s)
     ELSE daemonFence = "open"

-----------------------------------------------------------------------------
(* Initial State *)

Init ==
  /\ daemonEpoch = 1
  /\ cdpConnected = TRUE
  /\ cdpDropped = FALSE
  /\ targetOwner = [t \in Targets |-> "free"]
  /\ targetInc = [t \in Targets |-> 0]
  /\ targetDoc = [t \in Targets |-> 1]
  /\ targetRefGen = [t \in Targets |-> 0]
  /\ xFocused = "main"
  /\ daemonCtrlEpoch = 1
  /\ daemonControlSeq = 0
  /\ daemonFence = "open"
  /\ daemonFenceOwner = 0
  /\ daemonFenceEpoch = 0
  /\ daemonFenceCtrlEp = 0
  /\ takeoverGen = 0
  /\ scopeGrantGen = [s \in WorkerScopes |-> 1]
  /\ workerPhase = [s \in WorkerScopes |-> "idle"]
  /\ workerTarget = [s \in WorkerScopes |-> None]
  /\ workerCapInc = [s \in WorkerScopes |-> 0]
  /\ workerCapRef = [s \in WorkerScopes |-> 0]
  /\ workerCapDoc = [s \in WorkerScopes |-> 0]
  /\ workerCapGrant = [s \in WorkerScopes |-> 0]
  /\ workerCapEpoch = [s \in WorkerScopes |-> 0]
  /\ vaultToken = {}
  /\ pendingUnfence = {}
  /\ pendingFocus = {}
  /\ pendingReconcile = {}
  /\ gwCtrlEpoch = 1
  /\ gwBrowserEpoch = 1
  /\ gwControlSeq = 0
  /\ principalActive = [d \in Devices |-> TRUE]
  /\ leaseState = "none"
  /\ leaseId = 0
  /\ leaseDevice = None
  /\ leaseTarget = None
  /\ leaseExpectedOwner = None
  /\ leaseExpectedInc = 0
  /\ pendingTarget = None
  /\ pendingSwitchSeq = 0
  /\ vncConnected = FALSE
  /\ activeSocketGen = 0
  /\ staleSocketGen = 0
  /\ activeTimerGen = 0
  /\ staleTimerGen = 0
  /\ inputGate = "closed"
  /\ staleRelease = {}
  /\ realOverlapViolated = FALSE
  /\ staleUnfenceViolated = FALSE
  /\ staleFocusViolated = FALSE
  /\ staleGwViolated = FALSE
  /\ attachRaceViolated = FALSE
  /\ sameLeaseTimerViol = FALSE
  /\ vaultViolated = FALSE
  /\ effectViolated = FALSE

-----------------------------------------------------------------------------
(* 1. Worker Target Ownership, Split Dispatch -> Effect, Optimistic Vault -> Submit *)

WorkerCreateTarget(s, t) ==
  /\ s \in WorkerScopes /\ t \in Targets
  /\ targetOwner[t] = "free"
  /\ targetInc[t] < MaxTargetInc
  /\ workerPhase[s] = "idle"
  /\ AdmissionAllowed(s)
  /\ targetOwner' = [targetOwner EXCEPT ![t] = s]
  /\ targetInc' = [targetInc EXCEPT ![t] = targetInc[t] + 1]
  /\ targetDoc' = [targetDoc EXCEPT ![t] = 1]
  /\ targetRefGen' = [targetRefGen EXCEPT ![t] = 1]
  /\ UNCHANGED <<
       daemonEpoch, cdpConnected, cdpDropped, xFocused,
       daemonCtrlEpoch, daemonControlSeq, daemonFence, daemonFenceOwner, daemonFenceEpoch,
       daemonFenceCtrlEp, takeoverGen, scopeGrantGen,
       workerPhase, workerTarget, workerCapInc, workerCapRef, workerCapDoc, workerCapGrant, workerCapEpoch,
       vaultToken, pendingUnfence, pendingFocus, pendingReconcile,
       gwCtrlEpoch, gwBrowserEpoch, gwControlSeq, principalActive,
       leaseState, leaseId, leaseDevice, leaseTarget, leaseExpectedOwner, leaseExpectedInc,
       pendingTarget, pendingSwitchSeq, vncConnected, activeSocketGen, staleSocketGen,
       activeTimerGen, staleTimerGen, inputGate, staleRelease,
       realOverlapViolated, staleUnfenceViolated, staleFocusViolated, staleGwViolated,
       attachRaceViolated, sameLeaseTimerViol, vaultViolated, effectViolated
     >>

\* Resnapshot advances targetRefGen (invalidating any caller holding an older ref!).
WorkerResnapshot(s, t) ==
  /\ s \in WorkerScopes /\ t \in Targets
  /\ targetOwner[t] = s
  /\ targetRefGen[t] < MaxGen
  /\ workerPhase[s] = "idle"
  /\ AdmissionAllowed(s)
  /\ targetRefGen' = [targetRefGen EXCEPT ![t] = targetRefGen[t] + 1]
  /\ UNCHANGED <<
       daemonEpoch, cdpConnected, cdpDropped, targetOwner, targetInc, targetDoc, xFocused,
       daemonCtrlEpoch, daemonControlSeq, daemonFence, daemonFenceOwner, daemonFenceEpoch,
       daemonFenceCtrlEp, takeoverGen, scopeGrantGen,
       workerPhase, workerTarget, workerCapInc, workerCapRef, workerCapDoc, workerCapGrant, workerCapEpoch,
       vaultToken, pendingUnfence, pendingFocus, pendingReconcile,
       gwCtrlEpoch, gwBrowserEpoch, gwControlSeq, principalActive,
       leaseState, leaseId, leaseDevice, leaseTarget, leaseExpectedOwner, leaseExpectedInc,
       pendingTarget, pendingSwitchSeq, vncConnected, activeSocketGen, staleSocketGen,
       activeTimerGen, staleTimerGen, inputGate, staleRelease,
       realOverlapViolated, staleUnfenceViolated, staleFocusViolated, staleGwViolated,
       attachRaceViolated, sameLeaseTimerViol, vaultViolated, effectViolated
     >>

\* Step 1 (Dispatch): Worker sends click carrying captured (target, inc, refGen, grantGen).
\* Does NOT yet apply the physical click effect!
WorkerDispatch(s, t) ==
  /\ s \in WorkerScopes /\ t \in Targets
  /\ targetOwner[t] = s
  /\ targetRefGen[t] > 0
  /\ workerPhase[s] = "idle"
  /\ AdmissionAllowed(s)
  /\ workerPhase' = [workerPhase EXCEPT ![s] = "dispatched"]
  /\ workerTarget' = [workerTarget EXCEPT ![s] = t]
  /\ workerCapInc' = [workerCapInc EXCEPT ![s] = targetInc[t]]
  /\ workerCapRef' = [workerCapRef EXCEPT ![s] = targetRefGen[t]]
  /\ workerCapGrant' = [workerCapGrant EXCEPT ![s] = scopeGrantGen[s]]
  /\ workerCapEpoch' = [workerCapEpoch EXCEPT ![s] = daemonEpoch]
  /\ UNCHANGED <<
       daemonEpoch, cdpConnected, cdpDropped, targetOwner, targetInc, targetDoc, targetRefGen, xFocused,
       daemonCtrlEpoch, daemonControlSeq, daemonFence, daemonFenceOwner, daemonFenceEpoch,
       daemonFenceCtrlEp, takeoverGen, scopeGrantGen, workerCapDoc,
       vaultToken, pendingUnfence, pendingFocus, pendingReconcile,
       gwCtrlEpoch, gwBrowserEpoch, gwControlSeq, principalActive,
       leaseState, leaseId, leaseDevice, leaseTarget, leaseExpectedOwner, leaseExpectedInc,
       pendingTarget, pendingSwitchSeq, vncConnected, activeSocketGen, staleSocketGen,
       activeTimerGen, staleTimerGen, inputGate, staleRelease,
       realOverlapViolated, staleUnfenceViolated, staleFocusViolated, staleGwViolated,
       attachRaceViolated, sameLeaseTimerViol, vaultViolated, effectViolated
     >>

\* Step 2 (Physical Effect): Daemon executes click on CDP target.
\* Fixed: revalidates real-time owner, inc, refGen, grantGen, epoch, cdpConnected!
\* Fault = "moved_or_stale_ref": skips revalidation, applying click to moved target or stale ref!
WorkerApplyEffect(s) ==
  /\ s \in WorkerScopes
  /\ workerPhase[s] = "dispatched"
  /\ LET t == workerTarget[s]
         valid ==
           /\ cdpConnected
           /\ targetOwner[t] = s
           /\ targetInc[t] = workerCapInc[s]
           /\ targetRefGen[t] = workerCapRef[s]
           /\ scopeGrantGen[s] = workerCapGrant[s]
           /\ daemonEpoch = workerCapEpoch[s]
     IN /\ workerPhase' = [workerPhase EXCEPT ![s] = "idle"]
        /\ workerTarget' = [workerTarget EXCEPT ![s] = None]
        /\ workerCapInc' = [workerCapInc EXCEPT ![s] = 0]
        /\ workerCapRef' = [workerCapRef EXCEPT ![s] = 0]
        /\ workerCapGrant' = [workerCapGrant EXCEPT ![s] = 0]
        /\ workerCapEpoch' = [workerCapEpoch EXCEPT ![s] = 0]
        /\ IF Fault = "moved_or_stale_ref"
           THEN
             \* Applies effect without rechecking owner/refGen!
             /\ xFocused' = IF TargetAlive(t) THEN t ELSE xFocused
             /\ effectViolated' = (effectViolated \/ ~valid)
             /\ realOverlapViolated' = (realOverlapViolated \/ (inputGate = "open"))
           ELSE
             IF valid
             THEN
               \* Axiom P1: physical click raises t and steals xFocused!
               /\ xFocused' = t
               /\ effectViolated' = effectViolated
               /\ realOverlapViolated' = (realOverlapViolated \/ (inputGate = "open"))
             ELSE
               \* Safely aborted at execution time!
               /\ UNCHANGED <<xFocused, effectViolated, realOverlapViolated>>
  /\ UNCHANGED <<
       daemonEpoch, cdpConnected, cdpDropped, targetOwner, targetInc, targetDoc, targetRefGen,
       daemonCtrlEpoch, daemonControlSeq, daemonFence, daemonFenceOwner, daemonFenceEpoch,
       daemonFenceCtrlEp, takeoverGen, scopeGrantGen, workerCapDoc,
       vaultToken, pendingUnfence, pendingFocus, pendingReconcile,
       gwCtrlEpoch, gwBrowserEpoch, gwControlSeq, principalActive,
       leaseState, leaseId, leaseDevice, leaseTarget, leaseExpectedOwner, leaseExpectedInc,
       pendingTarget, pendingSwitchSeq, vncConnected, activeSocketGen, staleSocketGen,
       activeTimerGen, staleTimerGen, inputGate, staleRelease,
       staleUnfenceViolated, staleFocusViolated, staleGwViolated,
       attachRaceViolated, sameLeaseTimerViol, vaultViolated
     >>

\* Optimistic Vault Inspect: releases lane immediately; token binds takeoverGen + grantGen + doc + inc + epoch.
VaultInspect(s, t) ==
  /\ s \in WorkerScopes /\ t \in Targets
  /\ targetOwner[t] = s
  /\ workerPhase[s] = "idle"
  /\ AdmissionAllowed(s)
  /\ vaultToken = {}
  /\ vaultToken' = {<<s, t, targetInc[t], targetDoc[t], daemonEpoch, takeoverGen, scopeGrantGen[s]>>}
  /\ UNCHANGED <<
       daemonEpoch, cdpConnected, cdpDropped, targetOwner, targetInc, targetDoc, targetRefGen, xFocused,
       daemonCtrlEpoch, daemonControlSeq, daemonFence, daemonFenceOwner, daemonFenceEpoch,
       daemonFenceCtrlEp, takeoverGen, scopeGrantGen,
       workerPhase, workerTarget, workerCapInc, workerCapRef, workerCapDoc, workerCapGrant, workerCapEpoch,
       pendingUnfence, pendingFocus, pendingReconcile,
       gwCtrlEpoch, gwBrowserEpoch, gwControlSeq, principalActive,
       leaseState, leaseId, leaseDevice, leaseTarget, leaseExpectedOwner, leaseExpectedInc,
       pendingTarget, pendingSwitchSeq, vncConnected, activeSocketGen, staleSocketGen,
       activeTimerGen, staleTimerGen, inputGate, staleRelease,
       realOverlapViolated, staleUnfenceViolated, staleFocusViolated, staleGwViolated,
       attachRaceViolated, sameLeaseTimerViol, vaultViolated, effectViolated
     >>

VaultTokenDrop ==
  /\ vaultToken /= {}
  /\ vaultToken' = {}
  /\ UNCHANGED <<
       daemonEpoch, cdpConnected, cdpDropped, targetOwner, targetInc, targetDoc, targetRefGen, xFocused,
       daemonCtrlEpoch, daemonControlSeq, daemonFence, daemonFenceOwner, daemonFenceEpoch,
       daemonFenceCtrlEp, takeoverGen, scopeGrantGen,
       workerPhase, workerTarget, workerCapInc, workerCapRef, workerCapDoc, workerCapGrant, workerCapEpoch,
       pendingUnfence, pendingFocus, pendingReconcile,
       gwCtrlEpoch, gwBrowserEpoch, gwControlSeq, principalActive,
       leaseState, leaseId, leaseDevice, leaseTarget, leaseExpectedOwner, leaseExpectedInc,
       pendingTarget, pendingSwitchSeq, vncConnected, activeSocketGen, staleSocketGen,
       activeTimerGen, staleTimerGen, inputGate, staleRelease,
       realOverlapViolated, staleUnfenceViolated, staleFocusViolated, staleGwViolated,
       attachRaceViolated, sameLeaseTimerViol, vaultViolated, effectViolated
     >>

\* Conditional Vault Fill: consumes token, checks ALL bindings including takeoverGen!
\* Enters tracked "vault_submitting" so submit dispatch is independently verified.
VaultFill ==
  /\ \E tok \in vaultToken :
       LET s    == tok[1]
           t    == tok[2]
           inc  == tok[3]
           doc  == tok[4]
           ep   == tok[5]
           tGen == tok[6]
           gGen == tok[7]
           exactMatch ==
             /\ cdpConnected
             /\ daemonFence = "open"
             /\ inputGate = "closed"
             /\ targetOwner[t] = s
             /\ targetInc[t] = inc
             /\ targetDoc[t] = doc
             /\ daemonEpoch = ep
             /\ takeoverGen = tGen
             /\ scopeGrantGen[s] = gGen
       IN /\ workerPhase[s] = "idle"
          /\ vaultToken' = {}
          /\ IF Fault = "vault_race"
             THEN
               \* Defect: omits takeoverGen & docEpoch check on fill!
               IF cdpConnected /\ daemonFence = "open" /\ targetOwner[t] = s /\ daemonEpoch = ep
               THEN
                 /\ workerPhase' = [workerPhase EXCEPT ![s] = "vault_submitting"]
                 /\ workerTarget' = [workerTarget EXCEPT ![s] = t]
                 /\ workerCapInc' = [workerCapInc EXCEPT ![s] = inc]
                 /\ workerCapDoc' = [workerCapDoc EXCEPT ![s] = doc]
                 /\ workerCapGrant' = [workerCapGrant EXCEPT ![s] = gGen]
                 /\ workerCapEpoch' = [workerCapEpoch EXCEPT ![s] = ep]
                 /\ vaultViolated' = (vaultViolated \/ ~exactMatch)
               ELSE
                 UNCHANGED <<workerPhase, workerTarget, workerCapInc, workerCapDoc, workerCapGrant, workerCapEpoch, vaultViolated>>
             ELSE
               IF exactMatch
               THEN
                 /\ workerPhase' = [workerPhase EXCEPT ![s] = "vault_submitting"]
                 /\ workerTarget' = [workerTarget EXCEPT ![s] = t]
                 /\ workerCapInc' = [workerCapInc EXCEPT ![s] = inc]
                 /\ workerCapDoc' = [workerCapDoc EXCEPT ![s] = doc]
                 /\ workerCapGrant' = [workerCapGrant EXCEPT ![s] = gGen]
                 /\ workerCapEpoch' = [workerCapEpoch EXCEPT ![s] = ep]
                 /\ vaultViolated' = vaultViolated
               ELSE
                 UNCHANGED <<workerPhase, workerTarget, workerCapInc, workerCapDoc, workerCapGrant, workerCapEpoch, vaultViolated>>
  /\ UNCHANGED <<
       daemonEpoch, cdpConnected, cdpDropped, targetOwner, targetInc, targetDoc, targetRefGen, xFocused,
       daemonCtrlEpoch, daemonControlSeq, daemonFence, daemonFenceOwner, daemonFenceEpoch,
       daemonFenceCtrlEp, takeoverGen, scopeGrantGen, workerCapRef,
       pendingUnfence, pendingFocus, pendingReconcile,
       gwCtrlEpoch, gwBrowserEpoch, gwControlSeq, principalActive,
       leaseState, leaseId, leaseDevice, leaseTarget, leaseExpectedOwner, leaseExpectedInc,
       pendingTarget, pendingSwitchSeq, vncConnected, activeSocketGen, staleSocketGen,
       activeTimerGen, staleTimerGen, inputGate, staleRelease,
       realOverlapViolated, staleUnfenceViolated, staleFocusViolated, staleGwViolated,
       attachRaceViolated, sameLeaseTimerViol, effectViolated
     >>

\* Tracked Vault Submit Effect: rechecks non-reusable execution context (docEpoch + owner + inc + grant) at dispatch!
VaultSubmitEffect(s) ==
  /\ s \in WorkerScopes
  /\ workerPhase[s] = "vault_submitting"
  /\ LET t == workerTarget[s]
         submitSafe ==
           /\ cdpConnected
           /\ targetOwner[t] = s
           /\ targetInc[t] = workerCapInc[s]
           /\ targetDoc[t] = workerCapDoc[s]
           /\ scopeGrantGen[s] = workerCapGrant[s]
           /\ daemonEpoch = workerCapEpoch[s]
           /\ inputGate = "closed"
     IN /\ workerPhase' = [workerPhase EXCEPT ![s] = "idle"]
        /\ workerTarget' = [workerTarget EXCEPT ![s] = None]
        /\ workerCapInc' = [workerCapInc EXCEPT ![s] = 0]
        /\ workerCapDoc' = [workerCapDoc EXCEPT ![s] = 0]
        /\ workerCapGrant' = [workerCapGrant EXCEPT ![s] = 0]
        /\ workerCapEpoch' = [workerCapEpoch EXCEPT ![s] = 0]
        /\ IF Fault = "vault_race"
           THEN vaultViolated' = (vaultViolated \/ ~submitSafe)
           ELSE IF submitSafe
                THEN vaultViolated' = vaultViolated \* valid submit executed
                ELSE vaultViolated' = vaultViolated \* aborted cleanly with 0 submits
  /\ UNCHANGED <<
       daemonEpoch, cdpConnected, cdpDropped, targetOwner, targetInc, targetDoc, targetRefGen, xFocused,
       daemonCtrlEpoch, daemonControlSeq, daemonFence, daemonFenceOwner, daemonFenceEpoch,
       daemonFenceCtrlEp, takeoverGen, scopeGrantGen, workerCapRef,
       vaultToken, pendingUnfence, pendingFocus, pendingReconcile,
       gwCtrlEpoch, gwBrowserEpoch, gwControlSeq, principalActive,
       leaseState, leaseId, leaseDevice, leaseTarget, leaseExpectedOwner, leaseExpectedInc,
       pendingTarget, pendingSwitchSeq, vncConnected, activeSocketGen, staleSocketGen,
       activeTimerGen, staleTimerGen, inputGate, staleRelease,
       realOverlapViolated, staleUnfenceViolated, staleFocusViolated, staleGwViolated,
       attachRaceViolated, sameLeaseTimerViol, effectViolated
     >>

\* Scope grant rotation / renewal (invalidates old tokens & in-flight effects from previous grant!)
ScopeGrantRotate(s) ==
  /\ s \in WorkerScopes
  /\ scopeGrantGen[s] < MaxGen
  /\ scopeGrantGen' = [scopeGrantGen EXCEPT ![s] = scopeGrantGen[s] + 1]
  /\ UNCHANGED <<
       daemonEpoch, cdpConnected, cdpDropped, targetOwner, targetInc, targetDoc, targetRefGen, xFocused,
       daemonCtrlEpoch, daemonControlSeq, daemonFence, daemonFenceOwner, daemonFenceEpoch,
       daemonFenceCtrlEp, takeoverGen,
       workerPhase, workerTarget, workerCapInc, workerCapRef, workerCapDoc, workerCapGrant, workerCapEpoch,
       vaultToken, pendingUnfence, pendingFocus, pendingReconcile,
       gwCtrlEpoch, gwBrowserEpoch, gwControlSeq, principalActive,
       leaseState, leaseId, leaseDevice, leaseTarget, leaseExpectedOwner, leaseExpectedInc,
       pendingTarget, pendingSwitchSeq, vncConnected, activeSocketGen, staleSocketGen,
       activeTimerGen, staleTimerGen, inputGate, staleRelease,
       realOverlapViolated, staleUnfenceViolated, staleFocusViolated, staleGwViolated,
       attachRaceViolated, sameLeaseTimerViol, vaultViolated, effectViolated
     >>

PageNavigate(t) ==
  /\ t \in Targets
  /\ targetOwner[t] \in WorkerScopes
  /\ targetDoc[t] < MaxGen
  /\ targetRefGen[t] < MaxGen
  /\ targetDoc' = [targetDoc EXCEPT ![t] = targetDoc[t] + 1]
  /\ targetRefGen' = [targetRefGen EXCEPT ![t] = targetRefGen[t] + 1]
  /\ UNCHANGED <<
       daemonEpoch, cdpConnected, cdpDropped, targetOwner, targetInc, xFocused,
       daemonCtrlEpoch, daemonControlSeq, daemonFence, daemonFenceOwner, daemonFenceEpoch,
       daemonFenceCtrlEp, takeoverGen, scopeGrantGen,
       workerPhase, workerTarget, workerCapInc, workerCapRef, workerCapDoc, workerCapGrant, workerCapEpoch,
       vaultToken, pendingUnfence, pendingFocus, pendingReconcile,
       gwCtrlEpoch, gwBrowserEpoch, gwControlSeq, principalActive,
       leaseState, leaseId, leaseDevice, leaseTarget, leaseExpectedOwner, leaseExpectedInc,
       pendingTarget, pendingSwitchSeq, vncConnected, activeSocketGen, staleSocketGen,
       activeTimerGen, staleTimerGen, inputGate, staleRelease,
       realOverlapViolated, staleUnfenceViolated, staleFocusViolated, staleGwViolated,
       attachRaceViolated, sameLeaseTimerViol, vaultViolated, effectViolated
     >>

MoveTargetToMain(t) ==
  /\ (AllowAbort \/ Fault \in {"moved_or_stale_ref", "vault_race"})
  /\ t \in Targets
  /\ targetOwner[t] \in WorkerScopes
  /\ targetOwner' = [targetOwner EXCEPT ![t] = "main"]
  /\ UNCHANGED <<
       daemonEpoch, cdpConnected, cdpDropped, targetInc, targetDoc, targetRefGen, xFocused,
       daemonCtrlEpoch, daemonControlSeq, daemonFence, daemonFenceOwner, daemonFenceEpoch,
       daemonFenceCtrlEp, takeoverGen, scopeGrantGen,
       workerPhase, workerTarget, workerCapInc, workerCapRef, workerCapDoc, workerCapGrant, workerCapEpoch,
       vaultToken, pendingUnfence, pendingFocus, pendingReconcile,
       gwCtrlEpoch, gwBrowserEpoch, gwControlSeq, principalActive,
       leaseState, leaseId, leaseDevice, leaseTarget, leaseExpectedOwner, leaseExpectedInc,
       pendingTarget, pendingSwitchSeq, vncConnected, activeSocketGen, staleSocketGen,
       activeTimerGen, staleTimerGen, inputGate, staleRelease,
       realOverlapViolated, staleUnfenceViolated, staleFocusViolated, staleGwViolated,
       attachRaceViolated, sameLeaseTimerViol, vaultViolated, effectViolated
     >>

CloseTarget(t) ==
  /\ AllowAbort
  /\ t \in Targets
  /\ targetOwner[t] /= "free"
  /\ targetOwner' = [targetOwner EXCEPT ![t] = "free"]
  /\ targetDoc' = [targetDoc EXCEPT ![t] = 1]
  /\ targetRefGen' = [targetRefGen EXCEPT ![t] = 0]
  /\ xFocused' = IF xFocused = t THEN "main" ELSE xFocused
  /\ UNCHANGED <<
       daemonEpoch, cdpConnected, cdpDropped, targetInc,
       daemonCtrlEpoch, daemonControlSeq, daemonFence, daemonFenceOwner, daemonFenceEpoch,
       daemonFenceCtrlEp, takeoverGen, scopeGrantGen,
       workerPhase, workerTarget, workerCapInc, workerCapRef, workerCapDoc, workerCapGrant, workerCapEpoch,
       vaultToken, pendingUnfence, pendingFocus, pendingReconcile,
       gwCtrlEpoch, gwBrowserEpoch, gwControlSeq, principalActive,
       leaseState, leaseId, leaseDevice, leaseTarget, leaseExpectedOwner, leaseExpectedInc,
       pendingTarget, pendingSwitchSeq, vncConnected, activeSocketGen, staleSocketGen,
       activeTimerGen, staleTimerGen, inputGate, staleRelease,
       realOverlapViolated, staleUnfenceViolated, staleFocusViolated, staleGwViolated,
       attachRaceViolated, sameLeaseTimerViol, vaultViolated, effectViolated
     >>

-----------------------------------------------------------------------------
(* 2. Takeover Acquire -> Ticket Burn -> Socket Attach -> Ordered Switch -> Grace *)

AcquireBegin(d, dst) ==
  /\ d \in Devices /\ principalActive[d]
  /\ dst \in TargetOrMain /\ TargetAlive(dst)
  /\ leaseState = "none"
  /\ gwBrowserEpoch = daemonEpoch
  /\ gwCtrlEpoch = daemonCtrlEpoch
  /\ cdpConnected
  /\ leaseId < MaxLeaseId
  /\ gwControlSeq < MaxSeq
  /\ leaseState' = "acquiring"
  /\ leaseId' = leaseId + 1
  /\ gwControlSeq' = gwControlSeq + 1
  /\ leaseDevice' = d
  /\ leaseTarget' = None
  /\ leaseExpectedOwner' = OwnerOf(dst)
  /\ leaseExpectedInc' = IncOf(dst)
  /\ pendingTarget' = dst
  /\ pendingSwitchSeq' = gwControlSeq + 1
  /\ vncConnected' = FALSE
  /\ inputGate' = "closed"
  /\ takeoverGen' = takeoverGen + 1
  /\ IF Fault = "unfenced_bg"
     THEN UNCHANGED <<daemonFence, daemonFenceOwner, daemonFenceEpoch, daemonFenceCtrlEp, daemonControlSeq>>
     ELSE
       /\ daemonFence' = "fenced"
       /\ daemonFenceOwner' = leaseId + 1
       /\ daemonFenceEpoch' = daemonEpoch
       /\ daemonFenceCtrlEp' = gwCtrlEpoch
       /\ daemonControlSeq' = gwControlSeq + 1
  /\ UNCHANGED <<
       daemonEpoch, cdpConnected, cdpDropped, targetOwner, targetInc, targetDoc, targetRefGen, xFocused,
       daemonCtrlEpoch, scopeGrantGen,
       workerPhase, workerTarget, workerCapInc, workerCapRef, workerCapDoc, workerCapGrant, workerCapEpoch,
       vaultToken, pendingUnfence, pendingFocus, pendingReconcile,
       gwCtrlEpoch, gwBrowserEpoch, principalActive,
       activeSocketGen, staleSocketGen, activeTimerGen, staleTimerGen, staleRelease,
       realOverlapViolated, staleUnfenceViolated, staleFocusViolated, staleGwViolated,
       attachRaceViolated, sameLeaseTimerViol, vaultViolated, effectViolated
     >>

\* Daemon confirms quiescence & verified focus -> Gateway issues one-use ticket (gate STILL closed!).
AcquireIssueTicket ==
  /\ leaseState = "acquiring"
  /\ gwBrowserEpoch = daemonEpoch
  /\ gwCtrlEpoch = daemonCtrlEpoch
  /\ cdpConnected
  /\ principalActive[leaseDevice]
  /\ pendingTarget \in TargetOrMain
  /\ TargetAlive(pendingTarget)
  /\ OwnerOf(pendingTarget) = leaseExpectedOwner
  /\ IncOf(pendingTarget) = leaseExpectedInc
  /\ (Fault /= "unfenced_bg" => (daemonFence = "fenced" /\ daemonFenceOwner = leaseId /\ AllWorkersIdle))
  /\ xFocused' = pendingTarget
  /\ leaseTarget' = pendingTarget
  /\ pendingTarget' = None
  /\ leaseState' = "ticketed"
  /\ inputGate' = "closed"
  /\ UNCHANGED <<
       daemonEpoch, cdpConnected, cdpDropped, targetOwner, targetInc, targetDoc, targetRefGen,
       daemonCtrlEpoch, daemonControlSeq, daemonFence, daemonFenceOwner, daemonFenceEpoch,
       daemonFenceCtrlEp, takeoverGen, scopeGrantGen,
       workerPhase, workerTarget, workerCapInc, workerCapRef, workerCapDoc, workerCapGrant, workerCapEpoch,
       vaultToken, pendingUnfence, pendingFocus, pendingReconcile,
       gwCtrlEpoch, gwBrowserEpoch, gwControlSeq, principalActive,
       leaseId, leaseDevice, leaseExpectedOwner, leaseExpectedInc, pendingSwitchSeq,
       vncConnected, activeSocketGen, staleSocketGen, activeTimerGen, staleTimerGen, staleRelease,
       realOverlapViolated, staleUnfenceViolated, staleFocusViolated, staleGwViolated,
       attachRaceViolated, sameLeaseTimerViol, vaultViolated, effectViolated
     >>

AcquireAbort ==
  /\ AllowAbort
  /\ leaseState = "acquiring"
  /\ leaseState' = "none"
  /\ leaseDevice' = None
  /\ leaseTarget' = None
  /\ leaseExpectedOwner' = None
  /\ leaseExpectedInc' = 0
  /\ pendingTarget' = None
  /\ inputGate' = "closed"
  /\ pendingUnfence' = {<<gwCtrlEpoch, leaseId, gwBrowserEpoch, 2*gwControlSeq+1>>}
  /\ staleRelease' = {<<leaseDevice, leaseId>>}
  /\ UNCHANGED <<
       daemonEpoch, cdpConnected, cdpDropped, targetOwner, targetInc, targetDoc, targetRefGen, xFocused,
       daemonCtrlEpoch, daemonControlSeq, daemonFence, daemonFenceOwner, daemonFenceEpoch,
       daemonFenceCtrlEp, takeoverGen, scopeGrantGen,
       workerPhase, workerTarget, workerCapInc, workerCapRef, workerCapDoc, workerCapGrant, workerCapEpoch,
       vaultToken, pendingFocus, pendingReconcile,
       gwCtrlEpoch, gwBrowserEpoch, gwControlSeq, principalActive,
       leaseId, pendingSwitchSeq, vncConnected, activeSocketGen, staleSocketGen, activeTimerGen, staleTimerGen,
       realOverlapViolated, staleUnfenceViolated, staleFocusViolated, staleGwViolated,
       attachRaceViolated, sameLeaseTimerViol, vaultViolated, effectViolated
     >>

\* Step A (HTTP upgrade): One-use ticket is BURNED -> enters "consumed" BEFORE WS socket attaches!
TicketConsume ==
  /\ leaseState = "ticketed"
  /\ principalActive[leaseDevice]
  /\ leaseState' = "consumed"
  /\ inputGate' = "closed"
  /\ UNCHANGED <<
       daemonEpoch, cdpConnected, cdpDropped, targetOwner, targetInc, targetDoc, targetRefGen, xFocused,
       daemonCtrlEpoch, daemonControlSeq, daemonFence, daemonFenceOwner, daemonFenceEpoch,
       daemonFenceCtrlEp, takeoverGen, scopeGrantGen,
       workerPhase, workerTarget, workerCapInc, workerCapRef, workerCapDoc, workerCapGrant, workerCapEpoch,
       vaultToken, pendingUnfence, pendingFocus, pendingReconcile,
       gwCtrlEpoch, gwBrowserEpoch, gwControlSeq, principalActive,
       leaseId, leaseDevice, leaseTarget, leaseExpectedOwner, leaseExpectedInc,
       pendingTarget, pendingSwitchSeq, vncConnected, activeSocketGen, staleSocketGen,
       activeTimerGen, staleTimerGen, staleRelease,
       realOverlapViolated, staleUnfenceViolated, staleFocusViolated, staleGwViolated,
       attachRaceViolated, sameLeaseTimerViol, vaultViolated, effectViolated
     >>

\* Step B (WS attach): Revalidates principal, epoch, cdp, owner/incarnation, fence & quiescence!
\* Fault = "consume_attach_race": skips revalidation on attach after consume!
SocketAttach ==
  /\ leaseState = "consumed"
  /\ activeSocketGen < MaxGen
  /\ LET attachValid ==
           /\ principalActive[leaseDevice]
           /\ gwBrowserEpoch = daemonEpoch
           /\ gwCtrlEpoch = daemonCtrlEpoch
           /\ cdpConnected
           /\ TargetAlive(leaseTarget)
           /\ OwnerOf(leaseTarget) = leaseExpectedOwner
           /\ IncOf(leaseTarget) = leaseExpectedInc
           /\ (Fault /= "unfenced_bg" => (daemonFence = "fenced" /\ daemonFenceOwner = leaseId /\ AllWorkersIdle))
     IN IF Fault = "consume_attach_race"
        THEN
          /\ leaseState' = "connected"
          /\ vncConnected' = TRUE
          /\ activeSocketGen' = activeSocketGen + 1
          /\ xFocused' = IF TargetAlive(leaseTarget) THEN leaseTarget ELSE xFocused
          /\ inputGate' = "open"
          /\ attachRaceViolated' = (attachRaceViolated \/ ~attachValid)
        ELSE
          /\ attachValid
          /\ leaseState' = "connected"
          /\ vncConnected' = TRUE
          /\ activeSocketGen' = activeSocketGen + 1
          /\ xFocused' = leaseTarget
          /\ inputGate' = "open"
          /\ attachRaceViolated' = attachRaceViolated
  /\ UNCHANGED <<
       daemonEpoch, cdpConnected, cdpDropped, targetOwner, targetInc, targetDoc, targetRefGen,
       daemonCtrlEpoch, daemonControlSeq, daemonFence, daemonFenceOwner, daemonFenceEpoch,
       daemonFenceCtrlEp, takeoverGen, scopeGrantGen,
       workerPhase, workerTarget, workerCapInc, workerCapRef, workerCapDoc, workerCapGrant, workerCapEpoch,
       vaultToken, pendingUnfence, pendingFocus, pendingReconcile,
       gwCtrlEpoch, gwBrowserEpoch, gwControlSeq, principalActive,
       leaseId, leaseDevice, leaseTarget, leaseExpectedOwner, leaseExpectedInc,
       pendingTarget, pendingSwitchSeq, staleSocketGen, activeTimerGen, staleTimerGen, staleRelease,
       realOverlapViolated, staleUnfenceViolated, staleFocusViolated, staleGwViolated,
       sameLeaseTimerViol, vaultViolated, effectViolated
     >>

\* Unattached ticketed OR consumed reservation expires cleanly via bounded timer.
ReservationExpire ==
  /\ AllowAbort
  /\ leaseState \in {"ticketed", "consumed"}
  /\ leaseState' = "none"
  /\ leaseDevice' = None
  /\ leaseTarget' = None
  /\ leaseExpectedOwner' = None
  /\ leaseExpectedInc' = 0
  /\ pendingTarget' = None
  /\ vncConnected' = FALSE
  /\ inputGate' = "closed"
  /\ pendingUnfence' = {<<gwCtrlEpoch, leaseId, gwBrowserEpoch, 2*gwControlSeq+1>>}
  /\ staleRelease' = {<<leaseDevice, leaseId>>}
  /\ UNCHANGED <<
       daemonEpoch, cdpConnected, cdpDropped, targetOwner, targetInc, targetDoc, targetRefGen, xFocused,
       daemonCtrlEpoch, daemonControlSeq, daemonFence, daemonFenceOwner, daemonFenceEpoch,
       daemonFenceCtrlEp, takeoverGen, scopeGrantGen,
       workerPhase, workerTarget, workerCapInc, workerCapRef, workerCapDoc, workerCapGrant, workerCapEpoch,
       vaultToken, pendingFocus, pendingReconcile,
       gwCtrlEpoch, gwBrowserEpoch, gwControlSeq, principalActive,
       leaseId, pendingSwitchSeq, activeSocketGen, staleSocketGen, activeTimerGen, staleTimerGen,
       realOverlapViolated, staleUnfenceViolated, staleFocusViolated, staleGwViolated,
       attachRaceViolated, sameLeaseTimerViol, vaultViolated, effectViolated
     >>

\* Same-lease switch (or supersede of an in-flight switch!):
\* Closes inputGate FIRST, binds expected owner/inc at request time, and stamps monotonic gwControlSeq.
SwitchBegin(dst) ==
  /\ leaseState \in {"connected", "switching"}
  /\ vncConnected
  /\ gwBrowserEpoch = daemonEpoch
  /\ gwCtrlEpoch = daemonCtrlEpoch
  /\ cdpConnected
  /\ gwControlSeq < MaxSeq
  /\ dst \in TargetOrMain /\ TargetAlive(dst)
  /\ dst /= leaseTarget /\ dst /= pendingTarget
  /\ leaseState' = "switching"
  /\ pendingTarget' = dst
  /\ gwControlSeq' = gwControlSeq + 1
  /\ pendingSwitchSeq' = gwControlSeq + 1
  /\ inputGate' = "closed"
  /\ pendingFocus' = pendingFocus \cup {<<gwCtrlEpoch, "takeover", leaseId, dst, gwBrowserEpoch, gwControlSeq + 1, OwnerOf(dst), IncOf(dst)>>}
  /\ UNCHANGED <<
       daemonEpoch, cdpConnected, cdpDropped, targetOwner, targetInc, targetDoc, targetRefGen, xFocused,
       daemonCtrlEpoch, daemonControlSeq, daemonFence, daemonFenceOwner, daemonFenceEpoch,
       daemonFenceCtrlEp, takeoverGen, scopeGrantGen,
       workerPhase, workerTarget, workerCapInc, workerCapRef, workerCapDoc, workerCapGrant, workerCapEpoch,
       vaultToken, pendingUnfence, pendingReconcile,
       gwCtrlEpoch, gwBrowserEpoch, principalActive,
       leaseId, leaseDevice, leaseTarget, leaseExpectedOwner, leaseExpectedInc,
       vncConnected, activeSocketGen, staleSocketGen, activeTimerGen, staleTimerGen, staleRelease,
       realOverlapViolated, staleUnfenceViolated, staleFocusViolated, staleGwViolated,
       attachRaceViolated, sameLeaseTimerViol, vaultViolated, effectViolated
     >>

\* Read-only viewer requests X11 window focus when no takeover lease or pending unfence exists.
\* Serialized through gateway handoff and stamped with monotonic gwControlSeq.
ViewFocusBegin(dst) ==
  /\ AllowViewFocus
  /\ leaseState = "none"
  /\ pendingUnfence = {}
  /\ pendingFocus = {}
  /\ gwBrowserEpoch = daemonEpoch
  /\ gwCtrlEpoch = daemonCtrlEpoch
  /\ cdpConnected
  /\ gwControlSeq < MaxSeq
  /\ dst \in TargetOrMain /\ TargetAlive(dst)
  /\ dst /= xFocused
  /\ gwControlSeq' = gwControlSeq + 1
  /\ pendingFocus' = {<<gwCtrlEpoch, "view", 0, dst, gwBrowserEpoch, gwControlSeq + 1, OwnerOf(dst), IncOf(dst)>>}
  /\ UNCHANGED <<
       daemonEpoch, cdpConnected, cdpDropped, targetOwner, targetInc, targetDoc, targetRefGen, xFocused,
       daemonCtrlEpoch, daemonControlSeq, daemonFence, daemonFenceOwner, daemonFenceEpoch,
       daemonFenceCtrlEp, takeoverGen, scopeGrantGen,
       workerPhase, workerTarget, workerCapInc, workerCapRef, workerCapDoc, workerCapGrant, workerCapEpoch,
       vaultToken, pendingUnfence, pendingReconcile,
       gwCtrlEpoch, gwBrowserEpoch, principalActive,
       leaseState, leaseId, leaseDevice, leaseTarget, leaseExpectedOwner, leaseExpectedInc,
       pendingTarget, pendingSwitchSeq, vncConnected, activeSocketGen, staleSocketGen,
       activeTimerGen, staleTimerGen, inputGate, staleRelease,
       realOverlapViolated, staleUnfenceViolated, staleFocusViolated, staleGwViolated,
       attachRaceViolated, sameLeaseTimerViol, vaultViolated, effectViolated
     >>

\* Daemon processes async focus command (tests reversed same-lease switches, canceled focus after reconnect,
\* and delayed read-only view-focus racing with takeover!).
DaemonApplyFocus ==
  /\ \E cmd \in pendingFocus :
       LET cEp      == cmd[1]
           mode     == cmd[2]
           lId      == cmd[3]
           dst      == cmd[4]
           brEp     == cmd[5]
           seq      == cmd[6]
           expOwner == cmd[7]
           expInc   == cmd[8]
           fresh ==
             /\ cdpConnected
             /\ cEp = daemonCtrlEpoch
             /\ brEp = daemonEpoch
             /\ seq > daemonControlSeq
             /\ daemonFence = "fenced"
             /\ daemonFenceOwner = lId
             /\ AllWorkersIdle
             /\ TargetAlive(dst)
             /\ OwnerOf(dst) = expOwner
             /\ IncOf(dst) = expInc
           viewFresh ==
             /\ cdpConnected
             /\ cEp = daemonCtrlEpoch
             /\ brEp = daemonEpoch
             /\ seq > daemonControlSeq
             /\ daemonFence = "open"
             /\ TargetAlive(dst)
             /\ OwnerOf(dst) = expOwner
             /\ IncOf(dst) = expInc
       IN /\ pendingFocus' = pendingFocus \ {cmd}
          /\ IF mode = "view"
             THEN
               IF Fault = "view_focus_race"
               THEN
                 \* Defect: delayed read-only view-focus skips daemonFence = "open" / seq guard!
                 IF cdpConnected /\ brEp = daemonEpoch /\ TargetAlive(dst)
                 THEN
                   /\ xFocused' = dst
                   /\ daemonControlSeq' = IF seq > daemonControlSeq THEN seq ELSE daemonControlSeq
                   /\ staleFocusViolated' = (staleFocusViolated \/ (inputGate = "open" /\ dst /= leaseTarget))
                   /\ UNCHANGED <<leaseTarget, leaseExpectedOwner, leaseExpectedInc, pendingTarget, leaseState, inputGate>>
                 ELSE
                   UNCHANGED <<xFocused, daemonControlSeq, staleFocusViolated, leaseTarget, leaseExpectedOwner, leaseExpectedInc, pendingTarget, leaseState, inputGate>>
               ELSE IF viewFresh
               THEN
                 /\ xFocused' = dst
                 /\ daemonControlSeq' = seq
                 /\ staleFocusViolated' = (staleFocusViolated \/ (inputGate = "open" /\ dst /= leaseTarget))
                 /\ UNCHANGED <<leaseTarget, leaseExpectedOwner, leaseExpectedInc, pendingTarget, leaseState, inputGate>>
               ELSE
                 UNCHANGED <<xFocused, daemonControlSeq, staleFocusViolated, leaseTarget, leaseExpectedOwner, leaseExpectedInc, pendingTarget, leaseState, inputGate>>
             ELSE IF Fault = "stale_focus"
             THEN
               \* Defect: ignores seq ordering on same lease -> older switch overwrites newer focus!
               IF cdpConnected /\ brEp = daemonEpoch /\ daemonFenceOwner = lId /\ TargetAlive(dst)
               THEN
                 /\ xFocused' = dst
                 /\ daemonControlSeq' = IF seq > daemonControlSeq THEN seq ELSE daemonControlSeq
                 /\ staleFocusViolated' = (staleFocusViolated \/ (seq <= daemonControlSeq) \/ (inputGate = "open" /\ dst /= leaseTarget))
                 /\ IF leaseState = "switching" /\ seq = pendingSwitchSeq
                    THEN
                      /\ leaseTarget' = dst
                      /\ leaseExpectedOwner' = expOwner
                      /\ leaseExpectedInc' = expInc
                      /\ pendingTarget' = None
                      /\ leaseState' = "connected"
                      /\ inputGate' = "open"
                    ELSE
                      UNCHANGED <<leaseTarget, leaseExpectedOwner, leaseExpectedInc, pendingTarget, leaseState, inputGate>>
               ELSE
                 UNCHANGED <<xFocused, daemonControlSeq, staleFocusViolated, leaseTarget, leaseExpectedOwner, leaseExpectedInc, pendingTarget, leaseState, inputGate>>
             ELSE
               IF fresh
               THEN
                 /\ xFocused' = dst
                 /\ daemonControlSeq' = seq
                 /\ staleFocusViolated' = (staleFocusViolated \/ (inputGate = "open" /\ dst /= leaseTarget))
                 /\ IF leaseState = "switching" /\ vncConnected /\ lId = leaseId /\ seq = pendingSwitchSeq
                    THEN
                      /\ leaseTarget' = dst
                      /\ leaseExpectedOwner' = expOwner
                      /\ leaseExpectedInc' = expInc
                      /\ pendingTarget' = None
                      /\ leaseState' = "connected"
                      /\ inputGate' = "open"
                    ELSE
                      UNCHANGED <<leaseTarget, leaseExpectedOwner, leaseExpectedInc, pendingTarget, leaseState, inputGate>>
               ELSE
                 UNCHANGED <<xFocused, daemonControlSeq, staleFocusViolated, leaseTarget, leaseExpectedOwner, leaseExpectedInc, pendingTarget, leaseState, inputGate>>
  /\ UNCHANGED <<
       daemonEpoch, cdpConnected, cdpDropped, targetOwner, targetInc, targetDoc, targetRefGen,
       daemonCtrlEpoch, daemonFence, daemonFenceOwner, daemonFenceEpoch,
       daemonFenceCtrlEp, takeoverGen, scopeGrantGen,
       workerPhase, workerTarget, workerCapInc, workerCapRef, workerCapDoc, workerCapGrant, workerCapEpoch,
       vaultToken, pendingUnfence, pendingReconcile,
       gwCtrlEpoch, gwBrowserEpoch, gwControlSeq, principalActive,
       leaseId, leaseDevice, pendingSwitchSeq, vncConnected, activeSocketGen, staleSocketGen,
       activeTimerGen, staleTimerGen, staleRelease,
       realOverlapViolated, staleUnfenceViolated, staleGwViolated,
       attachRaceViolated, sameLeaseTimerViol, vaultViolated, effectViolated
     >>

SwitchFallback ==
  /\ (AllowAbort \/ ~TargetAlive(pendingTarget) \/ pendingFocus = {})
  /\ leaseState = "switching"
  /\ leaseState' = "none"
  /\ leaseDevice' = None
  /\ leaseTarget' = None
  /\ leaseExpectedOwner' = None
  /\ leaseExpectedInc' = 0
  /\ pendingTarget' = None
  /\ vncConnected' = FALSE
  /\ inputGate' = "closed"
  /\ pendingUnfence' = {<<gwCtrlEpoch, leaseId, gwBrowserEpoch, 2*gwControlSeq+1>>}
  /\ staleRelease' = {<<leaseDevice, leaseId>>}
  /\ UNCHANGED <<
       daemonEpoch, cdpConnected, cdpDropped, targetOwner, targetInc, targetDoc, targetRefGen, xFocused,
       daemonCtrlEpoch, daemonControlSeq, daemonFence, daemonFenceOwner, daemonFenceEpoch,
       daemonFenceCtrlEp, takeoverGen, scopeGrantGen,
       workerPhase, workerTarget, workerCapInc, workerCapRef, workerCapDoc, workerCapGrant, workerCapEpoch,
       vaultToken, pendingFocus, pendingReconcile,
       gwCtrlEpoch, gwBrowserEpoch, gwControlSeq, principalActive,
       leaseId, pendingSwitchSeq, activeSocketGen, staleSocketGen, activeTimerGen, staleTimerGen,
       realOverlapViolated, staleUnfenceViolated, staleFocusViolated, staleGwViolated,
       attachRaceViolated, sameLeaseTimerViol, vaultViolated, effectViolated
     >>

\* Disconnect starts a FRESH independent timerGen (NOT leaseId!) and records staleSocketGen.
DisconnectToGrace ==
  /\ leaseState \in {"connected", "switching"}
  /\ vncConnected
  /\ activeTimerGen < MaxGen
  /\ vncConnected' = FALSE
  /\ inputGate' = "closed"
  /\ pendingTarget' = None
  /\ leaseState' = "grace"
  /\ staleTimerGen' = activeTimerGen
  /\ activeTimerGen' = activeTimerGen + 1
  /\ staleSocketGen' = activeSocketGen
  /\ UNCHANGED <<
       daemonEpoch, cdpConnected, cdpDropped, targetOwner, targetInc, targetDoc, targetRefGen, xFocused,
       daemonCtrlEpoch, daemonControlSeq, daemonFence, daemonFenceOwner, daemonFenceEpoch,
       daemonFenceCtrlEp, takeoverGen, scopeGrantGen,
       workerPhase, workerTarget, workerCapInc, workerCapRef, workerCapDoc, workerCapGrant, workerCapEpoch,
       vaultToken, pendingUnfence, pendingFocus, pendingReconcile,
       gwCtrlEpoch, gwBrowserEpoch, gwControlSeq, principalActive,
       leaseId, leaseDevice, leaseTarget, leaseExpectedOwner, leaseExpectedInc,
       pendingSwitchSeq, activeSocketGen, staleRelease,
       realOverlapViolated, staleUnfenceViolated, staleFocusViolated, staleGwViolated,
       attachRaceViolated, sameLeaseTimerViol, vaultViolated, effectViolated
     >>

\* Reconnect during grace goes through a fresh socketGen AND a daemon-acknowledged
\* controlSeq focus barrier, retiring any pre-disconnect pendingFocus before opening inputGate!
ReconnectFromGrace ==
  /\ leaseState = "grace"
  /\ principalActive[leaseDevice]
  /\ gwBrowserEpoch = daemonEpoch
  /\ gwCtrlEpoch = daemonCtrlEpoch
  /\ cdpConnected
  /\ activeSocketGen < MaxGen
  /\ gwControlSeq < MaxSeq
  /\ TargetAlive(leaseTarget)
  /\ OwnerOf(leaseTarget) = leaseExpectedOwner
  /\ IncOf(leaseTarget) = leaseExpectedInc
  /\ (Fault /= "unfenced_bg" => (daemonFence = "fenced" /\ daemonFenceOwner = leaseId /\ AllWorkersIdle))
  /\ leaseState' = "connected"
  /\ vncConnected' = TRUE
  /\ activeSocketGen' = activeSocketGen + 1
  /\ gwControlSeq' = gwControlSeq + 1
  /\ daemonControlSeq' = gwControlSeq + 1
  /\ xFocused' = leaseTarget
  /\ inputGate' = "open"
  /\ staleTimerGen' = activeTimerGen
  /\ UNCHANGED <<
       daemonEpoch, cdpConnected, cdpDropped, targetOwner, targetInc, targetDoc, targetRefGen,
       daemonCtrlEpoch, daemonFence, daemonFenceOwner, daemonFenceEpoch,
       daemonFenceCtrlEp, takeoverGen, scopeGrantGen,
       workerPhase, workerTarget, workerCapInc, workerCapRef, workerCapDoc, workerCapGrant, workerCapEpoch,
       vaultToken, pendingUnfence, pendingFocus, pendingReconcile,
       gwCtrlEpoch, gwBrowserEpoch, principalActive,
       leaseId, leaseDevice, leaseTarget, leaseExpectedOwner, leaseExpectedInc,
       pendingTarget, pendingSwitchSeq, staleSocketGen, activeTimerGen, staleRelease,
       realOverlapViolated, staleUnfenceViolated, staleFocusViolated, staleGwViolated,
       attachRaceViolated, sameLeaseTimerViol, vaultViolated, effectViolated
     >>

\* Stale timer from disconnect 1 fires AFTER reconnect (socket 2) or disconnect 2 under SAME lease!
StaleTimerOrDetachFires ==
  /\ staleTimerGen > 0
  /\ staleTimerGen' = 0
  /\ IF Fault = "same_lease_timer" /\ leaseState \in {"connected", "grace"}
     THEN
       \* Defect: matched only leaseId instead of activeTimerGen -> cleared live socket 2 / grace 2!
       /\ leaseState' = "none"
       /\ leaseDevice' = None
       /\ leaseTarget' = None
       /\ vncConnected' = FALSE
       /\ inputGate' = "closed"
       /\ sameLeaseTimerViol' = TRUE
     ELSE
       \* Fixed: staleTimerGen /= activeTimerGen (or state=connected) -> harmless no-op!
       UNCHANGED <<leaseState, leaseDevice, leaseTarget, vncConnected, inputGate, sameLeaseTimerViol>>
  /\ UNCHANGED <<
       daemonEpoch, cdpConnected, cdpDropped, targetOwner, targetInc, targetDoc, targetRefGen, xFocused,
       daemonCtrlEpoch, daemonControlSeq, daemonFence, daemonFenceOwner, daemonFenceEpoch,
       daemonFenceCtrlEp, takeoverGen, scopeGrantGen,
       workerPhase, workerTarget, workerCapInc, workerCapRef, workerCapDoc, workerCapGrant, workerCapEpoch,
       vaultToken, pendingUnfence, pendingFocus, pendingReconcile,
       gwCtrlEpoch, gwBrowserEpoch, gwControlSeq, principalActive,
       leaseId, leaseExpectedOwner, leaseExpectedInc, pendingTarget, pendingSwitchSeq,
       activeSocketGen, staleSocketGen, activeTimerGen, staleRelease,
       realOverlapViolated, staleUnfenceViolated, staleFocusViolated, staleGwViolated,
       attachRaceViolated, vaultViolated, effectViolated
     >>

\* Healthy human voluntarily releases (NO fairness -> may hold indefinitely!).
HumanRelease ==
  /\ leaseState = "connected"
  /\ leaseState' = "none"
  /\ leaseDevice' = None
  /\ leaseTarget' = None
  /\ leaseExpectedOwner' = None
  /\ leaseExpectedInc' = 0
  /\ pendingTarget' = None
  /\ vncConnected' = FALSE
  /\ inputGate' = "closed"
  /\ pendingUnfence' = {<<gwCtrlEpoch, leaseId, gwBrowserEpoch, 2*gwControlSeq+1>>}
  /\ staleRelease' = {<<leaseDevice, leaseId>>}
  /\ UNCHANGED <<
       daemonEpoch, cdpConnected, cdpDropped, targetOwner, targetInc, targetDoc, targetRefGen, xFocused,
       daemonCtrlEpoch, daemonControlSeq, daemonFence, daemonFenceOwner, daemonFenceEpoch,
       daemonFenceCtrlEp, takeoverGen, scopeGrantGen,
       workerPhase, workerTarget, workerCapInc, workerCapRef, workerCapDoc, workerCapGrant, workerCapEpoch,
       vaultToken, pendingFocus, pendingReconcile,
       gwCtrlEpoch, gwBrowserEpoch, gwControlSeq, principalActive,
       leaseId, pendingSwitchSeq, activeSocketGen, staleSocketGen, activeTimerGen, staleTimerGen,
       realOverlapViolated, staleUnfenceViolated, staleFocusViolated, staleGwViolated,
       attachRaceViolated, sameLeaseTimerViol, vaultViolated, effectViolated
     >>

\* Human closes the desktop panel while takeover ticket is still ticketed/consumed
\* (before socket attach). Guarded by AllowAbort so HealthyAcquireSucceeds in
\* Fixed_Progress (AllowAbort = FALSE) is preserved.
HumanReleaseBeforeAttach ==
  /\ AllowAbort
  /\ leaseState \in {"ticketed", "consumed"}
  /\ leaseState' = "none"
  /\ leaseDevice' = None
  /\ leaseTarget' = None
  /\ leaseExpectedOwner' = None
  /\ leaseExpectedInc' = 0
  /\ pendingTarget' = None
  /\ vncConnected' = FALSE
  /\ inputGate' = "closed"
  /\ pendingUnfence' = {<<gwCtrlEpoch, leaseId, gwBrowserEpoch, 2*gwControlSeq+1>>}
  /\ staleRelease' = {<<leaseDevice, leaseId>>}
  /\ UNCHANGED <<
       daemonEpoch, cdpConnected, cdpDropped, targetOwner, targetInc, targetDoc, targetRefGen, xFocused,
       daemonCtrlEpoch, daemonControlSeq, daemonFence, daemonFenceOwner, daemonFenceEpoch,
       daemonFenceCtrlEp, takeoverGen, scopeGrantGen,
       workerPhase, workerTarget, workerCapInc, workerCapRef, workerCapDoc, workerCapGrant, workerCapEpoch,
       vaultToken, pendingFocus, pendingReconcile,
       gwCtrlEpoch, gwBrowserEpoch, gwControlSeq, principalActive,
       leaseId, pendingSwitchSeq, activeSocketGen, staleSocketGen, activeTimerGen, staleTimerGen,
       realOverlapViolated, staleUnfenceViolated, staleFocusViolated, staleGwViolated,
       attachRaceViolated, sameLeaseTimerViol, vaultViolated, effectViolated
     >>

\* Voluntary human release from grace (e.g. client disconnects in-flight RFB
\* handshake before sending release, or retries release after disconnect).
\* No AllowAbort guard and no fairness (GraceExpire retains WF).
HumanReleaseFromGrace ==
  /\ leaseState = "grace"
  /\ leaseState' = "none"
  /\ leaseDevice' = None
  /\ leaseTarget' = None
  /\ leaseExpectedOwner' = None
  /\ leaseExpectedInc' = 0
  /\ pendingTarget' = None
  /\ vncConnected' = FALSE
  /\ inputGate' = "closed"
  /\ pendingUnfence' = {<<gwCtrlEpoch, leaseId, gwBrowserEpoch, 2*gwControlSeq+1>>}
  /\ staleRelease' = {<<leaseDevice, leaseId>>}
  /\ UNCHANGED <<
       daemonEpoch, cdpConnected, cdpDropped, targetOwner, targetInc, targetDoc, targetRefGen, xFocused,
       daemonCtrlEpoch, daemonControlSeq, daemonFence, daemonFenceOwner, daemonFenceEpoch,
       daemonFenceCtrlEp, takeoverGen, scopeGrantGen,
       workerPhase, workerTarget, workerCapInc, workerCapRef, workerCapDoc, workerCapGrant, workerCapEpoch,
       vaultToken, pendingFocus, pendingReconcile,
       gwCtrlEpoch, gwBrowserEpoch, gwControlSeq, principalActive,
       leaseId, pendingSwitchSeq, activeSocketGen, staleSocketGen, activeTimerGen, staleTimerGen,
       realOverlapViolated, staleUnfenceViolated, staleFocusViolated, staleGwViolated,
       attachRaceViolated, sameLeaseTimerViol, vaultViolated, effectViolated
     >>

\* Bounded 60s grace timer expires cleanly (WITH weak fairness).
GraceExpire ==
  /\ leaseState = "grace"
  /\ leaseState' = "none"
  /\ leaseDevice' = None
  /\ leaseTarget' = None
  /\ leaseExpectedOwner' = None
  /\ leaseExpectedInc' = 0
  /\ pendingTarget' = None
  /\ vncConnected' = FALSE
  /\ inputGate' = "closed"
  /\ pendingUnfence' = {<<gwCtrlEpoch, leaseId, gwBrowserEpoch, 2*gwControlSeq+1>>}
  /\ staleRelease' = {<<leaseDevice, leaseId>>}
  /\ UNCHANGED <<
       daemonEpoch, cdpConnected, cdpDropped, targetOwner, targetInc, targetDoc, targetRefGen, xFocused,
       daemonCtrlEpoch, daemonControlSeq, daemonFence, daemonFenceOwner, daemonFenceEpoch,
       daemonFenceCtrlEp, takeoverGen, scopeGrantGen,
       workerPhase, workerTarget, workerCapInc, workerCapRef, workerCapDoc, workerCapGrant, workerCapEpoch,
       vaultToken, pendingFocus, pendingReconcile,
       gwCtrlEpoch, gwBrowserEpoch, gwControlSeq, principalActive,
       leaseId, pendingSwitchSeq, activeSocketGen, staleSocketGen, activeTimerGen, staleTimerGen,
       realOverlapViolated, staleUnfenceViolated, staleFocusViolated, staleGwViolated,
       attachRaceViolated, sameLeaseTimerViol, vaultViolated, effectViolated
     >>

\* Delayed conditional unfence arrives at Daemon!
DaemonDeliverUnfence ==
  /\ \E cmd \in pendingUnfence :
       LET cEp   == cmd[1]
           lId   == cmd[2]
           brEp  == cmd[3]
       IN /\ pendingUnfence' = {}
          /\ IF Fault = "stale_unfence"
             THEN
               \* Defect: unconditional unfence opens a newer lease's fence!
               /\ staleUnfenceViolated' =
                    (staleUnfenceViolated \/ (daemonFence = "fenced" /\ (daemonFenceOwner /= lId \/ daemonFenceCtrlEp /= cEp)))
               /\ daemonFence' = "open"
               /\ daemonFenceOwner' = 0
               /\ daemonFenceEpoch' = 0
               /\ daemonFenceCtrlEp' = 0
             ELSE
               IF cmd[4] > 2*daemonControlSeq /\ daemonFence = "fenced" /\ daemonFenceOwner = lId /\ daemonFenceEpoch = brEp /\ daemonFenceCtrlEp = cEp
               THEN
                 /\ daemonFence' = "open"
                 /\ daemonFenceOwner' = 0
                 /\ daemonFenceEpoch' = 0
                 /\ daemonFenceCtrlEp' = 0
                 /\ staleUnfenceViolated' = staleUnfenceViolated
               ELSE
                 UNCHANGED <<daemonFence, daemonFenceOwner, daemonFenceEpoch, daemonFenceCtrlEp, staleUnfenceViolated>>
  /\ UNCHANGED <<
       daemonEpoch, cdpConnected, cdpDropped, targetOwner, targetInc, targetDoc, targetRefGen, xFocused,
       daemonCtrlEpoch, daemonControlSeq, takeoverGen, scopeGrantGen,
       workerPhase, workerTarget, workerCapInc, workerCapRef, workerCapDoc, workerCapGrant, workerCapEpoch,
       vaultToken, pendingFocus, pendingReconcile,
       gwCtrlEpoch, gwBrowserEpoch, gwControlSeq, principalActive,
       leaseState, leaseId, leaseDevice, leaseTarget, leaseExpectedOwner, leaseExpectedInc,
       pendingTarget, pendingSwitchSeq, vncConnected, activeSocketGen, staleSocketGen,
       activeTimerGen, staleTimerGen, inputGate, staleRelease,
       realOverlapViolated, staleFocusViolated, staleGwViolated,
       attachRaceViolated, sameLeaseTimerViol, vaultViolated, effectViolated
     >>

\* Principal revoked while ticketed / consumed / connected!
PrincipalRevoke(d) ==
  /\ AllowAbort
  /\ d \in Devices /\ principalActive[d]
  /\ principalActive' = [principalActive EXCEPT ![d] = FALSE]
  /\ IF leaseState \in {"connected", "switching", "grace"} /\ leaseDevice = d
     THEN
       /\ leaseState' = "none"
       /\ leaseDevice' = None
       /\ leaseTarget' = None
       /\ vncConnected' = FALSE
       /\ inputGate' = "closed"
       /\ pendingUnfence' = {<<gwCtrlEpoch, leaseId, gwBrowserEpoch, 2*gwControlSeq+1>>}
     ELSE
       \* If "consumed", intentionally leaves state="consumed" so SocketAttach MUST recheck principalActive!
       UNCHANGED <<leaseState, leaseDevice, leaseTarget, vncConnected, inputGate, pendingUnfence>>
  /\ UNCHANGED <<
       daemonEpoch, cdpConnected, cdpDropped, targetOwner, targetInc, targetDoc, targetRefGen, xFocused,
       daemonCtrlEpoch, daemonControlSeq, daemonFence, daemonFenceOwner, daemonFenceEpoch,
       daemonFenceCtrlEp, takeoverGen, scopeGrantGen,
       workerPhase, workerTarget, workerCapInc, workerCapRef, workerCapDoc, workerCapGrant, workerCapEpoch,
       vaultToken, pendingFocus, pendingReconcile,
       gwCtrlEpoch, gwBrowserEpoch, gwControlSeq,
       leaseId, leaseExpectedOwner, leaseExpectedInc, pendingTarget, pendingSwitchSeq,
       activeSocketGen, staleSocketGen, activeTimerGen, staleTimerGen, staleRelease,
       realOverlapViolated, staleUnfenceViolated, staleFocusViolated, staleGwViolated,
       attachRaceViolated, sameLeaseTimerViol, vaultViolated, effectViolated
     >>

-----------------------------------------------------------------------------
(* 3. Human Typing, CDP-only Disconnect, Chrome Restart, Gateway Succession *)

HumanType ==
  /\ inputGate = "open"
  /\ realOverlapViolated' = (realOverlapViolated \/ ~AllWorkersIdle)
  /\ targetDoc' =
       IF xFocused \in Targets /\ targetDoc[xFocused] < MaxGen
       THEN [targetDoc EXCEPT ![xFocused] = targetDoc[xFocused] + 1]
       ELSE targetDoc
  /\ UNCHANGED <<
       daemonEpoch, cdpConnected, cdpDropped, targetOwner, targetInc, targetRefGen, xFocused,
       daemonCtrlEpoch, daemonControlSeq, daemonFence, daemonFenceOwner, daemonFenceEpoch,
       daemonFenceCtrlEp, takeoverGen, scopeGrantGen,
       workerPhase, workerTarget, workerCapInc, workerCapRef, workerCapDoc, workerCapGrant, workerCapEpoch,
       vaultToken, pendingUnfence, pendingFocus, pendingReconcile,
       gwCtrlEpoch, gwBrowserEpoch, gwControlSeq, principalActive,
       leaseState, leaseId, leaseDevice, leaseTarget, leaseExpectedOwner, leaseExpectedInc,
       pendingTarget, pendingSwitchSeq, vncConnected, activeSocketGen, staleSocketGen,
       activeTimerGen, staleTimerGen, inputGate, staleRelease,
       staleUnfenceViolated, staleFocusViolated, staleGwViolated,
       attachRaceViolated, sameLeaseTimerViol, vaultViolated, effectViolated
     >>

\* CDP drops while Xvnc still lives! Proxy MUST close inputGate immediately,
\* and Daemon clears its browser-bound fence so no orphan fence survives CDP loss!
CdpDisconnect ==
  /\ AllowRestart
  /\ ~cdpDropped
  /\ cdpConnected
  /\ cdpConnected' = FALSE
  /\ cdpDropped' = TRUE
  /\ inputGate' = "closed"
  /\ daemonFence' = "open"
  /\ daemonFenceOwner' = 0
  /\ daemonFenceEpoch' = 0
  /\ daemonFenceCtrlEp' = 0
  /\ workerPhase' = [s \in WorkerScopes |-> "idle"]
  /\ workerTarget' = [s \in WorkerScopes |-> None]
  /\ workerCapInc' = [s \in WorkerScopes |-> 0]
  /\ workerCapRef' = [s \in WorkerScopes |-> 0]
  /\ workerCapDoc' = [s \in WorkerScopes |-> 0]
  /\ workerCapGrant' = [s \in WorkerScopes |-> 0]
  /\ workerCapEpoch' = [s \in WorkerScopes |-> 0]
  /\ UNCHANGED <<
       daemonEpoch, targetOwner, targetInc, targetDoc, targetRefGen, xFocused,
       daemonCtrlEpoch, daemonControlSeq, takeoverGen, scopeGrantGen,
       vaultToken, pendingUnfence, pendingFocus, pendingReconcile,
       gwCtrlEpoch, gwBrowserEpoch, gwControlSeq, principalActive,
       leaseState, leaseId, leaseDevice, leaseTarget, leaseExpectedOwner, leaseExpectedInc,
       pendingTarget, pendingSwitchSeq, vncConnected, activeSocketGen, staleSocketGen,
       activeTimerGen, staleTimerGen, staleRelease,
       realOverlapViolated, staleUnfenceViolated, staleFocusViolated, staleGwViolated,
       attachRaceViolated, sameLeaseTimerViol, vaultViolated, effectViolated
     >>

\* Same-browser CDP reconnect (Chrome survived while CDP WebSocket dropped & reconnected).
\* Daemon emits cdp_disconnected before cdp_reconnected on the FIFO control stream, so
\* GatewayReconcileBrowser clears any active takeover before reconnect opens admission.
CdpReconnectSameBrowser ==
  /\ AllowRestart
  /\ ~cdpConnected
  /\ ~TakeoverActive
  /\ cdpConnected' = TRUE
  /\ UNCHANGED <<
       daemonEpoch, cdpDropped, targetOwner, targetInc, targetDoc, targetRefGen, xFocused,
       daemonCtrlEpoch, daemonControlSeq, daemonFence, daemonFenceOwner, daemonFenceEpoch,
       daemonFenceCtrlEp, takeoverGen, scopeGrantGen,
       workerPhase, workerTarget, workerCapInc, workerCapRef, workerCapDoc, workerCapGrant, workerCapEpoch,
       vaultToken, pendingUnfence, pendingFocus, pendingReconcile,
       gwCtrlEpoch, gwBrowserEpoch, gwControlSeq, principalActive,
       leaseState, leaseId, leaseDevice, leaseTarget, leaseExpectedOwner, leaseExpectedInc,
       pendingTarget, pendingSwitchSeq, vncConnected, activeSocketGen, staleSocketGen,
       activeTimerGen, staleTimerGen, inputGate, staleRelease,
       realOverlapViolated, staleUnfenceViolated, staleFocusViolated, staleGwViolated,
       attachRaceViolated, sameLeaseTimerViol, vaultViolated, effectViolated
     >>

\* Non-atomic Chrome/Daemon restart (bumps daemonEpoch, drops VNC TCP; Gateway reconciles later).
ChromeRestart ==
  /\ AllowRestart
  /\ daemonEpoch < MaxEpoch
  /\ daemonEpoch' = daemonEpoch + 1
  /\ cdpConnected' = TRUE
  /\ targetOwner' = [t \in Targets |-> "free"]
  /\ targetDoc' = [t \in Targets |-> 1]
  /\ targetRefGen' = [t \in Targets |-> 0]
  /\ xFocused' = "main"
  /\ daemonFence' = "open"
  /\ daemonFenceOwner' = 0
  /\ daemonFenceEpoch' = 0
  /\ daemonFenceCtrlEp' = 0
  /\ workerPhase' = [s \in WorkerScopes |-> "idle"]
  /\ workerTarget' = [s \in WorkerScopes |-> None]
  /\ workerCapInc' = [s \in WorkerScopes |-> 0]
  /\ workerCapRef' = [s \in WorkerScopes |-> 0]
  /\ workerCapDoc' = [s \in WorkerScopes |-> 0]
  /\ workerCapGrant' = [s \in WorkerScopes |-> 0]
  /\ workerCapEpoch' = [s \in WorkerScopes |-> 0]
  /\ vncConnected' = FALSE
  /\ inputGate' = "closed"
  /\ UNCHANGED <<
       cdpDropped, targetInc, daemonCtrlEpoch, daemonControlSeq, takeoverGen, scopeGrantGen,
       vaultToken, pendingUnfence, pendingFocus, pendingReconcile,
       gwCtrlEpoch, gwBrowserEpoch, gwControlSeq, principalActive,
       leaseState, leaseId, leaseDevice, leaseTarget, leaseExpectedOwner, leaseExpectedInc,
       pendingTarget, pendingSwitchSeq, activeSocketGen, staleSocketGen, activeTimerGen, staleTimerGen,
       staleRelease,
       realOverlapViolated, staleUnfenceViolated, staleFocusViolated, staleGwViolated,
       attachRaceViolated, sameLeaseTimerViol, vaultViolated, effectViolated
     >>

\* Gateway-only crash & succession: new gateway boots with gwCtrlEpoch++,
\* while an old gateway's delayed reconcile from oldCtrlEpoch may still be in flight!
GatewaySuccession ==
  /\ AllowRestart
  /\ gwCtrlEpoch < MaxEpoch
  /\ pendingReconcile' = {<<gwCtrlEpoch>>, <<gwCtrlEpoch + 1>>}
  /\ gwCtrlEpoch' = gwCtrlEpoch + 1
  /\ gwBrowserEpoch' = daemonEpoch
  /\ gwControlSeq' = 0
  /\ leaseState' = "none"
  /\ leaseDevice' = None
  /\ leaseTarget' = None
  /\ leaseExpectedOwner' = None
  /\ leaseExpectedInc' = 0
  /\ pendingTarget' = None
  /\ vncConnected' = FALSE
  /\ inputGate' = "closed"
  /\ UNCHANGED <<
       daemonEpoch, cdpConnected, cdpDropped, targetOwner, targetInc, targetDoc, targetRefGen, xFocused,
       daemonCtrlEpoch, daemonControlSeq, daemonFence, daemonFenceOwner, daemonFenceEpoch,
       daemonFenceCtrlEp, takeoverGen, scopeGrantGen,
       workerPhase, workerTarget, workerCapInc, workerCapRef, workerCapDoc, workerCapGrant, workerCapEpoch,
       vaultToken, pendingUnfence, pendingFocus, principalActive,
       leaseId, pendingSwitchSeq, activeSocketGen, staleSocketGen, activeTimerGen, staleTimerGen, staleRelease,
       realOverlapViolated, staleUnfenceViolated, staleFocusViolated, staleGwViolated,
       attachRaceViolated, sameLeaseTimerViol, vaultViolated, effectViolated
     >>

\* Daemon processes /control/reconcile: only strictly newer ctrlEp may reclaim an orphan fence!
\* Fault = "stale_gateway": old gateway reconcile displaces newer gateway's active fence!
DaemonReconcile ==
  /\ \E req \in pendingReconcile :
       LET cEp == req[1]
       IN /\ pendingReconcile' = pendingReconcile \ {req}
          /\ IF Fault = "stale_gateway"
             THEN
               \* Defect: unconditional reconcile accepts stale cEp < daemonCtrlEpoch!
               /\ staleGwViolated' = (staleGwViolated \/ (cEp < daemonCtrlEpoch))
               /\ daemonCtrlEpoch' = cEp
               /\ daemonControlSeq' = 0
               /\ daemonFence' = "open"
               /\ daemonFenceOwner' = 0
               /\ daemonFenceEpoch' = 0
               /\ daemonFenceCtrlEp' = 0
             ELSE
               IF cEp > daemonCtrlEpoch
               THEN
                 /\ daemonCtrlEpoch' = cEp
                 /\ daemonControlSeq' = 0
                 /\ daemonFence' = "open"
                 /\ daemonFenceOwner' = 0
                 /\ daemonFenceEpoch' = 0
                 /\ daemonFenceCtrlEp' = 0
                 /\ staleGwViolated' = staleGwViolated
               ELSE
                 UNCHANGED <<daemonCtrlEpoch, daemonControlSeq, daemonFence, daemonFenceOwner, daemonFenceEpoch, daemonFenceCtrlEp, staleGwViolated>>
  /\ UNCHANGED <<
       daemonEpoch, cdpConnected, cdpDropped, targetOwner, targetInc, targetDoc, targetRefGen, xFocused,
       takeoverGen, scopeGrantGen,
       workerPhase, workerTarget, workerCapInc, workerCapRef, workerCapDoc, workerCapGrant, workerCapEpoch,
       vaultToken, pendingUnfence, pendingFocus,
       gwCtrlEpoch, gwBrowserEpoch, gwControlSeq, principalActive,
       leaseState, leaseId, leaseDevice, leaseTarget, leaseExpectedOwner, leaseExpectedInc,
       pendingTarget, pendingSwitchSeq, vncConnected, activeSocketGen, staleSocketGen,
       activeTimerGen, staleTimerGen, inputGate, staleRelease,
       realOverlapViolated, staleUnfenceViolated, staleFocusViolated,
       attachRaceViolated, sameLeaseTimerViol, vaultViolated, effectViolated
     >>

\* Gateway reconciles after ChromeRestart (or CdpDisconnect) and enqueues conditional unfence.
GatewayReconcileBrowser ==
  /\ (gwBrowserEpoch < daemonEpoch \/ (~cdpConnected /\ TakeoverActive))
  /\ gwBrowserEpoch' = daemonEpoch
  /\ pendingUnfence' = IF TakeoverActive THEN {<<gwCtrlEpoch, leaseId, gwBrowserEpoch, 2*gwControlSeq+1>>} ELSE pendingUnfence
  /\ leaseState' = "none"
  /\ leaseDevice' = None
  /\ leaseTarget' = None
  /\ leaseExpectedOwner' = None
  /\ leaseExpectedInc' = 0
  /\ pendingTarget' = None
  /\ pendingSwitchSeq' = 0
  /\ vncConnected' = FALSE
  /\ inputGate' = "closed"
  /\ staleSocketGen' = 0
  /\ staleTimerGen' = 0
  /\ UNCHANGED <<
       daemonEpoch, cdpConnected, cdpDropped, targetOwner, targetInc, targetDoc, targetRefGen, xFocused,
       daemonCtrlEpoch, daemonControlSeq, daemonFence, daemonFenceOwner, daemonFenceEpoch,
       daemonFenceCtrlEp, takeoverGen, scopeGrantGen,
       workerPhase, workerTarget, workerCapInc, workerCapRef, workerCapDoc, workerCapGrant, workerCapEpoch,
       vaultToken, pendingFocus, pendingReconcile,
       gwCtrlEpoch, gwControlSeq, principalActive,
       leaseId, activeSocketGen, activeTimerGen, staleRelease,
       realOverlapViolated, staleUnfenceViolated, staleFocusViolated, staleGwViolated,
       attachRaceViolated, sameLeaseTimerViol, vaultViolated, effectViolated
     >>

-----------------------------------------------------------------------------
(* Next & Fairness *)

\* No further takeover can be admitted after its bounded lease/sequence budget
\* is spent (or the last principal was revoked). Never mask a transition or
\* leave an outstanding control request, worker effect or vault token.
Quiescent ==
  /\ (leaseId = MaxLeaseId \/ gwControlSeq = MaxSeq \/ \A d \in Devices : ~principalActive[d])
  /\ leaseState \in {"none", "connected"} /\ AllWorkersIdle
  /\ pendingUnfence = {} /\ pendingFocus = {} /\ pendingReconcile = {} /\ vaultToken = {}
  /\ (leaseState = "none" => daemonFence # "fenced")
  /\ UNCHANGED vars

Next ==
  \/ Quiescent
  \/ \E s \in WorkerScopes, t \in Targets :
       \/ WorkerCreateTarget(s, t)
       \/ WorkerResnapshot(s, t)
       \/ WorkerDispatch(s, t)
       \/ VaultInspect(s, t)
  \/ \E s \in WorkerScopes :
       \/ WorkerApplyEffect(s)
       \/ VaultSubmitEffect(s)
       \/ ScopeGrantRotate(s)
  \/ \E t \in Targets :
       \/ PageNavigate(t)
       \/ MoveTargetToMain(t)
       \/ CloseTarget(t)
  \/ VaultTokenDrop
  \/ VaultFill
  \/ \E d \in Devices, dst \in TargetOrMain : AcquireBegin(d, dst)
  \/ AcquireIssueTicket
  \/ AcquireAbort
  \/ TicketConsume
  \/ SocketAttach
  \/ ReservationExpire
  \/ \E dst \in TargetOrMain : SwitchBegin(dst)
  \/ \E dst \in TargetOrMain : ViewFocusBegin(dst)
  \/ DaemonApplyFocus
  \/ SwitchFallback
  \/ DisconnectToGrace
  \/ ReconnectFromGrace
  \/ StaleTimerOrDetachFires
  \/ HumanRelease
  \/ HumanReleaseBeforeAttach
  \/ HumanReleaseFromGrace
  \/ GraceExpire
  \/ DaemonDeliverUnfence
  \/ \E d \in Devices : PrincipalRevoke(d)
  \/ HumanType
  \/ CdpDisconnect
  \/ CdpReconnectSameBrowser
  \/ ChromeRestart
  \/ GatewaySuccession
  \/ DaemonReconcile
  \/ GatewayReconcileBrowser

Fairness ==
  /\ \A s \in WorkerScopes :
       /\ WF_vars(WorkerApplyEffect(s))
       /\ WF_vars(VaultSubmitEffect(s))
  /\ WF_vars(AcquireIssueTicket)
  /\ WF_vars(TicketConsume)
  /\ WF_vars(SocketAttach)
  /\ WF_vars(DaemonApplyFocus)
  /\ WF_vars(DaemonDeliverUnfence)
  /\ WF_vars(DaemonReconcile)
  /\ WF_vars(GatewayReconcileBrowser)
  /\ WF_vars(GraceExpire)
  /\ (AllowAbort => WF_vars(AcquireAbort))
  /\ (AllowAbort => WF_vars(SwitchFallback))
  /\ (AllowAbort => WF_vars(ReservationExpire))

Spec == Init /\ [][Next]_vars /\ Fairness

-----------------------------------------------------------------------------
(* Complete TypeOK covering every variable & collection *)

TypeOK ==
  /\ daemonEpoch \in 1..MaxEpoch
  /\ cdpConnected \in BOOLEAN
  /\ cdpDropped \in BOOLEAN
  /\ targetOwner \in [Targets -> {"free", "main"} \cup WorkerScopes]
  /\ targetInc \in [Targets -> 0..MaxTargetInc]
  /\ targetDoc \in [Targets -> 1..MaxSeq]
  /\ targetRefGen \in [Targets -> 0..MaxSeq]
  /\ xFocused \in TargetOrMain
  /\ daemonCtrlEpoch \in 1..MaxEpoch
  /\ daemonControlSeq \in 0..MaxSeq
  /\ daemonFence \in {"open", "fenced"}
  /\ daemonFenceOwner \in 0..MaxLeaseId
  /\ daemonFenceEpoch \in 0..MaxEpoch
  /\ daemonFenceCtrlEp \in 0..MaxEpoch
  /\ takeoverGen \in 0..MaxLeaseId
  /\ scopeGrantGen \in [WorkerScopes -> 1..MaxSeq]
  /\ workerPhase \in [WorkerScopes -> {"idle", "dispatched", "vault_submitting"}]
  /\ workerTarget \in [WorkerScopes -> Targets \cup {None}]
  /\ workerCapInc \in [WorkerScopes -> 0..MaxTargetInc]
  /\ workerCapRef \in [WorkerScopes -> 0..MaxSeq]
  /\ workerCapDoc \in [WorkerScopes -> 0..MaxSeq]
  /\ workerCapGrant \in [WorkerScopes -> 0..MaxSeq]
  /\ workerCapEpoch \in [WorkerScopes -> 0..MaxEpoch]
  /\ \A tok \in vaultToken :
       tok[1] \in WorkerScopes /\ tok[2] \in Targets /\ tok[3] \in 0..MaxTargetInc
       /\ tok[4] \in 1..MaxSeq /\ tok[5] \in 1..MaxEpoch /\ tok[6] \in 0..MaxLeaseId /\ tok[7] \in 1..MaxSeq
  /\ \A u \in pendingUnfence : u[1] \in 1..MaxEpoch /\ u[2] \in 1..MaxLeaseId /\ u[3] \in 1..MaxEpoch /\ u[4] \in 1..(2*MaxSeq+1)
  /\ \A f \in pendingFocus :
       f[1] \in 1..MaxEpoch /\ f[2] \in {"takeover", "view"} /\ f[3] \in 0..MaxLeaseId /\ f[4] \in TargetOrMain
       /\ f[5] \in 1..MaxEpoch /\ f[6] \in 0..MaxSeq /\ f[7] \in AllScopes /\ f[8] \in 0..MaxTargetInc
  /\ \A r \in pendingReconcile : r[1] \in 1..MaxEpoch
  /\ gwCtrlEpoch \in 1..MaxEpoch
  /\ gwBrowserEpoch \in 1..MaxEpoch
  /\ gwControlSeq \in 0..MaxSeq
  /\ principalActive \in [Devices -> BOOLEAN]
  /\ leaseState \in {"none", "acquiring", "ticketed", "consumed", "connected", "switching", "grace"}
  /\ leaseId \in 0..MaxLeaseId
  /\ leaseDevice \in Devices \cup {None}
  /\ leaseTarget \in TargetOrMain \cup {None}
  /\ leaseExpectedOwner \in AllScopes \cup {None}
  /\ leaseExpectedInc \in 0..MaxTargetInc
  /\ pendingTarget \in TargetOrMain \cup {None}
  /\ pendingSwitchSeq \in 0..MaxSeq
  /\ vncConnected \in BOOLEAN
  /\ activeSocketGen \in 0..MaxSeq
  /\ staleSocketGen \in 0..MaxSeq
  /\ activeTimerGen \in 0..MaxSeq
  /\ staleTimerGen \in 0..MaxSeq
  /\ inputGate \in {"closed", "open"}
  /\ \A sr \in staleRelease : sr[1] \in Devices /\ sr[2] \in 1..MaxLeaseId
  /\ realOverlapViolated \in BOOLEAN
  /\ staleUnfenceViolated \in BOOLEAN
  /\ staleFocusViolated \in BOOLEAN
  /\ staleGwViolated \in BOOLEAN
  /\ attachRaceViolated \in BOOLEAN
  /\ sameLeaseTimerViol \in BOOLEAN
  /\ vaultViolated \in BOOLEAN
  /\ effectViolated \in BOOLEAN

-----------------------------------------------------------------------------
(* Safety Invariants *)

InputGateSafety ==
  inputGate = "open" =>
    /\ leaseState = "connected"
    /\ vncConnected
    /\ cdpConnected
    /\ gwBrowserEpoch = daemonEpoch
    /\ gwCtrlEpoch = daemonCtrlEpoch
    /\ daemonFence = "fenced"
    /\ daemonFenceOwner = leaseId
    /\ daemonFenceEpoch = daemonEpoch
    /\ (TargetAlive(leaseTarget) => xFocused = leaseTarget)
    /\ AllWorkersIdle

GateClosedUnlessConnected ==
  (leaseState /= "connected" \/ ~vncConnected \/ ~cdpConnected) => inputGate = "closed"

NoRealWorkerInputOverlap == ~realOverlapViolated
NoStaleUnfence == ~staleUnfenceViolated
NoStaleFocus == ~staleFocusViolated
NoStaleGateway == ~staleGwViolated
NoAttachRace == ~attachRaceViolated
SameLeaseSocketPreserved == ~sameLeaseTimerViol
NoVaultRace == ~vaultViolated
NoEffectOnMovedOrStaleRef == ~effectViolated

-----------------------------------------------------------------------------
(* Liveness Properties *)

TransitionsResolve ==
  [](leaseState \in {"acquiring", "switching"} => <>(leaseState \in {"ticketed", "connected", "grace", "none"}))

UnattachedClears ==
  [](leaseState \in {"ticketed", "consumed", "grace"} => <>(leaseState \in {"connected", "none"}))

UnownedFenceLifts ==
  []((leaseState = "none" /\ pendingUnfence /= {}) => <>(daemonFence = "open" \/ TakeoverActive))

\* Positive progress property (checked in Fixed_Progress with AllowAbort=FALSE, AllowRestart=FALSE):
\* A healthy acquire on a stable target MUST actually reach connected + open gate!
HealthyAcquireSucceeds ==
  [](leaseState = "acquiring" => <>(leaseState = "connected" /\ inputGate = "open"))

=============================================================================
