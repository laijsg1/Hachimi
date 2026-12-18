---------------------------- MODULE RouterResident ----------------------------
(*
One router/home scope. Mode="current" follows 3ced891; "fixed" is the R2
protocol, not a claim about that revision. Actions and linearization points:

  Arrive / ReserveHold / AcquireHold   primary-router.execute; R2-1 moves
      admission before router-continuation -> prepareRouterDelivery.
  EventArrive / EventPrepare / EventYieldRestore / EventSend / EventSettle / EventRecover
      background subsession-finished wakeup sharing the single resident Router
      lane behind foreground user messages without advancing db.watermark.
  Prepare / Activate / Send           db/router-sessions.prepare (new row +
      claim in ONE transaction), executor.openSession/attachTurn/beforePrompt.
  FireIdle / BeginCompact / LowStop   router-resident.onIdleTimeout; Evict
      models router-transport.reserve's idle eviction callback. High-token
      retirement follows the compact path before stop, low-token goes to stop.
  WatchOrVerifyCompact / FinishStop   verifyCompact/watchCompact, runCompact,
      invalidateReadyRouterScope (ready-only SQL), executor.stop/finalize.
  StoreComplete / PublishReceipt      local transport.seal or remote stored()
      result, then R2-12 generation CAS. A hot settled(true,true) at HEAD is
      a belief about availability, not a physical storage receipt.
  RequestCancel / PromptReply / EndDrain / Confirm / Settle   user abort,
      original prompt reply vs timeout, executor.finally/drain,
      confirmRouterDelivery and the later primary-router business transaction.
  ToolIssue / HttpAuth / Dispatch / HttpFinish  router-coord-server listener
      takes admittedLease and registers the HTTP request before async dispatch.
      A process generation represents ONE stable bearer. Auth is at arrival;
      no origin-turn credential exists. The inflight set has capacity one here.
  Lose / Recover   privacy watcher, identity/policy check, transport.closed,
      gateway cache purge and db/recoverRouterDecision.
  MemoryWriteFactX / MemoryForgetFactX / ClockForgetA / ClockAsyncSweep /
      ClockAdmitWarm / ClockOrdinaryWrite / ClockForgetB
      Track 3b memory-revision exposure and unified privacy-clock model:
      models committed memory watermark (mem.committedMemRev) separately from
      actual exposed revisions (mem.actualExposed) and per-delivery-state
      session_deliveries ledgers (committedRevs, sendingRevs, cancelledRevs,
      unknownRevs, preparedRevs). Covers (1) warm cancelled deliveries retaining
      the session (CanKeepCancelled / NoSpuriousDiscard intact) while keeping
      'cancelled' delivery revisions visible to external-forget overlap checks
      (or omitting them in Mode="lostCancelledExposure"), (2) background events
      projecting newer memRev without advancing committedMemRev while recording
      all exposed boundaries (or only committedMemRev in Mode="lostEventExposure"),
      (3) post-Confirm watcher release with in-transaction settlement privacy
      revalidation rejecting stale output, and (4) async-sweep privacy clock
      advancing without memRev bump + monotonic nextMemoryRevision allocation
      vs colliding memRev+1 allocation in Mode="clockCollision".
  AmbientTopRadarExpose / AmbientTopRadarEvict / AmbientCrossSourceRead / AmbientRevoke
      BOTH top-level ambient-radar projection exposure (including subsequent
      eviction/folding out of top-12 overwriting projection_json.radar) AND
      on-demand cross-source ambient_watch recall_context reads entering the warm
      Router KV cache (atomically recording monotonic exposure in
      router_ambient_exposures in Mode="fixed", or omitting it in
      Mode="lostTopRadarExposure" / Mode="lostAmbientExposure") and subsequent
      Grant B revoke triggering checkRouterPrivacy retirement for exposed
      sessions while leaving unaffected sessions warm. Bounds: one external
      disruption (including restart) per trace. Only ordinary single-message
      coordination is modeled. Mutation denotes disqualifying evidence,
      not the downstream side effects. Token threshold is a two-way choice.

Messages 2..Last arrive in order, independently of completion. Snapshot 1
is either a committed resident projection or empty. One dispatch lane (as
in primary-router); later arrivals can queue behind its hold. Owner tokens
abstract the SQL scope/version/turn/generation/epoch tuple. A single bit in
each privacy projection tracks one representative restricted item. Core
explores maintenance/fault interleavings, cancel explores two deliveries
and exposure, lease explores network delay across two admissions. A policy
loss stays unavailable; identity/privacy changes allow a fresh cold scope. Timeouts
are finite nondeterministic outcomes. No fairness is imposed on arrivals,
faults or the network before authentication.
*)
EXTENDS Naturals, Sequences

CONSTANTS Mode, Scenarios, InitialProjection
VARIABLE scenario
Last == 3
ASSUME /\ Mode \in {"current","fixed","selfLeak","maskExternal","lostAmbientExposure","lostTopRadarExposure","naiveChatNonPrivacyInvalidate","lostCancelledExposure","lostEventExposure","clockCollision"}
       /\ Scenarios \subseteq {"race","core","cancel","lease","forget","ambient","archival","clock"}
       /\ Scenarios # {} /\ InitialProjection \subseteq BOOLEAN /\ InitialProjection # {}
Fixed == Mode # "current"
Ids == 2..Last
EventOwner == Last + 1
Gen == 0..(2*Last+EventOwner)
Terminal == {"completed","cancelled","failed","interrupted_unknown"}
Binding == {"none","new","ready","busy","draining","invalid"}
Delivery == {"none","prepared","sending","committed","cancelled","abandoned","unknown"}
Process == {"none","idle","running","compacting","stopping"}
Reasons == {"ok","privacy","policy","identity","crash","restart","router_storage_unconfirmed"}
Clean == "clean"
VARIABLES db, p, t, msgs, waitQ, held, lease, req, receipt, disruption, ev, amb, mem, clk
vars == <<scenario,db,p,t,msgs,waitQ,held,lease,req,receipt,disruption,ev,amb,mem,clk>>

Max2(a, b) == IF a >= b THEN a ELSE b
FactOverlaps(revs, created, retired) ==
  created # 0 /\ retired # 0 /\ \E r \in revs : created <= r /\ r < retired
QueryExposedRevs ==
  mem.committedRevs \cup mem.sendingRevs \cup mem.unknownRevs
  \cup (IF Mode = "lostCancelledExposure" THEN {} ELSE mem.cancelledRevs)
  \cup (IF t.phase \in {"claimed","active"} THEN mem.preparedRevs ELSE {})
ExposedForgottenFact ==
  scenario = "archival" /\ FactOverlaps(mem.actualExposed, mem.factCreated, mem.factRetired)
ClkPrivRev == Max2(clk.forgetPrivRev, clk.sweepPrivRev)
ClockNextRev ==
  IF Mode = "clockCollision"
  THEN clk.memRev + 1
  ELSE Max2(clk.memRev, ClkPrivRev) + 1
InitMem(active) ==
  [memRev |-> 1,
   committedMemRev |-> IF active THEN 1 ELSE 0,
   factCreated |-> 0,
   factRetired |-> 0,
   actualExposed |-> IF active THEN {1} ELSE {},
   committedRevs |-> IF active THEN {1} ELSE {},
   sendingRevs |-> {},
   cancelledRevs |-> {},
   unknownRevs |-> {},
   preparedRevs |-> {},
   targetMemRev |-> 0,
   promptMemRev |-> 0]
InitClk ==
  [memRev |-> 1,
   forgetPrivRev |-> 0,
   sweepPrivRev |-> 0,
   admittedPriv |-> 0,
   swept |-> FALSE,
   wroteAfterSweep |-> FALSE,
   factALive |-> TRUE,
   factBLive |-> TRUE,
   factBExposed |-> FALSE,
   factBExposedRev |-> 0]

Epoch == IF disruption \in {"identity","privacy","restart","policy"} THEN 1 ELSE 0
NullLease == [leaseId |-> 0, leaseActive |-> FALSE, leaseDrained |-> TRUE]
NullReq == [phase |-> "none", origin |-> 0, bearer |-> 0, arrival |-> 0,
            admittedLease |-> 0, tracked |-> FALSE, executed |-> 0]
Stamp(g,k) == [ownerGen |-> g, procGen |-> k]
Initial(warm, privacy) ==
  /\ db = [status |-> IF warm THEN "ready" ELSE "none", owner |-> 0, scopeEpoch |-> 0,
           restoredFrom |-> 0, ownerGen |-> IF warm THEN 1 ELSE 0, storageConfirmed |-> warm /\ ~Fixed,
           projectionMemory |-> warm, reason |-> "ok", cancelledNotice |-> FALSE, committedPrivacy |-> privacy,
           watermark |-> IF warm THEN 1 ELSE 0]
  /\ p = [state |-> IF warm THEN "idle" ELSE "none", procGen |-> IF warm THEN 1 ELSE 0,
          lastOwnerGen |-> IF warm THEN 1 ELSE 0, procRetain |-> warm, timer |-> IF warm THEN "armed" ELSE "off",
          cause |-> "none", exposedPrivacy |-> privacy]
  /\ t = [delivery |-> IF warm THEN "committed" ELSE "none", phase |-> "none",
          retry |-> 0, previousGen |-> 0, path |-> "new", targetPrivacy |-> 0, base |-> db.watermark, proof |-> FALSE, effect |-> Clean,
          reply |-> "none", validResume |-> TRUE]
  /\ msgs = [i \in Ids |-> "absent"]
  /\ waitQ = <<>> /\ held = 0 /\ lease = NullLease /\ req = NullReq
  /\ receipt = Stamp(0,0) /\ disruption = "none"
  /\ ev = [phase |-> "idle", base |-> 0, baseMemRev |-> 0, outputAccepted |-> FALSE, settledStale |-> FALSE]
  /\ amb = [grantLive |-> TRUE, inTopRadar |-> FALSE, exposed |-> FALSE, tracked |-> FALSE, exposedInTurn |-> FALSE, nonPrivacyRemoved |-> FALSE]
  /\ mem = InitMem(scenario = "archival" /\ warm)
  /\ clk = InitClk
