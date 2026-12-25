// Shared fake of the GitHub issue API for the fleet audit template tracking
// jobs (Issue #5717). Needs bash and jq on PATH, as CI provides.

/**
 * A stateful fake of the GitHub issue API the track step uses (and, for the
 * npm job, `gh api advisories/<id>` read from the advisories directory). It keeps the
 * repository's issues in state.json, validates every invocation against the
 * rules of `gh issue` (the repository flag, known verbs and flags, a body for
 * a write, an existing open issue to edit, comment on or close) and applies
 * creates, edits, comments and closes. A write it rejects exits non-zero and
 * changes nothing; so does any write while `reject-writes` exists.
 */
export const FAKE_GH = `#!/usr/bin/env bash
dir="$(dirname "$(dirname "$0")")"
state="$dir/state.json"
fail() { echo "gh: $*" >&2; exit 1; }
if [ "$1" = "api" ]; then
  # GET advisories/<GHSA id>: the advisory's JSON, else GitHub's 404 and exit 1.
  case "$2" in advisories/GHSA-*) ;; *) fail "unsupported api path: $2";; esac
  file="$dir/advisories/\${2#advisories/}.json"
  [ -f "$file" ] || fail "HTTP 404: Not Found ($2)"
  cat "$file"; exit 0
fi
if [ "$1" = "repo" ]; then
  [ "$*" = "repo view example/repo --json visibility --jq .visibility" ] || fail "unsupported repo call: $*"
  cat "$dir/visibility"; exit 0
fi
[ "$1" = "issue" ] || fail "unsupported command: $1"
verb="\${2:-}"; shift 2
number=""; title=""; body=""; have_body=0; comment=""; have_comment=0
repo=""; list_state=""; list_limit=""; list_json=""
if [ "$verb" != "list" ] && [ "$verb" != "create" ]; then
  number="\${1:-}"; shift || true
  case "$number" in ''|*[!0-9]*) fail "issue number required for $verb";; esac
fi
while [ $# -gt 0 ]; do
  case "$1" in
    --repo) repo="$2"; shift 2;;
    --title) title="$2"; shift 2;;
    --body) body="$2"; have_body=1; shift 2;;
    --body-file) [ "$2" = "-" ] || fail "only --body-file - is supported"; body="$(cat)"; have_body=1; shift 2;;
    --comment) comment="$2"; have_comment=1; shift 2;;
    --state) list_state="$2"; shift 2;;
    --limit) list_limit="$2"; shift 2;;
    --json) list_json="$2"; shift 2;;
    *) fail "unknown flag: $1";;
  esac
done
[ "$repo" = "example/repo" ] || fail "--repo example/repo is required"
issue_open() {
  jq -e --argjson n "$number" 'any(.issues[]; .number == $n and .state == "open")' "$state" >/dev/null ||
    fail "issue #$number is not an open issue"
}
write() { [ ! -e "$dir/reject-writes" ] || fail "HTTP 403: writes are rejected"; }
update() { jq "$@" "$state" > "$state.new" && mv "$state.new" "$state"; }
case "$verb" in
  list)
    [ "$list_state" = "open" ] && [ "$list_limit" = "1000" ] && [ "$list_json" = "number,body,author" ] ||
      fail "list needs --state open --limit 1000 --json number,body,author"
    jq -c '[.issues[] | select(.state == "open") | {number, body, author}]' "$state";;
  create)
    write
    [ -n "$title" ] && [ "$have_body" = 1 ] && [ -n "$body" ] || fail "create needs a title and a body"
    update --arg t "$title" --arg b "$body" \\
      '.issues += [{number: .next, title: $t, body: $b, state: "open", author: {login: "app/github-actions"}, comments: []}] | .next += 1';;
  edit)
    write; issue_open
    [ "$have_body" = 1 ] && [ -n "$body" ] || fail "edit needs a body"
    update --argjson n "$number" --arg b "$body" '(.issues[] | select(.number == $n) | .body) = $b';;
  comment)
    write; issue_open
    [ "$have_body" = 1 ] && [ -n "$body" ] || fail "comment needs --body"
    update --argjson n "$number" --arg b "$body" '(.issues[] | select(.number == $n) | .comments) += [$b]';;
  close)
    write; issue_open
    [ "$have_comment" = 1 ] || fail "close needs --comment here"
    update --argjson n "$number" --arg c "$comment" '(.issues[] | select(.number == $n)) |= (.state = "closed" | .comments += [$c])';;
  *) fail "unsupported issue command: $verb";;
esac
`;

export interface Issue {
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  author: { login: string };
  comments: string[];
}
