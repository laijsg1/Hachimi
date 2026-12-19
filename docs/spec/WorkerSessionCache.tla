-------------------------- MODULE WorkerSessionCache --------------------------
EXTENDS Naturals

CONSTANTS LastTurn, Fault
ASSUME LastTurn \in {2,3} /\ Fault \in {"fixed","watermark","lostExposure","coldCancel","lateReceipt","privacy","coldSeedPrivacy","autoCompactPrune","subagentEarlyComplete","reclassifyWrite","postCompactMemory","staleMemory","externalForgetLeak","selfEcho","brokerDrain","autoDeliverBindingReuse","autoDeliverUnknownReceipt","autoDeliverAfterStop"}

VARIABLE exposedRevision
VARIABLES turn, phase, binding, claimedReady, path, delivery, outcome, watermark, memory, delta,
          epoch, sessionEpoch, admittedEpoch, steer, issued, receipt, subagentAsync, provisional, claimed, evidence, faultUsed
VARIABLES claimEpoch, blockEpoch, autoCompact, compactUsed, pruned, brokerUndrained, autoDelivered, cancelOrigin
VARIABLES reseedPending, retracted, externalForgetTurn, wroteSelf
\* The first turn also sees an old value which has been replaced by turn two.
Visible(t) == (1..t) \cup (IF t = 1 THEN {0} ELSE {})
history == <<reseedPending,retracted,externalForgetTurn,wroteSelf>>
NoBlocks == 2  \* Privacy epochs in this bounded model are 0 and 1.
maintenance == <<autoCompact, compactUsed, pruned, history>>
vars == <<exposedRevision,turn,phase,binding,claimedReady,path,delivery,outcome,watermark,memory,delta,
          epoch,sessionEpoch,admittedEpoch,steer,issued,receipt,subagentAsync,provisional,claimed,evidence,faultUsed,claimEpoch,blockEpoch,brokerUndrained,autoDelivered,cancelOrigin,maintenance>>

\* Revision 0 is already committed. Each new turn has one new fact available.
\* memory represents the facts the physical ACP session actually retained.
Init ==
  /\ exposedRevision = 0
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
  /\ UNCHANGED <<autoCompact,compactUsed,history>>
  /\ phase = "idle" /\ turn < LastTurn
  /\ turn' = turn + 1 /\ phase' = "prepared" /\ delivery' = "prepared"
  /\ claimedReady' = (binding = "ready")
  /\ path' = IF binding = "ready" THEN "resume" ELSE "new"
  /\ binding' = "busy" /\ outcome' = "pending" /\ receipt' = "none" /\ subagentAsync' = FALSE /\ brokerUndrained' = FALSE /\ autoDelivered' = FALSE /\ cancelOrigin' = "none"
  /\ provisional' = FALSE /\ claimed' = FALSE /\ evidence' = "none"
  /\ UNCHANGED <<watermark,memory,delta,epoch,sessionEpoch,admittedEpoch,steer,issued,faultUsed>>

BuildBlocks ==
  /\ UNCHANGED exposedRevision
  /\ phase = "prepared" /\ blockEpoch = NoBlocks /\ blockEpoch' = epoch
  /\ UNCHANGED <<turn,phase,binding,claimedReady,path,delivery,outcome,watermark,memory,delta,
                 epoch,sessionEpoch,admittedEpoch,steer,issued,receipt,subagentAsync,provisional,claimed,evidence,faultUsed,claimEpoch,brokerUndrained,autoDelivered,cancelOrigin,maintenance>>

\* Turn one writes fact 2 during its delivery. A successful receipt adds it
\* to physical memory ahead of the snapshot watermark. An abandoned delivery
\* gives the next resumed turn no proof that the tool result was observed.
OwnWrite(t) == IF t = 1 THEN {2} ELSE {}
Known == Visible(watermark) \cup
         (IF wroteSelf /\ (watermark = 1 \/ Fault = "selfEcho") THEN OwnWrite(1) ELSE {})

CanSend ==
  /\ blockEpoch # NoBlocks
  /\ (blockEpoch = epoch /\ claimEpoch = epoch)
     \/ (Fault = "coldSeedPrivacy" /\ path = "new")
     \/ (Fault = "privacy" /\ path = "resume")