Init ==
  /\ scenario \in Scenarios
  /\ \E warm \in InitialProjection :
       /\ warm \/ scenario = "cancel"
       /\ \E privacy \in (IF warm /\ scenario = "cancel" THEN 0..1 ELSE {0}) :
            Initial(warm, privacy)

Arrive(i) ==
  /\ scenario # "clock"
  /\ i = 2 \/ scenario \in {"cancel","lease","ambient"}
  /\ msgs[i] = "absent" /\ \A j \in Ids : j < i => msgs[j] # "absent"
  \* Current.cfg selects arrival INSIDE compaction to reproduce the reported race.
  /\ scenario # "race" \/ p.state = "compacting"
  /\ msgs' = [msgs EXCEPT ![i] = "queued"]
  /\ UNCHANGED <<scenario,db,p,t,waitQ,held,lease,req,receipt,disruption,ev,amb,mem,clk>>

EventArrive ==
  /\ Fixed /\ scenario # "clock" /\ ev.phase = "idle"
  /\ ev' = [ev EXCEPT !.phase = "pending"]
  /\ UNCHANGED <<scenario,db,p,t,msgs,waitQ,held,lease,req,receipt,disruption,amb,mem,clk>>

NextQueued(i) ==
  /\ msgs[i] = "queued" /\ \A j \in Ids : j < i => msgs[j] \in Terminal
  /\ db.owner = 0

ReserveHold(i) ==
  /\ Fixed /\ NextQueued(i) /\ waitQ = <<>> /\ held = 0
  /\ waitQ' = <<i>> /\ p' = [p EXCEPT !.timer = "off"]
  /\ UNCHANGED <<scenario,db,t,msgs,held,lease,req,receipt,disruption,ev,amb,mem,clk>>

AcquireHold ==
  /\ waitQ # <<>> /\ p.state \notin {"compacting","stopping"}
  /\ held' = Head(waitQ) /\ waitQ' = Tail(waitQ)
  /\ UNCHANGED <<scenario,db,p,t,msgs,lease,req,receipt,disruption,ev,amb,mem,clk>>

ReceiptGen == IF db.restoredFrom = 0 THEN db.ownerGen ELSE db.restoredFrom

Prepare(i) ==
  /\ t.phase # "statelessSetup" /\ NextQueued(i) /\ (~Fixed \/ held = i)
  /\ disruption # "policy"
  /\ db.status \in {"none","invalid","ready"}
  /\ LET row == IF db.status = "ready" THEN db.status ELSE "new"
         path == IF row = "new" THEN "new" ELSE IF p.state # "none" THEN "hot"
                 ELSE IF Fixed /\ ~db.storageConfirmed THEN "new" ELSE "resume"
     IN /\ db' = [db EXCEPT !.status = "busy", !.owner = i,
                  !.scopeEpoch = IF path = "new" THEN Epoch ELSE @,
                  !.restoredFrom = 0, !.ownerGen = IF disruption = "restart" THEN i+3 ELSE i,
                  !.storageConfirmed = FALSE, !.reason = "ok"]
        /\ t' = [t EXCEPT !.delivery = "prepared", !.phase = "claimed",
                 !.retry = 0, !.previousGen = ReceiptGen, !.path = path, !.base = db.watermark, !.effect = Clean,
                 !.proof = db.storageConfirmed /\ receipt = Stamp(ReceiptGen,p.procGen),
                 !.reply = "none"]
        /\ amb' = IF path = "new"
                  THEN [amb EXCEPT !.inTopRadar = FALSE, !.exposed = FALSE, !.tracked = FALSE, !.exposedInTurn = FALSE, !.nonPrivacyRemoved = FALSE]
                  ELSE [amb EXCEPT !.exposedInTurn = FALSE]
        /\ mem' = IF scenario # "archival" THEN mem
                  ELSE IF path = "new"
                       THEN [mem EXCEPT !.committedMemRev = 0, !.actualExposed = {},
                                        !.committedRevs = {}, !.sendingRevs = {},
                                        !.cancelledRevs = {}, !.unknownRevs = {},
                                        !.preparedRevs = {mem.memRev},
                                        !.targetMemRev = mem.memRev,
                                        !.promptMemRev = mem.memRev]
                       ELSE LET target == Max2(mem.memRev, mem.committedMemRev)
                            IN [mem EXCEPT !.preparedRevs = {target},
                                           !.targetMemRev = target,
                                           !.promptMemRev = target]
  /\ msgs' = [msgs EXCEPT ![i] = "owned"]
  /\ UNCHANGED <<scenario,p,waitQ,held,lease,req,receipt,disruption,ev,clk>>

EventPrepare ==
  /\ Fixed /\ ev.phase = "pending"
  /\ t.phase = "none" /\ waitQ = <<>> /\ held = 0
  /\ \A i \in Ids : msgs[i] # "queued"
  /\ p.state \notin {"compacting","stopping"}
  /\ disruption # "policy"
  /\ db.status \in {"none","invalid","ready"}
  /\ LET row == IF db.status = "ready" THEN db.status ELSE "new"
         path == IF row = "new" THEN "new" ELSE IF p.state # "none" THEN "hot"
                 ELSE IF ~db.storageConfirmed THEN "new" ELSE "resume"
     IN /\ db' = [db EXCEPT !.status = "busy", !.owner = EventOwner,
                  !.scopeEpoch = IF path = "new" THEN Epoch ELSE @,
                  !.restoredFrom = 0,
                  !.ownerGen = IF disruption = "restart" THEN EventOwner+3 ELSE EventOwner,
                  !.storageConfirmed = FALSE, !.reason = "ok"]
        /\ t' = [t EXCEPT !.delivery = "prepared", !.phase = "claimed",
                 !.retry = 0, !.previousGen = ReceiptGen, !.path = path,
                 !.base = db.watermark, !.effect = Clean,
                 !.proof = db.storageConfirmed /\ receipt = Stamp(ReceiptGen,p.procGen),
                 !.reply = "none"]
        /\ ev' = [ev EXCEPT !.phase = "prepared", !.base = db.watermark,
                            !.baseMemRev = IF scenario = "archival" THEN (IF path = "new" THEN 0 ELSE mem.committedMemRev) ELSE 0,
                            !.outputAccepted = FALSE, !.settledStale = FALSE]
        /\ p' = [p EXCEPT !.timer = IF p.state = "idle" THEN "off" ELSE @]
        /\ amb' = IF path = "new"
                  THEN [amb EXCEPT !.inTopRadar = FALSE, !.exposed = FALSE, !.tracked = FALSE, !.exposedInTurn = FALSE, !.nonPrivacyRemoved = FALSE]
                  ELSE [amb EXCEPT !.exposedInTurn = FALSE]
        /\ mem' = IF scenario # "archival" THEN mem
                  ELSE IF path = "new"
                       THEN [mem EXCEPT !.committedMemRev = 0, !.actualExposed = {},
                                        !.committedRevs = {}, !.sendingRevs = {},
                                        !.cancelledRevs = {}, !.unknownRevs = {},
                                        !.preparedRevs = IF Mode = "lostEventExposure" THEN {} ELSE {mem.memRev},
                                        !.targetMemRev = 0,
                                        !.promptMemRev = mem.memRev]
                       ELSE [mem EXCEPT !.preparedRevs = IF Mode = "lostEventExposure"
                                                         THEN {mem.committedMemRev}
                                                         ELSE {mem.committedMemRev, mem.memRev},
                                        !.targetMemRev = mem.committedMemRev,
                                        !.promptMemRev = mem.memRev]
  /\ UNCHANGED <<scenario,msgs,waitQ,held,lease,req,receipt,disruption,clk>>

EventPolicyUnavailable ==
  /\ Fixed /\ ev.phase = "pending" /\ disruption = "policy"
  /\ ev' = [ev EXCEPT !.phase = "done", !.base = db.watermark]
  /\ UNCHANGED <<scenario,db,p,t,msgs,waitQ,held,lease,req,receipt,disruption,amb,mem,clk>>

PolicyUnavailable(i) ==
  /\ t.phase # "statelessSetup" /\ NextQueued(i) /\ disruption = "policy" /\ (~Fixed \/ held = i)
  /\ msgs' = [msgs EXCEPT ![i] = "failed"] /\ held' = 0
  /\ UNCHANGED <<scenario,db,p,t,waitQ,lease,req,receipt,disruption,ev,amb,mem,clk>>

