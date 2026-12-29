----------------------------- MODULE DirReplace -----------------------------
(***************************************************************************)
(* beginDirectoryReplacement in src/promote-transaction.ts, and the caller *)
(* in src/materialize.ts that commits or rolls back.                       *)
(*                                                                         *)
(* Entries: "O" an old managed file, "U" a user file that the new tree     *)
(* carries (a unit), "N" a new managed file. loc[e] is the folder that     *)
(* holds e: "target", "backup", "repl" (the replacement), or "gone".       *)
(*                                                                         *)
(* Pinned = TRUE: the target holds a mount point, so detachTree and        *)
(* attachTree move entries one at a time (moveChildren) and can stop part  *)
(* way. Pinned = FALSE: each is one rename, all or nothing.                *)
(* Any move or delete can fail, up to MaxFail times.                       *)
(***************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS Pinned, MaxFail,
  FixKeep   \* TRUE: the code now. A failed undo keeps the scratch folder
            \* (DetachUndoError). FALSE: the code before.

Entries == {"O", "U", "N"}
Old == {"O", "U"}

VARIABLES loc, pc, detached, attachStarted, moved, fails, outcome

vars == <<loc, pc, detached, attachStarted, moved, fails, outcome>>

Init ==
  /\ loc = [e \in Entries |-> IF e = "N" THEN "repl" ELSE "target"]  \* after prepare
  /\ pc = "detach"
  /\ detached = FALSE /\ attachStarted = FALSE
  /\ moved = {}           \* entries that detachOrUndo moved, for its undo
  /\ fails = 0
  /\ outcome = "running"

CanFail == fails < MaxFail
Fail(next) == /\ CanFail /\ fails' = fails + 1 /\ pc' = next

\* Move one entry, or fail before it moves.
Step(e, from, to, next, onFail) ==
  /\ loc[e] = from
  /\ \/ /\ loc' = [loc EXCEPT ![e] = to] /\ pc' = next /\ UNCHANGED fails
     \/ /\ Fail(onFail) /\ UNCHANGED loc

\* Move every entry in `from` at once, or fail with nothing moved.
Rename(from, to, next, onFail) ==
  \/ /\ loc' = [e \in Entries |-> IF loc[e] = from THEN to ELSE loc[e]]
     /\ pc' = next /\ UNCHANGED fails
  \/ /\ Fail(onFail) /\ UNCHANGED loc

\* ---- detachOrUndo(target, backup) ----
Detach ==
  /\ pc = "detach"
  /\ IF ~Pinned
       THEN /\ Rename("target", "backup", "moveUnits", "catch")
            /\ detached' = (pc' = "moveUnits")
            /\ UNCHANGED moved
       ELSE \E e \in Old \ moved :      \* moveChildren: one entry
              /\ Step(e, "target", "backup",
                      IF Old \ (moved \cup {e}) = {} THEN "moveUnits" ELSE "detach",
                      "undo")
              /\ moved' = IF loc'[e] = "backup" THEN moved \cup {e} ELSE moved
              /\ detached' = (pc' = "moveUnits")
  /\ UNCHANGED <<attachStarted, outcome>>

\* The catch in detachOrUndo: attachTree(backup, target) for what moved.
Undo ==
  /\ pc = "undo"
  /\ IF moved = {}
       THEN /\ pc' = "catch" /\ UNCHANGED <<loc, fails, moved>>
       ELSE \E e \in moved :
              /\ Step(e, "backup", "target", "undo",
                      IF FixKeep THEN "keep" ELSE "catch")
              /\ moved' = IF loc'[e] = "target" THEN moved \ {e} ELSE moved
  /\ UNCHANGED <<detached, attachStarted, outcome>>

\* ---- moveUnits(units, backup, replacement) ----
MoveUnits ==
  /\ pc = "moveUnits"
  /\ Step("U", "backup", "repl", "attach", "catch")
  /\ attachStarted' = Pinned     \* set before attachTree
  /\ UNCHANGED <<detached, moved, outcome>>

\* ---- attachTree(replacement, target) ----
Attach ==
  /\ pc = "attach"
  /\ IF ~Pinned
       THEN Rename("repl", "target", "verify", "catch")
       ELSE \E e \in {x \in Entries : loc[x] = "repl"} :
              Step(e, "repl", "target",
                   IF {x \in Entries : loc[x] = "repl"} = {e} THEN "verify" ELSE "attach",
                   "catch")
  /\ attachStarted' = IF pc' = "verify" THEN TRUE ELSE attachStarted
  /\ UNCHANGED <<detached, moved, outcome>>

