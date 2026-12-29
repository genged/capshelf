---------------------------- MODULE CloneLock ----------------------------
(***************************************************************************)
(* The PID lock file of src/file-lock.ts, which withCloneLock in          *)
(* src/owned-clone.ts and the project lock in src/project-lock.ts use.    *)
(* Each `await` in the source is a separate step here, because another     *)
(* process can run between two awaits.                                     *)
(*                                                                         *)
(* Fix = TRUE is the code now: a missing file means "try again", and only  *)
(* a holder of <path>.break removes a stale lock, after a second read.     *)
(* Fix = FALSE is the code before, in tryAcquire of src/owned-clone.ts:    *)
(*   tryAcquire:                                                           *)
(*     link(draft, path)          -> "link"   (atomic: create if absent)   *)
(*     on EEXIST: readFile(path)  -> "read"   (missing file reads as "")   *)
(*     if holder not alive: rm    -> "rmStale" (unconditional unlink)      *)
(*   action()                     -> "cs"                                  *)
(*   finally rm(path)             -> "release" (unconditional unlink)      *)
(*                                                                         *)
(* A process in "cs" can be killed. Its PID is then dead and the file stays.*)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS Procs, NoOne, MaxCrashes,
  Fix   \* TRUE: the code now (break lock). FALSE: the code before.

VARIABLES
  lockFile,   \* NoOne, or the PID written in the lock file
  pc,         \* program counter of each process
  holder,     \* value read by "read" (NoOne when the file was missing/empty)
  alive,      \* alive[p] = FALSE after p was killed
  crashes,
  breakFile   \* NoOne, or the PID in capshelf.lock.break (Fix only)

vars == <<lockFile, pc, holder, alive, crashes, breakFile>>

Init ==
  /\ lockFile = NoOne
  /\ pc = [p \in Procs |-> "link"]
  /\ holder = [p \in Procs |-> NoOne]
  /\ alive = [p \in Procs |-> TRUE]
  /\ crashes = 0
  /\ breakFile = NoOne

\* link(draft, path): atomic create-if-absent.
Link(p) ==
  /\ pc[p] = "link" /\ alive[p]
  /\ IF lockFile = NoOne
       THEN /\ lockFile' = p /\ pc' = [pc EXCEPT ![p] = "cs"]
       ELSE /\ UNCHANGED lockFile /\ pc' = [pc EXCEPT ![p] = "read"]
  /\ UNCHANGED <<holder, alive, crashes, breakFile>>

\* readFile(path).catch(() => ""). A missing file gives "" and parseInt
\* gives NaN, which the code treats as "no live owner".
Read(p) ==
  /\ pc[p] = "read" /\ alive[p]
  /\ holder' = [holder EXCEPT ![p] = lockFile]
  /\ pc' = [pc EXCEPT ![p] = "decide"]
  /\ UNCHANGED <<lockFile, alive, crashes, breakFile>>

\* !Number.isInteger(holder) || !processAlive(holder)
Decide(p) ==
  /\ pc[p] = "decide" /\ alive[p]
  /\ IF ~Fix
       THEN IF holder[p] = NoOne \/ ~alive[holder[p]]
              THEN pc' = [pc EXCEPT ![p] = "rmStale"]
              ELSE pc' = [pc EXCEPT ![p] = "link"]  \* return false, retry
       ELSE IF holder[p] # NoOne /\ ~alive[holder[p]]
              THEN pc' = [pc EXCEPT ![p] = "breakLink"]
              ELSE pc' = [pc EXCEPT ![p] = "link"]  \* missing or live: retry
  /\ UNCHANGED <<lockFile, holder, alive, crashes, breakFile>>

\* await rm(path, { force: true }): removes whatever file is there now.
RmStale(p) ==
  /\ pc[p] = "rmStale" /\ alive[p]
  /\ lockFile' = NoOne
  /\ pc' = [pc EXCEPT ![p] = "link"]
  /\ UNCHANGED <<holder, alive, crashes, breakFile>>

\* Fix: link(draft, path.break). On EEXIST, retry the whole acquire.
BreakLink(p) ==
  /\ pc[p] = "breakLink" /\ alive[p]
  /\ IF breakFile = NoOne
       THEN /\ breakFile' = p /\ pc' = [pc EXCEPT ![p] = "breakRead"]
       ELSE /\ UNCHANGED breakFile /\ pc' = [pc EXCEPT ![p] = "link"]
  /\ UNCHANGED <<lockFile, holder, alive, crashes>>

\* Fix: re-read the holder while the break lock is held.
BreakRead(p) ==
  /\ pc[p] = "breakRead" /\ alive[p]
  /\ holder' = [holder EXCEPT ![p] = lockFile]
  /\ pc' = [pc EXCEPT ![p] = "breakRm"]
  /\ UNCHANGED <<lockFile, alive, crashes, breakFile>>

\* Fix: remove the lock only if the re-read holder is dead.
BreakRm(p) ==
  /\ pc[p] = "breakRm" /\ alive[p]
  /\ IF holder[p] # NoOne /\ ~alive[holder[p]]
       THEN lockFile' = NoOne ELSE UNCHANGED lockFile
  /\ pc' = [pc EXCEPT ![p] = "breakRelease"]
  /\ UNCHANGED <<holder, alive, crashes, breakFile>>

BreakRelease(p) ==
  /\ pc[p] = "breakRelease" /\ alive[p]
  /\ breakFile' = NoOne
  /\ pc' = [pc EXCEPT ![p] = "link"]
  /\ UNCHANGED <<lockFile, holder, alive, crashes>>

\* finally: await rm(path, { force: true })
Release(p) ==
  /\ pc[p] = "cs" /\ alive[p]
  /\ lockFile' = NoOne
  /\ pc' = [pc EXCEPT ![p] = "done"]
  /\ UNCHANGED <<holder, alive, crashes, breakFile>>

\* The command is killed while it holds the lock (Ctrl-C, OOM, timeout).
Crash(p) ==
  /\ pc[p] \notin {"done", "dead"} /\ alive[p] /\ crashes < MaxCrashes
  /\ alive' = [alive EXCEPT ![p] = FALSE]
  /\ pc' = [pc EXCEPT ![p] = "dead"]
  /\ crashes' = crashes + 1
  /\ UNCHANGED <<lockFile, holder, breakFile>>

Next == \E p \in Procs :
  Link(p) \/ Read(p) \/ Decide(p) \/ RmStale(p) \/ Release(p) \/ Crash(p)
  \/ BreakLink(p) \/ BreakRead(p) \/ BreakRm(p) \/ BreakRelease(p)

Spec == Init /\ [][Next]_vars

\* At most one live process runs the critical section (fetch, worktree, push).
MutualExclusion ==
  Cardinality({p \in Procs : pc[p] = "cs" /\ alive[p]}) <= 1

TypeOK ==
  /\ lockFile \in Procs \cup {NoOne}
  /\ pc \in [Procs -> {"link", "read", "decide", "rmStale", "cs", "done", "dead",
                       "breakLink", "breakRead", "breakRm", "breakRelease"}]
=============================================================================