\* Purge can reject a prepared delivery before ACP starts. Restore the prior
\* physical storage evidence, abandon this delivery, and advance its fence.
\* A late receipt for the previous generation cannot publish against this row.
RestoreUnstartedOnPurge ==
  /\ Fixed /\ disruption = "none" /\ db.status = "busy"
  /\ t.phase = "claimed" /\ t.path # "new"
  /\ db' = [db EXCEPT !.owner = 0, !.status = "ready", !.ownerGen = db.owner+2*Last,
                      !.storageConfirmed = t.proof, !.restoredFrom = t.previousGen]
  /\ t' = [t EXCEPT !.phase = "none", !.delivery = "abandoned"]
  /\ p' = [p EXCEPT !.state = "none", !.timer = "off", !.cause = "none", !.procRetain = FALSE]
  /\ msgs' = IF db.owner \in Ids THEN [msgs EXCEPT ![db.owner] = "failed"] ELSE msgs
  /\ ev' = IF db.owner = EventOwner THEN [ev EXCEPT !.phase = "done"] ELSE ev
  /\ mem' = IF scenario = "archival"
            THEN [mem EXCEPT !.preparedRevs = {}, !.targetMemRev = 0, !.promptMemRev = 0]
            ELSE mem
  /\ held' = 0 /\ disruption' = "purge"
  /\ UNCHANGED <<scenario,waitQ,lease,req,receipt,amb,clk>>

InDrainSet == req.tracked /\ req.admittedLease = lease.leaseId /\ req.phase \in {"auth","executing"}
EventYieldRestore ==
  /\ Fixed /\ ev.phase = "prepared" /\ db.owner = EventOwner /\ db.status = "busy"
  /\ t.phase \in {"claimed","active"} /\ t.path # "new" /\ ~InDrainSet
  /\ p.state # "none" \/ t.proof
  /\ LET freshProc == t.phase = "active" /\ t.path = "resume"
     IN /\ db' = [db EXCEPT !.owner = 0, !.status = "ready",
                            !.ownerGen = IF freshProc THEN @ ELSE t.previousGen,
                            !.restoredFrom = 0,
                            !.storageConfirmed = IF freshProc THEN FALSE ELSE t.proof]
        /\ p' = IF t.phase = "active"
                THEN [p EXCEPT !.state = "idle", !.timer = "armed", !.cause = "none", !.procRetain = TRUE,
                               !.lastOwnerGen = IF freshProc THEN @ ELSE t.previousGen]
                ELSE [p EXCEPT !.timer = IF p.state = "idle" THEN "armed" ELSE @]
  /\ t' = [t EXCEPT !.phase = "none", !.delivery = "abandoned"]
  /\ ev' = [ev EXCEPT !.phase = IF \E i \in Ids : msgs[i] = "queued" THEN "pending" ELSE "done"]
  /\ mem' = IF scenario = "archival"
            THEN [mem EXCEPT !.preparedRevs = {}, !.targetMemRev = 0, !.promptMemRev = 0]
            ELSE mem
  /\ lease' = NullLease
  /\ UNCHANGED <<scenario,msgs,waitQ,held,req,receipt,disruption,amb,clk>>

\* A hot resident can disappear between preparing its lease and openSession.
\* The executor rejects physical resume without proof; continuation reseeds.
LoseResidentBeforeSetup ==
  /\ Fixed /\ t.phase = "claimed" /\ t.path = "hot" /\ disruption = "none"
  /\ p' = [p EXCEPT !.state = "none", !.timer = "off", !.procRetain = FALSE]
  /\ disruption' = "lostResident"
  /\ UNCHANGED <<scenario,db,t,msgs,waitQ,held,lease,req,receipt,ev,amb,mem,clk>>

ReseedUnconfirmed ==
  /\ Fixed /\ t.phase = "claimed" /\ t.path # "new" /\ p.state = "none" /\ ~t.proof
  /\ t' = [t EXCEPT !.path = "new", !.retry = 0]
  /\ amb' = [amb EXCEPT !.inTopRadar = FALSE, !.exposed = FALSE, !.tracked = FALSE, !.exposedInTurn = FALSE, !.nonPrivacyRemoved = FALSE]
  /\ mem' = IF scenario # "archival" THEN mem
            ELSE [mem EXCEPT !.committedMemRev = 0, !.actualExposed = {},
                             !.committedRevs = {}, !.sendingRevs = {},
                             !.cancelledRevs = {}, !.unknownRevs = {},
                             !.preparedRevs = IF db.owner = EventOwner /\ Mode = "lostEventExposure" THEN {} ELSE {mem.memRev},
                             !.targetMemRev = IF db.owner = EventOwner THEN 0 ELSE mem.memRev,
                             !.promptMemRev = mem.memRev]
  /\ ev' = IF scenario = "archival" /\ db.owner = EventOwner THEN [ev EXCEPT !.baseMemRev = 0] ELSE ev
  /\ UNCHANGED <<scenario,db,p,msgs,waitQ,held,lease,req,receipt,disruption,clk>>

\* agy 1.5.21 can omit the model on a cold negotiation or reject cold setup
\* with a transient -32000 before a session or prompt is assigned. The process
\* is recycled without a prompt (preserving NoResumeInvalid via proof check);
\* each iteration consumes the openSession retry index. A stateless coord round
\* has no continuation and never claims a delivery; it is the other branch of
\* openSession, also eligible for a transient -32000 before a session was
\* assigned. Both branches use t.retry, reset per round.
BeginStateless(i) ==
  /\ Fixed /\ scenario \in {"core","forget"} /\ held = i /\ NextQueued(i)
  /\ t.phase = "none" /\ p.state = "none" /\ disruption # "policy"
  /\ t' = [t EXCEPT !.phase = "statelessSetup", !.retry = 0, !.effect = Clean, !.reply = "none"]
  /\ UNCHANGED <<scenario,db,p,msgs,waitQ,held,lease,req,receipt,disruption,ev,amb,mem,clk>>

RetrySetup ==
  /\ Fixed /\ p.state = "none"
  /\ \/ /\ t.phase = "claimed" /\ (t.path = "new" \/ t.proof) /\ t.retry < 3
     \/ /\ t.phase = "statelessSetup" /\ t.retry < 2
  /\ t' = [t EXCEPT !.retry = @ + 1]
  /\ UNCHANGED <<scenario,db,p,msgs,waitQ,held,lease,req,receipt,disruption,ev,amb,mem,clk>>

FinishStateless(result) ==
  /\ t.phase = "statelessSetup" /\ (result = "completed" \/ t.retry = 2)
  /\ msgs' = [msgs EXCEPT ![held] = IF t.effect = "external" THEN "failed" ELSE result] /\ held' = 0
  /\ t' = [t EXCEPT !.phase = "none", !.retry = 0, !.reply = IF msgs'[held] = "completed" THEN "end_turn" ELSE "failed"]
  /\ UNCHANGED <<scenario,db,p,waitQ,lease,req,receipt,disruption,ev,amb,mem,clk>>

ResumeModelStillUnreported ==
  /\ Fixed /\ t.phase = "claimed" /\ p.state = "none"
  /\ t.path \in {"new", "resume"} /\ t.retry = 3
  /\ t' = [t EXCEPT !.phase = "none", !.delivery = "abandoned"]
  /\ db' = [db EXCEPT !.owner = 0, !.status = "invalid"]
  /\ msgs' = IF db.owner \in Ids THEN [msgs EXCEPT ![db.owner] = "failed"] ELSE msgs
  /\ ev' = IF db.owner = EventOwner THEN [ev EXCEPT !.phase = "done"] ELSE ev
  /\ mem' = IF scenario = "archival"
            THEN [mem EXCEPT !.preparedRevs = {}, !.targetMemRev = 0, !.promptMemRev = 0]
            ELSE mem
  /\ held' = 0
  /\ UNCHANGED <<scenario,p,waitQ,lease,req,receipt,disruption,amb,clk>>

Activate ==
  /\ t.phase = "claimed" /\ db.status = "busy" /\ p.state \in {"none","idle"}
  /\ LET physicalResume == t.path # "new" /\ p.state = "none"
     IN /\ (~Fixed \/ ~physicalResume \/ t.proof)
        /\ t' = [t EXCEPT !.phase = "active", !.retry = 0,
                       !.validResume = (db.scopeEpoch = Epoch /\ db.reason = "ok")
                                      /\ (~physicalResume \/ t.proof)]
        /\ p' = [p EXCEPT !.state = "running", !.timer = "off", !.cause = "none",
                  !.procGen = IF p.state = "none" THEN db.ownerGen ELSE @,
                  !.lastOwnerGen = db.ownerGen, !.procRetain = FALSE]
  /\ db' = [db EXCEPT !.storageConfirmed = FALSE]
  /\ lease' = [leaseId |-> db.ownerGen, leaseActive |-> TRUE, leaseDrained |-> FALSE]
  /\ UNCHANGED <<scenario,msgs,waitQ,held,req,receipt,disruption,ev,amb,mem,clk>>

