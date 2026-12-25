# Test method trials: property-based testing and model checking

Two bounded trials, run once by hand on 24 December 2026. Neither changes CI,
installs a tool on the fleet or adds a requirement to ordinary work.

| Trial | Verdict |
| --- | --- |
| Property-based testing with fast-check and Proptest ([#5949](https://github.com/stSoftwareAU/VibeCoder/issues/5949)) | **Selective.** Use a boundary table first. Add no library now. |
| Model checking with TLA+ and TLC ([#5950](https://github.com/stSoftwareAU/VibeCoder/issues/5950)) | **Selective.** Worth a one-off model when a claim, lease or lock protocol changes. |

## Property-based testing

### Budget and set-up

The cap was 30 minutes of wall time and no model calls beyond the session doing
the work. It fitted. Each method had 200 cases a run and 20 fixed seeds.

| Subject | Code | Stated rule |
| --- | --- | --- |
| Elapsed time | `parseEtimeToSeconds`, production | Reading back a time printed the way `ps` prints it gives the same number of seconds |
| Ledger replay | `appendLifecycleEvent` and `readLifecycleLedger`, production | However events repeat, the first of each is read back, in order |
| Payment split | Synthetic Rust, because this repository has no production Rust | The fee and payout add up, the fee is the nearest cent with a half going up, and a fee over 100% is refused |

The correct code passed every method, so there were **no false alarms and no
new defects**. The 11 defects below were planted in throwaway copies.

### Results

A cell shows how many of the 20 seeds found the defect. A fixed list of inputs
has no seed, so it is yes or no.

| Planted defect | Existing or happy-path examples | Boundary table | Seeded loop, no library | Library, default range | Library, named edges |
| --- | --- | --- | --- | --- | --- |
| A day is 84,600 seconds | Yes | Yes | 20 | 20 | 20 |
| Days limited to two digits | No | Yes | 20 | 20 | 20 |
| Hours limited to one digit | No | Yes | 5 | 6 | 20 |
| Last second of an hour lost | No | Yes | 1 | 12 | 20 |
| Only adjacent repeats dropped | No | Yes | 20 | 20 | 20 |
| Last copy kept, not the first | Yes | Yes | 20 | 20 | 20 |
| Repeats forgotten after eight events | No | **No** | 17 | 1 | 0 |
| Fee and payout rounded separately | No | Yes | 4 | 6 | 20 |
| Fee always rounded down | No | Yes | 20 | 20 | 20 |
| 64-bit overflow | No | Yes | 20 | 20 | 20 |
| Limit off by one | No | Yes | 0 | 0 | 20 |
| **Found every time** | **2 of 11** | **10 of 11** | **6 of 11** | **6 of 11** | **10 of 11** |

"Default range" is fast-check with its usual bias towards small and extreme
values, and Proptest over the whole of `u64`. Two more settings were tried.
fast-check with no bias found the hour defects in 4 and 2 seeds. Proptest over
everyday amounts under $10,000 never found the overflow and found the rounding
defect in 2 seeds.

### What it cost

| | fast-check 4.11.1 | Proptest 1.12.0 |
| --- | --- | --- |
| Packages added | 2 (1.5 MB) | 14 crates |
| First build | None | 4.7 s |
| One run of 200 cases | Under 1 ms on pure code, about 50 ms with file writes | Under 2 ms |
| Runs on our versions | Deno 2.9.9: yes | Rust 1.97.0: yes |
| Licence | MIT | MIT or Apache-2.0 |

- **Version churn is real.** fast-check 5.0.1 was eight days old and had removed
  the default export and the `check` function this trial used, so 4.11.1 was
  used instead.
- **Shrinking and replay work.** The one library hit on "forgotten after eight"
  shrank to `[23,0,1,2,3,4,5,6,7,23]`, and its seed and path gave the same
  counterexample again. A seeded loop repeats exactly too, but reports the raw
  12-item input.

### Reading the result

- Choosing the edge values did the work, not the library. Naming the edges took
  a library from 6 to 10, and a plain table with the same edges also found 10.
- Random inputs alone rarely land on one exact value. No seed tried a fee of
  10,001 basis points.
- A table fails where a defect needs a long combination nobody thought of. There
  a loop over a wide range found it in 17 of 20 seeds.
- Narrowing the range to look tidy can hide a defect: the "named edges" ledger
  run used only 12 distinct events and never found the eight-event one.

So: write the boundary table, and add a seeded loop when the rule is about
sequences or combinations. The seeded generators in the tests already do that
with no dependency. Consider a library only for a parser or a state machine
where a small counterexample would save real debugging time, and propose it on
its own.

**Limits.** The same author wrote the defects and the tables, which favours the
tables. Three small subjects cannot support a general figure. Token cost was not
measured separately.

### Running it again

From an empty directory outside the repository, with
`evals/test_methods/deno_trial.ts` copied in and a `deno.json` that maps
`fast-check` to `npm:fast-check@4.11.1`:

```sh
deno run -A --no-check deno_trial.ts /path/to/VibeCoder/worker/deno
```

For Rust, make a new library crate with `evals/test_methods/split_payment_trial.rs`
as `src/lib.rs` and a dev-dependency on `proptest = { version = "=1.12.0",
default-features = false, features = ["std"] }`:

```sh
cargo test -- --nocapture
```

## Model checking

### Choosing one tool

| Tool | What it checks | Fit here |
| --- | --- | --- |
| Kani | The compiled Rust code, within loop and size bounds | No production Rust in this repository |
| Verus | Rust written with its own annotations, in full | The same, and it means writing proofs |
| TLA+ with TLC | A separate model of the design, every order of events within bounds | Fits: the worker's risk is several hosts sharing GitHub |

The cap was 30 minutes of wall time and one tool. It fitted. TLC needs only Java
and one 4.5 MB file (release 1.8.0, SHA-256
`9b36e67cd0e1200c7c9cb7cb33ee3b23ace9df55d15e90a9a939f04a5a771ea1`).

### The rule

When a review asks for changes, a host claims it with a comment that acts as a
lease (Issues [#1061](https://github.com/stSoftwareAU/VibeCoder/issues/1061) and
[#3383](https://github.com/stSoftwareAU/VibeCoder/issues/3383)). From those
issues, not from the code:

1. Two hosts never work on the same review at once.
2. A host that dies does not block the review for ever.

`evals/test_methods/ReviewLease.tla` models `claim_pr_comment.ts` and
`pr_review_claim_lease.ts`: scan, sweep lapsed claims, post, check again, renew,
finish, crash. One tick is five minutes, so the 15 minute lease is 3 and the
5 minute renewal is 1. The bounds are two or three hosts, nine ticks and two
crashes.

### Model results

| Run | Changed from the design | States | Time | Result |
| --- | --- | --- | --- | --- |
| As designed, 2 hosts | None | 25,174 | 1.8 s | Both rules hold |
| As designed, 3 hosts | None | 524,385 | 4.5 s | Rule 1 holds |
| Sweep can fail, 3 hosts | `MaySweepFail` | 3,051,222 | 21 s | Rule 1 holds |
| Planted defect: renews too late | `Renew = 4` | 1,955 | 0.7 s | **Rule 1 broken**, as it should be |
| A host is suspended, then resumes | `MaySuspend` | 3,730 | 0.8 s | **Rule 1 broken** |
| The check after posting misses a rival | `MayMiss` | 576 | 0.6 s | **Rule 1 broken** |
| One clock 5 minutes fast | `Skew = Fast1` | 32,436 | 1.0 s | Rule 1 holds |
| One clock 10 minutes fast | `Skew = Fast2` | 1,630 | 0.7 s | **Rule 1 broken** |

The third, fourth and fifth rows were run before crashes were limited to times
that leave room for a claim to lapse. That limit only removes cases, so it
cannot hide a pass in the third row. For a broken run, the count is where TLC
stopped.

### What it showed

- **The design does what it says** while hosts keep running, GitHub shows a new
  comment within the three second pause, and clocks are close.
- **A suspended host can work beside its replacement.** The code accepts this: a
  failed renewal is logged and the run carries on, and two hosts on one review
  is treated as wasted work, not harm.
- **A clock 10 or more minutes fast takes over a live claim.** The sweep judges
  age by the host's own clock, although the lease is described as never comparing
  clocks between hosts. This was confirmed in the real `claimPrComment` with a
  stubbed GitHub: at 9 minutes fast the live claim was kept, at 10 it was
  deleted and claimed. The largest drift seen in a fleet report is under two
  minutes, so nothing was changed here.

### Compared with an ordinary test

The clock case takes about 30 lines as an ordinary test and runs in 0.2 s. It
checks the real code, which the model does not. But nobody had written it: the
model produced the order of events, and the test then confirmed it. An
independent review of the same code was not run for comparison.

**Limits.** This is a check of a model within bounds, not a proof about the
TypeScript. The match between the two was made by reading. The model leaves out
several reviews on one pull request, comments by strangers, page limits, and
failed posts or reads. Nothing here shows that the claim code is correct in
general.

### Repeating the model run

Copy the three files from `evals/test_methods/` (`ReviewLease.tla`, `MC.tla`,
`base.cfg`) and `tla2tools.jar` to an empty directory:

```sh
java -cp tla2tools.jar tlc2.TLC -config base.cfg MC.tla
```

For another row, change the constant it names in `base.cfg` and remove the
`PROPERTY` line. For three hosts use `Hosts = {a, b, c}`.
