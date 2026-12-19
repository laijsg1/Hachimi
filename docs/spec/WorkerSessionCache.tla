-------------------------- MODULE WorkerSessionCache --------------------------
EXTENDS Naturals

CONSTANTS LastTurn, Fault
ASSUME LastTurn \in {2,3} /\ Fault \in {"fixed","watermark","lostExposure","coldCancel","lateReceipt","privacy","coldSeedPrivacy","autoCompactPrune","subagentEarlyComplete","reclassifyWrite","postCompactMemory","staleMemory","externalForgetLeak","selfEcho","brokerDrain","archivalPromptLeak","staleArchivalRecall","archivalSelfOverlay","autoDeliverBindingReuse","autoDeliverUnknownReceipt","autoDeliverAfterStop"}

VARIABLE exposedRevision
VARIABLES turn, phase, binding, claimedReady, path, delivery, outcome, watermark, memory, delta,
          epoch, sessionEpoch, admittedEpoch, steer, issued, receipt, subagentAsync, provisional, claimed, evidence, faultUsed
VARIABLES claimEpoch, blockEpoch, autoCompact, compactUsed, pruned, brokerUndrained, autoDelivered, cancelOrigin
VARIABLES reseedPending, retracted, externalForgetTurn, wroteSelf
VARIABLES memRev, taskMemRev, deliveryRev, recordedRevs, actualExposedRevs, recalledInTurn, archivalForgotten
\* Distinct Core vs Archival versioned handles across monotonic revisions 0..4:
\*   Rev 1: Core {0, 1} (m0@v1), Archival {11} (superseded at rev 2); Turn 1 self-writes Core 2 & Archival 4.
\*   Rev 2: Core {1, 2} (0 demoted Core -> Archival 10), Archival {4, 10}.
\*   Rev 3 (Archive-only advance): Core {1, 2} (IDENTICAL to rev 2!), Archival {4, 10, 14} (14 added with lifetime {3, 4}).
\*   Rev 4 (Core promotion): Core {1, 2, 3, 20} (10 promoted Archival -> Core 20, plus Core 3), Archival {4, 14}.
MaxMemRev == 4
CoreHandles == {0, 1, 2, 3, 20}
ArchivalHandles == {4, 10, 11, 14}
CoreAt(r) ==
  CASE r = 0 -> {}
    [] r = 1 -> {0, 1}
    [] r = 2 -> {1, 2}
    [] r = 3 -> {1, 2}
    [] OTHER -> {1, 2, 3, 20}
ArchivalAt(r) ==
  CASE r = 0 -> {}
    [] r = 1 -> {11}
    [] r = 2 -> {4, 10}
    [] r = 3 -> {4, 10, 14}
    [] OTHER -> {4, 14}
ArchivalLiveRevs(h) ==
  CASE h = 11 -> {1}
    [] h = 10 -> {2, 3}
    [] h = 14 -> {3, 4}
    [] OTHER -> {}
history == <<reseedPending,retracted,externalForgetTurn,wroteSelf>>
NoBlocks == 2  \* Privacy epochs in this bounded model are 0 and 1.
maintenance == <<autoCompact, compactUsed, pruned, history>>
archivalVars == <<memRev, taskMemRev, deliveryRev, recordedRevs, actualExposedRevs, recalledInTurn, archivalForgotten>>
vars == <<exposedRevision,turn,phase,binding,claimedReady,path,delivery,outcome,watermark,memory,delta,
          epoch,sessionEpoch,admittedEpoch,steer,issued,receipt,subagentAsync,provisional,claimed,evidence,faultUsed,claimEpoch,blockEpoch,brokerUndrained,autoDelivered,cancelOrigin,maintenance,archivalVars>>

\* Revision 0 is already committed. Each new turn has one new fact available.
\* memory represents the facts the physical ACP session actually retained.
Init ==
  /\ exposedRevision = 0
  /\ memRev = 0 /\ taskMemRev = 0 /\ deliveryRev = 0
  /\ recordedRevs = {} /\ actualExposedRevs = {} /\ recalledInTurn = FALSE /\ archivalForgotten = 0
  /\ wroteSelf = FALSE /\ reseedPending = FALSE /\ retracted = {} /\ externalForgetTurn = 0
  /\ claimEpoch = 0 /\ blockEpoch = NoBlocks /\ autoCompact = "none" /\ compactUsed = FALSE /\ pruned = FALSE /\ brokerUndrained = FALSE /\ autoDelivered = FALSE /\ cancelOrigin = "none"
  /\ turn = 0 /\ phase = "idle" /\ binding = "ready" /\ claimedReady = FALSE /\ path = "new"
  /\ delivery = "committed" /\ outcome = "completed"
  /\ watermark = 0 /\ memory = {} /\ delta = {}
  /\ epoch = 0 /\ sessionEpoch = 0 /\ admittedEpoch = 0
  /\ steer = [state |-> "none", owner |-> 0] /\ issued = 0 /\ receipt = "none" /\ subagentAsync = FALSE
  /\ provisional = FALSE /\ claimed = FALSE /\ evidence = "none" /\ faultUsed = FALSE

