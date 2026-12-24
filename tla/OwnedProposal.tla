--------------------------- MODULE OwnedProposal ---------------------------
(***************************************************************************)
(* The pr-mode proposal flow of src/owned-publish.ts and                  *)
(* src/owned-proposals.ts: one ownership fact per project and item, one   *)
(* branch per item, plain pushes only.                                     *)
(*                                                                         *)
(* A commit has an item value (tI) and a set of changes outside the item   *)
(* (tO). A three-way merge of outside changes is a set union, so "undo"    *)
(* means that a change id disappears. Item values carry their author.      *)
(*                                                                         *)
(* One remote branch propose/<kind>-<name>, `main`, projects on one clone  *)
(* with refs pushed and pending each, a reviewer, a host ("Update branch"),*)
(* teammates on main (also a revert of a merged outside change),           *)
(* merge-commit and squash merges, branch deletion, crashes between the    *)
(* push and the record, refused pushes, and the loss of the refs.          *)
(*                                                                         *)
(* The invariants use ground truth (`decided`, authors), not the refs that *)
(* the rules read.                                                         *)
(*                                                                         *)
(* Switches. Each one set to its other value removes one rule:             *)
(*   TreeMode   "merge": 5.4. "main": main's tree plus the item (today).   *)
(*              "mergeAlways": 5.4 also on a proven-merged branch.         *)
(*   AskRule    "content": 5.2/5.3. "none": never ask.                     *)
(*   UseRefs    TRUE: section 4. FALSE: no ownership fact.                 *)
(*   UpdateRule "R": section 6. "naive": take main once `pushed` is merged.*)
(*   RestorePending TRUE: a refused push restores `pending`.               *)
(*   StaleCheck TRUE: 5.5, promote stops when main changed the item since  *)
(*              the project's pin.                                         *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS Projects, MaxCommits, Null,
  TreeMode, AskRule, UseRefs, UpdateRule, RestorePending, StaleCheck, AllowRefLoss

Ids == 1..MaxCommits
EditVals == [p \in Projects |-> IF p = "p1" THEN {"p1a", "p1b"} ELSE {"p2a"}]
\* Who wrote an item value. Ground truth for the invariants only.
Owner(v) == CASE v \in {"p1a", "p1b"} -> "p1"
              [] v = "p2a" -> "p2"
              [] v = "r" -> "rev"
              [] v = "t" -> "team"
              [] OTHER -> "base"

VARIABLES
  author, parents, tI, tO, nextId,
  mainTip, remote, mergedHeads,
  P, pushed, pending,
  pinI,            \* the item at the project's pin: what the copy is based on
  pc, rTip, newC, explicit, prevPending,
  decided,         \* ground truth: commits each person chose about in 5.3
  removedOnMain,   \* outside changes that main reverted
  used,            \* one-shot actors and edit values already used
  refsLost,
  outsideUndo, silentExclusion, ownQuestion, updateLoss, mainUndo

vars == <<author, parents, tI, tO, nextId, mainTip, remote, mergedHeads, P, pinI,
          pushed, pending, pc, rTip, newC, explicit, prevPending, decided,
          removedOnMain, used, refsLost,
          outsideUndo, silentExclusion, ownQuestion, updateLoss, mainUndo>>

Graph == <<author, parents, tI, tO, nextId>>
Proj == <<P, pinI, pushed, pending, pc, rTip, newC, explicit, prevPending, decided>>
Hist == <<outsideUndo, silentExclusion, ownQuestion, updateLoss, mainUndo>>

RECURSIVE AncOf(_, _)
AncOf(c, Ps) == {c} \cup UNION {AncOf(q, Ps) : q \in Ps[c]}
Anc(c) == IF c = Null THEN {} ELSE AncOf(c, parents)
IsAnc(a, b) == a # Null /\ b # Null /\ a \in Anc(b)

Mine(p) == IF UseRefs THEN Anc(pushed[p]) \cup Anc(pending[p]) ELSE {}
\* Every version that this project sent (review round 3, flaw 5).
Sent(p) == {tI[c] : c \in {x \in Mine(p) : author[x] = p}}
\* One parent, and the item differs from it (git log --no-merges -- <item>).
ChangesI(c) == Cardinality(parents[c]) = 1 /\ \A q \in parents[c] : tI[q] # tI[c]
MainVals == {tI[c] : c \in Anc(mainTip)}
\* Proven merged: an ancestor of main, or of the head of a pull request that the
\* host reports as merged (gh). A stale read of the tip is still covered.
MergedSet == Anc(mainTip) \cup UNION {Anc(h) : h \in mergedHeads}
BranchMerged(t) == t # Null /\ t \in MergedSet
\* Ground truth: another person's unmerged change to the item that this
\* person never chose about. A commit by another author that sets this
\* person's own version (they included it) is not another person's work.
OthersChanges(p, t) == {c \in Anc(t) \ (MergedSet \cup decided[p]) :
                          ChangesI(c) /\ author[c] \notin {p, "host"}}
\* For safety (NoSilentItemExclusion): content of another person would be lost.
Protected(p, t) == {c \in OthersChanges(p, t) : Owner(tI[c]) # p}

Init ==
  /\ author = [c \in Ids |-> IF c = 1 THEN "team" ELSE "none"]
  /\ parents = [c \in Ids |-> {}]
  /\ tI = [c \in Ids |-> "b"]
  /\ tO = [c \in Ids |-> {}]
  /\ nextId = 2
  /\ mainTip = 1 /\ remote = Null /\ mergedHeads = {}
  /\ P = [p \in Projects |-> "b"]
  /\ pinI = [p \in Projects |-> "b"]
  /\ pushed = [p \in Projects |-> Null] /\ pending = [p \in Projects |-> Null]
  /\ pc = [p \in Projects |-> "idle"]
  /\ rTip = [p \in Projects |-> Null] /\ newC = [p \in Projects |-> Null]
  /\ explicit = [p \in Projects |-> FALSE]
  /\ prevPending = [p \in Projects |-> Null]
  /\ decided = [p \in Projects |-> {}]
  /\ removedOnMain = {}
  /\ used = {}
  /\ refsLost = FALSE
  /\ outsideUndo = FALSE /\ silentExclusion = FALSE
  /\ ownQuestion = FALSE /\ updateLoss = FALSE /\ mainUndo = FALSE

Make(a, ps, i, o) ==
  /\ nextId <= MaxCommits
  /\ author' = [author EXCEPT ![nextId] = a]
  /\ parents' = [parents EXCEPT ![nextId] = ps]
  /\ tI' = [tI EXCEPT ![nextId] = i]
  /\ tO' = [tO EXCEPT ![nextId] = o]
  /\ nextId' = nextId + 1

Set(f, p, v) == [f EXCEPT ![p] = v]

\* ------------------------------------------------------------ the person
Edit(p) ==
  /\ pc[p] = "idle"
  /\ \E v \in EditVals[p] \ ({P[p]} \cup used) :
       /\ P' = Set(P, p, v) /\ used' = used \cup {v}
  /\ UNCHANGED <<Graph, mainTip, remote, mergedHeads, pushed, pending, pc, rTip,
                 newC, explicit, prevPending, decided, removedOnMain, refsLost, Hist, pinI>>

\* ------------------------------------------------------------ promote
\* Steps 1-2: fetch and read the branch. Only with a change to send.
PStart(p) ==
  /\ pc[p] = "idle" /\ P[p] # tI[mainTip]
  /\ StaleCheck => pinI[p] = tI[mainTip]      \* 5.5: a stale copy stops
  /\ rTip' = Set(rTip, p, remote) /\ pc' = Set(pc, p, "decide")
  /\ UNCHANGED <<Graph, mainTip, remote, mergedHeads, P, pushed, pending, newC,
                 explicit, prevPending, decided, removedOnMain, used, refsLost, Hist, pinI>>

\* 5.2/5.3: ask only when the branch's version is not P, not sent by this
\* project, not main's on a merged branch, and an unmerged commit that is
\* not mine changes the item.
NeedAsk(p) ==
  LET t == rTip[p] IN
  /\ AskRule = "content" /\ ~explicit[p] /\ t # Null
  /\ tI[t] # P[p]
  /\ tI[t] \notin Sent(p)
  /\ ~(tI[t] = tI[mainTip] /\ BranchMerged(t))
  /\ \E c \in Anc(t) \ (Mine(p) \cup MergedSet) : ChangesI(c)

\* 5.4: the outside part of the new tree.
NewOutside(t) ==
  IF t = Null \/ TreeMode = "main" THEN tO[mainTip]
  ELSE IF BranchMerged(t) /\ TreeMode = "merge" THEN tO[mainTip]
  ELSE tO[t] \cup tO[mainTip]

\* Step 3: decide and build the commit.
PDecide(p) ==
  /\ pc[p] = "decide"
  /\ LET t == rTip[p]
         o == NewOutside(t)
         ps == IF t = Null THEN {mainTip}
               ELSE {t} \cup (IF IsAnc(mainTip, t) THEN {} ELSE {mainTip})
     IN IF NeedAsk(p)
        THEN /\ pc' = Set(pc, p, "asked")
             \* For UX (NoOwnQuestion): a question needs another person's act.
             /\ ownQuestion' = (ownQuestion \/ (~refsLost /\ OthersChanges(p, t) = {}))
             /\ UNCHANGED <<Graph, newC, explicit, prevPending, pending,
                            outsideUndo, silentExclusion, updateLoss, mainUndo>>
        ELSE IF t # Null /\ tI[t] = P[p] /\ tO[t] = o
        THEN \* Nothing new to send. The copy holds the branch's version, so the
             \* project adopts the tip: `pushed` moves to it.
             /\ pc' = Set(pc, p, "idle") /\ explicit' = Set(explicit, p, FALSE)
             /\ pushed' = IF UseRefs THEN Set(pushed, p, t) ELSE pushed
             /\ decided' = Set(decided, p, decided[p] \cup {c \in Anc(t) : author[c] # p})
             /\ UNCHANGED <<Graph, newC, prevPending, pending, Hist>>
        ELSE /\ Make(p, ps, P[p], o)
             /\ newC' = Set(newC, p, nextId)
             /\ pc' = Set(pc, p, "push")
             \* step 4a: write pending, keep the old value for a refusal
             /\ prevPending' = Set(prevPending, p, pending[p])
             /\ pending' = IF UseRefs THEN Set(pending, p, nextId) ELSE pending
             /\ outsideUndo' = (outsideUndo \/
                   (t # Null /\ ~((tO[t] \ removedOnMain) \subseteq o)))
             /\ mainUndo' = (mainUndo \/ (o \cap removedOnMain # {}))
             /\ silentExclusion' = (silentExclusion \/
                   (t # Null /\ ~explicit[p] /\ tI[t] # P[p] /\ Protected(p, t) # {}))
             /\ UNCHANGED <<explicit, ownQuestion, updateLoss>>
  /\ (~(~NeedAsk(p) /\ rTip[p] # Null /\ tI[rTip[p]] = P[p]
        /\ tO[rTip[p]] = NewOutside(rTip[p])) => UNCHANGED <<pushed, decided>>)
  /\ UNCHANGED <<mainTip, remote, mergedHeads, P, rTip, removedOnMain, used, refsLost, pinI>>

\* Step 4b: a plain push, refused if the branch moved since the read.
PPush(p) ==
  /\ pc[p] = "push"
  /\ IF remote = rTip[p]
       THEN /\ remote' = newC[p] /\ pc' = Set(pc, p, "record")
            \* a choice of this run takes effect with its push
            /\ decided' = IF explicit[p]
                          THEN Set(decided, p, decided[p] \cup {c \in Anc(rTip[p]) : author[c] # p})
                          ELSE decided
            /\ UNCHANGED <<pending, explicit>>
       ELSE \* refused: the branch moved, so the choice does not apply
            /\ UNCHANGED <<remote, decided>> /\ pc' = Set(pc, p, "idle")
            /\ explicit' = Set(explicit, p, FALSE)
            /\ pending' = IF RestorePending THEN Set(pending, p, prevPending[p])
                          ELSE pending
  /\ UNCHANGED <<Graph, mainTip, mergedHeads, P, pushed, rTip, newC, prevPending,
                 removedOnMain, used, refsLost, Hist, pinI>>

\* Step 4c: write pushed. Or the process dies first.
PRecord(p) ==
  /\ pc[p] = "record"
  /\ \/ pushed' = IF UseRefs THEN Set(pushed, p, newC[p]) ELSE pushed
     \/ UNCHANGED pushed                                       \* crash
  /\ pc' = Set(pc, p, "idle") /\ explicit' = Set(explicit, p, FALSE)
  /\ UNCHANGED <<Graph, mainTip, remote, mergedHeads, P, pending, rTip, newC,
                 prevPending, decided, removedOnMain, used, refsLost, Hist, pinI>>

\* 5.3: the person chooses --send-mine or --include-theirs, and runs promote
\* again with the flag. The choice takes effect with that run's push.
Choose(p) ==
  /\ pc[p] = "asked"
  /\ LET t == rTip[p]
         base == IF UseRefs /\ pushed[p] # Null THEN tI[pushed[p]] ELSE "b"
     IN \/ P' = P                                              \* --send-mine
        \/ P' = Set(P, p, IF P[p] = base THEN tI[t] ELSE P[p]) \* --include-theirs
  /\ explicit' = Set(explicit, p, TRUE) /\ pc' = Set(pc, p, "idle")
  /\ UNCHANGED <<Graph, mainTip, remote, mergedHeads, pushed, pending, rTip, newC,
                 prevPending, decided, removedOnMain, used, refsLost, Hist, pinI>>

\* ------------------------------------------------------------ others
Once(x) == x \notin used /\ used' = used \cup {x}
Others == <<Proj, refsLost, Hist>>

ReviewItem ==
  /\ remote # Null /\ Once("revI")
  /\ Make("rev", {remote}, "r", tO[remote]) /\ remote' = nextId
  /\ UNCHANGED <<mainTip, mergedHeads, removedOnMain, Others>>

ReviewOther ==
  /\ remote # Null /\ Once("revO")
  /\ Make("rev", {remote}, tI[remote], tO[remote] \cup {"rO"}) /\ remote' = nextId
  /\ UNCHANGED <<mainTip, mergedHeads, removedOnMain, Others>>

\* GitHub "Update branch": merge main into the branch, without an item conflict.
HostUpdate ==
  /\ remote # Null /\ ~IsAnc(mainTip, remote) /\ Once("host")
  /\ tI[mainTip] \in {"b", tI[remote]}
  /\ Make("host", {remote, mainTip}, tI[remote],
          (tO[remote] \cup tO[mainTip]) \ removedOnMain)
  /\ remote' = nextId
  /\ UNCHANGED <<mainTip, mergedHeads, removedOnMain, Others>>

TeamItem ==
  /\ Once("teamI")
  /\ Make("team", {mainTip}, "t", tO[mainTip]) /\ mainTip' = nextId
  /\ UNCHANGED <<remote, mergedHeads, removedOnMain, Others>>

TeamOther ==
  /\ Once("teamO")
  /\ Make("team", {mainTip}, tI[mainTip], tO[mainTip] \cup {"tO"}) /\ mainTip' = nextId
  /\ UNCHANGED <<remote, mergedHeads, removedOnMain, Others>>

\* The team reverts the reviewer's outside change after it reached main.
TeamRevert ==
  /\ "rO" \in tO[mainTip] /\ Once("teamRevert")
  /\ Make("team", {mainTip}, tI[mainTip], tO[mainTip] \ {"rO"}) /\ mainTip' = nextId
  /\ removedOnMain' = removedOnMain \cup {"rO"}
  /\ UNCHANGED <<remote, mergedHeads, Others>>

\* The pull request is merged: with a merge commit, or squashed.
MergePR ==
  /\ remote # Null /\ ~IsAnc(remote, mainTip) /\ Once("merge")
  /\ \E squash \in BOOLEAN :
       Make("team", IF squash THEN {mainTip} ELSE {mainTip, remote},
            tI[remote], tO[mainTip] \cup tO[remote])
  /\ mainTip' = nextId /\ mergedHeads' = mergedHeads \cup {remote}
  /\ UNCHANGED <<remote, removedOnMain, Others>>

DeleteBranch ==
  /\ remote # Null /\ Once("delete")
  /\ remote' = Null
  /\ UNCHANGED <<Graph, mainTip, mergedHeads, removedOnMain, Others>>

\* The clone is moved away for repair: every ref is gone.
LoseRefs ==
  /\ AllowRefLoss /\ ~refsLost
  /\ pushed' = [p \in Projects |-> Null] /\ pending' = [p \in Projects |-> Null]
  /\ prevPending' = [p \in Projects |-> Null]
  /\ refsLost' = TRUE
  /\ UNCHANGED <<Graph, mainTip, remote, mergedHeads, P, pc, rTip, newC, explicit,
                 decided, removedOnMain, used, Hist, pinI>>

\* ------------------------------------------------------------ update
Update(p) ==
  /\ pc[p] = "idle" /\ P[p] # tI[mainTip]
  /\ LET take == IF UpdateRule = "R"
                 THEN pushed[p] # Null /\ P[p] = tI[pushed[p]] /\ BranchMerged(pushed[p])
                 ELSE pushed[p] # Null /\ BranchMerged(pushed[p])
         kept == MainVals \cup {tI[c] : c \in Anc(pushed[p]) \cup Anc(pending[p]) \cup Anc(remote)}
     IN /\ take
        /\ P' = Set(P, p, tI[mainTip])
        /\ pinI' = Set(pinI, p, tI[mainTip])
        /\ updateLoss' = (updateLoss \/ P[p] \notin kept)
  /\ UNCHANGED <<Graph, mainTip, remote, mergedHeads, pushed, pending, pc, rTip, newC,
                 explicit, prevPending, decided, removedOnMain, used, refsLost,
                 outsideUndo, silentExclusion, ownQuestion, mainUndo>>

\* `update --merge` after a hold: the copy is based on main's item now. An
\* edit stays (the merge kept it). With no edit, the copy is main's item.
UpdateMerge(p) ==
  /\ pc[p] = "idle" /\ pinI[p] # tI[mainTip]
  /\ pinI' = Set(pinI, p, tI[mainTip])
  /\ P' = Set(P, p, IF P[p] = pinI[p] THEN tI[mainTip] ELSE P[p])
  /\ UNCHANGED <<Graph, mainTip, remote, mergedHeads, pushed, pending, pc, rTip, newC,
                 explicit, prevPending, decided, removedOnMain, used, refsLost, Hist>>

Next ==
  \/ \E p \in Projects :
       Edit(p) \/ PStart(p) \/ PDecide(p) \/ PPush(p) \/ PRecord(p)
       \/ Choose(p) \/ Update(p) \/ UpdateMerge(p)
  \/ ReviewItem \/ ReviewOther \/ HostUpdate \/ TeamItem \/ TeamOther
  \/ TeamRevert \/ MergePR \/ DeleteBranch \/ LoseRefs

Spec == Init /\ [][Next]_vars

\* No push drops another change outside the item that main did not revert.
NoOutsideUndo == ~outsideUndo
\* No push brings back an outside change that main reverted.
NoMainUndo == ~mainUndo
\* No push replaces another person's unmerged item change without a choice.
NoSilentItemExclusion == ~silentExclusion
\* The question comes only when another person changed the item on the
\* branch and this person did not answer yet (or after the refs were lost).
NoOwnQuestion == ~ownQuestion
\* update takes main only when the person's content is kept somewhere.
UpdateNoLoss == ~updateLoss
=============================================================================
