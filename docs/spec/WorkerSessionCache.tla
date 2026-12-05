-------------------------- MODULE WorkerSessionCache --------------------------
EXTENDS Naturals

CONSTANTS LastTurn, Fault
ASSUME LastTurn = 2 /\ Fault \in {"fixed","watermark","coldCancel","lateReceipt","privacy"}

VARIABLES turn, phase, binding, claimedReady, path, delivery, outcome, watermark, memory, delta,
          epoch, sessionEpoch, admittedEpoch, steer, issued, receipt, faultUsed
vars == <<turn,phase,binding,claimedReady,path,delivery,outcome,watermark,memory,delta,
          epoch,sessionEpoch,admittedEpoch,steer,issued,receipt,faultUsed>>

\* Revision 0 is already committed. Each new turn has one new fact available.
\* memory represents the facts the physical ACP session actually retained.
Init ==
  /\ turn = 0 /\ phase = "idle" /\ binding = "ready" /\ claimedReady = FALSE /\ path = "new"
  /\ delivery = "committed" /\ outcome = "completed"
  /\ watermark = 0 /\ memory = {} /\ delta = {}
  /\ epoch = 0 /\ sessionEpoch = 0 /\ admittedEpoch = 0
  /\ steer = [state |-> "none", owner |-> 0] /\ issued = 0 /\ receipt = "none" /\ faultUsed = FALSE

Claim ==
  /\ phase = "idle" /\ turn < LastTurn
  /\ turn' = turn + 1 /\ phase' = "prepared" /\ delivery' = "prepared"
  /\ claimedReady' = (binding = "ready")
  /\ path' = IF binding = "ready" THEN "resume" ELSE "new"
  /\ binding' = "busy" /\ outcome' = "pending" /\ receipt' = "none"
  /\ UNCHANGED <<watermark,memory,delta,epoch,sessionEpoch,admittedEpoch,steer,issued,faultUsed>>

Send ==
  /\ phase = "prepared" /\ binding = "busy"
  /\ phase' = "running" /\ delivery' = "sending"
  /\ delta' = IF path = "new" THEN 1..turn ELSE (watermark+1)..turn
  /\ memory' = IF path = "new" THEN {} ELSE memory
  /\ sessionEpoch' = IF path = "new" THEN epoch ELSE sessionEpoch
  /\ admittedEpoch' = epoch
  /\ UNCHANGED <<turn,binding,claimedReady,path,outcome,watermark,epoch,steer,issued,receipt,faultUsed>>

\* Physical ACP resume can fail and fall back to creating a fresh session ("new")
\* even when Claim observed binding = "ready"; startWorkerDelivery records setup.path.
SendFallbackNew ==
  /\ phase = "prepared" /\ binding = "busy" /\ path = "resume"
  /\ phase' = "running" /\ delivery' = "sending" /\ path' = "new"
  /\ delta' = 1..turn /\ memory' = {}
  /\ sessionEpoch' = epoch /\ admittedEpoch' = epoch
  /\ UNCHANGED <<turn,binding,claimedReady,outcome,watermark,epoch,steer,issued,receipt,faultUsed>>

Complete ==
  /\ phase = "running"
  /\ phase' = "idle" /\ delivery' = "committed" /\ outcome = "pending" /\ outcome' = "completed"
  /\ binding' = IF binding = "draining" \/ receipt = "unknown" THEN "invalid" ELSE "ready"
  /\ memory' = memory \cup delta /\ watermark' = turn
  /\ UNCHANGED <<turn,claimedReady,path,delta,epoch,sessionEpoch,admittedEpoch,steer,issued,receipt,faultUsed>>

Cancel(withSteer) ==
  /\ phase = "running" /\ (~withSteer \/ steer.state = "none")
  /\ phase' = "cancelling" /\ steer' = IF withSteer THEN [state |-> "pending", owner |-> turn] ELSE steer
  /\ UNCHANGED <<turn,binding,claimedReady,path,delivery,outcome,watermark,memory,delta,epoch,sessionEpoch,admittedEpoch,issued,receipt,faultUsed>>