Claim ==
  /\ UNCHANGED exposedRevision
  /\ autoCompact = "none" /\ claimEpoch' = epoch /\ blockEpoch' = NoBlocks /\ pruned' = FALSE
  /\ UNCHANGED <<autoCompact,compactUsed,history,archivalForgotten>>
  /\ phase = "idle" /\ turn < LastTurn
  /\ LET nextTurn == turn + 1
         nextPath == IF binding = "ready" THEN "resume" ELSE "new"
         \* Turn 1 -> rev 1; Turn 2 -> rev 2; Turn 3 -> if ArchiveOnlyAdvance bumped memRev to 3,
         \* allows resuming at strictly newer archive-only rev 3 (CoreAt(3)=CoreAt(2)) OR Core promotion rev 4.
         \* Also allows an older queued task.memoryRevision = 1 when resuming watermark = 2 (Opus P1-4).
         baseTaskRevs ==
           CASE nextTurn = 1 -> {1}
             [] nextTurn = 2 -> {2}
             [] OTHER -> IF memRev = 3 THEN {3, 4} ELSE {4}
         candidateTaskRevs ==
           IF nextPath = "resume" /\ watermark = 2 THEN baseTaskRevs \cup {1} ELSE baseTaskRevs
     IN \E tRev \in candidateTaskRevs :
          /\ turn' = nextTurn /\ phase' = "prepared" /\ delivery' = "prepared"
          /\ claimedReady' = (binding = "ready")
          /\ path' = nextPath
          /\ taskMemRev' = tRev
          /\ memRev' = IF tRev > memRev THEN tRev ELSE memRev
          /\ deliveryRev' = IF nextPath = "resume" /\ watermark > tRev THEN watermark ELSE tRev
          /\ recordedRevs' = IF nextPath = "new" THEN {} ELSE recordedRevs
          /\ actualExposedRevs' = IF nextPath = "new" THEN {} ELSE actualExposedRevs
          /\ recalledInTurn' = FALSE
  /\ binding' = "busy" /\ outcome' = "pending" /\ receipt' = "none" /\ subagentAsync' = FALSE /\ brokerUndrained' = FALSE /\ autoDelivered' = FALSE /\ cancelOrigin' = "none"
  /\ provisional' = FALSE /\ claimed' = FALSE /\ evidence' = "none"
  /\ UNCHANGED <<watermark,memory,delta,epoch,sessionEpoch,admittedEpoch,steer,issued,faultUsed>>

BuildBlocks ==
  /\ UNCHANGED exposedRevision
  /\ phase = "prepared" /\ blockEpoch = NoBlocks /\ blockEpoch' = epoch
  /\ UNCHANGED <<turn,phase,binding,claimedReady,path,delivery,outcome,watermark,memory,delta,
                 epoch,sessionEpoch,admittedEpoch,steer,issued,receipt,subagentAsync,provisional,claimed,evidence,faultUsed,claimEpoch,brokerUndrained,autoDelivered,cancelOrigin,maintenance,archivalVars>>

\* Turn one writes Core fact 2 and Archival fact 4 during its delivery.
\* overlaySelfMemory must filter by tier = 'core' so archival self-writes never
\* enter Known or the resident Core prompt (Fault="archivalSelfOverlay" omits this filter).
OwnWriteCore(t) == IF t = 1 THEN {2} ELSE {}
OwnWriteArchival(t) == IF t = 1 THEN {4} ELSE {}
Known == CoreAt(watermark)
         \cup (IF wroteSelf /\ (watermark = 1 \/ Fault = "selfEcho") THEN OwnWriteCore(1) ELSE {})
         \cup (IF Fault = "archivalSelfOverlay" /\ wroteSelf /\ watermark = 1 THEN OwnWriteArchival(1) ELSE {})

CanSend ==
  /\ blockEpoch # NoBlocks
  /\ (blockEpoch = epoch /\ claimEpoch = epoch)
     \/ (Fault = "coldSeedPrivacy" /\ path = "new")
     \/ (Fault = "privacy" /\ path = "resume")