Send ==
  /\ exposedRevision' = turn
  /\ CanSend /\ wroteSelf' = (wroteSelf \/ turn = 1)
  /\ UNCHANGED <<claimEpoch,blockEpoch,autoCompact,compactUsed,pruned,reseedPending,externalForgetTurn>>
  /\ phase = "prepared" /\ binding = "busy"
  /\ phase' = "running" /\ delivery' = "sending"
  /\ delta' = IF path = "new" \/ (reseedPending /\ Fault # "postCompactMemory")
              THEN Visible(turn) ELSE Visible(turn) \ Known
  /\ retracted' = IF path = "resume" /\ ~reseedPending /\ Fault # "staleMemory"
                  THEN Known \ Visible(turn) ELSE {}
  /\ memory' = IF path = "new" THEN {} ELSE memory
  /\ sessionEpoch' = IF path = "new" THEN epoch ELSE sessionEpoch
  /\ admittedEpoch' = epoch
  /\ UNCHANGED <<turn,binding,claimedReady,path,outcome,watermark,epoch,steer,issued,receipt,subagentAsync,provisional,claimed,evidence,faultUsed,brokerUndrained,autoDelivered,cancelOrigin>>

\* Physical ACP resume can fail and fall back to creating a fresh session ("new")
\* even when Claim observed binding = "ready"; startWorkerDelivery records setup.path.
SendFallbackNew ==
  /\ exposedRevision' = turn
  /\ CanSend /\ wroteSelf' = (wroteSelf \/ turn = 1)
  /\ UNCHANGED <<claimEpoch,blockEpoch,autoCompact,compactUsed,pruned,reseedPending,externalForgetTurn>>
  /\ phase = "prepared" /\ binding = "busy" /\ path = "resume"
  /\ phase' = "running" /\ delivery' = "sending" /\ path' = "new"
  /\ delta' = Visible(turn) /\ memory' = {} /\ retracted' = {}
  /\ sessionEpoch' = epoch /\ admittedEpoch' = epoch
  /\ UNCHANGED <<turn,binding,claimedReady,outcome,watermark,epoch,steer,issued,receipt,subagentAsync,provisional,claimed,evidence,faultUsed,brokerUndrained,autoDelivered,cancelOrigin>>

\* Pre-send oversize rejection checks the final assembled prompt BEFORE startWorkerDelivery,
\* never transitions delivery to "sending" or "unknown", leaves watermark/memory unchanged,
\* and restores an eligible ready binding without cold-retrying.
RejectOversizedPrompt ==
  /\ UNCHANGED exposedRevision
  /\ phase = "prepared" /\ binding = "busy" /\ blockEpoch # NoBlocks
  /\ phase' = "idle" /\ outcome' = "failed" /\ delivery' = "rejected"
  /\ binding' = IF claimedReady /\ claimEpoch = epoch THEN "ready" ELSE "invalid"
  /\ UNCHANGED <<turn,claimedReady,path,watermark,memory,delta,epoch,sessionEpoch,admittedEpoch,steer,issued,receipt,subagentAsync,provisional,claimed,evidence,faultUsed,claimEpoch,blockEpoch,brokerUndrained,autoDelivered,cancelOrigin,maintenance>>

Complete ==
  /\ UNCHANGED exposedRevision
  /\ UNCHANGED <<claimEpoch,blockEpoch,autoCompact,compactUsed,pruned,retracted,externalForgetTurn,wroteSelf,brokerUndrained,autoDelivered,cancelOrigin>>
  /\ reseedPending' = FALSE /\ (externalForgetTurn # turn \/ Fault = "externalForgetLeak")
  /\ phase = "running" /\ (~brokerUndrained \/ Fault = "brokerDrain")
  /\ phase' = "idle" /\ delivery' = "committed" /\ outcome = "pending" /\ outcome' = "completed"
  /\ subagentAsync' = FALSE /\ provisional' = FALSE /\ claimed' = FALSE /\ evidence' = "none"
  /\ receipt' = IF subagentAsync THEN "none" ELSE receipt
  /\ binding' = IF binding = "draining" \/ (receipt = "unknown" /\ ~subagentAsync) THEN "invalid" ELSE "ready"
  /\ memory' = (memory \ retracted) \cup delta \cup OwnWrite(turn) /\ watermark' = turn
  /\ UNCHANGED <<turn,claimedReady,path,delta,epoch,sessionEpoch,admittedEpoch,steer,issued,faultUsed>>

