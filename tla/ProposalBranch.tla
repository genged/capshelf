--------------------------- MODULE ProposalBranch ---------------------------
(***************************************************************************)
(* One proposal branch propose/<kind>-<name> in the capshelf-owned clone.  *)
(*                                                                         *)
(* Source:                                                                 *)
(*   src/owned-publish.ts  publishThroughOwnedClone (under withCloneLock)  *)
(*   src/proposal.ts       commitForBranch, pushRef, recordPushedBranch,   *)
(*                         retireProposalBranch                            *)
(*   src/proposal-state.ts proposalFinished, removeFinishedProposal        *)
(*   src/commands/revert.ts  retires the branch without the lock           *)
(*   src/commands/update.ts, add.ts  removeFinishedProposal, no lock       *)
(*                                                                         *)
(* Verified with git 2.43.0: a push of <sha>:refs/heads/B also sets       *)
(* refs/remotes/origin/B, so Push updates `track`.                         *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS MaxCommits, Null, AllowCrash, RetireMode, RetireRecords,
  RetireLocked,   \* TRUE: candidate fix, retire runs under withCloneLock
  RecordPending   \* TRUE: candidate fix, config capshelf.B.pending=<sha> before the push
  \* RetireMode: "revert", "finished", "none"
  \* RetireRecords: "track" (the code today) or "local" (candidate fix)

Ids == 1..MaxCommits

VARIABLES
  author,    \* author[c] \in {"base","me","rev","merge"}
  parents,   \* parents[c] \subseteq Ids
  nextId,
  mainTip,   \* default branch on the remote
  remote,    \* propose/x on the remote, or Null
  head,      \* clone HEAD (fast-forwarded by fetch)
  track,     \* refs/remotes/origin/propose/x in the clone, or Null
  local,     \* refs/heads/propose/x in the clone, or Null
  retired,   \* git config capshelf.propose/x.retired, or Null
  pending,   \* git config capshelf.propose/x.pending (candidate fix), or Null
  pPc, pNew, pLease,   \* the promote process
  rPc, rSnap,          \* the retire process (revert or update)
  lost,      \* history: a push discarded a reviewer commit
  falseRefusal  \* history: promote refused, but no commit on the branch is a reviewer's

vars == <<author, parents, nextId, mainTip, remote, head, track, local,
          retired, pending, pPc, pNew, pLease, rPc, rSnap, lost, falseRefusal>>

RECURSIVE AncOf(_, _)
AncOf(c, P) == {c} \cup UNION {AncOf(p, P) : p \in P[c]}
Anc(c) == IF c = Null THEN {} ELSE AncOf(c, parents)
IsAnc(a, b) == a # Null /\ b # Null /\ a \in Anc(b)

\* Reviewer commits on the remote branch that the default branch lacks.
ForeignOnBranch(tip) ==
  {c \in Anc(tip) \ Anc(mainTip) : author[c] = "rev"}

Init ==
  /\ author = [c \in Ids |-> IF c = 1 THEN "base" ELSE "none"]
  /\ parents = [c \in Ids |-> {}]
  /\ nextId = 2
  /\ mainTip = 1 /\ head = 1
  /\ remote = Null /\ track = Null /\ local = Null /\ retired = Null
  /\ pending = Null
  /\ pPc = "idle" /\ pNew = Null /\ pLease = Null
  /\ rPc = "idle" /\ rSnap = Null
  /\ lost = FALSE /\ falseRefusal = FALSE

NewCommit(a, ps) ==
  /\ nextId <= MaxCommits
  /\ author' = [author EXCEPT ![nextId] = a]
  /\ parents' = [parents EXCEPT ![nextId] = ps]
  /\ nextId' = nextId + 1

\* ---------------------------------------------------------------- remote side
Review ==   \* a reviewer pushes a suggestion to the open proposal branch
  /\ remote # Null
  /\ NewCommit("rev", {remote})
  /\ remote' = nextId
  /\ UNCHANGED <<mainTip, head, track, local, retired, pPc, pNew, pLease,
                 rPc, rSnap, lost, falseRefusal>>

Merge ==    \* the pull request is merged with a merge commit
  /\ remote # Null
  /\ NewCommit("merge", {mainTip, remote})
  /\ mainTip' = nextId
  /\ UNCHANGED <<remote, head, track, local, retired, pPc, pNew, pLease,
                 rPc, rSnap, lost, falseRefusal>>

DeleteRemote ==  \* someone deletes the branch on the host
  /\ remote # Null
  /\ remote' = Null
  /\ UNCHANGED <<author, parents, nextId, mainTip, head, track, local, retired,
                 pPc, pNew, pLease, rPc, rSnap, lost, falseRefusal>>

\* -------------------------------------------- fetch (update/add/status sync)
\* syncOwnedClone runs under the clone lock, so not inside a promote.
Fetch ==
  /\ pPc = "idle"
  /\ track' = remote          \* --prune drops a deleted branch
  /\ head' = mainTip
  /\ UNCHANGED <<author, parents, nextId, mainTip, remote, local, retired,
                 pPc, pNew, pLease, rPc, rSnap, lost, falseRefusal>>

\* ------------------------------------------------------------------- promote
\* Step 1: syncBeforePublish (fetch, fast-forward), under the clone lock.
PStart ==
  /\ pPc = "idle"
  /\ track' = remote /\ head' = mainTip
  /\ pPc' = "decide"
  /\ UNCHANGED <<author, parents, nextId, mainTip, remote, local, retired,
                 pNew, pLease, rPc, rSnap, lost, falseRefusal>>

\* Step 2: commit in the worktree at `head`, then commitForBranch.
PDecide ==
  /\ pPc = "decide"
  /\ \/ /\ track = Null                                    \* no remote branch
        /\ NewCommit("me", {head})
        /\ pNew' = nextId /\ pLease' = Null /\ pPc' = "push"
        /\ UNCHANGED falseRefusal
     \/ /\ track # Null /\ local = track                   \* we pushed last
        /\ NewCommit("me", {track} \cup (IF IsAnc(head, track) THEN {} ELSE {head}))
        /\ pNew' = nextId /\ pLease' = Null /\ pPc' = "push"
        /\ UNCHANGED falseRefusal
     \/ /\ track # Null /\ local # track
        /\ local = Null /\ (retired = track \/ IsAnc(track, head))
        /\ NewCommit("me", {head})                          \* fresh start
        /\ pNew' = nextId /\ pLease' = track /\ pPc' = "push"
        /\ UNCHANGED falseRefusal
     \/ /\ track # Null /\ local # track
        /\ ~(local = Null /\ (retired = track \/ IsAnc(track, head)))
        /\ pPc' = "idle" /\ pNew' = Null /\ pLease' = Null  \* refused
        /\ falseRefusal' = (falseRefusal \/ {c \in Anc(track) : author[c] = "rev"} = {})
        /\ UNCHANGED <<author, parents, nextId>>
  /\ UNCHANGED <<mainTip, remote, head, track, local, retired, rPc, rSnap, lost>>

\* Step 3: pushRef. Without a lease the remote takes only a fast-forward.
PPush ==
  /\ pPc = "push"
  /\ LET ok == IF pLease = Null
                 THEN remote = Null \/ IsAnc(remote, pNew)
                 ELSE remote = pLease
     IN IF ok
          THEN /\ remote' = pNew /\ track' = pNew
               /\ lost' = (lost \/ (ForeignOnBranch(remote) \ Anc(pNew)) # {})
               /\ pPc' = "record"
          ELSE /\ pPc' = "idle" /\ UNCHANGED <<remote, track, lost>>
  /\ UNCHANGED <<author, parents, nextId, mainTip, head, local, retired,
                 pNew, pLease, rPc, rSnap, falseRefusal>>

\* Step 4: recordPushedBranch: update-ref, then config --unset.
PRecord ==
  /\ pPc = "record"
  /\ local' = pNew /\ retired' = Null
  /\ pPc' = "idle"
  /\ UNCHANGED <<author, parents, nextId, mainTip, remote, head, track,
                 pNew, pLease, rPc, rSnap, lost, falseRefusal>>

\* The command dies or the network drops after the remote took the push.
PCrash ==
  /\ AllowCrash /\ pPc = "record"
  /\ pPc' = "idle"
  /\ UNCHANGED <<author, parents, nextId, mainTip, remote, head, track, local,
                 retired, pNew, pLease, rPc, rSnap, lost, falseRefusal>>

\* -------------------------------------------- retire (revert, update, add)
Finished ==   \* proposalFinished, without the content-equality branch
  /\ local # Null
  /\ (track = Null \/ IsAnc(local, head))

\* revert retires unconditionally; update and add only when Finished.
RStart ==
  /\ rPc = "idle" /\ local # Null
  /\ \/ RetireMode = "revert"
     \/ RetireMode = "finished" /\ Finished
  /\ rPc' = "readTrack"
  /\ UNCHANGED <<author, parents, nextId, mainTip, remote, head, track, local,
                 retired, pPc, pNew, pLease, rSnap, lost, falseRefusal>>

RReadTrack ==   \* const remote = await refTip(clone, refs/remotes/origin/B)
  /\ rPc = "readTrack"
  /\ rSnap' = IF RetireRecords = "track" THEN track ELSE local
  /\ rPc' = "writeConfig"
  /\ UNCHANGED <<author, parents, nextId, mainTip, remote, head, track, local,
                 retired, pPc, pNew, pLease, lost, falseRefusal>>

RWriteConfig == \* if (remote !== null) git config capshelf.B.retired <remote>
  /\ rPc = "writeConfig"
  /\ retired' = IF rSnap # Null THEN rSnap ELSE retired
  /\ rPc' = "deleteBranch"
  /\ UNCHANGED <<author, parents, nextId, mainTip, remote, head, track, local,
                 pPc, pNew, pLease, rSnap, lost, falseRefusal>>

RDeleteBranch == \* git branch -D B
  /\ rPc = "deleteBranch"
  /\ local' = Null /\ rPc' = "idle"
  /\ UNCHANGED <<author, parents, nextId, mainTip, remote, head, track,
                 retired, pPc, pNew, pLease, rSnap, lost, falseRefusal>>

\* Candidate fix: before the push, record the commit about to be pushed.
\* commitForBranch then also accepts a remote tip equal to it.
PDecidePending ==
  \/ /\ ~RecordPending /\ PDecide /\ UNCHANGED pending
  \/ /\ RecordPending
     /\ pPc = "decide"
     /\ IF track # Null /\ local # track /\ track = pending
          THEN /\ NewCommit("me", {track} \cup (IF IsAnc(head, track) THEN {} ELSE {head}))
               /\ pNew' = nextId /\ pLease' = Null /\ pPc' = "push"
               /\ UNCHANGED <<falseRefusal, mainTip, remote, head, track, local,
                              retired, rPc, rSnap, lost>>
          ELSE PDecide
     /\ pending' = IF pPc' = "push" THEN pNew' ELSE pending

Next ==
  \/ (Review \/ Merge \/ DeleteRemote \/ Fetch) /\ UNCHANGED pending
  \/ PDecidePending
  \/ (PStart /\ (RetireLocked => rPc = "idle")) /\ UNCHANGED pending
  \/ (PPush \/ PRecord \/ PCrash) /\ UNCHANGED pending
  \/ (RStart /\ (RetireLocked => pPc = "idle")) /\ UNCHANGED pending
  \/ (RReadTrack \/ RWriteConfig \/ RDeleteBranch) /\ UNCHANGED pending

Spec == Init /\ [][Next]_vars

\* The design rule in commitForBranch: a reviewer's suggestion is never
\* overwritten by the project copy.
NoLostReviewerCommit == ~lost

\* A refusal says "commits that this machine did not push". It must be true.
RefusalIsTrue == ~falseRefusal
=============================================================================
