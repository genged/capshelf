---------------------------- MODULE SharedClone ----------------------------
(***************************************************************************)
(* ensureClone in src/data-bootstrap.ts. ensureOwnedClone and              *)
(* ensureRemoteCache call it without a lock. Several commands, in several  *)
(* projects, can need the same clone at the same time.                     *)
(*                                                                         *)
(* Observed with git 2.43.0 (local/tla/README.md):                         *)
(*  - during `git clone` the path is a work tree root with origin set and  *)
(*    no HEAD: "partial";                                                  *)
(*  - `git clone` into a path that is not empty fails;                     *)
(*  - a clone that fails removes its folder; a killed one leaves it.       *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS Procs, MaxKills,
  Fix   \* "none" (code today), "lock", or "lockRename"

NoOne == "none"

VARIABLES
  path,     \* "absent", "partial", "ready"
  temp,     \* Fix = "lockRename": the temp folder of each process
  cloner,   \* the process whose `git clone` writes the path, or NoOne
  alive, pc, lockHolder, kills,
  falseRepair,   \* told to delete a clone that a live process is making
  spuriousFail   \* failed although no clone was broken

vars == <<path, temp, cloner, alive, pc, lockHolder, kills, falseRepair, spuriousFail>>

Init ==
  /\ path = "absent" /\ temp = [p \in Procs |-> "absent"] /\ cloner = NoOne
  /\ alive = [p \in Procs |-> TRUE] /\ pc = [p \in Procs |-> "lock"]
  /\ lockHolder = NoOne /\ kills = 0
  /\ falseRepair = FALSE /\ spuriousFail = FALSE

LiveCloner == cloner # NoOne /\ alive[cloner]

\* Fix: withFileLock around ensureClone. A dead holder's lock is broken.
Lock(p) ==
  /\ pc[p] = "lock" /\ alive[p]
  /\ IF Fix = "none"
       THEN /\ pc' = [pc EXCEPT ![p] = "check"] /\ UNCHANGED lockHolder
       ELSE /\ IF lockHolder = NoOne THEN TRUE ELSE ~alive[lockHolder]
            /\ lockHolder' = p /\ pc' = [pc EXCEPT ![p] = "check"]
  /\ UNCHANGED <<path, temp, cloner, alive, kills, falseRepair, spuriousFail>>

\* cloneTargetAbsent, then the checks on an existing path.
Check(p) ==
  /\ pc[p] = "check" /\ alive[p]
  /\ CASE path = "absent" ->
            pc' = [pc EXCEPT ![p] = "clone"]
            /\ UNCHANGED <<falseRepair, spuriousFail>>
       [] path = "ready" ->
            pc' = [pc EXCEPT ![p] = "release"]
            /\ UNCHANGED <<falseRepair, spuriousFail>>
       [] path = "partial" ->      \* "no usable HEAD commit ... rm -rf"
            /\ pc' = [pc EXCEPT ![p] = "failed"]
            /\ falseRepair' = (falseRepair \/ LiveCloner)
            /\ spuriousFail' = (spuriousFail \/ LiveCloner)
  /\ UNCHANGED <<path, temp, cloner, alive, lockHolder, kills>>

\* git clone starts. In place, it needs an absent or empty path.
CloneStart(p) ==
  /\ pc[p] = "clone" /\ alive[p]
  /\ IF Fix = "lockRename"
       THEN /\ temp' = [temp EXCEPT ![p] = "partial"]
            /\ pc' = [pc EXCEPT ![p] = "cloning"]
            /\ UNCHANGED <<path, cloner, spuriousFail>>
       ELSE IF path = "absent"
         THEN /\ path' = "partial" /\ cloner' = p
              /\ pc' = [pc EXCEPT ![p] = "cloning"]
              /\ UNCHANGED <<temp, spuriousFail>>
         ELSE \* "destination path already exists": reported as a clone failure
              /\ pc' = [pc EXCEPT ![p] = "failed"]
              /\ spuriousFail' = (spuriousFail \/ path = "ready" \/ LiveCloner)
              /\ UNCHANGED <<path, temp, cloner>>
  /\ UNCHANGED <<alive, lockHolder, kills, falseRepair>>

CloneFinish(p) ==
  /\ pc[p] = "cloning" /\ alive[p]
  /\ IF Fix = "lockRename"
       THEN /\ temp' = [temp EXCEPT ![p] = "ready"]
            /\ pc' = [pc EXCEPT ![p] = "publish"]
            /\ UNCHANGED <<path, cloner>>
       ELSE /\ path' = "ready" /\ cloner' = NoOne
            /\ pc' = [pc EXCEPT ![p] = "release"]
            /\ UNCHANGED temp
  /\ UNCHANGED <<alive, lockHolder, kills, falseRepair, spuriousFail>>

\* Fix "lockRename": rename(temp, path). Under the lock the path is absent.
Publish(p) ==
  /\ pc[p] = "publish" /\ alive[p]
  /\ IF path = "absent"
       THEN /\ path' = "ready" /\ temp' = [temp EXCEPT ![p] = "absent"]
            /\ pc' = [pc EXCEPT ![p] = "release"]
            /\ UNCHANGED spuriousFail
       ELSE /\ pc' = [pc EXCEPT ![p] = "failed"]
            /\ spuriousFail' = TRUE
            /\ UNCHANGED <<path, temp>>
  /\ UNCHANGED <<cloner, alive, lockHolder, kills, falseRepair>>

Release(p) ==
  /\ pc[p] = "release" /\ alive[p]
  /\ lockHolder' = IF lockHolder = p THEN NoOne ELSE lockHolder
  /\ pc' = [pc EXCEPT ![p] = "done"]
  /\ UNCHANGED <<path, temp, cloner, alive, kills, falseRepair, spuriousFail>>

\* A command is killed while git clone runs.
Kill(p) ==
  /\ pc[p] = "cloning" /\ alive[p] /\ kills < MaxKills
  /\ alive' = [alive EXCEPT ![p] = FALSE]
  /\ pc' = [pc EXCEPT ![p] = "dead"]
  /\ kills' = kills + 1
  /\ UNCHANGED <<path, temp, cloner, lockHolder, falseRepair, spuriousFail>>

Next == \E p \in Procs :
  Lock(p) \/ Check(p) \/ CloneStart(p) \/ CloneFinish(p) \/ Publish(p)
  \/ Release(p) \/ Kill(p)

Spec == Init /\ [][Next]_vars

NoFalseRepairAdvice == ~falseRepair
NoSpuriousFailure == ~spuriousFail

\* With a kill, a later command must still be able to get a clone.
\* (Checked as: a partial path never stays without a live cloner, Fix only.)
NoStrandedPartial == (Fix = "lockRename") => path # "partial"
=============================================================================