ProjectedPrivacy(extra) ==
  IF disruption = "privacy" THEN 0 ELSE
  IF extra \/ (t.path # "new" /\ db.committedPrivacy = 1) THEN 1 ELSE 0

Send(exposure) ==
  /\ db.owner \in Ids /\ t.phase = "active" /\ db.status = "busy"
  /\ t' = [t EXCEPT !.delivery = "sending", !.phase = "prompt",
                 !.targetPrivacy = ProjectedPrivacy(exposure)]
  /\ p' = [p EXCEPT !.exposedPrivacy = ProjectedPrivacy(exposure)]
  /\ db' = [db EXCEPT !.cancelledNotice = FALSE]
  /\ mem' = IF scenario = "archival"
            THEN [mem EXCEPT !.actualExposed = @ \cup {mem.promptMemRev},
                             !.sendingRevs = mem.preparedRevs,
                             !.preparedRevs = {}]
            ELSE mem
  /\ UNCHANGED <<scenario,msgs,waitQ,held,lease,req,receipt,disruption,ev,amb,clk>>

EventSend ==
  /\ Fixed /\ ev.phase = "prepared" /\ db.owner = EventOwner
  /\ t.phase = "active" /\ db.status = "busy"
  /\ t' = [t EXCEPT !.delivery = "sending", !.phase = "prompt",
                 !.targetPrivacy = ProjectedPrivacy(FALSE)]
  /\ p' = [p EXCEPT !.exposedPrivacy = ProjectedPrivacy(FALSE)]
  /\ db' = [db EXCEPT !.cancelledNotice = FALSE]
  /\ ev' = [ev EXCEPT !.phase = "sending"]
  /\ mem' = IF scenario = "archival"
            THEN [mem EXCEPT !.actualExposed = @ \cup {mem.promptMemRev},
                             !.sendingRevs = mem.preparedRevs,
                             !.preparedRevs = {}]
            ELSE mem
  /\ UNCHANGED <<scenario,msgs,waitQ,held,lease,req,receipt,disruption,amb,clk>>

\* Top-level ambient-radar projection delivering Grant B into the warm Router
\* KV cache during a turn. In Mode="fixed", exposure is ALSO recorded
\* monotonically in router_ambient_exposures; Mode="lostTopRadarExposure"
\* relies only on current projection_json.radar (amb.inTopRadar) and omits
\* router_ambient_exposures.
AmbientTopRadarExpose ==
  /\ Fixed /\ scenario = "ambient"
  /\ db.status = "busy" /\ t.phase = "prompt"
  /\ amb.grantLive /\ ~amb.exposed
  /\ amb' = [amb EXCEPT !.inTopRadar = TRUE,
                        !.exposed = TRUE,
                        !.tracked = (Mode # "lostTopRadarExposure"),
                        !.exposedInTurn = TRUE]
  /\ UNCHANGED <<scenario,db,p,t,msgs,waitQ,held,lease,req,receipt,disruption,ev,mem,clk>>

\* Subsequent turn folds Grant B or pushes it out of top-12 ambient-radar,
\* overwriting projection_json.radar (clearing inTopRadar) while Grant B
\* remains in the warm Router's KV cache (amb.exposed stays TRUE).
AmbientTopRadarEvict ==
  /\ Fixed /\ scenario = "ambient"
  /\ amb.inTopRadar /\ db.status = "busy" /\ t.phase = "prompt" /\ ~amb.exposedInTurn
  /\ amb' = [amb EXCEPT !.inTopRadar = FALSE]
  /\ UNCHANGED <<scenario,db,p,t,msgs,waitQ,held,lease,req,receipt,disruption,ev,mem,clk>>

\* On-demand cross-source recall_context({ pointer: { kind: "ambient_watch" } })
\* returning Grant B evidence into the warm Router KV cache. In Mode="fixed",
\* exposure is recorded in router_ambient_exposures in the SAME transaction;
\* Mode="lostAmbientExposure" omits recording exposure to verify detection.
AmbientCrossSourceRead ==
  /\ Fixed /\ scenario = "ambient"
  /\ db.status = "busy" /\ t.phase = "prompt"
  /\ amb.grantLive /\ ~amb.exposed
  /\ amb' = [amb EXCEPT !.exposed = TRUE,
                        !.tracked = (Mode # "lostAmbientExposure"),
                        !.exposedInTurn = TRUE]
  /\ UNCHANGED <<scenario,db,p,t,msgs,waitQ,held,lease,req,receipt,disruption,ev,mem,clk>>

\* Non-privacy removal of a chat watch (resolve/dismiss/expiry/eviction) removes
\* it from top-level radar without revoking permission or invalidating warm Router.
\* Mode="naiveChatNonPrivacyInvalidate" models the bug of retiring the warm Router.
AmbientChatNonPrivacyRemove ==
  /\ Fixed /\ scenario = "ambient" /\ amb.grantLive /\ ~amb.nonPrivacyRemoved /\ amb.inTopRadar
  /\ amb' = [amb EXCEPT !.inTopRadar = FALSE, !.nonPrivacyRemoved = TRUE]
  /\ IF Mode = "naiveChatNonPrivacyInvalidate" /\ disruption = "none" /\ db.status \in {"busy","ready"} THEN
       /\ db' = [db EXCEPT !.status = IF db.owner # 0 THEN "draining" ELSE "invalid",
                           !.reason = "privacy",
                           !.cancelledNotice = FALSE,
                           !.storageConfirmed = FALSE]
       /\ p' = [p EXCEPT !.state = CASE p.state = "none" -> "none"
                                     [] p.state = "compacting" -> "compacting"
                                     [] OTHER -> "stopping",
                         !.timer = "off", !.procRetain = FALSE, !.cause = "loss"]
       /\ t' = IF db.owner = 0 THEN t ELSE [t EXCEPT !.phase = "recover"]
       /\ lease' = [lease EXCEPT !.leaseActive = FALSE]
     ELSE
       /\ UNCHANGED <<db,p,t,lease>>
  /\ UNCHANGED <<scenario,msgs,waitQ,held,req,receipt,disruption,ev,mem,clk>>

\* Grant B revoke or chat privacy forget/pause -> ambientChanged() -> checkRouterPrivacy().
\* Retires any warm Router session whose recorded exposures (top-level projection or
\* monotonic router_ambient_exposures) include the revoked watch while leaving unaffected
\* sessions warm.
AmbientRevoke ==
  /\ Fixed /\ scenario = "ambient" /\ amb.grantLive /\ disruption = "none"
  /\ amb' = [amb EXCEPT !.grantLive = FALSE]
  /\ IF (amb.inTopRadar \/ amb.tracked) /\ db.status \in {"busy","ready"} THEN
       /\ db' = [db EXCEPT !.status = IF db.owner # 0 THEN "draining" ELSE "invalid",
                           !.reason = "privacy",
                           !.cancelledNotice = FALSE,
                           !.storageConfirmed = FALSE]
       /\ p' = [p EXCEPT !.state = CASE p.state = "none" -> "none"
                                     [] p.state = "compacting" -> "compacting"
                                     [] OTHER -> "stopping",
                         !.timer = "off", !.procRetain = FALSE, !.cause = "loss"]
       /\ t' = IF db.owner = 0 THEN t ELSE [t EXCEPT !.phase = "recover"]
       /\ lease' = [lease EXCEPT !.leaseActive = FALSE]
       /\ disruption' = "privacy"
     ELSE
       /\ UNCHANGED <<db,p,t,lease,disruption>>
  /\ UNCHANGED <<scenario,msgs,waitQ,held,req,receipt,ev,mem,clk>>

\* Background memory write creating Fact X at rev 2 without advancing the warm
\* Router's committed memory watermark (mem.committedMemRev stays 1) or core privacy bit.
MemoryWriteFactX ==
  /\ Fixed /\ scenario = "archival"
  /\ mem.memRev = 1 /\ mem.factCreated = 0
  /\ mem' = [mem EXCEPT !.memRev = 2, !.factCreated = 2]
  /\ UNCHANGED <<scenario,db,p,t,msgs,waitQ,held,lease,req,receipt,disruption,ev,amb,clk>>

\* External forget of Fact X (created at rev 2, retired at rev 3 => visible only at rev 2).
\* Watcher is active while db.status = "busy" EXCEPT in the post-Confirm pre-Settle gap
\* (t.phase = "confirmed", modeling router-continuation.ts releasing its watcher before
\* settlement). Settlement must then revalidate exposure in-transaction (GPT P0-2).
MemoryForgetFactX ==
  /\ Fixed /\ scenario = "archival"
  /\ mem.factCreated = 2 /\ mem.factRetired = 0 /\ disruption = "none"
  /\ mem' = [mem EXCEPT !.memRev = 3, !.factRetired = 3]
  /\ LET watcherActive == db.status = "busy" /\ t.phase \in {"claimed","active","prompt","cancelling","drain","drained"}
         overlaps == FactOverlaps(QueryExposedRevs, mem.factCreated, 3)
     IN IF (db.status = "ready" \/ watcherActive) /\ overlaps THEN
          /\ db' = [db EXCEPT !.status = IF db.owner # 0 THEN "draining" ELSE "invalid",
                              !.reason = "privacy",
                              !.cancelledNotice = FALSE,
                              !.storageConfirmed = FALSE]
          /\ p' = [p EXCEPT !.state = CASE p.state = "none" -> "none"
                                        [] p.state = "compacting" -> "compacting"
                                        [] OTHER -> "stopping",
                            !.timer = "off", !.procRetain = FALSE, !.cause = "loss"]
          /\ t' = IF db.owner = 0 THEN t ELSE [t EXCEPT !.phase = "recover"]
          /\ lease' = [lease EXCEPT !.leaseActive = FALSE]
          /\ disruption' = "privacy"
        ELSE
          /\ UNCHANGED <<db,p,t,lease,disruption>>
  /\ UNCHANGED <<scenario,msgs,waitQ,held,req,receipt,ev,amb,clk>>

