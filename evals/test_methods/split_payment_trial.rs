//! The Rust half of the property-testing trial (Issue #5949), run by hand and
//! never by CI: a payment split into a fee (basis points, half up) and a payout.
//! Results and commands are in docs/TEST-METHOD-TRIALS.md.
#[derive(Debug, Clone, PartialEq)]
pub struct Split {
    pub fee: u64,
    pub payout: u64,
}
pub type F = fn(u64, u64) -> Result<Split, String>;
fn half_up(p: u64, b: u64) -> u64 {
    ((p as u128 * b as u128 + 5_000) / 10_000) as u64
}
pub fn correct(p: u64, b: u64) -> Result<Split, String> {
    if b > 10_000 {
        return Err("fee over 100%".into());
    }
    let fee = half_up(p, b);
    Ok(Split {
        fee,
        payout: p - fee,
    })
}
pub fn rounded_apart(p: u64, b: u64) -> Result<Split, String> {
    let s = correct(p, b)?;
    Ok(Split {
        payout: half_up(p, 10_000 - b),
        ..s
    })
}
pub fn rounds_down(p: u64, b: u64) -> Result<Split, String> {
    correct(p, b)?;
    let fee = (p as u128 * b as u128 / 10_000) as u64;
    Ok(Split {
        fee,
        payout: p - fee,
    })
}
pub fn overflows(p: u64, b: u64) -> Result<Split, String> {
    correct(p, b)?;
    let fee = p.wrapping_mul(b).wrapping_add(5_000) / 10_000;
    Ok(Split {
        fee,
        payout: p.wrapping_sub(fee),
    })
}
pub fn limit_off_by_one(p: u64, b: u64) -> Result<Split, String> {
    if b == 10_001 {
        return Ok(Split { fee: p, payout: 0 });
    }
    correct(p, b)
}
#[cfg(test)]
mod t {
    use super::*;
    use proptest::prelude::*;
    use proptest::test_runner::{Config, RngAlgorithm, TestError, TestRng, TestRunner};
    use std::time::Instant;
    /// The stated rules, checked without the code's formula: the parts add up,
    /// the fee is the nearest cent with a half going up, over 100% is refused.
    fn holds(f: F, p: u64, b: u64) -> bool {
        match f(p, b) {
            Err(_) => b > 10_000,
            Ok(s) => {
                b <= 10_000 && s.fee as u128 + s.payout as u128 == p as u128 && {
                    let gap = 2 * (s.fee as i128 * 10_000 - p as i128 * b as i128);
                    gap > -10_000 && gap <= 10_000
                }
            }
        }
    }
    const DEFECTS: [(&str, F); 5] = [
        ("correct", correct),
        ("fee and payout rounded apart", rounded_apart),
        ("half a cent rounds down", rounds_down),
        ("64-bit overflow", overflows),
        ("limit off by one", limit_off_by_one),
    ];
    const RUNS: u32 = 200;
    const SEEDS: u8 = 20;
    fn table(f: F, xs: &[(u64, u64)]) -> Option<String> {
        xs.iter()
            .find(|x| !holds(f, x.0, x.1))
            .map(|x| format!("{x:?}"))
    }
    fn lib(f: F, s: impl Strategy<Value = (u64, u64)>, seed: u8) -> Option<String> {
        let mut r = TestRunner::new_with_rng(
            Config {
                cases: RUNS,
                failure_persistence: None,
                ..Config::default()
            },
            TestRng::from_seed(RngAlgorithm::XorShift, &[seed; 16]),
        );
        match r.run(&s, |(p, b)| {
            prop_assert!(holds(f, p, b));
            Ok(())
        }) {
            Ok(()) => None,
            Err(TestError::Fail(_, v)) => Some(format!("{v:?}")),
            Err(e) => panic!("{e}"),
        }
    }
    fn mix(x: &mut u64) -> u64 {
        *x = x.wrapping_add(0x9e3779b97f4a7c15);
        let mut z = *x;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58476d1ce4e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d049bb133111eb);
        z ^ (z >> 31)
    }
    #[test]
    fn trial() {
        for (name, f) in DEFECTS {
            let go = |m: &str, seeds: u8, run: &dyn Fn(u8) -> Option<String>| {
                let t = Instant::now();
                let r: Vec<_> = (1..=seeds).map(run).collect();
                println!(
                    "money | {name} | {m} | {}/{seeds} | {:.2} | {}",
                    r.iter().flatten().count(),
                    t.elapsed().as_secs_f64() * 1000. / seeds as f64,
                    r.iter().flatten().next().cloned().unwrap_or_default()
                );
            };
            go("happy-path examples", 1, &|_| {
                table(f, &[(10_000, 100), (10_000, 250), (0, 100)])
            });
            go("boundary table", 1, &|_| {
                table(
                    f,
                    &[
                        (0, 100),
                        (49, 100),
                        (50, 100),
                        (51, 100),
                        (1, 10_000),
                        (100, 9_999),
                        (100, 10_000),
                        (100, 10_001),
                        (u64::MAX, 0),
                        (u64::MAX, 1),
                        (u64::MAX, 10_000),
                    ],
                )
            });
            go("seeded loop, full range", SEEDS, &|s| {
                let mut x = s as u64;
                (0..RUNS)
                    .map(|_| (mix(&mut x), mix(&mut x) % 12_000))
                    .find(|x| !holds(f, x.0, x.1))
                    .map(|x| format!("{x:?}"))
            });
            go("proptest, full range", SEEDS, &|s| {
                lib(f, (any::<u64>(), 0u64..12_000), s)
            });
            go("proptest, everyday amounts", SEEDS, &|s| {
                lib(f, (0u64..1_000_000, 0u64..12_000), s)
            });
            let p = prop_oneof![
                0u64..1_000,
                0u64..1_000_000,
                any::<u64>(),
                Just(u64::MAX),
                Just(0),
                Just(50)
            ]
            .boxed();
            let b = prop_oneof![
                0u64..12_000,
                Just(0),
                Just(1),
                Just(100),
                Just(9_999),
                Just(10_000),
                Just(10_001)
            ]
            .boxed();
            go("proptest, named edges", SEEDS, &|s| {
                lib(f, (p.clone(), b.clone()), s)
            });
        }
    }
}