\* The one physical write may first be observed by ACP during cancellation.
\* issued is the external history. receipt is the durable, turn-scoped observation.
Observe ==
  /\ phase \in {"running","cancelling"} /\ issued = 0
  /\ issued' = turn
  /\ receipt' = IF Fault = "lateReceipt" /\ phase = "cancelling" THEN "none" ELSE "unknown"
  /\ UNCHANGED <<turn,phase,binding,claimedReady,path,delivery,outcome,watermark,memory,delta,epoch,sessionEpoch,admittedEpoch,steer,faultUsed>>

Settle ==
  /\ phase = "cancelling"
  /\ phase' = "idle"
  /\ outcome' = IF receipt = "unknown" THEN "interrupted_unknown" ELSE "cancelled"
  /\ delivery' = IF receipt = "unknown" THEN "unknown" ELSE "committed"
  /\ binding' = IF binding = "busy" /\ receipt = "none"
                   /\ (path = "resume" \/ (Fault = "coldCancel" /\ claimedReady))
                THEN "ready" ELSE "invalid"
  /\ steer' = IF steer.state # "pending" THEN steer ELSE
                [steer EXCEPT !.state = IF receipt = "unknown" THEN "held" ELSE "replayed"]
  /\ watermark' = IF Fault = "watermark" /\ delivery' = "committed" THEN turn ELSE watermark
  /\ UNCHANGED <<turn,claimedReady,path,memory,delta,epoch,sessionEpoch,admittedEpoch,issued,receipt,faultUsed>>

Forget ==
  /\ epoch = 0 /\ epoch' = 1
  /\ binding' = IF Fault = "privacy" THEN binding ELSE IF phase = "idle" THEN "invalid" ELSE "draining"
  /\ UNCHANGED <<turn,phase,claimedReady,path,delivery,outcome,watermark,memory,delta,sessionEpoch,admittedEpoch,steer,issued,receipt,faultUsed>>

Abandon ==
  /\ phase = "prepared" /\ binding = "draining"
  /\ phase' = "idle" /\ delivery' = "abandoned" /\ outcome' = "cancelled" /\ binding' = "invalid"
  /\ UNCHANGED <<turn,claimedReady,path,watermark,memory,delta,epoch,sessionEpoch,admittedEpoch,steer,issued,receipt,faultUsed>>

LoseInventory ==
  /\ phase = "idle" /\ binding = "ready" /\ ~faultUsed
  /\ faultUsed' = TRUE /\ binding' = "invalid"
  /\ UNCHANGED <<turn,phase,claimedReady,path,delivery,outcome,watermark,memory,delta,epoch,sessionEpoch,admittedEpoch,steer,issued,receipt>>

Quiescent == turn = LastTurn /\ phase = "idle" /\ UNCHANGED vars
Service == Claim \/ Send \/ SendFallbackNew \/ Complete \/ Settle \/ Abandon
Next == Service \/ Cancel(TRUE) \/ Cancel(FALSE) \/ Observe \/ Forget \/ LoseInventory \/ Quiescent
Spec == Init /\ [][Next]_vars /\ WF_vars(Service)

NoLostMemoryDeltaOnResumeCancel ==
  (phase = "running" /\ path = "resume") => 1..turn \subseteq (memory \cup delta)
NoReadyAfterColdCancel ==
  (outcome = "cancelled" /\ path = "new") => binding # "ready"
NoSteerReplayAfterUncertainWrite ==
  steer.state = "replayed" => steer.owner # issued
NoForgottenMemoryInResumedSession ==
  (phase = "running" /\ path = "resume") => sessionEpoch = admittedEpoch
PrivacyRetiresLiveBindings ==
  [][(epoch' > epoch) => binding' = IF phase = "idle" THEN "invalid" ELSE "draining"]_vars
TurnsSettle == <>(turn = LastTurn /\ phase = "idle")
=============================================================================