\* GPT P0-1 unified privacy-clock collision model (scenario = "clock"):
\* Forget A -> async sweep bumps sweepPrivRev without memRev bump ->
\* warm session admitted seeing Fact B at (memRev, admittedPriv = sweepPrivRev) ->
\* optional ordinary non-forget write -> Forget B.
ClockForgetA ==
  /\ Fixed /\ scenario = "clock" /\ clk.factALive
  /\ LET nextRev == ClockNextRev
     IN /\ clk' = [clk EXCEPT !.memRev = nextRev, !.forgetPrivRev = Max2(@, nextRev), !.factALive = FALSE]
        /\ IF db.status = "ready" THEN
             /\ db' = [db EXCEPT !.status = "invalid", !.reason = "privacy",
                                 !.cancelledNotice = FALSE, !.storageConfirmed = FALSE]
             /\ p' = [p EXCEPT !.state = IF p.state = "none" THEN "none" ELSE "stopping",
                               !.timer = "off", !.procRetain = FALSE, !.cause = "loss"]
           ELSE UNCHANGED <<db,p>>
  /\ UNCHANGED <<scenario,t,msgs,waitQ,held,lease,req,receipt,disruption,ev,amb,mem>>

ClockAsyncSweep ==
  /\ Fixed /\ scenario = "clock" /\ ~clk.factALive /\ ~clk.swept
  /\ LET nextPriv == IF Mode = "clockCollision" THEN ClkPrivRev + 1 ELSE Max2(clk.memRev, ClkPrivRev) + 1
     IN clk' = [clk EXCEPT !.sweepPrivRev = nextPriv, !.swept = TRUE]
  /\ UNCHANGED <<scenario,db,p,t,msgs,waitQ,held,lease,req,receipt,disruption,ev,amb,mem>>

ClockAdmitWarm ==
  /\ Fixed /\ scenario = "clock" /\ clk.swept /\ ~clk.factBExposed /\ clk.factBLive /\ p.state = "none"
  /\ clk' = [clk EXCEPT !.admittedPriv = ClkPrivRev, !.factBExposed = TRUE, !.factBExposedRev = clk.memRev]
  /\ db' = [db EXCEPT !.status = "ready", !.reason = "ok", !.owner = 0,
                      !.ownerGen = 1, !.storageConfirmed = FALSE, !.cancelledNotice = FALSE]
  /\ p' = [p EXCEPT !.state = "idle", !.procGen = 1, !.lastOwnerGen = 1,
                    !.procRetain = TRUE, !.timer = "off", !.cause = "none"]
  /\ UNCHANGED <<scenario,t,msgs,waitQ,held,lease,req,receipt,disruption,ev,amb,mem>>

ClockOrdinaryWrite ==
  /\ Fixed /\ scenario = "clock" /\ clk.factBExposed /\ clk.factBLive /\ ~clk.wroteAfterSweep
  /\ clk' = [clk EXCEPT !.memRev = ClockNextRev, !.wroteAfterSweep = TRUE]
  /\ UNCHANGED <<scenario,db,p,t,msgs,waitQ,held,lease,req,receipt,disruption,ev,amb,mem>>

ClockForgetB ==
  /\ Fixed /\ scenario = "clock" /\ clk.factBExposed /\ clk.factBLive
  /\ LET nextRev == ClockNextRev
         newForget == Max2(clk.forgetPrivRev, nextRev)
         newPriv == Max2(newForget, clk.sweepPrivRev)
         detected == newPriv > clk.admittedPriv /\ nextRev > clk.admittedPriv
                     /\ 1 <= clk.factBExposedRev /\ clk.factBExposedRev < nextRev
     IN /\ clk' = [clk EXCEPT !.memRev = nextRev, !.forgetPrivRev = newForget, !.factBLive = FALSE]
        /\ IF detected /\ db.status \in {"busy","ready"} THEN
             /\ db' = [db EXCEPT !.status = "invalid", !.reason = "privacy",
                                 !.cancelledNotice = FALSE, !.storageConfirmed = FALSE]
             /\ p' = [p EXCEPT !.state = IF p.state = "none" THEN "none" ELSE "stopping",
                               !.timer = "off", !.procRetain = FALSE, !.cause = "loss"]
           ELSE UNCHANGED <<db,p>>
  /\ UNCHANGED <<scenario,t,msgs,waitQ,held,lease,req,receipt,disruption,ev,amb,mem>>

Unreserved == waitQ = <<>> /\ held = 0
Maintenance == scenario \in {"core","race"}
CanRetire == Maintenance \/ (scenario \in {"cancel","ambient"} /\ db.cancelledNotice) \/ (scenario = "ambient" /\ amb.exposed)
FireIdle ==
  /\ CanRetire /\ p.state = "idle" /\ p.timer = "armed" /\ Unreserved
  /\ p' = [p EXCEPT !.timer = "fired"]
  /\ UNCHANGED <<scenario,db,t,msgs,waitQ,held,lease,req,receipt,disruption,ev,amb,mem,clk>>

BeginCompact ==
  /\ p.state = "idle" /\ p.timer = "fired" /\ Unreserved /\ db.owner = 0
  /\ p' = [p EXCEPT !.state = "compacting", !.timer = "off", !.cause = "compact"]
  /\ UNCHANGED <<scenario,db,t,msgs,waitQ,held,lease,req,receipt,disruption,ev,amb,mem,clk>>

StartStop(cause) ==
  /\ CanRetire /\ p.state = "idle" /\ Unreserved /\ db.owner = 0
  /\ p' = [p EXCEPT !.state = "stopping", !.timer = "off", !.cause = cause]
  /\ UNCHANGED <<scenario,db,t,msgs,waitQ,held,lease,req,receipt,disruption,ev,amb,mem,clk>>
LowStop == p.timer = "fired" /\ StartStop("low")
Evict == StartStop("evict")

WatchOrVerifyCompact ==
  /\ p.state = "compacting"
  /\ LET valid == db.reason = "ok" /\ db.status \notin {"invalid","draining"}
         keep == valid /\ (Fixed \/ db.status = "ready")
     IN /\ p' = [p EXCEPT !.state = "stopping", !.procRetain = keep,
                          !.cause = IF keep THEN "compact" ELSE IF valid THEN "compactCheck" ELSE "loss"]
        /\ db' = IF keep THEN [db EXCEPT !.projectionMemory = FALSE] ELSE IF ~keep /\ db.status = "ready"
                 THEN [db EXCEPT !.status = "invalid", !.reason = "privacy"] ELSE db
  /\ UNCHANGED <<scenario,t,msgs,waitQ,held,lease,req,receipt,disruption,ev,amb,mem,clk>>

\* Physical completion and publication are different events. receipt survives
\* later claims, so replaying its CAS against a newer generation is possible.
StoreComplete ==
  /\ p.state = "stopping" /\ p.procRetain /\ receipt # Stamp(p.lastOwnerGen,p.procGen)
  /\ receipt' = Stamp(p.lastOwnerGen,p.procGen)
  /\ UNCHANGED <<scenario,db,p,t,msgs,waitQ,held,lease,req,disruption,ev,amb,mem,clk>>
PublishReceipt ==
  /\ receipt.ownerGen # 0 /\ receipt = Stamp(db.ownerGen,p.procGen)
  /\ db.status = "ready" /\ ~db.storageConfirmed
  /\ db' = [db EXCEPT !.storageConfirmed = TRUE]
  /\ UNCHANGED <<scenario,p,t,msgs,waitQ,held,lease,req,receipt,disruption,ev,amb,mem,clk>>
FinishStop ==
  /\ p.state = "stopping"
  /\ ~p.procRetain \/ (receipt = Stamp(p.lastOwnerGen,p.procGen) /\ (~Fixed \/ db.storageConfirmed))
  /\ p' = [p EXCEPT !.state = "none", !.exposedPrivacy = 0]
  /\ UNCHANGED <<scenario,db,t,msgs,waitQ,held,lease,req,receipt,disruption,ev,amb,mem,clk>>

\* The tool request can remain on the network while the originating turn ends.
ToolIssue ==
  /\ scenario = "lease" /\ t.phase = "prompt" /\ req.phase = "none"
  /\ req' = [NullReq EXCEPT !.phase = "wire", !.origin = db.ownerGen, !.bearer = p.procGen]
  /\ UNCHANGED <<scenario,db,p,t,msgs,waitQ,held,lease,receipt,disruption,ev,amb,mem,clk>>
HttpAuth ==
  /\ req.phase = "wire"
  /\ LET liveBearer == p.state # "none" /\ p.procGen = req.bearer
     IN req' = [req EXCEPT !.phase = "auth", !.arrival = IF db.owner = 0 THEN 0 ELSE db.ownerGen,
                !.tracked = liveBearer /\ lease.leaseActive,
                !.admittedLease = IF liveBearer THEN lease.leaseId ELSE 0]
  /\ UNCHANGED <<scenario,db,p,t,msgs,waitQ,held,lease,receipt,disruption,ev,amb,mem,clk>>