\* Running turn whose broker drain timed out settles fail-closed without cache retention or watermark advance.
SettleUndrained ==
  /\ UNCHANGED exposedRevision
  /\ UNCHANGED <<claimEpoch,blockEpoch,maintenance>>
  /\ phase = "running" /\ brokerUndrained /\ Fault # "brokerDrain" /\ outcome = "pending"
  /\ phase' = "idle" /\ delivery' = "unknown" /\ outcome' = "interrupted_unknown"
  /\ subagentAsync' = FALSE /\ provisional' = FALSE /\ claimed' = FALSE /\ evidence' = "none"
  /\ binding' = "invalid"
  /\ UNCHANGED <<turn,claimedReady,path,watermark,memory,delta,epoch,sessionEpoch,admittedEpoch,steer,issued,receipt,faultUsed,brokerUndrained,autoDelivered,cancelOrigin>>

\* Interactive thread race: parent receives genuine end_turn (waiting for child subagents to finish)
\* while a user cancel/steer is in flight; primary-worker promotes the turn to completed instead of
\* cancelling/replaying over the completed write, and any pending steer becomes a normal next turn.
CompleteDuringCancel ==
  /\ UNCHANGED exposedRevision
  /\ UNCHANGED <<claimEpoch,blockEpoch,autoCompact,compactUsed,pruned,retracted,externalForgetTurn,wroteSelf,brokerUndrained,autoDelivered,cancelOrigin>>
  /\ reseedPending' = FALSE /\ (externalForgetTurn # turn \/ Fault = "externalForgetLeak")
  /\ phase = "cancelling" /\ subagentAsync /\ outcome = "pending" /\ (~brokerUndrained \/ Fault = "brokerDrain")
  /\ phase' = "idle" /\ delivery' = "committed" /\ outcome' = "completed"
  /\ subagentAsync' = FALSE /\ provisional' = FALSE /\ claimed' = FALSE /\ evidence' = "none" /\ receipt' = "none"
  /\ binding' = IF binding = "draining" THEN "invalid" ELSE "ready"
  /\ memory' = (memory \ retracted) \cup delta \cup OwnWrite(turn) /\ watermark' = turn
  /\ steer' = IF steer.state = "pending" THEN [steer EXCEPT !.state = "none"] ELSE steer
  /\ UNCHANGED <<turn,claimedReady,path,delta,epoch,sessionEpoch,admittedEpoch,issued,faultUsed>>