\* ---- the caller: installedFilesMatch, ensureInstallAliases ----
Verify ==
  /\ pc = "verify"
  /\ \/ pc' = "commit"
     \/ pc' = "restore1"     \* transaction.rollback()
  /\ UNCHANGED <<loc, detached, attachStarted, moved, fails, outcome>>

Commit ==   \* removeCommittedScratch: the backup and the replacement go
  /\ pc = "commit"
  /\ loc' = [e \in Entries |-> IF loc[e] \in {"backup", "repl"} THEN "gone" ELSE loc[e]]
  /\ pc' = "done" /\ outcome' = "committed"
  /\ UNCHANGED <<detached, attachStarted, moved, fails>>

\* ---- catch: restoreOrKeep(restore), then removeScratchTree ----
Catch ==
  /\ pc = "catch"
  /\ pc' = "restore1"
  /\ UNCHANGED <<loc, detached, attachStarted, moved, fails, outcome>>

\* returnUnits(units, [target, replacement], backup), only when detached.
Restore1 ==
  /\ pc = "restore1"
  /\ IF detached /\ loc["U"] \in {"target", "repl"}
       THEN Step("U", loc["U"], "backup", "restore2", "keep")
       ELSE /\ pc' = "restore2" /\ UNCHANGED <<loc, fails>>
  /\ UNCHANGED <<detached, attachStarted, moved, outcome>>

\* if (attachStarted) clearTree(target): delete what is there.
Restore2 ==
  /\ pc = "restore2"
  /\ LET there == {e \in Entries : loc[e] = "target"}
     IN IF attachStarted /\ there # {}
          THEN \E e \in there :
                 \/ /\ loc' = [loc EXCEPT ![e] = "gone"] /\ UNCHANGED fails
                    /\ pc' = "restore2"
                 \/ /\ Fail("keep") /\ UNCHANGED loc
          ELSE /\ pc' = "restore3" /\ UNCHANGED <<loc, fails>>
  /\ UNCHANGED <<detached, attachStarted, moved, outcome>>

\* if (detached) attachTree(backup, target).
Restore3 ==
  /\ pc = "restore3"
  /\ IF ~detached
       THEN /\ pc' = "scratch" /\ UNCHANGED <<loc, fails>>
       ELSE IF ~Pinned
         THEN Rename("backup", "target", "scratch", "keep")
         ELSE LET left == {e \in Entries : loc[e] = "backup"}
              IN IF left = {}
                   THEN /\ pc' = "scratch" /\ UNCHANGED <<loc, fails>>
                   ELSE \E e \in left : Step(e, "backup", "target", "restore3", "keep")
  /\ UNCHANGED <<detached, attachStarted, moved, outcome>>

\* The restore worked: removeScratchTree(transactionDir).
Scratch ==
  /\ pc = "scratch"
  /\ loc' = [e \in Entries |-> IF loc[e] \in {"backup", "repl"} THEN "gone" ELSE loc[e]]
  /\ pc' = "done" /\ outcome' = "restored"
  /\ UNCHANGED <<detached, attachStarted, moved, fails>>

\* The restore failed: the error names the backup, which stays.
Keep ==
  /\ pc = "keep"
  /\ pc' = "done" /\ outcome' = "kept"
  /\ UNCHANGED <<loc, detached, attachStarted, moved, fails>>

Next ==
  Detach \/ Undo \/ MoveUnits \/ Attach \/ Verify \/ Commit \/ Catch
  \/ Restore1 \/ Restore2 \/ Restore3 \/ Scratch \/ Keep

Spec == Init /\ [][Next]_vars

\* The user's own file is never deleted.
UserFileKept == loc["U"] # "gone"

\* The old managed file goes only with a commit.
OldGoneOnlyOnCommit == loc["O"] = "gone" => outcome = "committed"

\* After a restore that reports success, the target is as it was.
RestoredIsOriginal ==
  outcome = "restored" =>
    /\ \A e \in Old : loc[e] = "target"
    /\ loc["N"] = "gone"

\* After a commit, the target holds the new tree and the carried file.
CommittedIsNew ==
  outcome = "committed" => loc["N"] = "target" /\ loc["U"] = "target"
=============================================================================