Dispatch ==
  /\ req.phase = "auth"
  /\ LET allowed == req.admittedLease # 0 /\ req.admittedLease = lease.leaseId
                    /\ lease.leaseActive /\ db.status = "busy"
     IN req' = [req EXCEPT !.phase = IF allowed THEN "executing" ELSE "done",
                           !.executed = IF allowed THEN db.ownerGen ELSE 0]
  /\ UNCHANGED <<scenario,db,p,t,msgs,waitQ,held,lease,receipt,disruption,ev,amb,mem,clk>>
HttpFinish ==
  /\ req.phase = "executing" /\ req' = [req EXCEPT !.phase = "done"]
  /\ UNCHANGED <<scenario,db,p,t,msgs,waitQ,held,lease,receipt,disruption,ev,amb,mem,clk>>

RequestCancel ==
  /\ scenario \in {"cancel","lease","ambient","archival"} /\ db.owner = 2 /\ t.phase = "prompt"
  /\ t' = [t EXCEPT !.phase = "cancelling"]
  /\ lease' = [lease EXCEPT !.leaseActive = FALSE]
  /\ UNCHANGED <<scenario,db,p,msgs,waitQ,held,req,receipt,disruption,ev,amb,mem,clk>>

\* The event sequence is retained through validation, even when the last writer is self.
SelfForget ==
  /\ scenario = "forget" /\ db.owner \in Ids /\ t.phase = "prompt" /\ t.effect \in {Clean,"external"}
  /\ t' = [t EXCEPT !.effect = IF @ = Clean THEN "self" ELSE "sandwich"]
  /\ UNCHANGED <<scenario,db,p,msgs,waitQ,held,lease,req,receipt,disruption,ev,amb,mem,clk>>
ExternalForget ==
  /\ scenario = "forget"
  /\ (t.phase = "prompt" /\ t.effect = "self") \/ (t.phase = "statelessSetup" /\ t.effect = Clean)
  /\ t' = [t EXCEPT !.effect = "external"]
  /\ UNCHANGED <<scenario,db,p,msgs,waitQ,held,lease,req,receipt,disruption,ev,amb,mem,clk>>
ExternalSeen == t.effect = "external" \/ (t.effect = "sandwich" /\ Mode # "maskExternal")
PromptReply(result) ==
  /\ db.status = "busy"
  /\ IF t.phase = "cancelling" THEN result \in {"cancelled","timeout","failed"}
     ELSE t.phase = "prompt" /\ result \in {"end_turn","failed"}
  /\ t' = [t EXCEPT !.phase = "drain", !.reply = IF ExternalSeen THEN "failed" ELSE result]
  /\ lease' = [lease EXCEPT !.leaseActive = FALSE]
  /\ UNCHANGED <<scenario,db,p,msgs,waitQ,held,req,receipt,disruption,ev,amb,mem,clk>>
Effect(e) ==
  /\ scenario = "cancel" /\ db.owner = 2 /\ t.phase = "prompt" /\ t.effect = Clean
  /\ t' = [t EXCEPT !.effect = e]
  /\ UNCHANGED <<scenario,db,p,msgs,waitQ,held,lease,req,receipt,disruption,ev,amb,mem,clk>>
EndDrain ==
  /\ t.phase = "drain" /\ ~InDrainSet
  /\ lease' = NullLease
  /\ t' = [t EXCEPT !.phase = "drained"]
  /\ UNCHANGED <<scenario,db,p,msgs,waitQ,held,req,receipt,disruption,ev,amb,mem,clk>>

DrainTimeout ==
  /\ t.phase = "drain" /\ InDrainSet
  /\ req' = [req EXCEPT !.phase = "done"]
  /\ lease' = [lease EXCEPT !.leaseId = 0]
  /\ t' = [t EXCEPT !.phase = "drained", !.reply = "timeout"]
  /\ UNCHANGED <<scenario,db,p,msgs,waitQ,held,receipt,disruption,ev,amb,mem,clk>>

Confirm ==
  /\ t.phase = "drained" /\ t.reply = "end_turn" /\ db.status = "busy"
  /\ t' = [t EXCEPT !.phase = "confirmed"]
  /\ p' = [p EXCEPT !.state = "idle", !.procRetain = TRUE, !.timer = "armed"]
  /\ db' = [db EXCEPT !.storageConfirmed = ~Fixed]
  /\ UNCHANGED <<scenario,msgs,waitQ,held,lease,req,receipt,disruption,ev,amb,mem,clk>>
Settle ==
  /\ db.owner \in Ids /\ t.phase = "confirmed" /\ db.status = "busy"
  /\ LET stale == scenario = "archival" /\ FactOverlaps(QueryExposedRevs, mem.factCreated, mem.factRetired)
     IN IF stale THEN
          /\ db' = [db EXCEPT !.status = "invalid", !.reason = "privacy", !.owner = 0,
                              !.cancelledNotice = FALSE, !.storageConfirmed = FALSE]
          /\ p' = [p EXCEPT !.state = IF p.state = "none" THEN "none" ELSE "stopping",
                            !.procRetain = FALSE, !.timer = "off", !.cause = "loss"]
          /\ msgs' = [msgs EXCEPT ![db.owner] = "interrupted_unknown"]
          /\ t' = [t EXCEPT !.phase = "none", !.delivery = "unknown"]
          /\ mem' = [mem EXCEPT !.unknownRevs = @ \cup mem.sendingRevs, !.sendingRevs = {},
                                !.preparedRevs = {}, !.targetMemRev = 0, !.promptMemRev = 0]
        ELSE
          /\ db' = [db EXCEPT !.status = IF t.effect = "self" /\ Mode # "selfLeak" THEN "invalid" ELSE "ready",
                     !.projectionMemory = TRUE, !.owner = 0, !.watermark = db.owner,
                     !.committedPrivacy = t.targetPrivacy]
          /\ p' = p
          /\ msgs' = [msgs EXCEPT ![db.owner] = "completed"]
          /\ t' = [t EXCEPT !.phase = "none", !.delivery = "committed"]
          /\ mem' = IF scenario = "archival"
                    THEN [mem EXCEPT !.committedMemRev = mem.targetMemRev,
                                     !.committedRevs = @ \cup mem.sendingRevs, !.sendingRevs = {},
                                     !.preparedRevs = {}, !.targetMemRev = 0, !.promptMemRev = 0]
                    ELSE mem
  /\ amb' = [amb EXCEPT !.exposedInTurn = FALSE]
  /\ held' = 0 /\ lease' = NullLease
  /\ UNCHANGED <<scenario,waitQ,req,receipt,disruption,ev,clk>>

EventSettle ==
  /\ Fixed /\ ev.phase = "sending" /\ db.owner = EventOwner
  /\ t.phase = "confirmed" /\ db.status = "busy"
  /\ LET stale == scenario = "archival" /\ FactOverlaps(QueryExposedRevs, mem.factCreated, mem.factRetired)
     IN IF stale THEN
          /\ db' = [db EXCEPT !.status = "invalid", !.reason = "privacy", !.owner = 0,
                              !.cancelledNotice = FALSE, !.storageConfirmed = FALSE]
          /\ p' = [p EXCEPT !.state = IF p.state = "none" THEN "none" ELSE "stopping",
                            !.procRetain = FALSE, !.timer = "off", !.cause = "loss"]
          /\ ev' = [ev EXCEPT !.phase = "done", !.outputAccepted = FALSE, !.settledStale = FALSE]
          /\ t' = [t EXCEPT !.phase = "none", !.delivery = "unknown"]
          /\ mem' = [mem EXCEPT !.unknownRevs = @ \cup mem.sendingRevs, !.sendingRevs = {},
                                !.preparedRevs = {}, !.targetMemRev = 0, !.promptMemRev = 0]
        ELSE
          /\ db' = [db EXCEPT !.status = "ready", !.owner = 0,
                              !.committedPrivacy = t.targetPrivacy]
          /\ p' = p
          /\ ev' = [ev EXCEPT !.phase = "done",
                              !.outputAccepted = (scenario = "archival"),
                              !.settledStale = ExposedForgottenFact]
          /\ t' = [t EXCEPT !.phase = "none", !.delivery = "committed"]
          /\ mem' = IF scenario = "archival"
                    THEN [mem EXCEPT !.committedRevs = @ \cup mem.sendingRevs, !.sendingRevs = {},
                                     !.preparedRevs = {}, !.targetMemRev = 0, !.promptMemRev = 0]
                    ELSE mem
  /\ amb' = [amb EXCEPT !.exposedInTurn = FALSE]
  /\ lease' = NullLease
  /\ UNCHANGED <<scenario,msgs,waitQ,held,req,receipt,disruption,clk>>

CanKeepCancelled ==
  /\ t.reply = "cancelled" /\ t.delivery = "sending" /\ lease.leaseDrained
  /\ t.path # "new" /\ t.effect = Clean /\ db.reason = "ok"
  /\ p.state = "running" /\ p.exposedPrivacy <= db.committedPrivacy
  /\ ~amb.exposedInTurn