\* Stale-background watchdog auto-delivery: model already produced a complete final reply while an
\* earlier non-subagent background tool hung. Terminates the process (binding MUST become invalid),
\* requires unrevoked auto_deliver intent, never swallows a pending user steer, never completes
\* with unknown receipts, undrained broker, or external forget.
AutoDeliverStaleBackground ==
  /\ UNCHANGED exposedRevision
  /\ UNCHANGED <<claimEpoch,blockEpoch,autoCompact,compactUsed,pruned,retracted,externalForgetTurn,wroteSelf,brokerUndrained,cancelOrigin>>
  /\ reseedPending' = FALSE
  /\ phase = "cancelling" /\ outcome = "pending" /\ ~subagentAsync
  /\ (cancelOrigin = "auto_deliver" \/ Fault = "autoDeliverAfterStop")
  /\ (receipt = "none" \/ Fault = "autoDeliverUnknownReceipt")
  /\ (~brokerUndrained \/ Fault = "brokerDrain")
  /\ (externalForgetTurn # turn \/ Fault = "externalForgetLeak")
  /\ (steer.state # "pending" \/ Fault = "autoDeliverAfterStop")
  /\ phase' = "idle" /\ delivery' = "committed" /\ outcome' = "completed" /\ autoDelivered' = TRUE
  /\ provisional' = FALSE /\ claimed' = FALSE /\ evidence' = "none"
  /\ binding' = IF Fault = "autoDeliverBindingReuse" THEN "ready" ELSE "invalid"
  /\ memory' = (memory \ retracted) \cup delta \cup OwnWrite(turn) /\ watermark' = turn
  /\ UNCHANGED <<turn,claimedReady,path,delta,epoch,sessionEpoch,admittedEpoch,steer,issued,receipt,subagentAsync,faultUsed>>

Cancel(withSteer) ==
  /\ UNCHANGED exposedRevision
  /\ UNCHANGED <<claimEpoch,blockEpoch,maintenance>>
  /\ phase = "running" /\ (~withSteer \/ steer.state = "none")
  /\ phase' = "cancelling" /\ cancelOrigin' = "user"
  /\ steer' = IF withSteer THEN [state |-> "pending", owner |-> turn] ELSE steer
  /\ UNCHANGED <<turn,binding,claimedReady,path,delivery,outcome,watermark,memory,delta,epoch,sessionEpoch,admittedEpoch,issued,receipt,subagentAsync,provisional,claimed,evidence,faultUsed,brokerUndrained,autoDelivered>>

StartAutoDeliverCancel ==
  /\ UNCHANGED exposedRevision
  /\ UNCHANGED <<claimEpoch,blockEpoch,maintenance>>
  /\ phase = "running" /\ ~subagentAsync /\ steer.state = "none"
  /\ phase' = "cancelling" /\ cancelOrigin' = "auto_deliver"
  /\ UNCHANGED <<turn,binding,claimedReady,path,delivery,outcome,watermark,memory,delta,epoch,sessionEpoch,admittedEpoch,steer,issued,receipt,subagentAsync,provisional,claimed,evidence,faultUsed,brokerUndrained,autoDelivered>>

\* Explicit manual stop or first steer arriving while watchdog auto-delivery is draining revokes auto_deliver intent.
LateUserInterrupt(withSteer) ==
  /\ UNCHANGED exposedRevision
  /\ UNCHANGED <<claimEpoch,blockEpoch,maintenance>>
  /\ phase = "cancelling" /\ cancelOrigin = "auto_deliver" /\ (~withSteer \/ steer.state = "none")
  /\ cancelOrigin' = "user"
  /\ steer' = IF withSteer THEN [state |-> "pending", owner |-> turn] ELSE steer
  /\ UNCHANGED <<turn,phase,binding,claimedReady,path,delivery,outcome,watermark,memory,delta,epoch,sessionEpoch,admittedEpoch,issued,receipt,subagentAsync,provisional,claimed,evidence,faultUsed,brokerUndrained,autoDelivered>>

\* The one physical write (or async subagent launch) may first be observed by ACP during cancellation.
\* issued is the external history. receipt is the durable, turn-scoped observation.
\* Single-write bounded model approximation; production tracks per-tool-call DB receipts independently.
Observe(isSubagent) ==
  /\ UNCHANGED exposedRevision
  /\ UNCHANGED <<claimEpoch,blockEpoch,maintenance>>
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
  /\ UNCHANGED <<claimEpoch,blockEpoch,maintenance>>
  /\ phase \in {"running","cancelling"} /\ issued = 0 /\ ~provisional /\ receipt = "none"
  /\ subagentAsync' = TRUE /\ provisional' = TRUE /\ claimed' = FALSE /\ evidence' = "none" /\ receipt' = "unknown"
  /\ UNCHANGED <<turn,phase,binding,claimedReady,path,delivery,outcome,watermark,memory,delta,epoch,sessionEpoch,admittedEpoch,steer,issued,faultUsed,brokerUndrained,autoDelivered,cancelOrigin>>

\* Permission claim binds a call as write-capable and clears provisional status.
ClaimPermission ==
  /\ UNCHANGED exposedRevision
  /\ UNCHANGED <<claimEpoch,blockEpoch,maintenance>>
  /\ phase \in {"running","cancelling"} /\ receipt = "unknown" /\ ~claimed
  /\ claimed' = TRUE /\ provisional' = FALSE
  /\ UNCHANGED <<turn,phase,binding,claimedReady,path,delivery,outcome,watermark,memory,delta,epoch,sessionEpoch,admittedEpoch,steer,issued,receipt,subagentAsync,evidence,faultUsed,brokerUndrained,autoDelivered,cancelOrigin>>

\* Subagent metadata arrives asynchronously from ACP tool updates.
ReceiveEvidence ==
  /\ UNCHANGED exposedRevision
  /\ UNCHANGED <<claimEpoch,blockEpoch,maintenance>>
  /\ phase \in {"running","cancelling"} /\ subagentAsync /\ receipt = "unknown"
  /\ \/ (issued = 0 /\ evidence = "none" /\ evidence' = "read")
     \/ (issued = turn /\ evidence = "none" /\ evidence' \in {"write","conflict"})
     \/ (issued = turn /\ evidence = "write" /\ evidence' = "conflict")
  /\ UNCHANGED <<turn,phase,binding,claimedReady,path,delivery,outcome,watermark,memory,delta,epoch,sessionEpoch,admittedEpoch,steer,issued,receipt,subagentAsync,provisional,claimed,faultUsed,brokerUndrained,autoDelivered,cancelOrigin>>

\* Reclassify a provisional sparse subagent call as read-only ONLY from observable predicates
\* (never inspecting issued), or via Fault="reclassifyWrite" on conflicting evidence.
ReclassifyReadOnly ==
  /\ UNCHANGED exposedRevision
  /\ UNCHANGED <<claimEpoch,blockEpoch,maintenance>>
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
                 epoch,sessionEpoch,admittedEpoch,steer,issued,subagentAsync,provisional,claimed,evidence,faultUsed,claimEpoch,blockEpoch,brokerUndrained,autoDelivered,cancelOrigin,maintenance>>

\* Broker tool revocation/drain can time out independently of operation write receipts.
BrokerDrainTimeout ==
  /\ UNCHANGED exposedRevision
  /\ UNCHANGED <<claimEpoch,blockEpoch,maintenance>>
  /\ phase \in {"running","cancelling"} /\ ~brokerUndrained
  /\ brokerUndrained' = TRUE
  /\ UNCHANGED <<turn,phase,binding,claimedReady,path,delivery,outcome,watermark,memory,delta,
                 epoch,sessionEpoch,admittedEpoch,steer,issued,receipt,subagentAsync,provisional,claimed,evidence,faultUsed,autoDelivered,cancelOrigin>>

\* Late completion of an isolated broker tool after terminal settlement never resurrects the turn or cache.
LateBrokerFinish ==
  /\ UNCHANGED exposedRevision
  /\ UNCHANGED <<claimEpoch,blockEpoch,maintenance>>
  /\ phase = "idle" /\ brokerUndrained
  /\ brokerUndrained' = FALSE
  /\ UNCHANGED <<turn,phase,binding,claimedReady,path,delivery,outcome,watermark,memory,delta,
                 epoch,sessionEpoch,admittedEpoch,steer,issued,receipt,subagentAsync,provisional,claimed,evidence,faultUsed,autoDelivered,cancelOrigin>>

Settle ==
  /\ exposedRevision' = IF Fault = "lostExposure" THEN watermark ELSE exposedRevision
  /\ UNCHANGED <<claimEpoch,blockEpoch,maintenance>>
  /\ phase = "cancelling"
  /\ phase' = "idle"
  /\ subagentAsync' = FALSE /\ provisional' = FALSE /\ claimed' = FALSE /\ evidence' = "none"
  /\ LET uncertain == receipt = "unknown" \/ (brokerUndrained /\ Fault # "brokerDrain")
     IN /\ outcome' = IF uncertain THEN "interrupted_unknown" ELSE "cancelled"
        /\ delivery' = IF uncertain THEN "unknown" ELSE "committed"
        /\ binding' = IF binding = "busy" /\ ~uncertain
                         /\ (path = "resume" \/ (Fault = "coldCancel" /\ claimedReady))
                      THEN "ready" ELSE "invalid"
        /\ steer' = IF steer.state # "pending" THEN steer ELSE
                      [steer EXCEPT !.state = IF uncertain THEN "held" ELSE "replayed"]
  /\ watermark' = IF Fault = "watermark" /\ delivery' = "committed" THEN turn ELSE watermark
  /\ UNCHANGED <<turn,claimedReady,path,memory,delta,epoch,sessionEpoch,admittedEpoch,issued,receipt,faultUsed,brokerUndrained,autoDelivered,cancelOrigin>>

Forget(self) ==
  /\ UNCHANGED exposedRevision
  /\ UNCHANGED <<claimEpoch,blockEpoch,autoCompact,compactUsed,pruned,retracted,reseedPending,wroteSelf>>
  /\ ~self \/ phase = "running"
  /\ LET interrupt == ~self /\ phase \in {"running","cancelling"}
     IN /\ externalForgetTurn' = IF interrupt THEN turn ELSE externalForgetTurn
        /\ phase' = IF interrupt /\ Fault # "externalForgetLeak" THEN "cancelling" ELSE phase
        /\ cancelOrigin' = IF interrupt /\ Fault # "externalForgetLeak" THEN "user" ELSE cancelOrigin
  \* An external forget can still interrupt a turn already draining after its own forget.
  /\ epoch = 0 \/ (~self /\ phase \in {"running","cancelling"} /\ admittedEpoch < epoch /\ externalForgetTurn # turn)
  /\ epoch' = 1
  /\ binding' = IF Fault = "privacy" THEN binding ELSE CASE phase = "idle" -> "invalid"
                    [] phase = "prepared" -> binding [] OTHER -> "draining"
  /\ UNCHANGED <<turn,claimedReady,path,delivery,outcome,watermark,memory,delta,sessionEpoch,admittedEpoch,steer,issued,receipt,subagentAsync,provisional,claimed,evidence,faultUsed,brokerUndrained,autoDelivered>>

SelfForget == Forget(TRUE)
\* epoch is the effective privacy epoch of this HOME. A forget of a chain
\* created after both its committed and in-flight exposure is a stutter here.
\* Cold setup has no committed exposure proof and is conservatively fenced.
SeenThrough == IF phase = "idle" THEN exposedRevision ELSE turn
ForgetChain(created) ==
  IF (phase = "prepared" /\ path = "new") \/ created <= SeenThrough \/ created \in memory
  THEN Forget(FALSE) ELSE UNCHANGED vars
ExternalForget == \E created \in 0..(LastTurn+1) : ForgetChain(created)

RebindAfterPrivacyAbort ==
  /\ UNCHANGED exposedRevision
  /\ phase = "prepared" /\ binding = "busy" /\ claimEpoch # epoch
  \* Abandon the unsent delivery's old HOME and claim a fresh cold HOME.
  /\ path' = "new" /\ claimedReady' = FALSE /\ blockEpoch' = NoBlocks /\ claimEpoch' = epoch
  /\ UNCHANGED <<turn,phase,binding,delivery,outcome,watermark,memory,delta,epoch,sessionEpoch,
                 admittedEpoch,steer,issued,receipt,subagentAsync,provisional,claimed,evidence,faultUsed,brokerUndrained,autoDelivered,cancelOrigin,maintenance>>

LoseInventory ==
  /\ UNCHANGED exposedRevision
  /\ UNCHANGED <<claimEpoch,blockEpoch,maintenance>>
  /\ phase = "idle" /\ binding = "ready" /\ ~faultUsed
  /\ faultUsed' = TRUE /\ binding' = "invalid"
  /\ UNCHANGED <<turn,phase,claimedReady,path,delivery,outcome,watermark,memory,delta,epoch,sessionEpoch,admittedEpoch,steer,issued,receipt,subagentAsync,provisional,claimed,evidence,faultUsed,brokerUndrained,autoDelivered,cancelOrigin>>

deliveryExceptMemory == <<turn,phase,binding,claimedReady,path,delivery,outcome,watermark,delta,
                  epoch,sessionEpoch,admittedEpoch,steer,issued,receipt,subagentAsync,provisional,claimed,evidence,faultUsed,claimEpoch,blockEpoch,brokerUndrained,autoDelivered,cancelOrigin>>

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
Next == Service \/ Cancel(TRUE) \/ Cancel(FALSE) \/ StartAutoDeliverCancel \/ LateUserInterrupt(TRUE) \/ LateUserInterrupt(FALSE) \/ Observe(FALSE) \/ Observe(TRUE) \/ ObserveProvisionalRead \/ ClaimPermission \/ ReceiveEvidence \/ ReclassifyReadOnly \/ SubagentLaunchAck \/ BrokerDrainTimeout \/ LateBrokerFinish \/ SelfForget \/ ExternalForget \/ LoseInventory \/ Quiescent
        \/ StartAutoCompact \/ PreemptAutoCompact \/ FinishAutoCompact \/ EndPreemptedCompact \/ ManualCompact \/ PruneWorkdir
NoLostCancelledExposure == (outcome = "cancelled" /\ binding = "ready") => exposedRevision = turn
Spec == Init /\ [][Next]_vars /\ WF_vars(Service) /\ WF_vars(FinishAutoCompact \/ EndPreemptedCompact)

NoLostMemoryDeltaOnResumeCancel ==
  (phase = "running" /\ path = "resume") => 1..turn \subseteq (memory \cup delta)
NoCommittedSelfEcho ==
  (phase = "running" /\ path = "resume" /\ ~reseedPending /\ watermark = 1) => 2 \notin delta
NoLostMemoryAfterCompact ==
  (phase = "running" /\ reseedPending) => Visible(turn) \subseteq delta
NoStaleMemoryInResumedSession ==
  (phase = "running" /\ path = "resume") => ((memory \ retracted) \cup delta) \subseteq Visible(turn)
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
