----------------------------- MODULE MergedSave -----------------------------
(***************************************************************************)
(* src/merged-save.ts: saves of the project metadata files.                *)
(*                                                                         *)
(* A file is a map Keys -> Values \cup {Absent}. A list such as            *)
(* `skills` in the manifest merges as a set, which is the same as one key  *)
(* per element, so keys cover lists too.                                   *)
(*                                                                         *)
(* Each command is one process with its own copy `mine` and baseline       *)
(* `seen` (lastSeen in the code). A save holds the project lock, so the    *)
(* read, merge, and write are one step here. CloneLock.tla checks the lock.*)
(*                                                                         *)
(* `intent` is what the command really changed. The code cannot see it;    *)
(* it guesses it as `mine # seen`. The invariant checks the guess.         *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS Procs, Keys, Absent, MaxEdits, MaxSaves,
  AllowDoubleRead,  \* a command reads the file again, saves the first copy
  BaselineAfterSave, \* "ours": the code now. "merged": the first version.
  FirstLoadWins      \* TRUE: a load moves the baseline only if the process
                     \* has none since its last save. Tested and rejected.

Values == Procs \cup {"v0", Absent}  \* a process writes its own name

VARIABLES file, mine, seen, intent, pc, edits, saves,
          expected,      \* the value each key must have: the last intent
          falseConflict  \* a refusal on a key that this command never changed

vars == <<file, mine, seen, intent, pc, edits, saves, expected, falseConflict>>

NoIntent == [k \in Keys |-> Absent]   \* with `has` below
VARIABLE has  \* has[p] = keys in intent[p] (unused for the check)
VARIABLE orig \* orig[p]: mine at the load or the last save
VARIABLE fresh \* fresh[p]: no load since the last save
allVars == <<vars, has, orig, fresh>>

\* What the command really changed since its load or its last save.
Net(p) == {k \in Keys : mine[p][k] # orig[p][k]}

Init ==
  /\ file = [k \in Keys |-> "v0"]
  /\ mine = [p \in Procs |-> [k \in Keys |-> "v0"]]
  /\ seen = [p \in Procs |-> [k \in Keys |-> "v0"]]
  /\ intent = [p \in Procs |-> NoIntent]
  /\ has = [p \in Procs |-> {}]
  /\ pc = [p \in Procs |-> "idle"]
  /\ edits = [p \in Procs |-> 0]
  /\ saves = [p \in Procs |-> 0]
  /\ expected = [k \in Keys |-> "v0"]
  /\ falseConflict = FALSE
  /\ orig = [p \in Procs |-> [k \in Keys |-> "v0"]]
  /\ fresh = [p \in Procs |-> TRUE]

\* loadLock and the others: the copy and rememberDocument.
Load(p) ==
  /\ pc[p] = "idle"
  /\ mine' = [mine EXCEPT ![p] = file]
  /\ seen' = [seen EXCEPT ![p] = IF FirstLoadWins /\ ~fresh[p] THEN @ ELSE file]
  /\ fresh' = [fresh EXCEPT ![p] = FALSE]
  /\ orig' = [orig EXCEPT ![p] = file]
  /\ pc' = [pc EXCEPT ![p] = "loaded"]
  /\ UNCHANGED <<file, intent, has, edits, saves, expected, falseConflict>>

\* A second load whose result the command does not save. rememberDocument
\* still moves the baseline.
Reload(p) ==
  /\ AllowDoubleRead /\ pc[p] = "loaded"
  /\ seen' = [seen EXCEPT ![p] = IF FirstLoadWins /\ ~fresh[p] THEN @ ELSE file]
  /\ fresh' = [fresh EXCEPT ![p] = FALSE]
  /\ UNCHANGED <<file, mine, intent, has, pc, edits, saves, expected, falseConflict, orig>>

\* A second load whose result the command does save. Edits not yet saved are
\* dropped, as a command that rebuilds its object from a fresh read does.
ReloadFresh(p) ==
  /\ AllowDoubleRead /\ pc[p] = "loaded"
  /\ mine' = [mine EXCEPT ![p] = file]
  /\ orig' = [orig EXCEPT ![p] = file]
  /\ seen' = [seen EXCEPT ![p] = IF FirstLoadWins /\ ~fresh[p] THEN @ ELSE file]
  /\ fresh' = [fresh EXCEPT ![p] = FALSE]
  /\ UNCHANGED <<file, intent, has, pc, edits, saves, expected, falseConflict>>

\* The command sets one key to its own value, or removes it.
Modify(p) ==
  /\ pc[p] = "loaded" /\ edits[p] < MaxEdits
  /\ \E k \in Keys, v \in {p, Absent} :
       /\ v # mine[p][k]
       /\ mine' = [mine EXCEPT ![p][k] = v]
       /\ intent' = [intent EXCEPT ![p][k] = v]
       /\ has' = [has EXCEPT ![p] = @ \cup {k}]
  /\ edits' = [edits EXCEPT ![p] = @ + 1]
  /\ UNCHANGED <<file, seen, pc, saves, expected, falseConflict, orig, fresh>>

Merge1(b, o, t) ==
  IF o = b THEN t ELSE IF t = b \/ o = t THEN o ELSE "CONFLICT"

Save(p) ==
  /\ pc[p] = "loaded" /\ saves[p] < MaxSaves
  /\ LET merged == [k \in Keys |-> Merge1(seen[p][k], mine[p][k], file[k])]
         bad == {k \in Keys : merged[k] = "CONFLICT"}
     IN IF bad # {}
          THEN \* PreconditionError: nothing written, the command stops.
               /\ pc' = [pc EXCEPT ![p] = "done"]
               /\ falseConflict' = (falseConflict \/ ~(bad \subseteq Net(p)))
               /\ UNCHANGED <<file, seen, expected, orig, fresh>>
          ELSE /\ file' = merged
               /\ expected' = [k \in Keys |->
                                 IF k \in Net(p) THEN mine[p][k] ELSE expected[k]]
               /\ seen' = [seen EXCEPT ![p] =
                             IF BaselineAfterSave = "merged" THEN merged ELSE mine[p]]
               /\ orig' = [orig EXCEPT ![p] = mine[p]]
               /\ fresh' = [fresh EXCEPT ![p] = TRUE]
               /\ UNCHANGED <<pc, falseConflict>>
  /\ saves' = [saves EXCEPT ![p] = @ + 1]
  /\ has' = [has EXCEPT ![p] = {}]
  /\ UNCHANGED <<mine, intent, edits>>

Finish(p) ==
  /\ pc[p] = "loaded"
  /\ pc' = [pc EXCEPT ![p] = "done"]
  /\ UNCHANGED <<file, mine, seen, intent, has, edits, saves, expected, falseConflict, orig, fresh>>

Next == \E p \in Procs :
  Load(p) \/ Reload(p) \/ ReloadFresh(p) \/ Modify(p) \/ Save(p) \/ Finish(p)

Spec == Init /\ [][Next]_allVars

\* Every key holds the value of the last save that meant to change it.
NoLostUpdate == \A k \in Keys : file[k] = expected[k]

\* A refusal names a key that this command changed.
NoFalseConflict == ~falseConflict
=============================================================================