SettleUnsuccessful ==
  /\ t.phase = "drained" /\ t.reply # "end_turn" /\ db.status = "busy"
  /\ LET keep == Fixed /\ CanKeepCancelled
         cancelled == t.reply = "cancelled"
     IN /\ db' = [db EXCEPT !.status = IF keep THEN "ready" ELSE "invalid",
                   !.owner = 0, !.cancelledNotice = keep]
        /\ p' = [p EXCEPT !.state = IF keep THEN "idle" ELSE "stopping",
                  !.procRetain = keep, !.timer = IF keep THEN "armed" ELSE "off",
                  !.cause = IF keep THEN "none" ELSE "unsafe"]
        /\ msgs' = IF db.owner \in Ids
                   THEN [msgs EXCEPT ![db.owner] = CASE cancelled -> "cancelled"
                                      [] t.reply = "timeout" -> "interrupted_unknown" [] OTHER -> "failed"]
                   ELSE msgs
        /\ ev' = IF db.owner = EventOwner THEN [ev EXCEPT !.phase = "done"] ELSE ev
        /\ t' = [t EXCEPT !.phase = "none",
                 !.delivery = IF Fixed /\ cancelled THEN "cancelled" ELSE "unknown"]
        /\ mem' = IF scenario # "archival" THEN mem
                  ELSE IF Fixed /\ cancelled
                       THEN [mem EXCEPT !.cancelledRevs = @ \cup mem.sendingRevs, !.sendingRevs = {},
                                        !.preparedRevs = {}, !.targetMemRev = 0, !.promptMemRev = 0]
                       ELSE [mem EXCEPT !.unknownRevs = @ \cup mem.sendingRevs, !.sendingRevs = {},
                                        !.preparedRevs = {}, !.targetMemRev = 0, !.promptMemRev = 0]
  /\ held' = 0 /\ lease' = NullLease
  /\ UNCHANGED <<scenario,waitQ,req,receipt,disruption,amb,clk>>

\* This priority transition needs neither a hold nor an idle process. A
\* policy loss during compact leaves the watcher runnable against draining
\* or invalid. Crashes erase the process immediately, including in the
\* confirm/settle gap. The persisted watermark is untouched during recovery.
Lose(why) ==
  /\ scenario \notin {"lease","clock"} /\ disruption = "none" /\ db.status \in {"busy","ready"}
  /\ why # "storeFailed" \/ (p.state = "stopping" /\ p.procRetain /\ receipt # Stamp(p.lastOwnerGen,p.procGen))
  /\ why # "crash" \/ p.state # "none"
  /\ LET died == why \in {"restart","crash","storeFailed"}
         oldProof == ~Fixed /\ why = "crash" /\ t.phase = "confirmed"
         missing == why = "storeFailed" \/ (why = "crash" /\ ~db.storageConfirmed)
         survived == why = "crash" /\ db.status = "ready" /\ db.storageConfirmed
         reason == IF survived \/ oldProof THEN "ok" ELSE IF missing THEN "router_storage_unconfirmed" ELSE why
     IN /\ db' = [db EXCEPT !.status = IF oldProof THEN "busy" ELSE IF db.owner # 0 THEN "draining"
                            ELSE IF survived THEN "ready" ELSE "invalid",
                  !.reason = reason, !.cancelledNotice = survived /\ db.cancelledNotice,
                  !.storageConfirmed = survived \/ oldProof]
        /\ p' = [p EXCEPT !.state = CASE died \/ p.state = "none" -> "none"
                                [] p.state = "compacting" -> "compacting" [] OTHER -> "stopping",
                 !.timer = "off", !.procRetain = FALSE, !.cause = "loss",
                 !.exposedPrivacy = IF died THEN 0 ELSE @]
  /\ t' = IF db.owner = 0 \/ (~Fixed /\ why = "crash" /\ t.phase = "confirmed")
          THEN t ELSE [t EXCEPT !.phase = "recover"]
  /\ lease' = [lease EXCEPT !.leaseActive = FALSE]
  /\ disruption' = why
  /\ UNCHANGED <<scenario,msgs,waitQ,held,req,receipt,ev,amb,mem,clk>>

Recover ==
  /\ db.owner \in Ids /\ t.phase = "recover" /\ db.status = "draining" /\ ~InDrainSet
  /\ LET sent == t.delivery = "sending"
         outcome == CASE disruption = "restart" /\ ~sent -> "queued"
                      [] t.effect = "mutation" /\ disruption = "restart" -> "completed"
                      [] sent /\ disruption # "restart" -> "interrupted_unknown" [] OTHER -> "failed"
     IN /\ msgs' = [msgs EXCEPT ![db.owner] = outcome]
        /\ t' = [t EXCEPT !.phase = "none", !.delivery = IF sent THEN "unknown" ELSE "abandoned"]
        /\ mem' = IF scenario # "archival" THEN mem
                  ELSE [mem EXCEPT !.unknownRevs = IF sent THEN @ \cup mem.sendingRevs ELSE @,
                                   !.sendingRevs = {}, !.preparedRevs = {},
                                   !.targetMemRev = 0, !.promptMemRev = 0]
  /\ db' = [db EXCEPT !.status = "invalid", !.owner = 0]
  /\ amb' = [amb EXCEPT !.exposedInTurn = FALSE]
  /\ held' = 0 /\ lease' = NullLease
  /\ UNCHANGED <<scenario,p,waitQ,req,receipt,disruption,ev,clk>>

EventRecover ==
  /\ Fixed /\ db.owner = EventOwner
  /\ t.phase = "recover" /\ db.status = "draining" /\ ~InDrainSet
  /\ LET sent == t.delivery = "sending"
     IN /\ t' = [t EXCEPT !.phase = "none",
                          !.delivery = IF sent THEN "unknown" ELSE "abandoned"]
        /\ ev' = [ev EXCEPT !.phase = "done"]
        /\ mem' = IF scenario # "archival" THEN mem
                  ELSE [mem EXCEPT !.unknownRevs = IF sent THEN @ \cup mem.sendingRevs ELSE @,
                                   !.sendingRevs = {}, !.preparedRevs = {},
                                   !.targetMemRev = 0, !.promptMemRev = 0]
  /\ db' = [db EXCEPT !.status = "invalid", !.owner = 0]
  /\ amb' = [amb EXCEPT !.exposedInTurn = FALSE]
  /\ held' = 0 /\ lease' = NullLease
  /\ UNCHANGED <<scenario,p,msgs,waitQ,req,receipt,disruption,clk>>

\* Existing idle eviction is a direct stop. R2 routes high-token eviction
\* through the same guarded compact-and-retire path as high-token idle.
HighTokenEvict ==
  /\ Fixed /\ CanRetire /\ p.state = "idle" /\ Unreserved /\ db.owner = 0
  /\ p' = [p EXCEPT !.state = "compacting", !.cause = "evict", !.timer = "off"]
  /\ UNCHANGED <<scenario,db,t,msgs,waitQ,held,lease,req,receipt,disruption,ev,amb,mem,clk>>

Replies == IF Maintenance \/ db.owner # 2 THEN {"end_turn"}
           ELSE IF scenario = "archival" THEN {"end_turn","cancelled"}
           ELSE IF scenario \in {"lease","ambient"} THEN {"end_turn","cancelled","timeout"}
           ELSE {"end_turn","cancelled","timeout","failed"}
Service ==
  \/ \E i \in Ids : ReserveHold(i) \/ Prepare(i) \/ PolicyUnavailable(i) \/ BeginStateless(i)
  \/ EventPrepare \/ EventPolicyUnavailable \/ EventSend \/ EventSettle \/ EventRecover
  \/ FinishStateless("completed") \/ FinishStateless("failed")
  \/ RetrySetup \/ ResumeModelStillUnreported \/ ReseedUnconfirmed
  \/ AcquireHold \/ Activate \/ Send(FALSE) \/ (scenario = "cancel" /\ Send(TRUE))
  \/ WatchOrVerifyCompact \/ StoreComplete \/ PublishReceipt \/ FinishStop
  \/ Dispatch \/ HttpFinish
  \/ (\E result \in Replies : PromptReply(result))
  \/ EndDrain \/ DrainTimeout \/ Confirm \/ Settle \/ SettleUnsuccessful \/ Recover

Environment ==
  \/ RestoreUnstartedOnPurge \/ LoseResidentBeforeSetup \/ EventYieldRestore
  \/ \E i \in Ids : Arrive(i)
  \/ EventArrive
  \/ AmbientTopRadarExpose \/ AmbientTopRadarEvict \/ AmbientChatNonPrivacyRemove \/ AmbientCrossSourceRead \/ AmbientRevoke
  \/ MemoryWriteFactX \/ MemoryForgetFactX
  \/ ClockForgetA \/ ClockAsyncSweep \/ ClockAdmitWarm \/ ClockOrdinaryWrite \/ ClockForgetB
  \/ FireIdle \/ LowStop \/ Evict \/ BeginCompact \/ HighTokenEvict
  \/ SelfForget \/ ExternalForget
  \/ RequestCancel \/ ToolIssue \/ HttpAuth \/ Effect("mutation")
  \/ \E why \in {"privacy","policy","identity","crash","restart","storeFailed"} : Lose(why)
Quiescent ==
  /\ \A i \in Ids : msgs[i] \in Terminal \cup {"absent"}
  /\ p.state \notin {"compacting","stopping"}
  /\ UNCHANGED vars
Next == Service \/ Environment \/ Quiescent
\* With finitely many turns, one disruption and one HTTP request, Service
\* cannot cycle. WF excludes an executor/DB/registered HTTP completion
\* stuttering forever; it does not require a fault, new turn or tool issue.
Spec == Init /\ [][Next]_vars /\ WF_vars(Service)

