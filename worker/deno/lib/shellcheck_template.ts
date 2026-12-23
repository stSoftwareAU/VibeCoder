export const SHELLCHECK_TEMPLATE_SEVERITY = "warning";

/** The emitted ShellCheck scan, also recognised by the local publication gate. */
export const SHELLCHECK_TEMPLATE_SCAN = `set -euo pipefail
listing="$(mktemp)"
trap 'rm -f "$listing"' EXIT
find . -path './.git' -prune -o -type f -print0 > "$listing"
status=0
while IFS= read -r -d '' file; do
  case "$file" in
    *.go|*/mvnw) continue ;;
    *.bash|*.sh|*.ksh|*.zsh|*.shlib|*/.bashrc|*/bashrc|*/.bash_aliases|*/.bash_completion|*/.bash_login|*/.bash_logout|*/.bash_profile|*/bash_profile|*/suid_profile|*/.zlogin|*/zlogin|*/.zlogout|*/zlogout|*/.zprofile|*/zprofile|*/.zsenv|*/zsenv|*/.zshrc|*/zshrc|*/.profile|*/profile) ;;
    *)
      [[ -x "$file" && "\${file##*/}" != *.* ]] || continue
      first="$(head -n 1 "$file")"
      case "$first" in
        '#!'*'/sh'|'#!'*'/sh '*|'#!'*'/bash'|'#!'*'/bash '*|'#!'*'/ash'|'#!'*'/ash '*|'#!'*'/ksh'|'#!'*'/ksh '*|'#!'*'/env sh'|'#!'*'/env sh '*|'#!'*'/env bash'|'#!'*'/env bash '*|'#!'*'/env ash'|'#!'*'/env ash '*|'#!'*'/env ksh'|'#!'*'/env ksh '*) ;;
        *) continue ;;
      esac
      ;;
  esac
  shellcheck --severity=${SHELLCHECK_TEMPLATE_SEVERITY} "$file" || status=$?
done < "$listing"
exit "$status"`;

/** Compare complete scripts; modified scripts use the normal delegation path. */
export function isTemplateShellcheckScan(script: string): boolean {
  const normalise = (text: string) =>
    text.replaceAll("\r\n", "\n")
      .split("\n").map((line) => line.trim()).join("\n").trim();
  return normalise(script) === normalise(SHELLCHECK_TEMPLATE_SCAN);
}
