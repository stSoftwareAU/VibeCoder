//! `--name value` arguments, the one shape a subcommand takes.

/// The value given for each of `names`, in their order; the last one wins.
/// Anything that is not one of `names` followed by a value is refused.
pub fn parse<'a, const N: usize>(
    subcommand: &str,
    args: &'a [String],
    names: [&str; N],
) -> Result<[Option<&'a str>; N], String> {
    let mut values = [None; N];
    let mut rest = args.iter();
    while let Some(flag) = rest.next() {
        let slot = names
            .iter()
            .position(|name| name == flag)
            .ok_or_else(|| format!("{subcommand}: unknown argument: {flag}"))?;
        let value = rest
            .next()
            .ok_or_else(|| format!("{subcommand}: {flag} needs a value"))?;
        values[slot] = Some(value.as_str());
    }
    Ok(values)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(args: &[&str]) -> Vec<String> {
        args.iter().map(|arg| (*arg).to_string()).collect()
    }

    #[test]
    fn values_come_back_in_the_order_of_the_names() {
        let given = args(&["--b", "2", "--a", "1", "--a", "3"]);
        assert_eq!(
            parse("cmd", &given, ["--a", "--b", "--c"]),
            Ok([Some("3"), Some("2"), None])
        );
    }

    #[test]
    fn an_unknown_flag_or_a_missing_value_is_refused() {
        assert_eq!(
            parse("cmd", &args(&["--z", "1"]), ["--a"]),
            Err("cmd: unknown argument: --z".to_string())
        );
        assert_eq!(
            parse("cmd", &args(&["--a"]), ["--a"]),
            Err("cmd: --a needs a value".to_string())
        );
    }
}
