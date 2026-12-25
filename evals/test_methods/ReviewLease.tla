---------------------------- MODULE ReviewLease ----------------------------
(* One change-requested review, several hosts, claim comments as leases.    *)
(* One tick is 5 minutes. Server time is `now`; a host reads now + Skew[h]. *)
EXTENDS Integers, FiniteSets
CONSTANTS Hosts, MaxTime, MaxCrashes,
          Lease,        \* ticks a silent claim stays live   (code: 15 min = 3)
          Renew,        \* ticks between renewals            (code:  5 min = 1)
          MaySuspend,   \* a running host may miss its renewals and then resume
          MayMiss,      \* the check after the pause may miss another's new claim
          MaySweepFail, \* deleting a lapsed claim may fail
          Skew          \* host -> clock error in ticks
VARIABLES now, claims, nextId, pc, mine, beat, crashes, done
vars == <<now, claims, nextId, pc, mine, beat, crashes, done>>

Live(c, ref) == ref - c.updated < Lease
Clock(h)     == now + Skew[h]

Init == /\ now = 0 /\ claims = {} /\ nextId = 1 /\ crashes = 0 /\ done = FALSE
        /\ pc = [h \in Hosts |-> "idle"]
        /\ mine = [h \in Hosts |-> 0]
        /\ beat = [h \in Hosts |-> 0]

\* The scan offers the review only when no claim on it is live.
Scan(h) == /\ pc[h] = "idle" /\ ~done
           /\ \A c \in claims : ~Live(c, Clock(h))
           /\ pc' = [pc EXCEPT ![h] = "sweep"]
           /\ UNCHANGED <<now, claims, nextId, mine, beat, crashes, done>>

\* Step 1: delete lapsed claims, judged by this host's own clock.
Sweep(h) == /\ pc[h] = "sweep"
            /\ \/ claims' = {c \in claims : Live(c, Clock(h))}
               \/ MaySweepFail /\ claims' = claims
            /\ pc' = [pc EXCEPT ![h] = "post"]
            /\ UNCHANGED <<now, nextId, mine, beat, crashes, done>>

\* Step 2: post the claim. GitHub assigns the id and the time.
Post(h) == /\ pc[h] = "post"
           /\ claims' = claims \cup {[id |-> nextId, created |-> now, updated |-> now]}
           /\ mine' = [mine EXCEPT ![h] = nextId]
           /\ beat' = [beat EXCEPT ![h] = now]
           /\ nextId' = nextId + 1
           /\ pc' = [pc EXCEPT ![h] = "verify"]
           /\ UNCHANGED <<now, crashes, done>>

Earliest(S) == CHOOSE c \in S : \A d \in S :
                 c.created < d.created \/ (c.created = d.created /\ c.id <= d.id)

\* Steps 5 to 7: read the claims again; the earliest live one wins.
Verify(h) ==
  /\ pc[h] = "verify"
  /\ \E seen \in {claims} \cup (IF MayMiss
          THEN {{c \in claims : c.id = mine[h] \/ c.created < now}} ELSE {}) :
       LET own  == {c \in seen : c.id = mine[h]}
           ref  == IF own = {} THEN Clock(h) ELSE (CHOOSE c \in own : TRUE).created
           rivals == {c \in seen \ own : Live(c, ref)}
           all  == own \cup rivals
           won  == own # {} /\ Earliest(all).id = mine[h]
       IN /\ pc' = [pc EXCEPT ![h] = IF won THEN "work" ELSE "idle"]
          /\ claims' = IF won THEN claims ELSE {c \in claims : c.id # mine[h]}
  /\ UNCHANGED <<now, nextId, mine, beat, crashes, done>>

\* Editing a claim that was deleted changes nothing; the host only logs it.
Beat(h) == /\ pc[h] = "work" /\ now - beat[h] >= Renew
           /\ claims' = {IF c.id = mine[h] THEN [c EXCEPT !.updated = now] ELSE c
                           : c \in claims}
           /\ beat' = [beat EXCEPT ![h] = now]
           /\ UNCHANGED <<now, nextId, pc, mine, crashes, done>>

Finish(h) == /\ pc[h] = "work" /\ done' = TRUE
             /\ pc' = [pc EXCEPT ![h] = "idle"]
             /\ UNCHANGED <<now, claims, nextId, mine, beat, crashes>>

Crash(h) == /\ pc[h] \in {"sweep", "post", "verify", "work"} /\ crashes < MaxCrashes /\ now <= MaxTime - Lease - 1
            /\ crashes' = crashes + 1
            /\ pc' = [pc EXCEPT ![h] = "idle"]
            /\ UNCHANGED <<now, claims, nextId, mine, beat, done>>

\* Unless hosts may be suspended, time does not pass over a due renewal or
\* over a claim half made (the code's pause there is 3 seconds).
Tick == /\ now < MaxTime
        /\ MaySuspend \/ \A h \in Hosts :
             /\ pc[h] = "work" => now - beat[h] < Renew
             /\ pc[h] \notin {"sweep", "post", "verify"}
        /\ now' = now + 1
        /\ UNCHANGED <<claims, nextId, pc, mine, beat, crashes, done>>

Step(h) == Scan(h) \/ Sweep(h) \/ Post(h) \/ Verify(h) \/ Beat(h) \/ Finish(h)
Next == Tick \/ \E h \in Hosts : Step(h) \/ Crash(h)
Spec == Init /\ [][Next]_vars /\ WF_vars(Tick)
             /\ \A h \in Hosts : WF_vars(Step(h)) /\ SF_vars(Finish(h))

\* Two hosts never work on the same review at once.
OneWorker == Cardinality({h \in Hosts : pc[h] = "work"}) <= 1
\* A crash is allowed only while there is time left for its claim to lapse.
AnsweredInTime == <>done
=============================================================================