Send ==
  /\ exposedRevision' = deliveryRev
  /\ CanSend /\ wroteSelf' = (wroteSelf \/ turn = 1)
  /\ UNCHANGED <<claimEpoch,blockEpoch,autoCompact,compactUsed,pruned,reseedPending,externalForgetTurn,memRev,taskMemRev,deliveryRev,archivalForgotten>>
  /\ phase = "prepared" /\ binding = "busy"
  /\ phase' = "running" /\ delivery' = "sending"
  /\ LET baseDelta == IF path = "new" \/ (reseedPending /\ Fault # "postCompactMemory")
                      THEN CoreAt(deliveryRev) ELSE CoreAt(deliveryRev) \ Known
     IN delta' = baseDelta \cup (IF Fault = "archivalPromptLeak" THEN ArchivalAt(deliveryRev) ELSE {})
  /\ retracted' = IF path = "resume" /\ ~reseedPending /\ Fault # "staleMemory"
                  THEN Known \ CoreAt(deliveryRev) ELSE {}
  /\ memory' = IF path = "new" THEN {} ELSE memory
  /\ sessionEpoch' = IF path = "new" THEN epoch ELSE sessionEpoch
  /\ admittedEpoch' = epoch
  /\ recordedRevs' = IF path = "new" THEN {deliveryRev} ELSE recordedRevs \cup {deliveryRev}
  /\ actualExposedRevs' =
       LET exposedNow == IF archivalForgotten # 0 /\ deliveryRev \in ArchivalLiveRevs(archivalForgotten) THEN {} ELSE {deliveryRev}
       IN IF path = "new" THEN exposedNow ELSE actualExposedRevs \cup exposedNow
  /\ recalledInTurn' = FALSE
  /\ UNCHANGED <<turn,binding,claimedReady,path,outcome,watermark,epoch,steer,issued,receipt,subagentAsync,provisional,claimed,evidence,faultUsed,brokerUndrained,autoDelivered,cancelOrigin>>

\* Physical ACP resume can fail and fall back to creating a fresh session ("new")
\* even when Claim observed binding = "ready"; startWorkerDelivery records setup.path.
SendFallbackNew ==
  /\ exposedRevision' = deliveryRev
  /\ CanSend /\ wroteSelf' = (wroteSelf \/ turn = 1)
  /\ UNCHANGED <<claimEpoch,blockEpoch,autoCompact,compactUsed,pruned,reseedPending,externalForgetTurn,memRev,taskMemRev,deliveryRev,archivalForgotten>>
  /\ phase = "prepared" /\ binding = "busy" /\ path = "resume"
  /\ phase' = "running" /\ delivery' = "sending" /\ path' = "new"
  /\ delta' = CoreAt(deliveryRev) \cup (IF Fault = "archivalPromptLeak" THEN ArchivalAt(deliveryRev) ELSE {})
  /\ memory' = {} /\ retracted' = {}
  /\ sessionEpoch' = epoch /\ admittedEpoch' = epoch
  /\ recordedRevs' = {deliveryRev}
  /\ actualExposedRevs' = IF archivalForgotten # 0 /\ deliveryRev \in ArchivalLiveRevs(archivalForgotten) THEN {} ELSE {deliveryRev}
  /\ recalledInTurn' = FALSE
  /\ UNCHANGED <<turn,binding,claimedReady,outcome,watermark,epoch,steer,issued,receipt,subagentAsync,provisional,claimed,evidence,faultUsed,brokerUndrained,autoDelivered,cancelOrigin>>

\* Pre-send oversize rejection checks the final assembled prompt BEFORE startWorkerDelivery,
\* never transitions delivery to "sending" or "unknown", leaves watermark/memory unchanged,
\* and restores an eligible ready binding without cold-retrying.
RejectOversizedPrompt ==
  /\ UNCHANGED exposedRevision
  /\ phase = "prepared" /\ binding = "busy" /\ blockEpoch # NoBlocks
  /\ phase' = "idle" /\ outcome' = "failed" /\ delivery' = "rejected"
  /\ LET nextBinding == IF claimedReady /\ claimEpoch = epoch THEN "ready" ELSE "invalid"
     IN /\ binding' = nextBinding
        /\ taskMemRev' = 0 /\ deliveryRev' = 0 /\ recalledInTurn' = FALSE
        /\ recordedRevs' = IF nextBinding = "invalid" THEN {} ELSE recordedRevs
        /\ actualExposedRevs' = IF nextBinding = "invalid" THEN {} ELSE actualExposedRevs
  /\ UNCHANGED <<turn,claimedReady,path,watermark,memory,delta,epoch,sessionEpoch,admittedEpoch,steer,issued,receipt,subagentAsync,provisional,claimed,evidence,faultUsed,claimEpoch,blockEpoch,brokerUndrained,autoDelivered,cancelOrigin,maintenance,memRev,archivalForgotten>>

Complete ==
  /\ UNCHANGED exposedRevision
  /\ UNCHANGED <<claimEpoch,blockEpoch,autoCompact,compactUsed,pruned,retracted,externalForgetTurn,wroteSelf,brokerUndrained,autoDelivered,cancelOrigin,memRev,archivalForgotten>>
  /\ reseedPending' = FALSE /\ (externalForgetTurn # turn \/ Fault = "externalForgetLeak")
  /\ phase = "running" /\ (~brokerUndrained \/ Fault = "brokerDrain")
  /\ phase' = "idle" /\ delivery' = "committed" /\ outcome = "pending" /\ outcome' = "completed"
  /\ subagentAsync' = FALSE /\ provisional' = FALSE /\ claimed' = FALSE /\ evidence' = "none"
  /\ receipt' = IF subagentAsync THEN "none" ELSE receipt
  /\ LET nextBinding == IF binding = "draining" \/ (receipt = "unknown" /\ ~subagentAsync) THEN "invalid" ELSE "ready"
     IN /\ binding' = nextBinding
        /\ taskMemRev' = 0 /\ deliveryRev' = 0 /\ recalledInTurn' = FALSE
        /\ recordedRevs' = IF nextBinding = "invalid" THEN {} ELSE recordedRevs
        /\ actualExposedRevs' = IF nextBinding = "invalid" THEN {} ELSE actualExposedRevs
  /\ memory' = (memory \ retracted) \cup delta \cup OwnWriteCore(turn) /\ watermark' = deliveryRev
  /\ UNCHANGED <<turn,claimedReady,path,delta,epoch,sessionEpoch,admittedEpoch,steer,issued,faultUsed>>

\* Running turn whose broker drain timed out settles fail-closed without cache retention or watermark advance.
SettleUndrained ==
  /\ UNCHANGED exposedRevision
  /\ UNCHANGED <<claimEpoch,blockEpoch,maintenance,memRev,archivalForgotten>>
  /\ phase = "running" /\ brokerUndrained /\ Fault # "brokerDrain" /\ outcome = "pending"
  /\ phase' = "idle" /\ delivery' = "unknown" /\ outcome' = "interrupted_unknown"
  /\ subagentAsync' = FALSE /\ provisional' = FALSE /\ claimed' = FALSE /\ evidence' = "none"
  /\ binding' = "invalid"
  /\ taskMemRev' = 0 /\ deliveryRev' = 0 /\ recalledInTurn' = FALSE /\ recordedRevs' = {} /\ actualExposedRevs' = {}
  /\ UNCHANGED <<turn,claimedReady,path,watermark,memory,delta,epoch,sessionEpoch,admittedEpoch,steer,issued,receipt,faultUsed,brokerUndrained,autoDelivered,cancelOrigin>>

\* Interactive thread race: parent receives genuine end_turn (waiting for child subagents to finish)
\* while a user cancel/steer is in flight; primary-worker promotes the turn to completed instead of
\* cancelling/replaying over the completed write, and any pending steer becomes a normal next turn.
CompleteDuringCancel ==
  /\ UNCHANGED exposedRevision
  /\ UNCHANGED <<claimEpoch,blockEpoch,autoCompact,compactUsed,pruned,retracted,externalForgetTurn,wroteSelf,brokerUndrained,autoDelivered,cancelOrigin,memRev,archivalForgotten>>
  /\ reseedPending' = FALSE /\ (externalForgetTurn # turn \/ Fault = "externalForgetLeak")
  /\ phase = "cancelling" /\ subagentAsync /\ outcome = "pending" /\ (~brokerUndrained \/ Fault = "brokerDrain")
  /\ phase' = "idle" /\ delivery' = "committed" /\ outcome' = "completed"
  /\ subagentAsync' = FALSE /\ provisional' = FALSE /\ claimed' = FALSE /\ evidence' = "none" /\ receipt' = "none"
  /\ LET nextBinding == IF binding = "draining" THEN "invalid" ELSE "ready"
     IN /\ binding' = nextBinding
        /\ taskMemRev' = 0 /\ deliveryRev' = 0 /\ recalledInTurn' = FALSE
        /\ recordedRevs' = IF nextBinding = "invalid" THEN {} ELSE recordedRevs
        /\ actualExposedRevs' = IF nextBinding = "invalid" THEN {} ELSE actualExposedRevs
  /\ memory' = (memory \ retracted) \cup delta \cup OwnWriteCore(turn) /\ watermark' = deliveryRev
  /\ steer' = IF steer.state = "pending" THEN [steer EXCEPT !.state = "none"] ELSE steer
  /\ UNCHANGED <<turn,claimedReady,path,delta,epoch,sessionEpoch,admittedEpoch,issued,faultUsed>>

\* Stale-background watchdog auto-delivery: model already produced a complete final reply while an
\* earlier non-subagent background tool hung. Terminates the process (binding MUST become invalid),
\* requires unrevoked auto_deliver intent, never swallows a pending user steer, never completes
\* with unknown receipts, undrained broker, or external forget.
AutoDeliverStaleBackground ==
  /\ UNCHANGED exposedRevision
  /\ UNCHANGED <<claimEpoch,blockEpoch,autoCompact,compactUsed,pruned,retracted,externalForgetTurn,wroteSelf,brokerUndrained,cancelOrigin,memRev,archivalForgotten>>
  /\ reseedPending' = FALSE
  /\ phase = "cancelling" /\ outcome = "pending" /\ ~subagentAsync
  /\ (cancelOrigin = "auto_deliver" \/ Fault = "autoDeliverAfterStop")
  /\ (receipt = "none" \/ Fault = "autoDeliverUnknownReceipt")
  /\ (~brokerUndrained \/ Fault = "brokerDrain")
  /\ (externalForgetTurn # turn \/ Fault = "externalForgetLeak")
  /\ (steer.state # "pending" \/ Fault = "autoDeliverAfterStop")
  /\ phase' = "idle" /\ delivery' = "committed" /\ outcome' = "completed" /\ autoDelivered' = TRUE
  /\ provisional' = FALSE /\ claimed' = FALSE /\ evidence' = "none"
  /\ LET nextBinding == IF Fault = "autoDeliverBindingReuse" THEN "ready" ELSE "invalid"
     IN /\ binding' = nextBinding
        /\ taskMemRev' = 0 /\ deliveryRev' = 0 /\ recalledInTurn' = FALSE
        /\ recordedRevs' = IF nextBinding = "invalid" THEN {} ELSE recordedRevs
        /\ actualExposedRevs' = IF nextBinding = "invalid" THEN {} ELSE actualExposedRevs
  /\ memory' = (memory \ retracted) \cup delta \cup OwnWriteCore(turn) /\ watermark' = deliveryRev
  /\ UNCHANGED <<turn,claimedReady,path,delta,epoch,sessionEpoch,admittedEpoch,steer,issued,receipt,subagentAsync,faultUsed>>

Cancel(withSteer) ==
  /\ UNCHANGED exposedRevision
  /\ UNCHANGED <<claimEpoch,blockEpoch,maintenance,archivalVars>>
  /\ phase = "running" /\ (~withSteer \/ steer.state = "none")
  /\ phase' = "cancelling" /\ cancelOrigin' = "user"
  /\ steer' = IF withSteer THEN [state |-> "pending", owner |-> turn] ELSE steer
  /\ UNCHANGED <<turn,binding,claimedReady,path,delivery,outcome,watermark,memory,delta,epoch,sessionEpoch,admittedEpoch,issued,receipt,subagentAsync,provisional,claimed,evidence,faultUsed,brokerUndrained,autoDelivered>>

StartAutoDeliverCancel ==
  /\ UNCHANGED exposedRevision
  /\ UNCHANGED <<claimEpoch,blockEpoch,maintenance,archivalVars>>
  /\ phase = "running" /\ ~subagentAsync /\ steer.state = "none"
  /\ phase' = "cancelling" /\ cancelOrigin' = "auto_deliver"
  /\ UNCHANGED <<turn,binding,claimedReady,path,delivery,outcome,watermark,memory,delta,epoch,sessionEpoch,admittedEpoch,steer,issued,receipt,subagentAsync,provisional,claimed,evidence,faultUsed,brokerUndrained,autoDelivered>>

\* Explicit manual stop or first steer arriving while watchdog auto-delivery is draining revokes auto_deliver intent.
LateUserInterrupt(withSteer) ==
  /\ UNCHANGED exposedRevision
  /\ UNCHANGED <<claimEpoch,blockEpoch,maintenance,archivalVars>>
  /\ phase = "cancelling" /\ cancelOrigin = "auto_deliver" /\ (~withSteer \/ steer.state = "none")
  /\ cancelOrigin' = "user"
  /\ steer' = IF withSteer THEN [state |-> "pending", owner |-> turn] ELSE steer
  /\ UNCHANGED <<turn,phase,binding,claimedReady,path,delivery,outcome,watermark,memory,delta,epoch,sessionEpoch,admittedEpoch,issued,receipt,subagentAsync,provisional,claimed,evidence,faultUsed,brokerUndrained,autoDelivered>>

\* The one physical write (or async subagent launch) may first be observed by ACP during cancellation.
\* issued is the external history. receipt is the durable, turn-scoped observation.
\* Single-write bounded model approximation; production tracks per-tool-call DB receipts independently.
Observe(isSubagent) ==
  /\ UNCHANGED exposedRevision
  /\ UNCHANGED <<claimEpoch,blockEpoch,maintenance,archivalVars>>
  /\ phase \in {"running","cancelling"} /\ issued = 0 /\ receipt = "none"
  /\ issued' = turn
  /\ subagentAsync' = isSubagent
  /\ receipt' = IF Fault = "lateReceipt" /\ phase = "cancelling" THEN "none" ELSE "unknown"
  /\ provisional' = (isSubagent /\ receipt' = "unknown")
  /\ claimed' = (~isSubagent /\ receipt' = "unknown")
  /\ evidence' = IF isSubagent THEN "none" ELSE "write"
  /\ UNCHANGED <<turn,phase,binding,claimedReady,path,delivery,outcome,watermark,memory,delta,epoch,sessionEpoch,admittedEpoch,steer,faultUsed,brokerUndrained,autoDelivered,cancelOrigin>>

\* Sparse read-only subagent observation before metadata arrives (issued remains 0).
ObserveProvisionalRead ==
  /\ UNCHANGED exposedRevision
  /\ UNCHANGED <<claimEpoch,blockEpoch,maintenance,archivalVars>>
  /\ phase \in {"running","cancelling"} /\ issued = 0 /\ ~provisional /\ receipt = "none"
  /\ subagentAsync' = TRUE /\ provisional' = TRUE /\ claimed' = FALSE /\ evidence' = "none" /\ receipt' = "unknown"
  /\ UNCHANGED <<turn,phase,binding,claimedReady,path,delivery,outcome,watermark,memory,delta,epoch,sessionEpoch,admittedEpoch,steer,issued,faultUsed,brokerUndrained,autoDelivered,cancelOrigin>>

\* Permission claim binds a call as write-capable and clears provisional status.
ClaimPermission ==
  /\ UNCHANGED exposedRevision
  /\ UNCHANGED <<claimEpoch,blockEpoch,maintenance,archivalVars>>
  /\ phase \in {"running","cancelling"} /\ receipt = "unknown" /\ ~claimed
  /\ claimed' = TRUE /\ provisional' = FALSE
  /\ UNCHANGED <<turn,phase,binding,claimedReady,path,delivery,outcome,watermark,memory,delta,epoch,sessionEpoch,admittedEpoch,steer,issued,receipt,subagentAsync,evidence,faultUsed,brokerUndrained,autoDelivered,cancelOrigin>>

\* Subagent metadata arrives asynchronously from ACP tool updates.
ReceiveEvidence ==
  /\ UNCHANGED exposedRevision
  /\ UNCHANGED <<claimEpoch,blockEpoch,maintenance,archivalVars>>
  /\ phase \in {"running","cancelling"} /\ subagentAsync /\ receipt = "unknown"
  /\ \/ (issued = 0 /\ evidence = "none" /\ evidence' = "read")
     \/ (issued = turn /\ evidence = "none" /\ evidence' \in {"write","conflict"})
     \/ (issued = turn /\ evidence = "write" /\ evidence' = "conflict")
  /\ UNCHANGED <<turn,phase,binding,claimedReady,path,delivery,outcome,watermark,memory,delta,epoch,sessionEpoch,admittedEpoch,steer,issued,receipt,subagentAsync,provisional,claimed,faultUsed,brokerUndrained,autoDelivered,cancelOrigin>>

\* Reclassify a provisional sparse subagent call as read-only ONLY from observable predicates
\* (never inspecting issued), or via Fault="reclassifyWrite" on conflicting evidence.
ReclassifyReadOnly ==
  /\ UNCHANGED exposedRevision
  /\ UNCHANGED <<claimEpoch,blockEpoch,maintenance,archivalVars>>
  /\ phase \in {"running","cancelling"} /\ receipt = "unknown"
  /\ IF Fault # "reclassifyWrite"
     THEN provisional /\ ~claimed /\ evidence = "read"
     ELSE evidence = "conflict"
  /\ provisional' = FALSE /\ subagentAsync' = FALSE /\ receipt' = "none"
  /\ UNCHANGED <<turn,phase,binding,claimedReady,path,delivery,outcome,watermark,memory,delta,epoch,sessionEpoch,admittedEpoch,steer,issued,claimed,evidence,faultUsed,brokerUndrained,autoDelivered,cancelOrigin>>

\* Models the naive bug where invoke_subagent/send_message tool_call_update(completed)
\* settles the receipt to succeeded before end_turn while the child subagent still runs.
SubagentLaunchAck ==
  /\ UNCHANGED exposedRevision
  /\ Fault = "subagentEarlyComplete" /\ subagentAsync /\ phase \in {"running","cancelling"} /\ receipt = "unknown"
  /\ receipt' = "none"
  /\ UNCHANGED <<turn,phase,binding,claimedReady,path,delivery,outcome,watermark,memory,delta,
                 epoch,sessionEpoch,admittedEpoch,steer,issued,subagentAsync,provisional,claimed,evidence,faultUsed,claimEpoch,blockEpoch,brokerUndrained,autoDelivered,cancelOrigin,maintenance,archivalVars>>

\* Broker tool revocation/drain can time out independently of operation write receipts.
BrokerDrainTimeout ==
  /\ UNCHANGED exposedRevision
  /\ UNCHANGED <<claimEpoch,blockEpoch,maintenance,archivalVars>>
  /\ phase \in {"running","cancelling"} /\ ~brokerUndrained
  /\ brokerUndrained' = TRUE
  /\ UNCHANGED <<turn,phase,binding,claimedReady,path,delivery,outcome,watermark,memory,delta,
                 epoch,sessionEpoch,admittedEpoch,steer,issued,receipt,subagentAsync,provisional,claimed,evidence,faultUsed,autoDelivered,cancelOrigin>>

\* Late completion of an isolated broker tool after terminal settlement never resurrects the turn or cache.
LateBrokerFinish ==
  /\ UNCHANGED exposedRevision
  /\ UNCHANGED <<claimEpoch,blockEpoch,maintenance,archivalVars>>
  /\ phase = "idle" /\ brokerUndrained
  /\ brokerUndrained' = FALSE
  /\ UNCHANGED <<turn,phase,binding,claimedReady,path,delivery,outcome,watermark,memory,delta,
                 epoch,sessionEpoch,admittedEpoch,steer,issued,receipt,subagentAsync,provisional,claimed,evidence,faultUsed,autoDelivered,cancelOrigin>>

Settle ==
  /\ exposedRevision' = IF Fault = "lostExposure" THEN watermark ELSE exposedRevision
  /\ UNCHANGED <<claimEpoch,blockEpoch,maintenance,memRev,archivalForgotten>>
  /\ phase = "cancelling"
  /\ phase' = "idle"
  /\ subagentAsync' = FALSE /\ provisional' = FALSE /\ claimed' = FALSE /\ evidence' = "none"
  /\ LET uncertain == receipt = "unknown" \/ (brokerUndrained /\ Fault # "brokerDrain")
         nextBinding == IF binding = "busy" /\ ~uncertain
                           /\ (path = "resume" \/ (Fault = "coldCancel" /\ claimedReady))
                        THEN "ready" ELSE "invalid"
     IN /\ outcome' = IF uncertain THEN "interrupted_unknown" ELSE "cancelled"
        /\ delivery' = IF uncertain THEN "unknown" ELSE "committed"
        /\ binding' = nextBinding
        /\ taskMemRev' = 0 /\ recalledInTurn' = FALSE
        /\ deliveryRev' = IF ~uncertain /\ nextBinding = "ready" THEN deliveryRev ELSE 0
        /\ recordedRevs' = IF nextBinding = "invalid" THEN {} ELSE recordedRevs
        /\ actualExposedRevs' = IF nextBinding = "invalid" THEN {} ELSE actualExposedRevs
        /\ steer' = IF steer.state # "pending" THEN steer ELSE
                      [steer EXCEPT !.state = IF uncertain THEN "held" ELSE "replayed"]
  /\ watermark' = IF Fault = "watermark" /\ delivery' = "committed" THEN deliveryRev ELSE watermark
  /\ UNCHANGED <<turn,claimedReady,path,memory,delta,epoch,sessionEpoch,admittedEpoch,issued,receipt,faultUsed,brokerUndrained,autoDelivered,cancelOrigin>>

Forget(self) ==
  /\ UNCHANGED exposedRevision
  /\ UNCHANGED <<claimEpoch,blockEpoch,autoCompact,compactUsed,pruned,retracted,reseedPending,wroteSelf,
                 memRev,taskMemRev,deliveryRev,recalledInTurn>>
  /\ ~self \/ phase = "running"
  /\ LET interrupt == ~self /\ phase \in {"running","cancelling"}
     IN /\ externalForgetTurn' = IF interrupt THEN turn ELSE externalForgetTurn
        /\ phase' = IF interrupt /\ Fault # "externalForgetLeak" THEN "cancelling" ELSE phase
        /\ cancelOrigin' = IF interrupt /\ Fault # "externalForgetLeak" THEN "user" ELSE cancelOrigin
  \* An external forget can still interrupt a turn already draining after its own forget.
  /\ epoch = 0 \/ (~self /\ phase \in {"running","cancelling"} /\ admittedEpoch < epoch /\ externalForgetTurn # turn)
  /\ epoch' = 1
  /\ LET nextBinding == IF Fault = "privacy" THEN binding ELSE CASE phase = "idle" -> "invalid"
                          [] phase = "prepared" -> binding [] OTHER -> "draining"
     IN /\ binding' = nextBinding
        /\ recordedRevs' = IF phase = "idle" /\ nextBinding = "invalid" THEN {} ELSE recordedRevs
        /\ actualExposedRevs' = IF phase = "idle" /\ nextBinding = "invalid" THEN {} ELSE actualExposedRevs
  /\ UNCHANGED <<turn,claimedReady,path,delivery,outcome,watermark,memory,delta,sessionEpoch,admittedEpoch,steer,issued,receipt,subagentAsync,provisional,claimed,evidence,faultUsed,brokerUndrained,autoDelivered>>

SelfForget == Forget(TRUE) /\ UNCHANGED archivalForgotten
\* epoch is the effective privacy epoch of this HOME. A forget of a chain
\* created after both its committed and in-flight exposure is a stutter here.
\* Cold setup has no committed exposure proof and is conservatively fenced.
SeenThrough == IF phase = "idle" THEN exposedRevision ELSE deliveryRev
ForgetChain(created) ==
  IF (phase = "prepared" /\ path = "new") \/ created <= SeenThrough \/ created \in memory
  THEN Forget(FALSE) /\ UNCHANGED archivalForgotten ELSE UNCHANGED vars
ExternalForget == \E created \in 0..MaxMemRev : ForgetChain(created)

\* Independent archive-only revision advance: strictly increments memRev (2 -> 3),
\* creating archival handle 14 (live at revisions {3, 4}) with ZERO Core changes (CoreAt(3) = CoreAt(2)).
ArchiveOnlyAdvance ==
  /\ phase = "idle" /\ turn = 2 /\ turn < LastTurn /\ memRev = 2
  /\ memRev' = 3
  /\ UNCHANGED <<exposedRevision,turn,phase,binding,claimedReady,path,delivery,outcome,watermark,memory,delta,
                 epoch,sessionEpoch,admittedEpoch,steer,issued,receipt,subagentAsync,provisional,claimed,evidence,faultUsed,
                 claimEpoch,blockEpoch,brokerUndrained,autoDelivered,cancelOrigin,maintenance,taskMemRev,deliveryRev,recordedRevs,actualExposedRevs,recalledInTurn,archivalForgotten>>

\* Worker archival recall_context tool call (Opus P1-4).
\* Fixed reads at recorded delivery exposure revision (deliveryRev, including archive-only rev 3 -> handle 14);
\* Fault="staleArchivalRecall" reads at unrecorded older taskMemRev.
WorkerArchivalRecall ==
  /\ phase = "running" /\ binding = "busy" /\ ~recalledInTurn
  /\ LET recallRev == IF Fault = "staleArchivalRecall" THEN taskMemRev ELSE deliveryRev
     IN /\ recallRev \in 1..MaxMemRev /\ ArchivalAt(recallRev) # {}
        /\ recalledInTurn' = TRUE
        /\ actualExposedRevs' =
             IF archivalForgotten # 0 /\ recallRev \in ArchivalLiveRevs(archivalForgotten)
             THEN actualExposedRevs
             ELSE actualExposedRevs \cup {recallRev}
  /\ UNCHANGED <<exposedRevision,turn,phase,binding,claimedReady,path,delivery,outcome,watermark,memory,delta,
                 epoch,sessionEpoch,admittedEpoch,steer,issued,receipt,subagentAsync,provisional,claimed,evidence,faultUsed,
                 claimEpoch,blockEpoch,brokerUndrained,autoDelivered,cancelOrigin,maintenance,memRev,taskMemRev,deliveryRev,recordedRevs,archivalForgotten>>

\* External forget of versioned archival handle h (11: live {1}; 10: live {2, 3}; 14: live {3, 4}).
\* hasExternalForget matches ONLY recorded delivery revisions (recordedRevs) or an active prepared boundary.
ForgetArchival(h) ==
  /\ archivalForgotten = 0 /\ epoch = 0
  /\ h \in {11, 10, 14}
  /\ (h = 11 /\ memRev >= 1) \/ (h = 10 /\ memRev >= 2) \/ (h = 14 /\ memRev >= 3)
  /\ LET live == ArchivalLiveRevs(h)
         overlaps == (phase = "prepared" /\ (path = "new" \/ deliveryRev \in live))
                     \/ (recordedRevs \cap live # {})
     IN /\ (overlaps \/ (actualExposedRevs \cap live # {}))
        /\ archivalForgotten' = h
        /\ IF overlaps
           THEN Forget(FALSE)
           ELSE UNCHANGED <<exposedRevision,turn,phase,binding,claimedReady,path,delivery,outcome,watermark,memory,delta,
                            epoch,sessionEpoch,admittedEpoch,steer,issued,receipt,subagentAsync,provisional,claimed,evidence,faultUsed,
                            claimEpoch,blockEpoch,brokerUndrained,autoDelivered,cancelOrigin,maintenance,memRev,taskMemRev,deliveryRev,recordedRevs,actualExposedRevs,recalledInTurn>>

RebindAfterPrivacyAbort ==
  /\ UNCHANGED exposedRevision
  /\ phase = "prepared" /\ binding = "busy" /\ claimEpoch # epoch
  \* Abandon the unsent delivery's old HOME and claim a fresh cold HOME.
  /\ path' = "new" /\ claimedReady' = FALSE /\ blockEpoch' = NoBlocks /\ claimEpoch' = epoch
  /\ recordedRevs' = {} /\ actualExposedRevs' = {} /\ recalledInTurn' = FALSE
  /\ UNCHANGED <<turn,phase,binding,delivery,outcome,watermark,memory,delta,epoch,sessionEpoch,
                 admittedEpoch,steer,issued,receipt,subagentAsync,provisional,claimed,evidence,faultUsed,brokerUndrained,autoDelivered,cancelOrigin,maintenance,
                 memRev,taskMemRev,deliveryRev,archivalForgotten>>

LoseInventory ==
  /\ UNCHANGED exposedRevision
  /\ UNCHANGED <<claimEpoch,blockEpoch,maintenance,memRev,taskMemRev,deliveryRev,recalledInTurn,archivalForgotten>>
  /\ phase = "idle" /\ binding = "ready" /\ ~faultUsed
  /\ faultUsed' = TRUE /\ binding' = "invalid" /\ recordedRevs' = {} /\ actualExposedRevs' = {}
  /\ UNCHANGED <<turn,phase,claimedReady,path,delivery,outcome,watermark,memory,delta,epoch,sessionEpoch,admittedEpoch,steer,issued,receipt,subagentAsync,provisional,claimed,evidence,brokerUndrained,autoDelivered,cancelOrigin>>

deliveryExceptMemory == <<turn,phase,binding,claimedReady,path,delivery,outcome,watermark,delta,
                  epoch,sessionEpoch,admittedEpoch,steer,issued,receipt,subagentAsync,provisional,claimed,evidence,faultUsed,claimEpoch,blockEpoch,brokerUndrained,autoDelivered,cancelOrigin,archivalVars>>

deliveryVars == <<deliveryExceptMemory,memory,history>>

StartAutoCompact ==
  /\ UNCHANGED exposedRevision
  /\ phase = "idle" /\ binding = "ready" /\ ~compactUsed /\ ~pruned
  /\ autoCompact' = "running" /\ compactUsed' = TRUE /\ UNCHANGED <<deliveryVars,pruned>>

PreemptAutoCompact ==
  /\ UNCHANGED exposedRevision
  /\ autoCompact = "running" /\ autoCompact' = "stopping"
  /\ UNCHANGED <<deliveryVars,compactUsed,pruned>>

EndPreemptedCompact ==
  /\ UNCHANGED exposedRevision
  /\ autoCompact = "stopping" /\ autoCompact' = "none"
  /\ UNCHANGED <<deliveryVars,compactUsed,pruned>>

CompactMemory ==
  /\ UNCHANGED exposedRevision
  /\ memory' = {} /\ reseedPending' = TRUE
  /\ UNCHANGED <<deliveryExceptMemory,retracted,externalForgetTurn,pruned,wroteSelf>>

FinishAutoCompact ==
  /\ autoCompact = "running" /\ autoCompact' = "none"
  /\ CompactMemory /\ UNCHANGED compactUsed

ManualCompact ==
  /\ phase = "idle" /\ binding = "ready" /\ autoCompact = "none" /\ ~compactUsed
  /\ CompactMemory /\ compactUsed' = TRUE /\ UNCHANGED autoCompact

PruneWorkdir ==
  /\ UNCHANGED exposedRevision
  /\ binding = "invalid" /\ ~pruned
  /\ (autoCompact = "none" \/ Fault = "autoCompactPrune")
  /\ pruned' = TRUE /\ UNCHANGED <<deliveryVars,compactUsed,autoCompact>>

Quiescent == turn = LastTurn /\ phase = "idle" /\ UNCHANGED vars
Service == Claim \/ BuildBlocks \/ Send \/ SendFallbackNew \/ RejectOversizedPrompt \/ Complete \/ SettleUndrained \/ CompleteDuringCancel \/ AutoDeliverStaleBackground \/ Settle \/ RebindAfterPrivacyAbort
Next == Service \/ Cancel(TRUE) \/ Cancel(FALSE) \/ StartAutoDeliverCancel \/ LateUserInterrupt(TRUE) \/ LateUserInterrupt(FALSE) \/ Observe(FALSE) \/ Observe(TRUE) \/ ObserveProvisionalRead \/ ClaimPermission \/ ReceiveEvidence \/ ReclassifyReadOnly \/ SubagentLaunchAck \/ BrokerDrainTimeout \/ LateBrokerFinish \/ SelfForget \/ ExternalForget \/ ArchiveOnlyAdvance \/ WorkerArchivalRecall \/ ForgetArchival(11) \/ ForgetArchival(10) \/ ForgetArchival(14) \/ LoseInventory \/ Quiescent
        \/ StartAutoCompact \/ PreemptAutoCompact \/ FinishAutoCompact \/ EndPreemptedCompact \/ ManualCompact \/ PruneWorkdir
NoLostCancelledExposure == (outcome = "cancelled" /\ binding = "ready") => exposedRevision = deliveryRev
Spec == Init /\ [][Next]_vars /\ WF_vars(Service) /\ WF_vars(FinishAutoCompact \/ EndPreemptedCompact)

NoLostMemoryDeltaOnResumeCancel ==
  (phase = "running" /\ path = "resume") => CoreAt(deliveryRev) \subseteq (memory \cup delta)
NoCommittedSelfEcho ==
  (phase = "running" /\ path = "resume" /\ ~reseedPending /\ watermark = 1) => 2 \notin delta
NoLostMemoryAfterCompact ==
  (phase = "running" /\ reseedPending) => CoreAt(deliveryRev) \subseteq delta
NoStaleMemoryInResumedSession ==
  (phase = "running" /\ path = "resume") => ((memory \ retracted) \cup delta) \subseteq CoreAt(deliveryRev)
ExposedForgottenArchival ==
  archivalForgotten # 0 /\ (actualExposedRevs \cap ArchivalLiveRevs(archivalForgotten) # {})
NoArchivalLeakInCorePrompt ==
  /\ (phase = "running") => ((delta \cup retracted) \cap ArchivalHandles = {})
  /\ (memory \cap ArchivalHandles = {})
  /\ (phase = "running" /\ path = "resume" /\ ~reseedPending /\ deliveryRev >= watermark /\ CoreAt(deliveryRev) = CoreAt(watermark))
     => (delta = {} /\ retracted = {})
NoStaleWorkerArchivalExposure ==
  ExposedForgottenArchival =>
    /\ binding # "ready"
    /\ phase # "running"
    /\ (phase = "prepared" /\ binding = "busy") => (claimEpoch < epoch /\ path = "resume")
    /\ (phase # "prepared") => (binding \in {"invalid","draining"})
NoOutputAfterExternalForget ==
  (externalForgetTurn # 0 /\ externalForgetTurn = turn) => (phase # "running" /\ outcome # "completed")
SelfForgetRetiresBinding ==
  (admittedEpoch < epoch /\ phase = "idle" /\ outcome = "completed" /\ turn > 0) => binding # "ready"
NoReadyAfterColdCancel ==
  (outcome = "cancelled" /\ path = "new") => binding # "ready"
NoSteerReplayAfterUncertainWrite ==
  steer.state = "replayed" => steer.owner # issued
NoForgottenMemoryInResumedSession ==
  (phase = "running" /\ path = "resume") => sessionEpoch = admittedEpoch
PrivacyRetiresLiveBindings ==
  [][(epoch' > epoch) => binding' = CASE phase = "idle" -> "invalid"
                                      [] phase = "prepared" -> "busy" [] OTHER -> "draining"]_vars
NoForgottenMemoryInSeed ==
  (phase = "running" /\ path = "new") => blockEpoch = admittedEpoch
NoPruneActiveMaintenance == autoCompact # "none" => ~pruned
NoSentDeliveryOnOversizeReject ==
  (outcome = "failed") => (delivery = "rejected" /\ phase = "idle" /\ binding # "busy" /\ receipt = "none")
NoCacheOrReplayAfterBrokerDrainTimeout ==
  brokerUndrained => (phase # "idle" \/ (outcome = "interrupted_unknown" /\ binding = "invalid" /\ ~(steer.state = "replayed" /\ steer.owner = turn)))
NoUnsafeAutoDeliver ==
  autoDelivered => (cancelOrigin = "auto_deliver" /\ binding = "invalid" /\ steer.state # "pending" /\ receipt = "none" /\ ~brokerUndrained /\ externalForgetTurn # turn)
TurnsSettle == <>(turn = LastTurn /\ phase = "idle")
=============================================================================