TypeOK ==
  /\ scenario \in Scenarios
  /\ db \in [status: Binding, owner: Ids \cup {0, EventOwner}, scopeEpoch: 0..1, ownerGen: Gen, restoredFrom: Gen, storageConfirmed: BOOLEAN,
           projectionMemory: BOOLEAN, reason: Reasons, cancelledNotice: BOOLEAN, committedPrivacy: 0..1, watermark: 0..Last]
  /\ p \in [state: Process, procGen: Gen, lastOwnerGen: Gen, procRetain: BOOLEAN, timer: {"off","armed","fired"},
           cause: {"none","low","compact","compactCheck","evict","unsafe","loss"}, exposedPrivacy: 0..1]
  /\ t \in [delivery: Delivery, phase: {"none","statelessSetup","claimed","active","prompt","cancelling","drain","drained","confirmed","recover"},
           retry: 0..3, previousGen: Gen, path: {"new","hot","resume"}, targetPrivacy: 0..1, base: 0..Last, proof: BOOLEAN, effect: {Clean,"mutation","self","external","sandwich"},
           reply: {"none","end_turn","cancelled","failed","timeout"}, validResume: BOOLEAN]
  /\ msgs \in [Ids -> Terminal \cup {"absent","queued","owned"}]
  /\ waitQ \in {<<>>} \cup {<<i>> : i \in Ids} /\ held \in Ids \cup {0}
  /\ lease \in [leaseId: Gen, leaseActive: BOOLEAN, leaseDrained: BOOLEAN]
  /\ req \in [phase: {"none","wire","auth","executing","done"}, origin: Gen,
             bearer: Gen, arrival: Gen, admittedLease: Gen, tracked: BOOLEAN, executed: Gen]
  /\ receipt \in [ownerGen: Gen, procGen: Gen]
  /\ disruption \in {"none","purge","lostResident","crash","restart","privacy","policy","identity","storeFailed"}
  /\ ev \in [phase: {"idle","pending","prepared","sending","done"}, base: 0..Last,
             baseMemRev: 0..3, outputAccepted: BOOLEAN, settledStale: BOOLEAN]
  /\ amb \in [grantLive: BOOLEAN, inTopRadar: BOOLEAN, exposed: BOOLEAN, tracked: BOOLEAN, exposedInTurn: BOOLEAN, nonPrivacyRemoved: BOOLEAN]
  /\ mem \in [memRev: 1..3, committedMemRev: 0..3, factCreated: {0, 2}, factRetired: {0, 3},
              actualExposed: SUBSET (1..3), committedRevs: SUBSET (1..3), sendingRevs: SUBSET (1..3),
              cancelledRevs: SUBSET (1..3), unknownRevs: SUBSET (1..3), preparedRevs: SUBSET (1..3),
              targetMemRev: 0..3, promptMemRev: 0..3]
  /\ clk \in [memRev: 1..5, forgetPrivRev: 0..5, sweepPrivRev: 0..5, admittedPriv: 0..5,
              swept: BOOLEAN, wroteAfterSweep: BOOLEAN, factALive: BOOLEAN, factBLive: BOOLEAN,
              factBExposed: BOOLEAN, factBExposedRev: 0..5]

NoResumeInvalid ==
  /\ t.validResume
  /\ p.state = "running" => (db.scopeEpoch = Epoch /\ db.reason = "ok" /\ disruption # "policy")
  /\ db.storageConfirmed => receipt = Stamp(ReceiptGen,p.procGen)
  /\ (db.status = "ready" /\ p.state = "none") =>
       (db.storageConfirmed \/ (disruption = "purge" /\ t.delivery = "abandoned" /\ db.restoredFrom # 0))
NoSpuriousDiscard ==
  /\ ~(p.state = "none" /\ p.cause \in {"compactCheck","compact","low","evict"}
    /\ db.reason = "ok" /\ ~p.procRetain)
  /\ (t.delivery = "cancelled" /\ t.path # "new" /\ t.effect = Clean
       /\ t.targetPrivacy <= db.committedPrivacy /\ ~amb.exposedInTurn /\ db.reason = "ok")
     => (db.status = "ready" /\ db.cancelledNotice)
LeaseScoped ==
  /\ req.executed # 0 => (req.executed = req.admittedLease /\ req.executed = req.arrival)
  /\ req.phase = "executing" => (req.executed = lease.leaseId /\ ~lease.leaseDrained)
  /\ InDrainSet /\ req.admittedLease # 0 => ~lease.leaseDrained
NoCompactWhileHeld ==
  /\ held # 0 => p.state # "compacting"
  /\ waitQ # <<>> => (held = 0 /\ p.timer = "off")
SingleOwner ==
  /\ {i \in Ids : msgs[i] = "owned"} = (IF db.owner \in Ids THEN {db.owner} ELSE {})
  /\ (db.owner = EventOwner) = (ev.phase \in {"prepared","sending"})
  /\ db.owner = EventOwner => (waitQ = <<>> /\ held = 0)
  /\ (db.owner # 0) = (db.status \in {"busy","draining"})
  /\ lease.leaseId # 0 => (lease.leaseId = db.ownerGen /\ db.owner # 0)
  /\ p.state = "running" => p.lastOwnerGen = db.ownerGen
  /\ lease.leaseActive => (p.state = "running" /\ db.status = "busy")
  /\ held # 0 /\ db.owner # 0 => held = db.owner
NoPrivacyLeakAfterCancel ==
  /\ db.cancelledNotice => p.exposedPrivacy <= db.committedPrivacy
  /\ (t.delivery = "cancelled" /\
        (t.targetPrivacy > db.committedPrivacy \/ amb.exposedInTurn \/ t.path = "new" \/ t.effect # Clean))
     => (db.status = "invalid" /\ p.state \in {"stopping","none"} /\ ~p.procRetain)
NoStaleAmbientExposure ==
  /\ (amb.exposed /\ ~amb.grantLive) => (db.status \in {"invalid","draining"} /\ p.state \notin {"idle","running"} /\ (p.state # "none" => ~p.procRetain))
  /\ (amb.exposed /\ db.status = "ready") => (amb.grantLive /\ (amb.inTopRadar \/ amb.tracked))
  /\ (amb.exposed /\ t.phase = "confirmed") => (amb.grantLive /\ (amb.inTopRadar \/ amb.tracked))
NoSpuriousChatRadarDiscard ==
  (scenario = "ambient" /\ amb.grantLive /\ amb.nonPrivacyRemoved /\ disruption = "none")
    => db.reason # "privacy"
NoStaleArchivalExposure ==
  ExposedForgottenFact =>
    /\ db.status # "ready"
    /\ p.state # "running"
    /\ (t.phase # "confirmed") =>
         (db.status \in {"invalid","draining"} /\ p.state # "idle" /\ (p.state # "none" => ~p.procRetain))
NoClockCollisionLeak ==
  (scenario = "clock" /\ clk.factBExposed /\ ~clk.factBLive) =>
    (db.status \in {"invalid","draining"} /\ p.state \notin {"idle","running"} /\ (p.state # "none" => ~p.procRetain))
NoStaleEventSettlement ==
  /\ ~ev.settledStale
  /\ (scenario = "archival" /\ db.owner = EventOwner) => mem.committedMemRev = ev.baseMemRev
  /\ (scenario = "archival" /\ ev.phase = "done" /\ ev.outputAccepted /\ ExposedForgottenFact /\ t.phase # "confirmed") =>
       (db.status \in {"invalid","draining"} /\ p.state \notin {"idle","running"} /\ (p.state # "none" => ~p.procRetain))
SelfForgetRetires == (t.effect = "self" /\ t.delivery = "committed") => db.status # "ready"
NoStatelessForgottenReply == (t.phase = "none" /\ t.effect = "external") => t.reply # "end_turn"
NoOutputAfterExternalForget == (t.effect \in {"external","sandwich"} /\ t.phase # "none") => t.reply # "end_turn"
CompactedProjectionCleared == (p.state = "stopping" /\ p.cause = "compact" /\ p.procRetain) => ~db.projectionMemory
NoWatermarkAdvanceOnCancel ==
  /\ t.delivery = "cancelled" => db.watermark = t.base
  /\ db.watermark \in 0..Last
  /\ \A i \in Ids : db.watermark = i => msgs[i] = "completed"
EventNeverAdvancesWatermark ==
  /\ db.owner = EventOwner => db.watermark = t.base
  /\ db.watermark # EventOwner
  /\ (ev.phase \in {"prepared","sending","done"} /\ ~(\E i \in Ids : msgs[i] = "completed" /\ db.watermark >= i))
     => db.watermark = ev.base
  /\ \A i \in Ids : db.watermark = i => msgs[i] = "completed"
EventSeedBelowQueued ==
  /\ (db.owner = EventOwner /\ t.path = "new") =>
       \A i \in Ids : (msgs[i] \in {"queued","owned"} \/ waitQ = <<i>> \/ held = i) => t.base < i
  /\ \A i \in Ids : (msgs[i] \in {"queued","owned"} \/ waitQ = <<i>> \/ held = i) => ev.base < i

AllArrivedMessagesTerminate == \A i \in Ids : (msgs[i] # "absent") ~> (msgs[i] \in Terminal)
NoCompactionDeadlock ==
  /\ (p.state \in {"compacting","stopping"}) ~> (p.state \notin {"compacting","stopping"})
  /\ \A i \in Ids : (waitQ = <<i>>) ~> (held = i \/ msgs[i] \in Terminal)
=============================================================================
