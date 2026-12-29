---------------------------- MODULE ProposedEdit ----------------------------
(***************************************************************************)
(* The life of one local edit of one copy-directory item in pr mode.       *)
(* The model tracks content, not commits.                                  *)
(*                                                                         *)
(* Source:                                                                 *)
(*   src/commands/promote-owned.ts  pr mode: push to the branch; the lock  *)
(*                                  and the project files do not move      *)
(*   src/commands/update.ts, the `proposed` test in the plan: the edit     *)
(*        equals the local branch tip and the pin digest moved, so the new *)
(*        version replaces the edit without a question; otherwise the item *)
(*        holds                                                            *)
(*   src/commands/update.ts, removeFinishedProposals after the writes,    *)
(*        for every row that is not held or an error                      *)
(*   src/proposal-state.ts, proposalFinished                               *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS Edits, Teams, Null, SafeRetire, SafeReplace
  \* SafeRetire = TRUE: candidate fix. Retire only when main holds the edit.
  \* SafeReplace = TRUE: candidate fix. Replace a proposed edit without a
  \* question only when main holds it (the branch tip is merged).

Contents == {"c0"} \cup Edits \cup Teams

VARIABLES
  local,       \* the item's files in the project
  pin,         \* content the lock pins (always content that main had)
  mainC,       \* item content on the remote default branch
  mainHist,    \* every content main ever had
  head,        \* item content on main as the owned clone last fetched it
  remoteB,     \* content on the remote proposal branch, or Null
  track,       \* the tracking ref exists in the clone
  localB,      \* content on refs/heads/propose/..., or Null
  remoteH,     \* contents in the history of the remote branch
  localH,      \* contents in the history of the local branch
  usedE, usedT,
  everEdit     \* edits the user made and did not overwrite

vars == <<local, pin, mainC, mainHist, head, remoteB, track, localB, remoteH, localH,
          usedE, usedT, everEdit>>

Init ==
  /\ local = "c0" /\ pin = "c0" /\ mainC = "c0" /\ mainHist = {"c0"}
  /\ head = "c0" /\ remoteB = Null /\ track = FALSE /\ localB = Null
  /\ remoteH = {} /\ localH = {}
  /\ usedE = {} /\ usedT = {} /\ everEdit = {}

\* The user edits the item in the project.
Edit ==
  \E e \in Edits \ usedE :
    /\ local' = e /\ usedE' = usedE \cup {e}
    \* The user's own overwrite drops the previous edit by choice.
    /\ everEdit' = (everEdit \ {local}) \cup {e}
    /\ UNCHANGED <<pin, mainC, mainHist, head, remoteB, track, localB, remoteH, localH, usedT>>

\* promote in pr mode. Refusals are in ProposalBranch.tla; here the push works.
Promote ==
  /\ local # pin
  /\ remoteB' = local /\ localB' = local /\ track' = TRUE
  \* commitForBranch: on top of the remote tip when this machine pushed it
  \* last, otherwise a fresh start (no branch, or a retired one).
  /\ remoteH' = IF remoteB # Null /\ localB = remoteB
                  THEN remoteH \cup {local} ELSE {local}
  /\ localH' = remoteH'
  /\ head' = mainC                                   \* syncBeforePublish
  /\ UNCHANGED <<local, pin, mainC, mainHist, usedE, usedT, everEdit>>

\* A teammate changes the same item on main.
Teammate ==
  \E t \in Teams \ usedT :
    /\ mainC' = t /\ mainHist' = mainHist \cup {t} /\ usedT' = usedT \cup {t}
    /\ UNCHANGED <<local, pin, head, remoteB, track, localB, remoteH, localH, usedE, everEdit>>

\* The pull request is merged. Its content lands on main.
Merge ==
  /\ remoteB # Null
  /\ mainC' = remoteB /\ mainHist' = mainHist \cup {remoteB}
  /\ UNCHANGED <<local, pin, head, remoteB, track, localB, remoteH, localH, usedE, usedT, everEdit>>

\* The branch is deleted on the host: after a merge, or a closed PR.
DeleteBranch ==
  /\ remoteB # Null
  /\ remoteB' = Null /\ remoteH' = {}
  /\ UNCHANGED <<localH, local, pin, mainC, mainHist, head, track, localB, usedE, usedT, everEdit>>

\* proposalFinished: no tracking ref, or main holds the branch content.
\* (The ancestor test is the same as content on main here, because a merge
\* puts the branch content on main.)
Finished ==
  /\ localB # Null
  /\ IF SafeRetire
       THEN localB \in mainHist
       ELSE ~track \/ localB = head \/ localB \in mainHist

\* capshelf update: fetch with prune, plan, write, then retire.
Update ==
  LET t == remoteB # Null                 \* fetch --prune
      h == mainC
      moved == h # pin                    \* pin digest moved
      proposed == /\ moved /\ local # pin /\ localB # Null /\ localB = local
                  /\ (SafeReplace => localB \in mainHist)
      held == moved /\ local # pin /\ ~proposed
      newLocal == IF moved /\ ~held THEN h ELSE local
      newPin == IF moved /\ ~held THEN h ELSE pin
      fin == /\ localB # Null
             /\ IF SafeRetire THEN localB \in mainHist \cup {h}
                ELSE ~t \/ localB = h \/ localB \in mainHist
  IN /\ track' = t /\ head' = h
     /\ local' = newLocal /\ pin' = newPin
     /\ localB' = IF ~held /\ fin THEN Null ELSE localB
     /\ localH' = IF ~held /\ fin THEN {} ELSE localH
     /\ UNCHANGED remoteH
     /\ UNCHANGED <<mainC, mainHist, remoteB, usedE, usedT, everEdit>>

Next == Edit \/ Promote \/ Teammate \/ Merge \/ DeleteBranch \/ Update

Spec == Init /\ [][Next]_vars

\* No edit disappears from every place that holds it. `revert` is the user's
\* own choice to drop an edit, so it is not in the model.
Places == {local} \cup localH \cup remoteH \cup mainHist
NoSilentLoss == \A e \in everEdit : e \in Places

=============================================================================
