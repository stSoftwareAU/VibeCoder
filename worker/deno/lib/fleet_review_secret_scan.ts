/**
 * Deterministic secret-exposure scan for fleet and Dependabot PR review
 * (Issue #5863).
 *
 * Reads a unified diff and reports the blocking findings named by
 * `CODING-STANDARDS.md` "Never expose a secret, widen its scope or add test
 * start-up code":
 *
 * - under `.github/workflows/` or `.github/actions/` (any depth), on ADDED
 *   lines:
 *   - a secret read: a `secrets.NAME` or `secrets[...]` reference inside a
 *     `${{ }}` expression (each span runs from `${{` to the next `}}`), other
 *     than a literal `GITHUB_TOKEN` key; a `secrets[...]` key that is not a
 *     quoted literal is a read chosen at run time and counts; so do
 *     `toJSON(secrets)` and a `secrets: inherit` line;
 *   - an outbound network call whose hosts are not all package hosts (a
 *     loopback host, `localhost`, `127.x.x.x` or `[::1]`, never leaves the
 *     runner and is allowed), or whose host cannot be read (fail closed). A
 *     host is the authority of a URL under any scheme except `file://`, or a
 *     quoted host-name, bare or bracketed IPv6 (`[2001:db8::1]:443`) or IPv4
 *     literal that is an argument of a function call or the value of an
 *     assignment, plus a quoted or unquoted shell assignment or positional
 *     argument (`shellLiteralProblem`), independent of the program name.
 *     `hostLiteralsIn` reads quoted literals inside call parentheses, so
 *     `FTP('evil.example')` counts; a call opened on an earlier
 *     code row of the same hunk counts too, and so does a `)` with no opener in
 *     the hunk, which is taken to close a call opened above it
 *     (`openCallsAtRowStarts`); a literal after `=` in an assignment
 *     (`h = 'evil.example'`, `h := ...`) counts when the name before the `=`
 *     ends in a word character or `]`, so a single `=` whose left side is
 *     quoted (`[ "$X" = "a.example" ]`) is a comparison, not an assignment, and
 *     `==`, `!=`, `<=` and `>=` are never assignments. Shell comparisons
 *     (`[`, `[[`, `test`) are not positional destinations. A literal whose last
 *     label is one of a fixed list of file extensions (`FILE_EXTENSIONS`:
 *     `.json`, `.yaml`, `.html` and others, each three or more letters), such as
 *     `"deno.json"`, is a file name; a last label of two or more letters, or a
 *     punycode `xn--` label, that is not listed is read as a host, so `"x.sh"`,
 *     `"x.zip"` and `"evil.xn--p1ai"` fire (fail closed); a last label with a
 *     digit or hyphen (`x.mp4`, `x.7z`) or a single letter (`main.c`) is not;
 *     the first
 *     literal of `require(`, `import(`, `__import__(` or
 *     `importlib.import_module(` is a module specifier and is not read; a
 *     host-shaped dotted argument such as `getInput('node.version')` fires,
 *     since the scan cannot tell a config key from a host: fail closed.
 *     Shell arguments such as `dotnet test "MyApp.Tests"` or `grep "foo.bar"`
 *     carry the same ambiguity and fire. Known non-target option values,
 *     redirections and trailing comments are not positional arguments;
 *     unknown options leave the following word positional. Host assignments
 *     (`HOST=evil.example`, including declaration built-ins) count before
 *     command prefixes are discarded. The shell literal reader treats closed
 *     GitHub expressions as opaque runtime values, and an unclosed span fails
 *     closed. Quoted call-argument reads above still apply. A literal only adds
 *     a finding and never clears one: a network command whose URL cannot be
 *     read still fails closed. A network
 *     command word (below) or an interpreter network API
 *     (`INTERPRETER_NETWORK`) is judged; so is any shell or script row (a row
 *     with no YAML key, whose key is `run` or `script`, or inside a `run` or
 *     `script` block) that names such a
 *     host, whatever it calls, unless every command on it is `echo` or
 *     `printf` (a row that names no command, such as a bare `HOST="x"`, is
 *     code, so an assigned host on it is judged). Comments and value rows
 *     (`name:`, `uses:`, `url:` under
 *     `environment:`, `env:` values …) are not shell code. Every line of a
 *     visible block scalar owned by `run` or `script` is a shell or script row,
 *     key-shaped or not (an object-literal property, a label line; Issue
 *     #5965). Otherwise a key-less row is shell unless the nearest opener above
 *     it in the hunk (`key: |` or `key: >` at a shallower indent) is another
 *     key's (`body: |`, an `env:` variable); with no opener visible (the hunk
 *     starts mid-block) a key-less row is shell, so the scan fails closed, and
 *     a key-shaped row is read as a YAML key. The command words are
 *     `curl`, `wget`, `Invoke-WebRequest`, `iwr`, `Invoke-RestMethod`, `irm`,
 *     `nc`, `ncat`, `netcat`, `ssh`, `scp`, `sftp`, `ftp`, `telnet`, `socat`,
 *     `dig` and `nslookup`. The last eight are host-only tools
 *     (`HOST_ONLY_COMMANDS`): a row that runs one still fails closed,
 *     whatever host literals or URLs it also names. Each is
 *     recognised only as the command word of a
 *     shell segment (split at `;`, `&`, `|`, `(`, backtick and `$(`), after
 *     any of the prefixes `sudo`, `xargs`, `exec`, `time`, `timeout`, `nice`,
 *     `if`, `elif`, `while`, `until`, `!`, `{`, `then`, `do`, `else`,
 *     `command`, `nohup`, `env`, and the shells `bash`, `sh`,
 *     `zsh`, `pwsh` and `powershell` (each optionally followed by its `-c` /
 *     `-Command` flag). Leading and trailing quotes are stripped from each
 *     word, so `bash -c "curl https://evil.example"` is read as a `curl`. A
 *     proxy variable (`http_proxy`, `https_proxy` or `all_proxy`, in any case)
 *     assigned in front of a network command, or after `env`, is judged as a
 *     `--proxy` value is; an empty value names no proxy;
 *   - in a deployment workflow under `.github/workflows/` only (one whose file
 *     name matches deploy, release or publish, or whose hunks show an
 *     `environment:` row; rows outside the hunks are not seen), an added
 *     `push` trigger that names a branch other than the default branch (inline,
 *     as items under `branches:`, as rows of a multi-line flow sequence under
 *     `branches:` (`[`, `main,`, `dev,`, `]`), or as a one-row flow mapping
 *     such as `push: { branches: [dev] }`; quotes stripped), that carries
 *     `branches-ignore:`, or that shows neither `branches:` nor `tags:` (a
 *     `push` whose children run past the hunk is flagged, fail closed). `on:`
 *     may be quoted (`"on":`, `'on':`), may be a block list (`- push`, a push
 *     on every branch) or a one-row flow mapping (`on: { push: { … } }`, whose
 *     `push` value is judged as above; `{ push: null }` and `{ push }` have no
 *     filter). A `push` whose `on:` parent is not in the hunk is taken as the
 *     trigger, since `push` is a trigger key only under `on:`; with no visible
 *     parent only a bare `push:` or a flow mapping is judged, so `with: push:
 *     true` is not. An added scalar list item naming another branch, with no
 *     ancestor key visible above it in the hunk (or only `branches` /
 *     `branches-ignore` with no parent above), is flagged because its parent
 *     key is outside the diff context and a push branch cannot be ruled out. A
 *     row counts as moved only when a removed row with the same trimmed text
 *     had the same key path (the chain of ancestor keys visible in its hunk),
 *     so `dev` moved from `pull_request.branches` to `push.branches` is new.
 *     A branch is the default only when it equals the repository's default
 *     branch (`defaultBranch`, read by the gate) exactly (case-sensitive),
 *     so a case variant of the default branch is reported (fail closed); when GitHub returned no default-branch ref
 *     (`null`) no branch is the default, so every named branch is reported
 *     (fail closed);
 *   - a repository or organisation secret write: `gh secret set` without
 *     `--env`/`-e`, or with `--org`/`-o` (`--user`/`-u` is user scope, not
 *     judged), or a `gh api` write to a secrets path. The `gh` words are read
 *     through `canonicaliseGhArgs`, so the endpoint (percent-escapes decoded,
 *     repeated slashes collapsed), the effective method (the last `-X`, else
 *     POST when fields or a body are given, else GET) and the spellings
 *     `-iXPUT` and `-X=PUT` are read as gh reads them; a PUT or POST is a
 *     write and a GET is a read. A secrets path is `(actions|dependabot|
 *     codespaces)/secrets/<name>` under `repos/<owner>/<repo>/` or
 *     `orgs/<org>/`; `user/codespaces/secrets` (user scope) and
 *     `environments/<env>/secrets/` are not one. `gh secret set` skips the
 *     value of its value flags other than `--env` and `--org` (`-a/--app`,
 *     `-b/--body`, `-f/--env-file`, `-r/--repos`, `-v/--visibility`), so a
 *     value that looks like a flag (`--body -eprod`) is not read as one. A code
 *     row that names such a URL on any host (`curl -X PUT https://…/actions/
 *     secrets/X`) is the same write. A `gh`, `curl` or `wget` command naming
 *     it is read by the method it sends (`gh` as above; `curl` and `wget` send
 *     GET unless a method, a body or an upload is given), and any other row
 *     is a write unless every method it names is GET or HEAD (fail closed);
 *   - an `actions/upload-artifact` step whose `path:` carries `GITHUB_ENV` or
 *     a file a step wrote secret or environment data into. The step and the
 *     written files are assembled from every new-side line the hunks show
 *     (added and context); the step is flagged when its `uses:` or `path:`
 *     rows are added, or when a written file it uploads comes from an added
 *     line. An inline `- run: env > f` row is read as its shell command, the
 *     same as a `run: |` block line. Lines outside the hunks are not seen, so
 *     a step or a write the diff does not show is not judged;
 * - a NEW test start-up file (`isTestStartupFile`) whose start-up code reads
 *   the environment or makes network calls. An edited test file is not
 *   judged by this rule: the rule is about new test files.
 *
 * "Added" means added: an added line whose trimmed text equals a removed
 * line's trimmed text in the same file (re-indented or moved) is not a new
 * secret read or network call. A changed line is still judged. A file whose
 * path git quoted cannot be read; under `.github/` or when it looks like a
 * test file it is a blocking finding (fail closed).
 *
 * The fleet reviewer (`gate.ts` computes it, `post.ts` applies it through
 * `applyDummyTestScan`) treats every finding as blocking whatever the model
 * said. Package hosts are the `registry` and `github` hosts of
 * `BUILTIN_EGRESS_RULES` (exact match); loopback hosts are allowed as well.
 * No regular expression in this module
 * has two quantifiers that can match the same characters with only optional
 * tokens between them; `${{ }}` spans and quote trimming use index loops.
 *
 * Every bypass found in review is added to
 * `tests/fixtures/fleet_secret_scan_corpus.json` in the PR that fixes it;
 * `tests/fleet_review_secret_scan_corpus_test.ts` checks each row and fails
 * when this scanner passes a probe the base branch's scanner blocks (Issue
 * #6278, CODING-STANDARDS.md "Bypass corpus").
 *
 * Australian English throughout.
 *
 * @module
 */

import { parseHunks } from "./dummy_test_scan.ts";
import type { Hunk } from "./dummy_test_scan.ts";
import { BUILTIN_EGRESS_RULES } from "./egress_allowlist.ts";
import {
  canonicaliseGhArgs,
  canonicaliseGhEndpoint,
} from "./gh_argv_canonical.ts";
import { normaliseGhArgs } from "./gh_flag_parser.ts";
import { inlineSafe } from "./review_checklists.ts";
import { WORKFLOW_SPECS } from "./workflow_definitions.ts";
import { redactSecrets } from "./secret_redaction.ts";
import {
  envDataUploadReason,
  SECRET_ON_COMMAND_ADVICE,
  secretWrittenFiles,
  TOJSON_SECRETS,
  unquote,
} from "./secret_exposure_text.ts";
import {
  commandIndex,
  removeQuotes,
  shellCommands,
  wrapperEnd,
} from "./shell_command_words.ts";
import {
  isTestStartupFile,
  scanTestStartupCode,
} from "./test_startup_code_scanner.ts";
import type { ScanMeter } from "./markdown_code_spans.ts";

export interface SecretExposureFinding {
  file: string;
  line: number;
  problem: string;
  fix: string;
}

export interface SecretExposureScan {
  findings: SecretExposureFinding[];
}

/** Bound, so a huge diff cannot produce an unreadable review. */
export const MAX_SECRET_EXPOSURE_FINDINGS = 25;

const RULE_REF =
  'a blocking finding under CODING-STANDARDS.md "Never expose a secret, widen its scope or add test start-up code"';

const PACKAGE_HOSTS: ReadonlySet<string> = new Set(
  BUILTIN_EGRESS_RULES
    .filter((r) => r.purpose === "registry" || r.purpose === "github")
    .map((r) => r.host.toLowerCase()),
);

const WORKFLOW_PATH = /^\.github\/(?:workflows|actions)\//;
const SECRET_DOT = /\bsecrets\.([A-Za-z_][A-Za-z0-9_-]*)/gi;
const SECRET_BRACKET = /\bsecrets\s*\[/gi;
const SECRETS_INHERIT = /^\s*secrets:\s*inherit\b/;
/**
 * A URL's scheme (group 1) and authority (group 2) under any scheme; `hostsIn`
 * skips `file://`. The scheme is at most 32 characters, so each start position
 * costs a bounded walk and the scan stays linear. A scheme run that is longer
 * than that is read from its last 32 characters, which fails closed.
 */
const URL_AUTHORITY = /([a-z][a-z0-9+.-]{0,31}):\/\/([^\s/"'`\\)<>?#]*)/gi;
const CONFIG_KEY_BOUNDARY = /[\s"'`]/;
const CONFIG_VARIABLE = /^[a-z][a-z0-9-]*$/i;
/** Ends a config key word; an equals sign after user info starts its value. */
const CONFIG_KEY_END = /[\s"'`\\)=;|&<>#,]/;
/** Quote characters and backslash escapes the shell removes from a key word. */
const KEY_WORD_QUOTING = /["']|\\(.)/g;
/** A character that joins on to a key word after a closing quote. */
const KEY_WORD_CONTINUES = /[A-Za-z0-9_.\/$"'{}~@%+-]/;
/** Splits a row into the words a URL can sit in (whitespace, quotes, backticks). */
const URL_TOKEN_SPLIT = /[\s"'`]+/;
/** The start of a URL under any scheme (see `URL_AUTHORITY`); `walkedSecretsUrl` skips `file://`. */
const URL_SCHEME = /[a-z][a-z0-9+.-]{0,31}:\/\//gi;
/** A character that ends a URL's authority, or the word the URL is in. */
const AUTHORITY_END = /[\s/?#]/;
const URL_PATH_END = /[?#)]/;
/** A quoted literal over this many characters is not read as a host. */
const MAX_HOST_LITERAL = 253;
const PORT_SUFFIX = /^\d{1,5}$/;
const IPV4_LITERAL = /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;
const HOST_LABEL = /^[a-z0-9][a-z0-9-]*$/;
/**
 * A last label: two or more letters, or a punycode `xn--` label, at most 63
 * characters in all. The alternatives start with different characters, so the
 * match is linear.
 */
const HOST_TLD = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;
/** A bare IPv6 address as a quoted literal writes it: hex digits and colons. */
const IPV6_BARE = /^[0-9a-f:]+$/;
/** A bracketed IPv6 address as a URL writes it, with an optional port: `[::1]:443`. */
const IPV6_BRACKETED = /^\[([0-9a-f:]+)\](?::\d{1,5})?$/;
/**
 * A scheme the base's `https?://` reader also matched: one that ends in `http`
 * or `https` (`https`, `git+https`). A host under such a scheme can clear a
 * network call's verdict, as it could on the base.
 */
const HTTP_SCHEME_END = /https?$/;
/** One IPv6 group: one to four hex digits. */
const IPV6_GROUP = /^[0-9a-f]{1,4}$/;
/**
 * File extensions (each three or more letters) that mark a literal as a
 * file name. A literal whose last label is in this fixed set is not read as a
 * host; any other last label that `HOST_TLD` accepts (two or more letters, or a
 * punycode `xn--` label), such as an unlisted `.zip`, `.sh` or `.md`, is read
 * as a host.
 */
const FILE_EXTENSIONS: ReadonlySet<string> = new Set([
  "json",
  "jsonc",
  "lock",
  "toml",
  "yml",
  "yaml",
  "mdx",
  "txt",
  "html",
  "htm",
  "css",
  "scss",
  "mjs",
  "cjs",
  "mts",
  "cts",
  "tsx",
  "jsx",
  "bash",
  "zsh",
  "java",
  "cpp",
  "hpp",
  "php",
  "lua",
  "sql",
  "xml",
  "csv",
  "tsv",
  "log",
  "sarif",
  "cfg",
  "ini",
  "conf",
  "env",
  "pem",
  "crt",
  "sig",
  "asc",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "svg",
  "ico",
  "webp",
  "pdf",
  "tgz",
  "zst",
  "tar",
  "wasm",
  "out",
  "bin",
  "exe",
  "dll",
  "deb",
  "rpm",
  "whl",
  "jar",
  "sum",
  "mod",
  "patch",
  "diff",
  "gradle",
  "properties",
]);
/**
 * A canonical path of the repository or organisation secret endpoints: Actions,
 * Dependabot and Codespaces secrets under `repos/<owner>/<repo>/` or
 * `orgs/<org>/`. Group 1 is the `/` before a secret name, or empty at the end.
 * `user/codespaces/secrets` and `environments/<env>/secrets` do not match.
 */
const SECRETS_PATH =
  /^(?:repos\/[^/]+\/[^/]+|orgs\/[^/]+)\/(?:actions|dependabot|codespaces)\/secrets(\/|$)/i;
const HOST_SHAPE = /^[a-z0-9][a-z0-9.-]*$/;
/** Loopback never leaves the runner, so a call to it is not outbound. */
const LOOPBACK_HOST = /^(?:localhost|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|\[::1\])$/;
const YAML_PREFIX = /^\s*(?:-\s+)?/;
const YAML_RUN_PREFIX = /^\s*(?:-\s+)?run:[ \t]*/;
const YAML_KEY = /^([A-Za-z_][A-Za-z0-9_-]*):(?:\s|$)/;
/** The trigger walk's key: YAML_KEY with an optional matching quote (`"on":`). */
const TRIGGER_KEY = /^(["']?)([A-Za-z_][A-Za-z0-9_-]*)\1:(?:\s|$)/;
const SEGMENT_SPLIT = /[;&|(`]|\$\(/;
const WORD_SPLIT = /\s+/;
const BLOCK_SCALAR = /^[|>][-+]?$/;
const LIST_DASH = /^-\s+/;
const LIST_ITEM = /^\s*-(?:\s|$)/;
const NO_VARS: ReadonlySet<string> = new Set();
const QUOTED_PATH_RISK = /\.github\/|test|spec|conftest|setup/i;
/**
 * Host-only network tools retain their fail-closed verdict, whatever host
 * literals or URLs the row also names.
 */
const HOST_ONLY_COMMANDS: ReadonlySet<string> = new Set([
  "ssh",
  "scp",
  "sftp",
  "ftp",
  "telnet",
  "socat",
  "dig",
  "nslookup",
]);
const NETWORK_COMMANDS: ReadonlySet<string> = new Set([
  "curl",
  "wget",
  "invoke-webrequest",
  "iwr",
  "invoke-restmethod",
  "irm",
  "nc",
  "ncat",
  "netcat",
  ...HOST_ONLY_COMMANDS,
]);
/** A network command's options, read by `targetsOf` to find its targets. */
interface TargetOptions {
  /** Options whose value names where the call goes (a URL, proxy, resolve override, config or URL-list file). */
  target: ReadonlySet<string>;
  /** Options that take a value that is not a target. */
  value: ReadonlySet<string>;
  /** PowerShell style: `-Name value` or `-Name:value`, matched case-insensitively. */
  powershell: boolean;
}

/** The option names in a space-separated list. */
const optionSet = (names: string): ReadonlySet<string> =>
  new Set(names.split(" "));

const CURL_OPTIONS: TargetOptions = {
  target: optionSet(
    "-x -K --url --proxy --preproxy --proxy1.0 --socks4 --socks4a --socks5 " +
      "--socks5-hostname --resolve --connect-to --config --doh-url --dns-servers",
  ),
  value: optionSet(
    "-A -b -c -C -d -D -e -E -F -H -m -o -P -Q -r -t -T -u -U -w -X -y -Y -z " +
      "--output --output-dir --header --proxy-header --data --data-raw " +
      "--data-binary --data-urlencode --data-ascii --json --request --user " +
      "--user-agent --referer --cookie --cookie-jar --write-out --form " +
      "--form-string --retry --retry-delay --retry-max-time --max-time " +
      "--connect-timeout --cacert --capath --cert --cert-type --key --key-type " +
      "--upload-file --continue-at --range --time-cond --limit-rate " +
      "--dump-header --max-filesize --max-redirs --proto --proto-redir " +
      "--oauth2-bearer --proxy-user --speed-limit --speed-time " +
      "--expect100-timeout --keepalive-time --trace --trace-ascii --stderr " +
      "--variable --etag-save --etag-compare --tls-max --ciphers " +
      "--pinnedpubkey --unix-socket --interface --netrc-file --aws-sigv4 " +
      "--rate --parallel-max --happy-eyeballs-timeout-ms",
  ),
  powershell: false,
};
const WGET_OPTIONS: TargetOptions = {
  target: optionSet("-i -e --input-file --execute"),
  value: optionSet(
    "-O -o -a -P -U -t -T -w -Q -l -A -R -D -I -X -B " +
      "--output-document --output-file --append-output --directory-prefix " +
      "--user-agent --tries --timeout --wait --waitretry --quota --level " +
      "--accept --reject --domains --exclude-domains --include-directories " +
      "--exclude-directories --base --header --user --password --http-user " +
      "--http-password --post-data --post-file --body-data --body-file " +
      "--method --load-cookies --save-cookies --ca-certificate " +
      "--ca-directory --certificate --private-key --limit-rate " +
      "--read-timeout --connect-timeout --dns-timeout --cut-dirs --referer " +
      "--progress --default-page --max-redirect",
  ),
  powershell: false,
};
const POWERSHELL_OPTIONS: TargetOptions = {
  target: optionSet("-uri -proxy"),
  value: optionSet(
    "-outfile -method -headers -body -contenttype -useragent -timeoutsec " +
      "-maximumretrycount -retryintervalsec -credential -infile -websession " +
      "-sessionvariable -maximumredirection -certificate " +
      "-certificatethumbprint -form -transferencoding -authentication -token " +
      "-custommethod -erroraction -proxycredential -connectiontimeoutseconds " +
      "-operationtimeoutseconds -httpversion",
  ),
  powershell: true,
};
const NETCAT_OPTIONS: TargetOptions = {
  target: optionSet("-x"),
  value: optionSet("-w -p -s -i -q -X"),
  powershell: false,
};
/** The option table of each network command that takes a target (not a host-only tool). */
const TARGET_OPTIONS: ReadonlyMap<string, TargetOptions> = new Map<
  string,
  TargetOptions
>([
  ["curl", CURL_OPTIONS],
  ["wget", WGET_OPTIONS],
  ["invoke-webrequest", POWERSHELL_OPTIONS],
  ["iwr", POWERSHELL_OPTIONS],
  ["invoke-restmethod", POWERSHELL_OPTIONS],
  ["irm", POWERSHELL_OPTIONS],
  ["nc", NETCAT_OPTIONS],
  ["ncat", NETCAT_OPTIONS],
  ["netcat", NETCAT_OPTIONS],
]);
/** A command with no known options: every word is a positional target, so it fails closed. */
const NO_TARGET_OPTIONS: TargetOptions = {
  target: new Set<string>(),
  value: new Set<string>(),
  powershell: false,
};
/** Shell commands that only print: a URL named on a row of these is not a call. */
const ECHO_COMMANDS: ReadonlySet<string> = new Set(["echo", "printf"]);
/**
 * Interpreter network APIs (Python, Node, `actions/github-script`, Ruby,
 * PowerShell .NET, bash `/dev/tcp`): a call made from `python -c`, `node -e`
 * or a `script:` body never starts with a network command word.
 */
const INTERPRETER_NETWORK =
  /\bfetch\s*\(|\burllib\b|\brequests\.[A-Za-z_]+\s*\(|\bhttpx?\.|\bhttps?\.(?:get|request)\s*\(|\bXMLHttpRequest\b|\baxios\b|\bNet::HTTP\b|\bsocket\.(?:socket|create_connection)\b|\bnet\.connect\b|\bWebClient\b|\/dev\/(?:tcp|udp)\//;
/**
 * Workflow and action keys whose values are labels or references, never code:
 * an interpreter API named there (`name: Check urllib`) is not a call.
 */
const METADATA_KEYS: ReadonlySet<string> = new Set([
  "name",
  "description",
  "id",
  "uses",
  "if",
  "title",
  "author",
]);
/** A deployment job's `environment:` key (a list item or a plain key). */
const ENVIRONMENT_KEY = /^(?:-\s+)?environment\s*:/;
const COMMAND_PREFIXES: ReadonlySet<string> = new Set([
  "sudo",
  "xargs",
  "exec",
  "time",
  "timeout",
  "nice",
  "if",
  "elif",
  "while",
  "until",
  "!",
  "{",
  "then",
  "do",
  "else",
  "command",
  "nohup",
  "env",
]);
const SHELLS: ReadonlySet<string> = new Set([
  "bash",
  "sh",
  "zsh",
  "pwsh",
  "powershell",
]);
const SHELL_COMMAND_FLAGS: ReadonlySet<string> = new Set(["-c", "-command"]);
/** An inline shell variable assignment (`NAME=value`), which is not a command. */
const SHELL_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
/** A variable that names the proxy a network command sends its call through. */
const PROXY_ASSIGNMENT = /^(?:https?|all)_proxy=/i;
const UPLOAD_ARTIFACT = /\buses:\s*['"]?actions\/upload-artifact\b/;
const PATH_KEY = /^(\s*)path:([^\n]*)/;
const ITEM_MARK = /^\s*-(?:\s+|$)/;
const DEPLOY_NAME = /deploy|release|publish/i;
const SECRET_WRITE_METHODS: ReadonlySet<string> = new Set(["PUT", "POST"]);
/** HTTP methods that only read; a direct REST call naming only these writes nothing. */
const READ_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD"]);
/**
 * An explicit HTTP method on a code row: `-X`/`--request`/`--method`, or a
 * `method` key or argument (`fetch(url, { method: "GET" })`,
 * `requests.request(method="GET", …)`). Group 1 is the method.
 */
const EXPLICIT_METHOD =
  /(?:(?:^|\s)(?:-X\s*|--(?:request|method)[=\s]+)|\bmethod['"]?\s*[:=]\s*)['"]?([A-Za-z]+)\b/g;
/**
 * The secrets endpoint's public encryption key. It holds no secret and accepts
 * only GET (secret names cannot contain `-`), so neither a `gh api` call nor a
 * direct REST call naming it writes a secret.
 */
const SECRETS_PUBLIC_KEY = /\/secrets\/public-key\/?$/i;
/**
 * `gh secret set` flags that take a value, other than `-e/--env` and
 * `-o/--org` (which the scope check reads): the next word is their value.
 */
const SECRET_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-a",
  "--app",
  "-b",
  "--body",
  "-f",
  "--env-file",
  "-r",
  "--repos",
  "-v",
  "--visibility",
]);
const NON_DEFAULT_BRANCH =
  "Deployment trigger on a non-default branch added to a workflow";
const NO_FILTER =
  "a `push` trigger with no `branches` or `tags` filter runs on every branch";
const DEPLOY_FIX =
  "Keep deployment workflows on `push` to the default branch only.";
const SCOPE_FIX =
  "Write the secret into a default-branch-only Environment (`gh secret set NAME --env <environment>`), or ask the owner to set it out of band.";

interface Row {
  text: string;
  line: number;
  added: boolean;
}

interface LogicalRow extends Row {
  /** At least one of the joined added lines is not a moved line. */
  fresh: boolean;
}

const indentOf = (text: string) => text.length - text.trimStart().length;

/** Every new-side row of a hunk (added and context). */
function newSideRows(hunk: Hunk): Row[] {
  return hunk.lines.map((l) => ({
    text: l.text,
    line: l.line,
    added: l.added,
  }));
}

/**
 * Shell text of new-side rows for the shared shell helpers. An inline
 * `- run: env > f` row carries its command after the YAML key, so the key is
 * dropped (and a wholly quoted scalar unquoted); other rows are kept as is.
 */
function shellTextOf(rows: Row[]): string {
  return rows.map((r) => {
    const m = YAML_RUN_PREFIX.exec(r.text);
    return m ? unquote(r.text.slice(m[0].length)) : r.text;
  }).join("\n");
}

/**
 * An added row quoted in a finding. Findings are posted in a GitHub review, so
 * the row is redacted before it is flattened and truncated.
 */
function snippet(text: string): string {
  return inlineSafe(redactSecrets(text), 160);
}

const isQuote = (c: string | undefined) => c === '"' || c === "'";

/** The word without its leading and trailing quote runs (no regex). */
function trimQuotes(word: string): string {
  let start = 0;
  let end = word.length;
  while (start < end && isQuote(word[start])) start++;
  while (end > start && isQuote(word[end - 1])) end--;
  return word.slice(start, end);
}

/** An old-side row of a hunk: a context row or a removed one. */
interface OldRow {
  text: string;
  removed: boolean;
}

/**
 * The old-side rows of every hunk, by file. `parseHunks` keeps only new-side
 * lines, so this walks the hunks itself, counting old and new rows so a
 * removed line that starts `--` is not read as a file header.
 */
function oldSideHunksByFile(diff: string): Map<string, OldRow[][]> {
  const out = new Map<string, OldRow[][]>();
  const rows = diff.split("\n");
  let file = "";
  let i = 0;
  const count = (token: string | undefined) => {
    const comma = token === undefined ? -1 : token.indexOf(",");
    return comma < 0 ? 1 : Number(token!.slice(comma + 1));
  };
  while (i < rows.length) {
    const row = rows[i]!;
    i++;
    if (row.startsWith("+++ ")) {
      const path = row.slice(4).trim();
      file = path === "/dev/null"
        ? ""
        : path.startsWith("b/")
        ? path.slice(2)
        : path;
      continue;
    }
    if (!row.startsWith("@@ -")) continue;
    const tokens = row.slice(3).split(" ");
    let oldLeft = count(tokens[0]);
    let newLeft = count(tokens[1]);
    const hunk: OldRow[] = [];
    while (i < rows.length && (oldLeft > 0 || newLeft > 0)) {
      const r = rows[i]!;
      const mark = r[0];
      if (mark === "\\") {
        i++;
        continue;
      }
      if (mark === "+") {
        newLeft--;
      } else if (mark === "-") {
        oldLeft--;
        hunk.push({ text: r.slice(1), removed: true });
      } else if (mark === " " || r === "") {
        oldLeft--;
        newLeft--;
        hunk.push({ text: r.slice(1), removed: false });
      } else {
        break;
      }
      i++;
    }
    out.set(file, [...(out.get(file) ?? []), hunk]);
  }
  return out;
}

/** The trimmed text of every removed line in a file's old-side hunks. */
function removedTexts(hunks: OldRow[][]): Set<string> {
  return new Set(
    hunks.flatMap((h) => h.filter((r) => r.removed).map((r) => r.text.trim())),
  );
}

/**
 * Whether a removed `environment:` key belonged to a job that survives: the
 * nearest shallower row above it (its job) is kept, or is not in the hunk
 * (fail closed). A job deleted whole, its own key row removed, loses nothing.
 */
function environmentRemovedFromKeptJob(hunks: OldRow[][]): boolean {
  return hunks.some((hunk) =>
    hunk.some((row, i) => {
      if (!row.removed || !ENVIRONMENT_KEY.test(row.text.trim())) return false;
      const indent = indentOf(row.text);
      for (let j = i - 1; j >= 0; j--) {
        const above = hunk[j]!;
        const text = above.text.trim();
        if (text === "" || text.startsWith("#")) continue;
        if (indentOf(above.text) < indent) return !above.removed;
      }
      return true;
    })
  );
}

/** The inner text of every `${{ … }}` span, optionally reporting its whole span. */
function expressionsIn(
  text: string,
  onSpan?: (start: number, end: number) => void,
): string[] {
  const out: string[] = [];
  let from = 0;
  while (from < text.length) {
    const open = text.indexOf("${{", from);
    if (open < 0) break;
    const close = text.indexOf("}}", open + 3);
    const end = close < 0 ? text.length : close;
    out.push(text.slice(open + 3, end));
    from = close < 0 ? text.length : close + 2;
    onSpan?.(open, from);
  }
  return out;
}

/** The secret a `secrets[` at `at` reads: a quoted literal key, or null when dynamic. */
function bracketKey(expr: string, at: number): string | null {
  const rest = expr.slice(at).trimStart();
  const quote = rest[0];
  if (!isQuote(quote)) return null;
  const close = rest.indexOf(quote as string, 1);
  return rest.slice(1, close < 0 ? rest.length : close);
}

/** Secret reads on one line: the offending expression text, or null. */
function secretReadOn(text: string): string | null {
  if (text.trimStart().startsWith("#")) return null;
  if (SECRETS_INHERIT.test(text)) {
    return "`secrets: inherit` passes every secret";
  }
  for (const expr of expressionsIn(text)) {
    if (TOJSON_SECRETS.test(expr)) {
      return "`toJSON(secrets)` serialises every secret";
    }
    for (const s of expr.matchAll(SECRET_DOT)) {
      if ((s[1] as string).toUpperCase() !== "GITHUB_TOKEN") {
        return `reads the stored secret \`${inlineSafe(s[1] as string, 60)}\``;
      }
    }
    for (const s of expr.matchAll(SECRET_BRACKET)) {
      const key = bracketKey(expr, (s.index as number) + s[0].length);
      if (key === null) {
        return "reads a stored secret whose name is chosen at run time (`secrets[...]`)";
      }
      if (key.toUpperCase() !== "GITHUB_TOKEN") {
        return `reads the stored secret \`${inlineSafe(key, 60)}\``;
      }
    }
  }
  return null;
}

/**
 * A host a URL names: `host` is null when it cannot be read, and `http` says
 * whether the URL's scheme ends in http or https (`HTTP_SCHEME_END`).
 */
interface UrlHost {
  host: string | null;
  http: boolean;
}

/** A URL-scoped git config key: its variable name and its whole key span in the row. */
interface ConfigKey {
  variable: string;
  start: number;
  end: number;
  /** The key's final variable could not be read (Issue #6305): refused. */
  unreadable?: true;
  /**
   * The key walk ran out of the shared budget (Issue #6305): refused outright,
   * whatever command its word follows, since a word can hold a second command.
   */
  exhausted?: true;
}

/**
 * Whether the authority that ended at `at` goes on past a backslash there. An
 * escaped quote usually closes a quoted URL (`\"https://a.example\"`), so it
 * continues the authority only when an `@` follows before the authority could
 * end. Any other escaped character continues it, unless that character ends an
 * authority itself (`/`, `?`, `#`, a blank or the end of the text).
 */
function continuesPastBackslash(text: string, at: number): boolean {
  if (text.charAt(at) !== "\\") return false;
  const next = text.charAt(at + 1);
  if (next === "" || AUTHORITY_END.test(next)) return false;
  if (!isQuote(next) && next !== "`") return true;
  for (let i = at + 2; i < text.length; i++) {
    const c = text.charAt(i);
    if (c === "@") return true;
    if (AUTHORITY_END.test(c)) return false;
  }
  return false;
}

/**
 * Hosts a logical line names in a URL (any scheme but `file://`). A bracketed
 * IPv6 host (`[::1]:80`) is read up to its `]`; only loopback and shaped hosts
 * pass, so any other bracketed host stays unreadable. Reading resumes right
 * after each scheme's `://`, so a URL starting inside the matched authority
 * is still read, including after a skipped `file://`. An authority that goes on
 * after a backslash (`continuesPastBackslash`) names a host this pattern did
 * not reach, so its host is unreadable.
 * Workflow rows recognise word-delimited `credential.<url>.<name>` and
 * `http.<url>.<name>` keys: when the variable is in the authority, remove
 * the final `.<name>` and optional `=value` before reading the host. An `=`
 * before user info ends is part of that user info, never an assignment. A key
 * that is already an allowed host is a section name with no variable
 * (`--remove-section credential.https://github.com`), so nothing is removed.
 * Keys whose variable follows a URL path keep their authority unchanged.
 * The final variable, and the first key of each variable ended by `$` or `}`, are
 * recorded independently of authority parsing, and `strippedConfigKeyProblem`
 * judges their values. A later expansion-ended key of the same variable has the
 * same verdict, so skipping it keeps a row of repeats linear. User info is
 * skipped before scanning key boundaries; path expansions before the final
 * variable remain part of the key.
 * Without `configKeys` (network targets), URLs keep their
 * ordinary semantics. Quoted literals are read by `hostLiteralsIn`.
 */
function hostsIn(
  text: string,
  configKeys?: ConfigKey[],
  meter?: ScanMeter,
): UrlHost[] {
  const out: UrlHost[] = [];
  // Issue #6305: the key walks share one step budget, so a row of joined keys
  // (each walking on to the end of the whole word) stays linear. A walk that
  // runs out records its key as exhausted, which is refused outright.
  let walkBudget = 2 * text.length + 4096;
  const lastClose = text.lastIndexOf("}}");
  // `hostsIn` is the pattern's only user and runs synchronously; the walk
  // starts at 0 and ends with `exec` returning null, which resets `lastIndex`.
  URL_AUTHORITY.lastIndex = 0;
  for (;;) {
    const m = URL_AUTHORITY.exec(text);
    if (m === null) break;
    URL_AUTHORITY.lastIndex = m.index + (m[1] as string).length + 3;
    const scheme = (m[1] as string).toLowerCase();
    if (scheme === "file") continue;
    let authority = m[2] as string;
    const firstEquals = authority.indexOf("=");
    const equals = firstEquals > authority.lastIndexOf("@") ? firstEquals : -1;
    if (
      configKeys !== undefined &&
      (scheme.startsWith("credential.") || scheme.startsWith("http.")) &&
      (m.index === 0 || CONFIG_KEY_BOUNDARY.test(text.charAt(m.index - 1)))
    ) {
      const authorityStart = URL_AUTHORITY.lastIndex;
      const hostStart = authorityStart + authority.lastIndexOf("@") + 1;
      let dot = -1;
      const expanded = new Set<string>();
      // Issue #6305: the shell joins a quoted segment (`/"$OWNER".helper`),
      // a backslash escape (`ow\ner.helper`) and a GitHub expression
      // (`/${{ github.repository_owner }}.helper`, blanks included) into the
      // key word, so the walk steps over them to reach the final variable. A
      // quote is transparent unless it closes the quote the key opened in and
      // a word boundary follows. An expression in the last part of the word
      // (after its last dot or slash) hides the variable: that key is
      // recorded as unreadable.
      const opening = text.charAt(m.index - 1);
      let quote: string | null = isQuote(opening) ? opening : null;
      let hidden = false;
      // Records the word after the last dot as a key when it is a readable
      // variable. Called where the key word ends, at `$` and `}`, and where
      // the base scanner ended it before the walk joins on (a closing quote
      // followed by a joining character, a backslash escape), so joining
      // never loses a variable the base read.
      // A walk that runs out of the shared budget gives up: its key is
      // recorded once as unreadable and the walk stops.
      let gaveUp = false;
      const giveUp = (end: number) => {
        if (gaveUp) return;
        gaveUp = true;
        configKeys.push({
          variable: "",
          start: m.index,
          end,
          unreadable: true,
          exhausted: true,
        });
      };
      const record = (end: number, wordEnd: boolean) => {
        if (dot < hostStart || gaveUp) return;
        // Each call rereads the word since the last dot, so it is charged to
        // the shared budget: a row of escapes or empty quotes after one dot
        // stays linear.
        walkBudget -= end - dot;
        if (walkBudget < 0) {
          giveUp(end);
          return;
        }
        if (meter) meter.steps += end - dot;
        const word = text.slice(dot + 1, end).replace(KEY_WORD_QUOTING, "$1");
        if (!CONFIG_VARIABLE.test(word)) return;
        const variable = word.toLowerCase();
        if (!wordEnd && expanded.has(variable)) return;
        // No allowed host is longer, so each check reads a bounded prefix.
        if (equals < 0 && end - hostStart <= MAX_HOST_LITERAL) {
          if (meter) meter.steps += end - hostStart;
          if (allowedHost(text.slice(hostStart, end).toLowerCase())) return;
        }
        configKeys.push({ variable, start: m.index, end });
        if (!wordEnd) expanded.add(variable);
      };
      for (let end = hostStart; end <= text.length; end++) {
        if (meter) meter.steps++;
        if (gaveUp) break;
        if (--walkBudget < 0) {
          giveUp(end);
          break;
        }
        const char = text.charAt(end);
        let wordEnd = end === text.length;
        if (!wordEnd && (char === '"' || char === "'")) {
          if (char === quote) {
            quote = null;
            // Only a character that continues a shell word joins on after
            // the closing quote; anything else (`:`, `]`, a blank) ends it.
            wordEnd = !KEY_WORD_CONTINUES.test(text.charAt(end + 1));
            if (!wordEnd) record(end, false);
          } else {
            // The base ended the key at any quote. A quote that opens here
            // may close a string the key sat in (`"… acme.helper".split()`),
            // and one of the other kind inside a quote may be split on later
            // (`'….helper"store"' | tr '"' '\n'`).
            record(end, false);
            if (quote === null) quote = char;
          }
          if (!wordEnd) continue;
        } else if (!wordEnd && char === "\\" && quote !== "'") {
          const next = text.charAt(end + 1);
          // An escaped quote still ends the key (`\"credential.….helper\"`).
          // Inside double quotes the shell removes a backslash only before
          // `$`, a backtick, `"` or a backslash; any other one stays in the
          // word (printf may read `\n` as a separator), so it ends the key.
          wordEnd = next === "" || next === "`" || isQuote(next) ||
            /\s/.test(next) ||
            (quote === '"' && next !== "$" && next !== "\\");
          if (!wordEnd) {
            record(end, false);
            end++;
            if (next === ".") dot = end;
            if (next === "." || next === "/") hidden = false;
            continue;
          }
        } else if (!wordEnd) {
          wordEnd = CONFIG_KEY_END.test(char);
        }
        if (char === "." || char === "/") hidden = false;
        if (char === ".") dot = end;
        if (!wordEnd && char !== "$" && char !== "}") continue;
        if (!wordEnd && quote === "'" && !text.startsWith("${{", end)) {
          // The base read the variable here too (`'….helper$X'`).
          record(end, false);
          continue;
        }
        // Record expansion-ended variables before later dots can replace them.
        record(end, wordEnd);
        if (wordEnd) {
          if (hidden) {
            configKeys.push({
              variable: "",
              start: m.index,
              end,
              unreadable: true,
            });
          }
          break;
        }
        dot = -1;
        if (text.startsWith("${{", end)) {
          // The search is charged to the shared budget like the walk it
          // skips, and none runs past the row's last `}}`, so a row of
          // unclosed or far-closed expressions stays linear.
          const close = end + 3 <= lastClose ? text.indexOf("}}", end + 3) : -1;
          if (close >= 0) {
            walkBudget -= close - end;
            if (meter) meter.steps += close - end;
            if (walkBudget < 0) {
              giveUp(end);
              break;
            }
          }
          end = close < 0 ? text.length - 1 : close + 1;
          hidden = true;
        }
      }
      // Only authority-suffixed variables affect the host; paths never do.
      if (equals >= 0 || text.charAt(m.index + m[0].length) !== "/") {
        const hostKey = equals < 0 ? authority : authority.slice(0, equals);
        const hostDot = hostKey.lastIndexOf(".");
        const hostSection = equals < 0 &&
          allowedHost(
            hostKey.slice(hostKey.lastIndexOf("@") + 1).toLowerCase(),
          );
        if (
          hostDot >= 0 && !hostSection &&
          CONFIG_VARIABLE.test(hostKey.slice(hostDot + 1))
        ) {
          authority = hostKey.slice(0, hostDot);
        }
      }
    }
    authority = authority.slice(authority.lastIndexOf("@") + 1);
    const close = authority.startsWith("[") ? authority.indexOf("]") : -1;
    const colon = authority.indexOf(":");
    const host = (close >= 0
      ? authority.slice(0, close + 1)
      : colon < 0
      ? authority
      : authority.slice(0, colon)).toLowerCase();
    const shaped = HOST_SHAPE.test(host) || LOOPBACK_HOST.test(host);
    out.push({
      host: shaped && !continuesPastBackslash(text, m.index + m[0].length)
        ? host
        : null,
      http: HTTP_SCHEME_END.test(scheme),
    });
  }
  return out;
}

/**
 * Whether hex digits and colons have the shape of an IPv6 address: eight
 * groups of one to four hex digits, or fewer around a single `::`. A clock
 * time (`08:00:00`) does not.
 */
function isIpv6(text: string): boolean {
  const halves = text.split("::");
  if (halves.length > 2) return false;
  const groups = halves.map((h) => h === "" ? [] : h.split(":"));
  const count = groups.reduce((n, g) => n + g.length, 0);
  if (!groups.every((g) => g.every((x) => IPV6_GROUP.test(x)))) return false;
  return halves.length === 2 ? count <= 7 : count === 8;
}

/**
 * The host a literal (already lowercased) names, without its port, or
 * null when it is not a host: an IPv4 address, a bare IPv6 address (hex digits
 * and colons with the shape `isIpv6` reads, returned in brackets as a URL
 * writes it, so `::1` is `[::1]`, loopback), a bracketed IPv6 address of the
 * same shape (`[2001:db8::1]` or `[2001:db8::1]:443`, returned as
 * `[2001:db8::1]`), or a host name of two or
 * more labels whose last label is a TLD (`HOST_TLD`) and not a file extension.
 * One trailing dot (the
 * absolute form) is dropped.
 */
function hostOfLiteral(literal: string): string | null {
  if (IPV6_BARE.test(literal) && isIpv6(literal)) return `[${literal}]`;
  const bracketed = IPV6_BRACKETED.exec(literal);
  if (bracketed && isIpv6(bracketed[1]!)) return `[${bracketed[1]}]`;
  let host = literal;
  const colon = host.lastIndexOf(":");
  if (colon >= 0 && PORT_SUFFIX.test(host.slice(colon + 1))) {
    host = host.slice(0, colon);
  }
  if (host.endsWith(".")) host = host.slice(0, -1);
  if (IPV4_LITERAL.test(host)) return host;
  const labels = host.split(".");
  if (labels.length < 2 || !labels.every((l) => HOST_LABEL.test(l))) {
    return null;
  }
  const tld = labels[labels.length - 1]!;
  return HOST_TLD.test(tld) && !FILE_EXTENSIONS.has(tld) ? host : null;
}

/** A character that can end a function name (`FTP(`, `connect(`). */
const CALL_NAME_CHAR = /[A-Za-z0-9_]/;

/**
 * For each index of a row, whether it lies inside at least one open call
 * parenthesis: a `(` directly preceded by a word character. Quotes are ignored
 * here, because interpreter code sits inside a shell-quoted string. A `)`
 * closes the innermost open parenthesis, call or not. `openCalls` is the number
 * of call parentheses already open where the row starts (opened on an earlier
 * code row of the hunk); a `)` closes each one like a call opened on this row.
 * Returns the flags and the number of call parentheses still open at the row's
 * end. One pass over the row.
 */
function insideCallAt(
  text: string,
  openCalls = 0,
): { inside: boolean[]; openAtEnd: number } {
  const out = new Array<boolean>(text.length);
  const open: boolean[] = [];
  // The carried calls are the outermost open parentheses, so a `)` reaches
  // them only once this row's own stack is empty. `calls` counts both kinds.
  let carried = openCalls;
  let calls = openCalls;
  for (let i = 0; i < text.length; i++) {
    out[i] = calls > 0;
    const ch = text.charAt(i);
    if (ch === "(") {
      const call = i > 0 && CALL_NAME_CHAR.test(text.charAt(i - 1));
      open.push(call);
      if (call) calls++;
    } else if (ch === ")") {
      if (open.length > 0) {
        if (open.pop()) calls--;
      } else if (carried > 0) {
        carried--;
        calls--;
      }
    }
  }
  return { inside: out, openAtEnd: calls };
}

/** A blank: a space or a tab. */
const isBlank = (c: string) => c === " " || c === "\t";

/** Calls whose first literal argument is a module specifier, not a host. */
const MODULE_CALLS: ReadonlySet<string> = new Set([
  "require",
  "import",
  "__import__",
  "importlib.import_module",
]);
/** A character of a dotted call name (`importlib.import_module`). */
const DOTTED_NAME_CHAR = /[A-Za-z0-9_.]/;

/**
 * Whether the quote at `quote` opens the first argument of a module-loading
 * call (`require('x')`, `import('x')`, `__import__('x')`,
 * `importlib.import_module('x')`): a module specifier names a package, not a
 * host. It reads back over blanks to the `(`, then over the dotted call name,
 * so each opening parenthesis is walked once and the scan stays linear.
 */
function moduleSpecifierAt(text: string, quote: number): boolean {
  let open = quote - 1;
  while (open >= 0 && isBlank(text.charAt(open))) open--;
  if (text.charAt(open) !== "(") return false;
  let start = open;
  while (start > 0 && DOTTED_NAME_CHAR.test(text.charAt(start - 1))) start--;
  return MODULE_CALLS.has(text.slice(start, open));
}

/** The characters that, before a `=`, make it a comparison (`==` and the rest). */
const COMPARISON_LEAD: ReadonlySet<string> = new Set(["=", "!", "<", ">"]);

/** The character an assignment's target ends with: a name, or the `]` of `d["k"]`. */
const ASSIGNMENT_TARGET_END = /[A-Za-z0-9_\]]/;

/**
 * Whether the quote at `quote` opens the value of an assignment: the nearest
 * non-blank character before it is `=`, the character before that `=` is not
 * `=`, `!`, `<` or `>` (a comparison), and the name before the `=` (or before
 * the `:` of `:=`) ends in a word character or `]`. So `[ "$X" = "a.example" ]`,
 * whose left side is quoted, is a comparison, not an assignment. A backslash
 * right before the quote (an escaped quote, `HOST=\"a.example\"`) is skipped.
 * Blanks (spaces and tabs) are walked back over, so each run of blanks is
 * walked once and the scan stays linear.
 */
function assignedAt(text: string, quote: number): boolean {
  let eq = quote - 1;
  if (text.charAt(eq) === "\\") eq--;
  while (eq >= 0 && isBlank(text.charAt(eq))) eq--;
  if (text.charAt(eq) !== "=") return false;
  let end = eq - 1;
  if (COMPARISON_LEAD.has(text.charAt(end))) return false;
  if (text.charAt(end) === ":") end--;
  while (end >= 0 && isBlank(text.charAt(end))) end--;
  return ASSIGNMENT_TARGET_END.test(text.charAt(end));
}

/** A literal host and whether it is an assigned value. */
interface HostLiteral {
  host: string;
  assigned: boolean;
}

/**
 * The hosts a row names as quoted literals (`"…"`, `'…'` or backtick) that are
 * arguments of a function call or the values of an assignment (`assignedAt`).
 * A call argument's opening quote lies inside a call's parentheses, where
 * `openCalls` of them were already open at the row's start, so
 * `FTP('evil.example')` and a tuple inside a call count, while `$(…)`, a bare
 * `( … )` group and `dotnet test "MyApp.Tests"` do not (the shell argument
 * is read separately by `shellLiteralProblem`). The first literal of
 * `require(`, `import(`, `__import__(` or `importlib.import_module(` is a
 * module specifier, not read (the exception applies to calls only). Each quote
 * opens a literal that runs to the next quote of the same kind, so a host quoted
 * inside another literal (`"… ('evil.example') …"`) is read too. An unclosed
 * quote, or a literal over MAX_HOST_LITERAL characters, is skipped. A
 * backslash-escaped quote (`\"a.example\"`) closes at its escaped quote, so the
 * trailing backslashes are dropped before the host is read. One
 * pre-pass for the calls, then one index walk; each literal's span is visited
 * once per quote kind. A literal never clears a finding (see `scanWorkflowHunk`).
 */
function hostLiteralsIn(text: string, openCalls = 0): HostLiteral[] {
  const { inside } = insideCallAt(text, openCalls);
  const out: HostLiteral[] = [];
  for (let i = 0; i < text.length; i++) {
    const quote = text.charAt(i);
    if (quote !== '"' && quote !== "'" && quote !== "`") continue;
    const argument = inside[i] && !moduleSpecifierAt(text, i);
    if (!argument && !assignedAt(text, i)) continue;
    const close = text.indexOf(quote, i + 1);
    if (close < 0 || close - i - 1 > MAX_HOST_LITERAL) continue;
    let end = close;
    while (end > i + 1 && text.charAt(end - 1) === "\\") end--;
    const host = hostOfLiteral(text.slice(i + 1, end).toLowerCase());
    if (host !== null) out.push({ host, assigned: !argument });
  }
  return out;
}

/** A host a network call may name: a package host, or loopback (not outbound). */
const allowedHost = (host: string) =>
  PACKAGE_HOSTS.has(host) || LOOPBACK_HOST.test(host);

function hostLiteralProblem(
  literal: HostLiteral,
  shellArgument = false,
): string {
  const host = inlineSafe(literal.host, 80);
  const source = literal.assigned
    ? `value \`${host}\` assigned to a variable`
    : `${
      shellArgument ? "shell argument" : "quoted call argument"
    } \`${host}\``;
  return `the ${source} ${HOST_LITERAL_HELD} (a file name or config key of that shape is held too, because the scan cannot tell it from a host)`;
}

/** The words {@link hostLiteralProblem} uses, so its fix can be told apart. */
const HOST_LITERAL_HELD = "reads as a host that is not a package host";

const OUTBOUND_CALL_FIX =
  "Remove the network call, or fetch only from a package registry host in the egress allowlist.";

/**
 * Issue #6344: a dotted word read as a host may be a file name, so the fix
 * says how to write one, and keeps the advice for a real host.
 */
const HOST_LITERAL_FIX =
  "If this is a file name, write it as a path (for example `./lcov.info`). " +
  "The scan reports this row at every head until the spelling changes, so a rebuttal does not clear it. " +
  "If it is a host, remove the network call, or fetch only from a package registry host in the egress allowlist.";

let shippedRows: ReadonlyMap<string, ReadonlySet<string>> | undefined;

/**
 * The logical rows of each workflow template VibeCoder ships, by the workflow
 * file it is written to (Issue #6344). A row that exactly equals one of these
 * in that same file is text already reviewed here, so it draws no outbound-call
 * finding. Any other rule, file or spelling is judged as before.
 */
function shippedTemplateRows(): ReadonlyMap<string, ReadonlySet<string>> {
  if (shippedRows !== undefined) return shippedRows;
  const byFile = new Map<string, Set<string>>();
  for (const spec of WORKFLOW_SPECS) {
    const file = `.github/workflows/${spec.suggestedFilename}`;
    const set = byFile.get(file) ?? new Set<string>();
    for (
      const template of [
        spec.template,
        ...Object.values(spec.appTokenTemplates ?? {}),
      ]
    ) {
      const rows = template.split("\n").map((text, i) => ({
        text,
        line: i + 1,
        added: true,
      }));
      for (const row of logicalRows(rows, () => false)) set.add(row.text);
    }
    byFile.set(file, set);
  }
  return shippedRows = byFile;
}

/** A shell command: its lowercased command word and the words after it. */
interface ShellCommand {
  name: string;
  args: string[];
  /** The offset in the body just after the command word (its raw text, quotes included). */
  end: number;
  /** The decoded proxy assignments in front of the command (read only with `assignments`). */
  proxies: string[];
}

/**
 * A segment boundary. `resumes` marks the end of a substitution: the text after
 * it continues the enclosing word, so it is not a new command.
 */
interface SegmentBreak {
  start: number;
  end: number;
  resumes?: boolean;
}

/**
 * Segment boundaries for literal reads. Ordinary quotes and escapes keep
 * delimiters literal; command substitutions still expose the commands inside
 * them, including substitutions inside double quotes, and end at their own
 * closing delimiter. The `&` and `|` of a redirection (`&>`, `>&`, `>|`) are not
 * separators. The older network and secret-command checks keep their existing
 * segment walk.
 */
function* literalSegmentBreaks(body: string): Generator<SegmentBreak> {
  let quote = "";
  let backtickQuote: string | null = null;
  const groups: { quote: string; substitution: boolean }[] = [];
  for (let i = 0; i < body.length; i++) {
    const c = body.charAt(i);
    const before = body.charAt(i - 1);
    if (quote === "'") {
      if (c === "'") quote = "";
    } else if (c === "\\") {
      const next = body.charAt(i + 1);
      if (quote === "" || DOUBLE_QUOTE_ESCAPES.includes(next)) i++;
    } else if (body.startsWith("$(", i)) {
      groups.push({ quote, substitution: true });
      quote = "";
      yield { start: i, end: i + 2 };
      i++;
    } else if (c === "`") {
      const closes = backtickQuote !== null;
      if (backtickQuote === null) {
        backtickQuote = quote;
        quote = "";
      } else {
        quote = backtickQuote;
        backtickQuote = null;
      }
      yield { start: i, end: i + 1, resumes: closes };
    } else if (c === quote) {
      quote = "";
    } else if (quote === "") {
      if (c === "'" || c === '"') quote = c;
      else if (c === ")") {
        const group = groups.pop();
        quote = group?.quote ?? "";
        if (group?.substitution) yield { start: i, end: i + 1, resumes: true };
      } else if (c === "(") {
        // `<( … )` and `>( … )` are process substitutions inside a word.
        groups.push({ quote, substitution: before === "<" || before === ">" });
        yield { start: i, end: i + 1 };
      } else if (
        c === ";" ||
        (c === "&" && before !== ">" && before !== "<" &&
          (body.charAt(i + 1) !== ">" || before === "&")) ||
        (c === "|" && before !== ">")
      ) {
        yield { start: i, end: i + 1 };
      }
    }
  }
}

/** The first boundary at or after `from`; `breaks` are in text order. */
function firstBreakFrom(
  breaks: SegmentBreak[],
  from: number,
): SegmentBreak | undefined {
  let low = 0;
  let high = breaks.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (breaks[mid]!.start < from) low = mid + 1;
    else high = mid;
  }
  return breaks[low];
}

/**
 * The command of each shell segment of a shell text: the first word that is
 * not a prefix (or an option or operand of the prefixes `wrapperEnd` reads), a shell, a shell's `-c` flag or an inline variable assignment
 * (`NAME=value`, before the command or after `env`), quotes stripped. The network
 * and `gh secret` checks both read commands through this one walk. When
 * `assignments` is supplied, collect each prefix assignment's decoded whole
 * word before discarding it and preserve quoted or escaped segment boundaries.
 * Spaces inside quotes stay part of the value, and so does a substitution: the
 * command after such an assignment is read from the assignment's own end. The
 * reads share one budget; an assignment beyond it is collected as null.
 */
function shellCommandsIn(
  body: string,
  assignments?: (string | null)[],
): ShellCommand[] {
  const out: ShellCommand[] = [];
  const segments: { start: number; text: string; proxies?: string[] }[] = [];
  let start = 0;
  let resumes = false;
  let budget = TARGET_READ_BUDGET * body.length + 1;
  const breaks: SegmentBreak[] = assignments === undefined
    ? Array.from(
      body.matchAll(new RegExp(SEGMENT_SPLIT.source, "g")),
      (m) => ({ start: m.index, end: m.index + m[0].length }),
    )
    : [...literalSegmentBreaks(body)];
  for (const at of breaks) {
    if (!resumes) segments.push({ start, text: body.slice(start, at.start) });
    start = at.end;
    resumes = at.resumes ?? false;
  }
  if (!resumes) segments.push({ start, text: body.slice(start) });
  // Segments added below (the text after an assignment) are walked too.
  for (const segment of segments) {
    const raws = segment.text.split(WORD_SPLIT).filter((w) => w !== "");
    const words = raws.map(trimQuotes);
    let afterShell = false;
    let shellName = "";
    // The end of the last raw word read, found from a running position.
    let cursor = 0;
    const proxies = segment.proxies ?? [];
    // Words before this index are a wrapper's own options and operands.
    let wrapped = 0;
    for (let i = 0; i < words.length; i++) {
      const word = words[i]!;
      cursor = segment.text.indexOf(raws[i]!, cursor) + raws[i]!.length;
      if (i < wrapped) continue;
      const lower = word.slice(word.lastIndexOf("/") + 1).toLowerCase();
      if (afterShell && SHELL_COMMAND_FLAGS.has(lower)) {
        afterShell = false;
        continue;
      }
      afterShell = SHELLS.has(lower);
      if (afterShell) shellName = lower;
      if (SHELL_ASSIGNMENT.test(word)) {
        if (assignments !== undefined) {
          const raw = raws[i]!;
          const from = cursor - raw.length + (isQuote(raw[0]!) ? 1 : 0);
          const at = segment.start + from;
          const read = commandWords(body, at, at + budget, false, 1);
          if (read === null) {
            assignments.push(null);
            return out;
          }
          budget -= read.end - at;
          const assigned = read.words[0] ?? "";
          assignments.push(assigned);
          if (PROXY_ASSIGNMENT.test(assigned)) proxies.push(assigned);
          const end = read.end - segment.start;
          if (end > segment.text.length) {
            // The value holds a substitution, which ended this segment early.
            const next = firstBreakFrom(breaks, read.end);
            segments.push({
              start: read.end,
              text: body.slice(read.end, next?.start),
              proxies,
            });
            break;
          }
          // The raw splitter also saw blanks inside the value's quotes.
          while (i + 1 < raws.length && cursor < end) {
            const next = segment.text.indexOf(raws[i + 1]!, cursor);
            if (next >= end) break;
            cursor = next + raws[++i]!.length;
          }
        }
        continue;
      }
      if (afterShell || COMMAND_PREFIXES.has(lower)) {
        wrapped = wrapperEnd(lower, words, i);
        continue;
      }
      out.push({
        name: lower,
        args: words.slice(i + 1),
        end: segment.start + cursor,
        proxies,
      });
      break;
    }
    // A shell with no command after it (`| sh`) runs whatever it is fed.
    if (afterShell) {
      out.push({
        name: shellName,
        args: [],
        end: segment.start + cursor,
        proxies,
      });
    }
  }
  return out;
}

/**
 * Whether a `printf` whose first argument is `raw` can only print. `-v` assigns
 * to a variable, and Bash expands an array subscript in that name, so a
 * single-quoted `$(…)` there runs. A first argument that is an option, or whose
 * value is known only at run time (`$OPT`, `{-v,…}`, an escape), fails closed;
 * `--` ends the options, so the next word is the format.
 */
function printsOnly(raw: string | undefined): boolean {
  const first = removeQuotes(raw ?? "");
  return first === "--" || !/^[-$`\\{]/.test(first);
}

/** A word that is only a command name or its path, with no blank or expansion. */
const PLAIN_COMMAND_WORD = /^[\w./-]+$/;
/** A separator after which the next command does not read this one's output. */
const UNPIPED_SEPARATORS: ReadonlySet<string> = new Set([
  "\n",
  ";",
  "&&",
  "||",
]);

/**
 * The commands of a shell text that starts outside quotes, read by the shared
 * quote-aware reader, or null when the text ends inside a quote. A `:` added
 * on its own line must read back as a command of its own; `unpiped` is whether
 * the separator before it leaves the last command's output unread. A `#` after
 * a blank beside a `${` or `$[` may belong to the expansion rather than start
 * a comment, so that text is not judged either.
 */
function closedCommands(
  text: string,
): { commands: { words: string[] }[]; unpiped: boolean } | null {
  if (/\$[{[]/.test(text) && /\s#/.test(text)) return null;
  const commands = shellCommands(`${text}\n:`);
  const end = commands.pop();
  if (end?.words.length !== 1 || end.words[0] !== ":") return null;
  return { commands, unpiped: UNPIPED_SEPARATORS.has(end.sep) };
}

/**
 * The shell text a `run:` or `script:` value holds once YAML has read it, or
 * null for a quoted scalar that does not close on the row or uses an escape
 * other than `\"` and `\\` (fail closed).
 */
function yamlScalarText(value: string): string | null {
  const v = value.trim();
  if (v.startsWith("'")) {
    return /^'(?:[^']|'')*'$/.test(v)
      ? v.slice(1, -1).replaceAll("''", "'")
      : null;
  }
  if (v.startsWith('"')) {
    return /^"(?:[^"\\]|\\["\\])*"$/.test(v)
      ? v.slice(1, -1).replace(/\\(["\\])/g, "$1")
      : null;
  }
  return v;
}

/**
 * The rows (by line) whose shell text is known to start outside quotes and to
 * be a whole command line. A quoted separator is text only on such a row:
 * elsewhere the row's first quote may close a string opened above it, or the
 * row may be the arguments of the command above it. A one-row `run:` value
 * qualifies unless it sits inside another key's quoted scalar or continues on
 * a deeper row. A line of a `run: |` block does when its opener is visible,
 * every line between them closes its own quotes and the line above does not
 * continue onto it. A folded block (`>`) joins its lines, a `script` body may
 * be another language, and a block whose opener is not visible has an unknown
 * state, so none of their lines is listed. One pass.
 */
function rowsOutsideQuotes(
  rows: Row[],
  owners: Map<number, BlockOwner>,
): Set<number> {
  const out = new Set<number>();
  const filled = rows.filter((r) => r.text.trim() !== "");
  let closed = false;
  let continued = false;
  // The key column of a quoted scalar that did not close on its own row.
  let scalarAt = Infinity;
  for (const [i, { text, line }] of filled.entries()) {
    if (owners.get(line) === "shell") {
      if (closed && !continued) {
        // A comment line's quotes open nothing.
        if (text.trimStart().startsWith("#")) continue;
        out.add(line);
      }
      const shell = text.trimEnd();
      continued = shell.endsWith("\\");
      // A `$` before the line break may open `$'…'` on the next line, so that
      // backslash is kept and the line does not read as closed.
      closed &&= closedCommands(
        continued && !shell.endsWith("$\\") ? shell.slice(0, -1) : shell,
      ) !== null;
      continue;
    }
    closed = false;
    continued = false;
    if (indentOf(text) > scalarAt) continue;
    scalarAt = Infinity;
    const at = (YAML_PREFIX.exec(text) as RegExpExecArray)[0].length;
    const key = YAML_KEY.exec(text.slice(at));
    if (!key) continue;
    const value = text.slice(at + key[0].length).trim();
    if (yamlScalarText(value) === null) scalarAt = at;
    else if (key[1] === "run") {
      closed = value.startsWith("|");
      const next = filled[i + 1];
      if (next === undefined || indentOf(next.text) <= at) out.add(line);
    }
  }
  return out;
}

/**
 * Preserve the existing print-only cases, then use the shared quote-aware
 * command reader when the segment walk split quoted argument text. `quoted` is
 * the row's shell text when it can be read that way (`rowsOutsideQuotes`), else
 * null, and the segment walk's verdict stands. The command word tokeniser
 * identifies nested executable constructs that this reader does not visit;
 * those keep the segment walk's verdict too. This exemption never changes how
 * network targets are read.
 */
function onlyPrintCommands(
  quoted: string | null,
  commands: ShellCommand[],
): boolean {
  if (commands.length > 0 && commands.every((c) => ECHO_COMMANDS.has(c.name))) {
    return true;
  }
  const read = quoted === null ? null : closedCommands(quoted);
  if (read === null || !read.unpiped || read.commands.length === 0) {
    return false;
  }
  return read.commands.every(({ words }) => {
    const word = removeQuotes(words[commandIndex(words)] ?? "");
    if (!PLAIN_COMMAND_WORD.test(word)) return false;
    const name = word.slice(word.lastIndexOf("/") + 1).toLowerCase();
    if (name === "printf" && !printsOnly(words[commandIndex(words) + 1])) {
      return false;
    }
    return ECHO_COMMANDS.has(name) && words.every((raw) => {
      const read = commandWords(raw, 0, raw.length, false);
      return read !== null && read.end === raw.length && !read.nested;
    });
  });
}

/** A redirection operator alone (`>`, `2>>`, `<`, `&>`, `>&`): its target is the next word. */
const REDIRECT_OPERATOR = /^(?:\d*|&)(?:>>?|<<?|>\||>&)$/;
/** A redirection with its path attached (`2>/dev/null`, `2>&1`, `&>f`): dropped. */
const REDIRECT_ATTACHED = /^(?:\d*|&)[<>]/;
/** A URL's scheme and `://`: bounded, so each start position costs a bounded walk. */
const URL_SCHEME_START = /^[A-Za-z][A-Za-z0-9+.-]{0,31}:\/\//;

/** The words a command names, or null when its read ran out of budget. */
type CommandWords =
  | { words: string[]; delimiters: string[]; end: number; nested: boolean }
  | null;

/**
 * The end of the `$( … )` or `( … )` group whose `(` is at `open`: the index
 * just after its closing `)`, or `stop` when it does not close first. Quotes
 * and backslash escapes are read as `shellCommands` in shell_command_words.ts
 * reads them: single quotes are literal, a backslash makes the next character
 * literal, and an unquoted `(` or a nested `$(` (inside double quotes too)
 * opens a deeper group, so a quoted or escaped `)` does not close it. One
 * linear pass.
 */
function groupEnd(text: string, open: number, stop: number): number {
  const stack: string[] = [")"];
  for (let i = open + 1; i < stop; i++) {
    const c = text.charAt(i);
    const top = stack[stack.length - 1];
    if (top === "'") {
      if (c === "'") stack.pop();
    } else if (c === "\\") {
      i++; // the escaped character is never a delimiter
    } else if (top === '"') {
      if (c === '"') stack.pop();
      else if (text.startsWith("$(", i)) {
        stack.push(")");
        i++; // consume the whole opener; its parenthesis opens only one frame
      }
    } else if (c === "'" || c === '"') {
      stack.push(c);
    } else if (c === "(") {
      stack.push(")");
    } else if (c === ")") {
      stack.pop();
      if (stack.length === 0) return i + 1;
    }
  }
  return stop;
}

/** The characters a backslash escapes inside double quotes (as `shellCommands` reads them). */
const DOUBLE_QUOTE_ESCAPES = '\\"$`';

/**
 * The words after a command word, from `from` up to the end of that command, read
 * with shell quoting in one linear pass (no regex backtracking) that never reads
 * at or past `limit`. Quotes and backslash escapes follow `shellCommands` in
 * shell_command_words.ts: single quotes are literal; outside quotes a backslash
 * makes the next character literal (an escaped `;` or space neither ends the
 * command nor splits the word); inside double quotes it escapes `\`, `"`, `$`
 * and a backtick. Quote characters and escaping backslashes are dropped and the
 * content kept; an unclosed quote runs to the end. A `$( … )` outside single
 * quotes is kept verbatim to the `)` that closes it (see `groupEnd`), and a
 * `${{ … }}` to its `}}`, so a space or `;` inside either stays in its word.
 * An unquoted `(` or `{` the command opens (a PowerShell `@{ … }` or `( … )`
 * value) is kept in its word, and until it closes a `;`, `|` or `&` does not
 * end the command. Otherwise an unquoted `;`, `|`, `&` or newline, a `#` that
 * starts a word, or a `)` (the close of the `$( … )` or `( … )` the command
 * sits in) ends the command; a `&` inside a redirection (`2>&1`, `&>f`) does
 * not, so it stays in its word. A `\` line continuation (followed only by
 * blanks to a newline or the end) separates words. Empty words are dropped, and
 * a redirection is dropped with its target; only a redirection whose operator
 * is unquoted and unescaped counts (`">"` is an ordinary word). Returns null
 * when the read reaches `limit` before the text's end, so the caller can fail
 * closed. Alongside each word, records only its structural delimiters before
 * quote removal. PowerShell backticks escape the following character outside
 * single quotes, so escaped quotes and delimiters remain literal there too.
 * `nested` records executable openers outside literal quotes and escapes:
 * `$(`, backticks and unquoted parentheses (including process substitutions).
 * Read up to `maxWords` whole words; prefix assignments need only the first.
 */
function commandWords(
  text: string,
  from: number,
  limit: number,
  powershell: boolean,
  maxWords = Infinity,
): CommandWords {
  const out: string[] = [];
  const delimiters: string[] = [];
  let structural = "";
  let word = "";
  let started = false;
  let skipNext = false;
  let quote = "";
  // The length of the word before its first quoted part, or -1 when none is quoted.
  let unquoted = -1;
  // The unquoted `(` and `{` this command opened that are not yet closed.
  let groups = 0;
  let nested = false;
  const finish = () => {
    if (!started) return;
    const plain = unquoted < 0 ? word : word.slice(0, unquoted);
    if (skipNext) {
      skipNext = false;
    } else if (unquoted < 0 && REDIRECT_OPERATOR.test(word)) {
      skipNext = true;
    } else if (word !== "" && !REDIRECT_ATTACHED.test(plain)) {
      out.push(word);
      delimiters.push(structural);
    }
    structural = "";
    word = "";
    started = false;
    unquoted = -1;
  };
  const stop = Math.min(limit, text.length);
  let i = from;
  while (i < stop) {
    const c = text.charAt(i);
    if (text.startsWith("${{", i)) {
      let close = i + 3;
      while (close < stop && !text.startsWith("}}", close)) close++;
      const j = Math.min(close + 2, stop);
      word += text.slice(i, j);
      started = true;
      i = j;
    } else if (quote === "'") {
      if (c === "'") quote = "";
      else word += c;
      i++;
    } else if (powershell && c === "`") {
      // PowerShell escapes the next character, including quotes and delimiters.
      if (unquoted < 0) unquoted = word.length;
      word += text.charAt(i + 1);
      started = true;
      i += 2;
    } else if (text.startsWith("$(", i)) {
      nested = true;
      const j = groupEnd(text, i + 1, stop);
      word += text.slice(i, j);
      started = true;
      i = j;
    } else if (c === "\\" && quote === "" && continuesLine(text, i + 1, stop)) {
      finish();
      i++;
    } else if (c === "\\") {
      const next = text.charAt(i + 1);
      if (quote === "") {
        // An escaped character is literal: it is part of the word, never a delimiter.
        if (unquoted < 0) unquoted = word.length;
        word += next === "" ? c : next;
        started = true;
        i += 2;
      } else if (next !== "" && DOUBLE_QUOTE_ESCAPES.includes(next)) {
        word += next;
        i += 2;
      } else if (next === "\n") {
        i += 2; // a continuation inside double quotes is removed
      } else {
        word += c;
        i++;
      }
    } else if (quote !== "") {
      if (c === quote) quote = "";
      else {
        if (c === "`") nested = true;
        word += c;
      }
      i++;
    } else if (
      c === "&" &&
        ((unquoted < 0 && (word.endsWith(">") || word.endsWith("<"))) ||
          (word === "" && text.charAt(i + 1) === ">")) ||
      (c === "|" && unquoted < 0 && word.endsWith(">"))
    ) {
      // A `&` or `|` in a redirection (`2>&1`, `&>f`, `>|f`) is part of the word.
      word += c;
      started = true;
      i++;
    } else if (c === ")" && groups === 0) {
      return { words: (finish(), out), delimiters, end: i, nested };
    } else if (
      groups === 0 && (c === "\n" || c === ";" || c === "|" || c === "&")
    ) {
      return { words: (finish(), out), delimiters, end: i, nested };
    } else if (/\s/.test(c)) {
      finish();
      if (out.length >= maxWords) {
        return { words: out, delimiters, end: i, nested };
      }
      i++;
    } else if (c === "#" && !started) {
      return { words: (finish(), out), delimiters, end: i, nested };
    } else {
      if (c === '"' || c === "'" || c === "`") {
        if (c === "`") nested = true;
        quote = c;
        if (unquoted < 0) unquoted = word.length;
      } else {
        if (c === "(" || c === "{") {
          if (c === "(") nested = true;
          groups++;
          structural += c;
        } else if (c === ")" || c === "}") {
          if (groups > 0) groups--;
          structural += c;
        }
        word += c;
      }
      started = true;
      i++;
    }
  }
  if (i < text.length) return null;
  finish();
  return { words: out, delimiters, end: i, nested };
}

/** Whether only blanks follow `from` up to a newline or `stop` (a `\` continuation). */
function continuesLine(text: string, from: number, stop: number): boolean {
  let j = from;
  while (j < stop && (text.charAt(j) === " " || text.charAt(j) === "\t")) j++;
  return j === stop || text.charAt(j) === "\n";
}

/**
 * A target a command names: its text, and the option that names it (null when
 * positional). `unread` marks a value the scan cannot judge, so it fails closed:
 * `"unclosed"` for a PowerShell value that never closes, `"unlisted"` for the
 * attached value of an option the command's table does not list.
 */
interface Target {
  text: string;
  option: string | null;
  unread?: "unclosed" | "unlisted";
}

/** A PowerShell value that opens a group (`@{`, `@(` or `(`) written across words. */
const POWERSHELL_GROUP_OPEN = /^(?:@[({]|\()/;

/**
 * The index of the word that closes a PowerShell value, or -1 if unclosed.
 * Only delimiters recorded outside quotes and escapes by commandWords count;
 * decoded literal braces and parentheses are data, never group boundaries.
 */
function closingWord(delimiters: string[], at: number): number {
  const stack: string[] = [];
  for (let k = at; k < delimiters.length; k++) {
    for (const ch of delimiters[k]!) {
      if (ch === "(") stack.push(")");
      else if (ch === "{") stack.push("}");
      else if (stack.pop() !== ch) return -1;
    }
    if (stack.length === 0) return k;
  }
  return -1;
}

/**
 * The targets among a command's words, by the options that name them. A word is
 * positional unless it is an option; a bare `--` makes every later word positional.
 * The values of other options are skipped, so a value is not read as a target. A
 * PowerShell value that opens `@{`, `@(` or `(` is skipped through the word that
 * closes it, and fails closed when it never closes. An option the table does not
 * list (an abbreviation `wget` or PowerShell accepts, say) with an attached
 * `=value` or `:value` fails closed, as its value may name a target.
 */
function targetsOf(
  words: string[],
  delimiters: string[],
  opts: TargetOptions,
): Target[] {
  const out: Target[] = [];
  let bare = false;
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    if (bare) {
      out.push({ text: word, option: null });
    } else if (word === "--") {
      bare = true;
    } else if (word.length < 2 || !word.startsWith("-")) {
      out.push({ text: word, option: null });
    } else if (opts.powershell || word.startsWith("--")) {
      const cut = word.indexOf(opts.powershell ? ":" : "=");
      const raw = cut < 0 ? word : word.slice(0, cut);
      const name = opts.powershell ? raw.toLowerCase() : raw;
      const attached = cut < 0 ? null : word.slice(cut + 1);
      if (opts.target.has(name)) {
        const value = attached ?? words[++i];
        if (value !== undefined) out.push({ text: value, option: name });
      } else if (opts.value.has(name)) {
        if (attached === null) i++;
        const value = attached ?? words[i];
        if (
          opts.powershell && value !== undefined &&
          POWERSHELL_GROUP_OPEN.test(value)
        ) {
          const close = closingWord(delimiters, i);
          if (close < 0) {
            out.push({ text: value, option: name, unread: "unclosed" });
            return out;
          }
          i = close;
        }
      } else if (attached !== null) {
        out.push({ text: attached, option: name, unread: "unlisted" });
      }
    } else {
      // A GNU short cluster (`-abc`): its first letter that takes a value.
      for (let k = 1; k < word.length; k++) {
        const flag = `-${word.charAt(k)}`;
        const isTarget = opts.target.has(flag);
        if (!isTarget && !opts.value.has(flag)) continue;
        const attached = word.slice(k + 1);
        const value = attached !== "" ? attached : words[++i];
        if (isTarget && value !== undefined) {
          out.push({ text: value, option: flag });
        }
        break;
      }
    }
  }
  return out;
}

/**
 * Whether a target is a readable http(s) URL on an allowed host (its first URL
 * is read). A target's shell quoting is already removed, so a quote or a
 * backslash left in its authority is literal and the host cannot be read.
 */
function readableTarget(target: string): boolean {
  const scheme = URL_SCHEME_START.exec(target);
  if (scheme === null) return false;
  const authority = target.slice(scheme[0].length).split(AUTHORITY_END, 1)[0]!;
  if (LITERAL_QUOTING.test(authority)) return false;
  const first = hostsIn(target)[0];
  return first !== undefined && first.http && first.host !== null &&
    allowedHost(first.host);
}

/**
 * The reason a network command's own targets fail, or null when each one is a
 * readable http(s) URL on an allowed host. `words` are the words after the
 * command word, so each command is judged by its own targets, whatever URLs the
 * row also names (Issue #5964).
 */
function networkTargetProblem(
  name: string,
  words: string[],
  delimiters: string[],
): string | null {
  const targets = targetsOf(
    words,
    delimiters,
    TARGET_OPTIONS.get(name) ?? NO_TARGET_OPTIONS,
  );
  if (targets.length === 0) {
    return `\`${name}\` names no target the scan can read`;
  }
  for (const target of targets) {
    const shown = inlineSafe(redactSecrets(target.text), 80);
    if (target.unread === "unclosed") {
      return `the \`${target.option}\` value of \`${name}\` never closes, so the words after it cannot be read`;
    }
    if (target.unread === "unlisted") {
      return `the option \`${target.option}\` of \`${name}\` is not one the scan reads, so its value \`${shown}\` is not checked`;
    }
    if (readableTarget(target.text)) continue;
    return target.option === null
      ? `the target \`${shown}\` of \`${name}\` is not an http(s) URL on a package or loopback host`
      : `the \`${target.option}\` value \`${shown}\` of \`${name}\` is not an http(s) URL on a package or loopback host`;
  }
  return null;
}

/** A quote or backslash character. */
const LITERAL_QUOTING = /["'`\\]/;

/**
 * The first proxy assigned in front of a network command that is not a readable
 * http(s) URL on an allowed host, or null (Issue #6021). The command sends its
 * call through that proxy, so the value is judged as `--proxy` is. An empty
 * value turns the proxy off. An assignment that could not be read fails closed.
 */
function proxyAssignmentProblem(shell: string): string | null {
  const assignments: (string | null)[] = [];
  const commands = shellCommandsIn(shell, assignments);
  for (const { name, proxies } of commands) {
    if (!NETWORK_COMMANDS.has(name)) continue;
    for (const proxy of proxies) {
      const cut = proxy.indexOf("=");
      const value = proxy.slice(cut + 1);
      if (value === "" || readableTarget(value)) continue;
      const shown = inlineSafe(redactSecrets(value), 80);
      return `the \`${
        proxy.slice(0, cut)
      }\` value \`${shown}\` in front of \`${name}\` is not an http(s) URL on a package or loopback host`;
    }
  }
  return assignments.includes(null)
    ? "this row nests more assignments than the scan reads"
    : null;
}

/** How many times its own length a row's per-command target reads may read in total. */
const TARGET_READ_BUDGET = 4;

/**
 * The first problem among the targets of the network commands in `shell`, or
 * null. Every command start (`(`, a backtick, `$(`) begins a new read that can run
 * to the end of the row, so the reads share one budget, a fixed multiple of the
 * row's length; the total work stays linear (CODING-STANDARDS: a gate's matcher
 * stays cheap on hostile input). A row that exhausts it fails closed.
 */
function networkTargetsProblem(
  shell: string,
  commands: ShellCommand[],
): string | null {
  let budget = TARGET_READ_BUDGET * shell.length + 1;
  for (const c of commands) {
    if (!NETWORK_COMMANDS.has(c.name) || HOST_ONLY_COMMANDS.has(c.name)) {
      continue;
    }
    const read = commandWords(
      shell,
      c.end,
      c.end + budget,
      TARGET_OPTIONS.get(c.name)?.powershell ?? false,
    );
    if (read === null) {
      return `\`${c.name}\` starts more nested commands on this row than the scan reads`;
    }
    budget -= read.end - c.end;
    const problem = networkTargetProblem(c.name, read.words, read.delimiters);
    if (problem !== null) return problem;
  }
  return null;
}

/** The finding for a config value that is itself where git connects. */
const CONFIG_DESTINATION = "git config destination cannot be verified";
/** Config variables (lowercased) whose value is where git connects. */
const DESTINATION_VARIABLES: ReadonlySet<string> = new Set([
  "proxy",
  "curloptresolve",
]);

/** Shell syntax that lets a helper named by its program run something else. */
const HELPER_SHELL_SYNTAX = /[;&|`\n]|[$<>]\(/;
/** The head of a shell function, whose body is then judged as a plain group. */
const FUNCTION_HEADER = /(^|[;&|\s])[\w-]+\s*\(\s*\)\s*\{/g;

/**
 * The problem with a credential helper value, or null. Git runs a value that
 * starts with `!`, or with an absolute path, as a shell command with its
 * arguments, so its body is judged as an `sh -c` body is. It runs any other
 * value as `git credential-<value>` through the shell too, so one with a shell
 * operator or an interpreter call is judged the same way; a plain helper name
 * with its options names no host.
 */
function helperValueProblem(value: string): string | null {
  const shell = value.startsWith("!")
    ? value.slice(1)
    : value.startsWith("/")
    ? value
    : HELPER_SHELL_SYNTAX.test(value) || INTERPRETER_NETWORK.test(value)
    ? `git credential-${value}`
    : null;
  if (shell === null) return null;
  const body = shell.replace(FUNCTION_HEADER, "$1{ ");
  const commands = shellCommandsIn(body);
  const hostOnly = commands.find((c) => HOST_ONLY_COMMANDS.has(c.name));
  const problem = hostOnly !== undefined
    ? `\`${hostOnly.name}\` names a host the scan cannot read`
    : INTERPRETER_NETWORK.test(body)
    ? "an interpreter call names a host the scan cannot verify"
    : shellLiteralProblem(body) ?? networkTargetsProblem(body, commands);
  return problem === null ? null : `git config destination: ${problem}`;
}

/** The characters between a config key and the first character of its value. */
const CONFIG_VALUE_LEAD = /[\s"'`\\=]/;
/** A redirection between a config key and its value; the shell drops it. */
const CONFIG_REDIRECT = /\d*(?:&>>?|[<>]{1,2}&?)\s*[^\s;&|"'`)]+/y;
/** The first character of a value that is a word of its own and is shown. */
const CONFIG_VALUE_START = /[\w.\/!~%+@-]/;
/** What may follow a value that is a word of its own: the end of its command. */
const CONFIG_VALUE_END = /^["'`)]*\s*(?:$|[;&|)#]|\d*[<>])/;
/** An empty value written as a pair of quotes, and then the end of its command. */
const EMPTY_VALUE = /^(?:''|"")\s*(?:$|[;&|)#]|\d*[<>])/;
/** A backslash escape that a double-quoted string removes. */
const QUOTED_ESCAPE = /\\(["'\\$`])/g;

/** `git config` options and subcommands that take no separate argument. */
const GIT_CONFIG_WORD =
  /^(?:--(?:global|local|system|worktree|add|append|all|replace-all|null|fixed-value|get(?:-all|-regexp|-urlmatch)?|unset(?:-all)?|type=[\w-]+|file=\S+)|set|get|unset)$/;
/** The `git config` words that read or remove a key, so no value follows it. */
const GIT_CONFIG_NO_VALUE = /^(?:--)?(?:get|unset)(?:-|$)/;
/** A section command before an unreadable key: it names a section, not a value. */
const SECTION_COMMAND = /--(?:remove|rename)-section\s+["']?$/;
/** How far before an unreadable key `SECTION_COMMAND` looks. */
const SECTION_WINDOW = 64;
/** Options, of `git` or `git config`, whose argument is the next word. */
const GIT_ARGUMENT_OPTION = /^(?:-[Ccf]|--file|--git-dir|--work-tree)$/;
/** The `git` command word, after any text that opens the command. */
const GIT_WORD = /(?:^|[/("'`=;&|{])git(?:\.exe)?$/;

/**
 * How the row uses a config key that no `=` follows: `"value"` when the words
 * before it are `git config` and options this scan knows, so its value comes
 * next, `"none"` when one of those options reads or removes the key, else null
 * (an environment `GIT_CONFIG_KEY_0`, an array element, an unknown command). It
 * walks back from the key and stops at the first word it does not know.
 */
function gitConfigUse(
  text: string,
  key: ConfigKey,
  meter?: ScanMeter,
): "value" | "none" | null {
  let at = key.start;
  if (/["']/.test(text.charAt(at - 1))) at--;
  const previous = (): string => {
    let end = at;
    while (end > 0 && /\s/.test(text.charAt(end - 1))) end--;
    let start = end;
    while (start > 0 && !/\s/.test(text.charAt(start - 1))) start--;
    // Count the text this walk reads back over (Issue #6305).
    if (meter) meter.steps += at - start;
    // The key must be a word of its own, so nothing is joined on before it.
    const word = end === at ? "" : text.slice(start, end);
    at = start;
    return word;
  };
  let use: "value" | "none" = "value";
  let config = false;
  while (true) {
    const word = previous();
    if (word === "") return null;
    if (config && GIT_WORD.test(word)) return use;
    if (!config && word === "config") {
      config = true;
      continue;
    }
    if (!config && GIT_CONFIG_WORD.test(word)) {
      const before = at;
      // `--file get` names a file.
      if (!GIT_ARGUMENT_OPTION.test(previous())) {
        at = before;
        if (GIT_CONFIG_NO_VALUE.test(word)) use = "none";
      }
      continue;
    }
    if (config && /^--[\w-]+(?:=\S+)?$/.test(word)) continue;
    if (!GIT_ARGUMENT_OPTION.test(previous())) return null;
  }
}

/** An unquoted word without the quotes and operators that end the text around it. */
function withoutClosers(word: string): string {
  let operators = word.length;
  while (operators > 0 && /[;&|]/.test(word.charAt(operators - 1))) operators--;
  let end = operators;
  while (end > 0 && /["'`)]/.test(word.charAt(end - 1))) end--;
  return end < operators ? word.slice(0, end) : word;
}

/**
 * The readings of the value written after a config key, from the row's text, so
 * it is found inside a quoted `run:` value, `sh -c '…'` or `$(…)` too: as
 * written, and with one layer of escapes removed. The value runs to the quote
 * that opened it (right before the value, or right before the key when one pair
 * quotes both), else to the next blank. Null when its end or its text is
 * hidden: an escape or a quote inside an unquoted value, nested escapes, a
 * missing closing quote, text joined on after the closing quote, or no
 * value at all. After a key with no `=`, the value must also be a word of its own
 * that starts with an ordinary character (or, quoted, an expansion) and ends the
 * command, so an operator, a comment or an expansion that may be empty is never
 * taken for it.
 */
function configValuesAfter(
  text: string,
  key: ConfigKey,
): string[] | null {
  const separate = text.charAt(key.end) !== "=";
  const quoteAt = (at: number) => /["'`]/.test(text.charAt(at));
  let from = key.end;
  while (from < text.length) {
    if (CONFIG_VALUE_LEAD.test(text.charAt(from))) {
      from++;
      continue;
    }
    CONFIG_REDIRECT.lastIndex = from;
    if (!separate || quoteAt(from - 1) || !CONFIG_REDIRECT.test(text)) break;
    from = CONFIG_REDIRECT.lastIndex;
  }
  if (from >= text.length) return null;
  if (separate) {
    const first = text.charAt(from);
    if (
      !/\s/.test(text.slice(key.end, from)) ||
      !(CONFIG_VALUE_START.test(first) || (first === "$" && quoteAt(from - 1)))
    ) return null;
  }
  const open = quoteAt(from - 1)
    ? from - 1
    : text.slice(key.end, from) === "=" && quoteAt(key.start - 1)
    ? key.start - 1
    : -1;
  if (open < 0) {
    const word = /^\S*/.exec(text.slice(from))![0];
    if (
      separate && !/[;&|]$/.test(word) &&
      !CONFIG_VALUE_END.test(text.slice(from + word.length))
    ) return null;
    const value = withoutClosers(word);
    return /[\\"'`]/.test(value) ? null : [value];
  }
  const quote = text.charAt(open);
  const escaped = text.charAt(open - 1) === "\\";
  let to = from;
  while (to < text.length && text.charAt(to) !== quote) {
    to += text.charAt(to) === "\\" && quote !== "'" && !escaped ? 2 : 1;
  }
  if (to >= text.length) return null;
  let after = to + 1;
  if (escaped) {
    if (text.charAt(open - 2) === "\\" || text.charAt(to - 1) !== "\\") {
      return null;
    }
    to--;
  } else if (text.charAt(open - 1) === quote && text.charAt(after) === quote) {
    after++; // YAML writes a quote inside a single-quoted value twice.
  }
  const value = text.slice(from, to);
  if (escaped && value.includes("\\")) return null;
  if (separate && !CONFIG_VALUE_END.test(text.slice(after))) return null;
  // An outer quote may close here; anything else joins on to the value.
  if (!/^(?:["'`)]*(?:\s|$)|[;&|)])/.test(text.slice(after))) return null;
  if (
    text.charAt(after) === quote && text.slice(after + 1).trimStart() !== ""
  ) return null;
  return [value, value.replace(QUOTED_ESCAPE, "$1")];
}

/**
 * Whether the text after a config key sets it to an empty value: `=` with
 * nothing or a pair of quotes, or, in shell text (`shell`), a pair of quotes that
 * ends the command. A pair elsewhere may be YAML's escape for one opening quote,
 * and a quote left open before the key continues the value on the next row.
 */
function setsEmptyValue(text: string, key: ConfigKey, shell: boolean): boolean {
  const around = text.charAt(key.start - 1);
  const quoted = around === '"' || around === "'";
  const rest = text.slice(key.end).trim();
  if (rest === (quoted ? `=${around}` : "=")) return true;
  if (!shell) return false;
  if (rest.startsWith("=")) return !quoted && EMPTY_VALUE.test(rest.slice(1));
  if (quoted && !rest.startsWith(around)) return false;
  return EMPTY_VALUE.test(rest.slice(quoted ? 1 : 0).trimStart());
}

/**
 * The first problem among values of URL-scoped keys recorded by `hostsIn`, or
 * null. Authority-suffixed and path-scoped keys use this value check:
 * a value that names a destination stays refused, and so does every `helper` key
 * whose value is not shown on the row. A helper passes only as `key=value`, or
 * after a `git config` command (`gitConfigUse`), with a value that is judged, an
 * explicit empty value, or an option that takes no value. `shell` is true when
 * the row is known to be shell text.
 */
function strippedConfigKeyProblem(
  text: string,
  keys: readonly ConfigKey[],
  shell: boolean,
  meter?: ScanMeter,
): string | null {
  for (const key of keys) {
    // A read, removal or section command sets no value (Issue #6305).
    if (key.exhausted) return CONFIG_DESTINATION;
    if (key.unreadable) {
      if (
        gitConfigUse(text, key, meter) === "none" ||
        // Only the words just before the key are read, so a row of keys
        // is not reread from its start for each one.
        SECTION_COMMAND.test(
          text.slice(Math.max(0, key.start - SECTION_WINDOW), key.start),
        )
      ) continue;
      return CONFIG_DESTINATION;
    }
    if (DESTINATION_VARIABLES.has(key.variable)) return CONFIG_DESTINATION;
    if (key.variable !== "helper") continue;
    // Judging a helper key can re-read the whole row.
    if (meter) meter.steps += text.length;
    const use = text.charAt(key.end) === "="
      ? "value"
      : gitConfigUse(text, key);
    if (use === null) return CONFIG_DESTINATION;
    if (setsEmptyValue(text, key, shell)) continue;
    const values = configValuesAfter(text, key);
    if (values === null) {
      if (use === "none") continue;
      return CONFIG_DESTINATION;
    }
    for (const value of values) {
      const problem = helperValueProblem(value);
      if (problem !== null) return problem;
    }
  }
  return null;
}

/** Config values can redirect traffic even when the URL in the key is allowed. */
function gitConfigDestinationProblem(shell: string): string | null {
  for (const command of shellCommands(shell)) {
    const raw = command.words.join(" ");
    // The bound exceeds the complete input, so this read cannot exhaust it.
    const words = commandWords(raw, 0, raw.length + 1, false)!.words;
    for (let i = 0; i < words.length; i++) {
      const word = words[i]!;
      const equals = word.indexOf("=");
      const key = (equals < 0 ? word : word.slice(0, equals)).toLowerCase();
      if (!key.startsWith("http.") && !key.startsWith("credential.")) continue;
      const variable = key.slice(key.lastIndexOf(".") + 1);
      const value = equals < 0 ? words[i + 1] ?? "" : word.slice(equals + 1);
      if (DESTINATION_VARIABLES.has(variable)) return CONFIG_DESTINATION;
      if (variable === "helper") {
        const problem = helperValueProblem(value);
        if (problem !== null) return problem;
      }
    }
  }
  return null;
}

/** Commands whose arguments compare values rather than name a destination. */
const COMPARISON_COMMANDS: ReadonlySet<string> = new Set(["[", "[[", "test"]);
/** Shell built-ins whose arguments declare variables. */
const ASSIGNMENT_COMMANDS: ReadonlySet<string> = new Set([
  "export",
  "readonly",
  "local",
  "declare",
  "typeset",
]);

/**
 * Literal shell assignments and positional arguments fail closed independently
 * of the program name. Reuse the target word parser, option tables and shared
 * read budget; comparison commands, redirections and trailing comments are not
 * destinations. Unknown options have no known value, so a following word is
 * positional. A budget exhaustion is a finding, never a clean unread row.
 */
function shellLiteralProblem(body: string): string | null {
  // Every host shape contains a dot or colon; avoid rereading call-only code.
  if (!body.includes(".") && !body.includes(":")) return null;
  const uncommented = shellCommands(body)
    .map((c) => c.words.join(" ")).join(";");
  // Expressions are runtime values, including dotted names inside shell groups.
  const parts: string[] = [];
  let from = 0;
  let unclosed = false;
  expressionsIn(uncommented, (start, end) => {
    parts.push(uncommented.slice(from, start), "$EXPRESSION");
    unclosed ||= !uncommented.endsWith("}}", end);
    from = end;
  });
  if (unclosed) {
    return "a GitHub expression never closes, so shell host literals after it are not checked";
  }
  parts.push(uncommented.slice(from));
  const shell = parts.join("");
  const assignments: (string | null)[] = [];
  const commands = shellCommandsIn(shell, assignments);
  const assignedProblem = (word: string): string | null => {
    const value = word.slice(word.indexOf("=") + 1);
    const host = hostOfLiteral(value.toLowerCase());
    return host !== null && !allowedHost(host)
      ? hostLiteralProblem({ host, assigned: true })
      : null;
  };
  for (const word of assignments) {
    if (word === null) {
      return "this row nests more assignments than the scan reads";
    }
    const problem = assignedProblem(word);
    if (problem !== null) return problem;
  }
  let budget = TARGET_READ_BUDGET * shell.length + 1;
  for (const c of commands) {
    if (COMPARISON_COMMANDS.has(c.name) || ECHO_COMMANDS.has(c.name)) continue;
    const opts = TARGET_OPTIONS.get(c.name) ?? NO_TARGET_OPTIONS;
    const read = commandWords(
      shell,
      c.end,
      c.end + budget,
      opts.powershell ?? false,
    );
    if (read === null) {
      return `\`${c.name}\` starts more nested commands on this row than the scan reads`;
    }
    budget -= read.end - c.end;
    for (const arg of targetsOf(read.words, read.delimiters, opts)) {
      if (arg.option !== null) continue;
      if (ASSIGNMENT_COMMANDS.has(c.name) && SHELL_ASSIGNMENT.test(arg.text)) {
        const problem = assignedProblem(arg.text);
        if (problem !== null) return problem;
        continue;
      }
      const host = hostOfLiteral(arg.text.toLowerCase());
      if (host !== null && !allowedHost(host)) {
        return hostLiteralProblem({ host, assigned: false }, true);
      }
    }
  }
  return null;
}

/**
 * Who owns the block scalar a row sits in: the nearest visible opener above it.
 * `"shell"`: a `run:` or `script:` opener, so the row is a line of that block.
 * `"other"`: another key's block (`body: |`, an `env:` variable). `"unseen"`:
 * no opener is visible (the hunk starts mid-block).
 */
type BlockOwner = "shell" | "other" | "unseen";

/**
 * The shell text of a logical row: the value of its `run:` or `script:` key, or
 * the row itself for a line of a block. A `run:` or `script:` row is always
 * read by its value, whatever the owner, so its command word is the real
 * command (a heredoc line writing a workflow, `run: gh secret set …`). Issue
 * #5965: every other line of a `run` or `script` block (`owner` is `"shell"`)
 * is shell, key-shaped or not (an object-literal property, a heredoc label).
 * Otherwise a keyed row is not shell, and a key-less row is shell unless
 * `owner` is `"other"`. Null for a comment or any row that is not shell.
 */
function shellBodyOf(
  text: string,
  owner: BlockOwner = "unseen",
): string | null {
  if (text.trimStart().startsWith("#")) return null;
  const prefix = (YAML_PREFIX.exec(text) as RegExpExecArray)[0].length;
  const body = text.slice(prefix);
  const key = YAML_KEY.exec(body);
  if (key && (key[1] === "run" || key[1] === "script")) {
    return body.slice(key[0].length);
  }
  if (owner === "shell") return body;
  return key || owner === "other" ? null : body;
}

/**
 * For each row of a hunk (by line), the owner of the nearest block-scalar
 * opener above it (a `key: |` or `key: >` row whose key column is shallower
 * than the row's indent, among the hunk's new-side rows). An opener's indent is
 * its key column, so a `- run: |` sibling key such as `env:` ends the block. A
 * row under a `run` or `script` opener is a line of that block: it is `"shell"`
 * and never a new opener, even if it looks like `key: |`. With no opener
 * visible the owner is `"unseen"`.
 */
function blockOwners(rows: Row[]): Map<number, BlockOwner> {
  const out = new Map<number, BlockOwner>();
  const openers: { indent: number; owner: BlockOwner }[] = [];
  for (const row of rows) {
    if (row.text.trim() === "") continue;
    const indent = indentOf(row.text);
    while (
      openers.length > 0 && openers[openers.length - 1]!.indent >= indent
    ) {
      openers.pop();
    }
    const top = openers[openers.length - 1];
    out.set(row.line, top?.owner ?? "unseen");
    if (top?.owner === "shell") continue;
    const prefix = (YAML_PREFIX.exec(row.text) as RegExpExecArray)[0].length;
    const body = row.text.slice(prefix);
    const key = YAML_KEY.exec(body);
    if (
      key &&
      BLOCK_SCALAR.test(body.slice(key[0].length).split(" #")[0]!.trim())
    ) {
      openers.push({
        indent: prefix,
        owner: key[1] === "run" || key[1] === "script" ? "shell" : "other",
      });
    }
  }
  return out;
}

/** Whether a line runs a network command (not a `uses:`/`with:` value). */
function networkCommandOn(text: string, owner: BlockOwner = "unseen"): boolean {
  const body = shellBodyOf(text, owner);
  return body !== null &&
    shellCommandsIn(body).some((c) => NETWORK_COMMANDS.has(c.name));
}

/**
 * Whether a line is code: not a comment (`#` or `//` start) and not a metadata
 * value (`name:`, `uses:` and the like). A line of a `run` or `script` block
 * (`owner` is `"shell"`) is never a metadata value, whatever its key.
 */
function isCodeRow(text: string, owner: BlockOwner = "unseen"): boolean {
  const trimmed = text.trimStart();
  if (trimmed.startsWith("#") || trimmed.startsWith("//")) return false;
  if (owner === "shell") return true;
  const key = YAML_KEY.exec(text.replace(YAML_PREFIX, ""));
  return !(key && METADATA_KEYS.has(key[1] as string));
}

/** Whether a line calls an interpreter's network API (code only). */
function interpreterNetworkOn(
  text: string,
  owner: BlockOwner = "unseen",
): boolean {
  return isCodeRow(text, owner) && INTERPRETER_NETWORK.test(text);
}

/**
 * Whether a URL's path (any host) is a repository or organisation secrets
 * path, after the endpoint canonicalisation `gh api` applies (percent-escapes
 * decoded, repeated slashes collapsed). `child` also requires a secret name.
 */
function urlSecretsPath(url: string, child: boolean): boolean {
  const afterScheme = url.slice(url.indexOf("://") + 3);
  const slash = afterScheme.indexOf("/");
  if (slash < 0) return false;
  const path = afterScheme.slice(slash);
  const end = path.search(URL_PATH_END);
  const canon = canonicaliseGhEndpoint(end < 0 ? path : path.slice(0, end));
  if (SECRETS_PUBLIC_KEY.test(canon)) return false;
  const m = SECRETS_PATH.exec(canon);
  return m !== null && (!child || m[1] === "/");
}

/**
 * Whether a canonical `gh api` argument vector (`canonicaliseGhArgs`) writes a
 * secret: its endpoint is a repository or organisation secrets path with a
 * secret name, and its effective method is PUT or POST (gh's default for a
 * request with fields or a body). A GET is a read. An endpoint that is an
 * absolute URL on another host is read by its path.
 */
function apiSecretWrite(canon: string[]): boolean {
  const endpoint = canon[1];
  if (endpoint === undefined || endpoint.startsWith("-")) return false;
  const methodAt = canon.indexOf("-X");
  const method = methodAt < 0 ? "" : (canon[methodAt + 1] ?? "").toUpperCase();
  if (!SECRET_WRITE_METHODS.has(method)) return false;
  return endpoint.includes("://")
    ? urlSecretsPath(endpoint, true)
    : SECRETS_PATH.exec(endpoint)?.[1] === "/" &&
      !SECRETS_PUBLIC_KEY.test(endpoint);
}

/**
 * The reason a `gh` command writes a secret into repository or organisation
 * scope, or null. The words go through `normaliseGhArgs` first, so shorthand
 * groups and attached values read as gh reads them. `gh secret set` without
 * `--env`/`-e`, or with `--org`/`-o`, does, unless it is user scope (`--user`
 * or `-u`); so does a `gh api` write (effective method PUT or POST, as
 * `canonicaliseGhArgs` reads it) to an Actions, Dependabot or Codespaces
 * secrets path under `repos/<owner>/<repo>/` or `orgs/<org>/`; `user/…` and
 * `environments/<env>/secrets/` paths do not match. Leading flags before `api`
 * or `secret` are read too, as the conformance spellings require.
 */
function secretScopeWriteOn(
  text: string,
  owner: BlockOwner = "unseen",
): string | null {
  const body = shellBodyOf(text, owner);
  if (body === null) return null;
  for (const { name, args } of shellCommandsIn(body)) {
    if (name !== "gh") continue;
    const words = normaliseGhArgs(args);
    const set = words.findIndex((w, i) =>
      w === "secret" && words[i + 1] === "set"
    );
    if (set >= 0) {
      let env = false;
      let org = false;
      let user = false;
      for (let i = set + 2; i < words.length; i++) {
        const w = words[i]!;
        if (SECRET_VALUE_FLAGS.has(w)) {
          i++;
          continue;
        }
        if (w === "--user" || w === "-u") user = true;
        if (
          w === "--env" || w.startsWith("--env=") ||
          (w.startsWith("-e") && !w.startsWith("--"))
        ) env = true;
        if (
          w === "--org" || w.startsWith("--org=") ||
          (w.startsWith("-o") && !w.startsWith("--"))
        ) org = true;
      }
      if (!user && !env) return "`gh secret set` without `--env`";
      if (!user && org) return "`gh secret set` with `--org`";
    }
    const canon = canonicaliseGhArgs(args);
    if (canon[0] === "api" && apiSecretWrite(canon)) {
      return "a `gh api` write to the repository or organisation secrets endpoint";
    }
  }
  return null;
}

/**
 * Whether a URL found by the `URL_SCHEME` token walk names a repository or
 * organisation secrets path. The walk reads any scheme except `file://`; a
 * `gh api` endpoint (`apiSecretWrite`) is read by its path under any scheme,
 * as before the walk was widened.
 */
function walkedSecretsUrl(url: string): boolean {
  if (url.slice(0, url.indexOf("://")).toLowerCase() === "file") return false;
  return urlSecretsPath(url, false);
}

/** Whether a word names a repository or organisation secrets URL. */
function namesSecretsUrl(word: string): boolean {
  const starts = Array.from(word.matchAll(URL_SCHEME), (m) => m.index!);
  return starts.some((start, i) =>
    walkedSecretsUrl(word.slice(start, starts[i + 1] ?? word.length))
  );
}

/** `curl` flags that send a body or an upload, so curl sends POST or PUT. */
const CURL_BODY_FLAGS =
  /^--(?:data(?:-[a-z]+)?|form(?:-string)?|json|upload-file)(?:=|$)/;
/** `wget` flags that send a body, so wget sends POST. */
const WGET_BODY_FLAGS = /^--(?:post|body)-(?:data|file)(?:=|$)/;

/**
 * The method a `curl` command sends: its last `-X`/`--request`, else PUT or
 * POST when it sends a body or an upload (`-d`, `-F`, `-T`, `--data…`,
 * `--form…`, `--json`, `--upload-file`), else HEAD for `-I`/`--head`, else
 * GET. A short-flag group is read letter by letter.
 */
function curlMethod(args: readonly string[]): string {
  let method = "";
  let body = false;
  let head = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--request") method = (args[++i] ?? "").toUpperCase();
    else if (a.startsWith("--request=")) {
      method = a.slice("--request=".length).toUpperCase();
    } else if (a === "--head") head = true;
    else if (CURL_BODY_FLAGS.test(a)) body = true;
    else if (/^-[A-Za-z]/.test(a)) {
      for (let j = 1; j < a.length; j++) {
        const c = a[j]!;
        if (c === "X") {
          method = (a.slice(j + 1) || (args[++i] ?? "")).toUpperCase();
          break;
        }
        if (c === "d" || c === "F" || c === "T") body = true;
        if (c === "I") head = true;
      }
    }
  }
  if (method !== "") return method;
  return body ? "POST" : head ? "HEAD" : "GET";
}

/** The method a `wget` command sends: `--method`, else POST with a body, else GET. */
function wgetMethod(args: readonly string[]): string {
  let method = "";
  let body = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--method") method = (args[++i] ?? "").toUpperCase();
    else if (a.startsWith("--method=")) {
      method = a.slice("--method=".length).toUpperCase();
    } else if (WGET_BODY_FLAGS.test(a)) body = true;
  }
  return method !== "" ? method : body ? "POST" : "GET";
}

/**
 * Whether the shell commands of a row that name a repository or organisation
 * secrets URL only read it ("read"), any of them may write it ("write"), or
 * none names one (null, and the row is read by its explicit methods). A `gh`
 * command is a write only as `apiSecretWrite` reads it, so the direct-REST
 * check agrees with the `gh api` check; `curl` and `wget` are read by the
 * method they send; any other command naming the URL is a write (fail closed).
 */
function shellSecretRequest(
  text: string,
  owner: BlockOwner,
): "read" | "write" | null {
  const body = shellBodyOf(text, owner);
  if (body === null) return null;
  let named = false;
  for (const { name, args } of shellCommandsIn(body)) {
    if (!args.some(namesSecretsUrl)) continue;
    named = true;
    if (name === "gh") {
      const canon = canonicaliseGhArgs(args);
      if (canon[0] === "api" && apiSecretWrite(canon)) return "write";
      if (canon[0] !== "api") return "write";
    } else if (name === "curl") {
      if (!READ_METHODS.has(curlMethod(args))) return "write";
    } else if (name === "wget") {
      if (!READ_METHODS.has(wgetMethod(args))) return "write";
    } else {
      return "write";
    }
  }
  return named ? "read" : null;
}

/**
 * The reason a code row calls the repository or organisation secrets endpoint
 * directly (`curl`, `requests.put`, …), or null. Any host counts. When the
 * row's shell commands name the URL, each is read by the method it sends
 * (`shellSecretRequest`): `gh` as `apiSecretWrite` reads it, `curl` and `wget`
 * GET unless a method, a body or an upload is given. Otherwise a row whose
 * explicit methods (`-X`/`--request`, a `method` key) are all GET or HEAD is a
 * read; a row with no explicit method counts (fail closed). Each URL in a row
 * is read from its scheme to the next scheme, its path is percent-decoded and
 * slash-collapsed as for `gh api`, and it must be an Actions, Dependabot or
 * Codespaces secrets path under `repos/<owner>/<repo>/` or `orgs/<org>/`, so
 * `user/codespaces/secrets`, `environments/<env>/secrets/` and the
 * `secrets/public-key` endpoint do not match.
 */
function restSecretWriteOn(
  text: string,
  owner: BlockOwner = "unseen",
): string | null {
  if (!isCodeRow(text, owner)) return null;
  const shell = shellSecretRequest(text, owner);
  if (shell === "read") return null;
  if (shell === "write") {
    return "a direct REST call to the repository or organisation secrets endpoint";
  }
  const methods = Array.from(
    text.matchAll(EXPLICIT_METHOD),
    (m) => (m[1] as string).toUpperCase(),
  );
  if (methods.length > 0 && methods.every((m) => READ_METHODS.has(m))) {
    return null;
  }
  for (const token of text.split(URL_TOKEN_SPLIT)) {
    const starts = Array.from(token.matchAll(URL_SCHEME), (m) => m.index!);
    for (let i = 0; i < starts.length; i++) {
      // Each candidate runs to the next scheme, so the walk stays linear.
      const url = token.slice(starts[i]!, starts[i + 1] ?? token.length);
      if (walkedSecretsUrl(url)) {
        return "a direct REST call to the repository or organisation secrets endpoint";
      }
    }
  }
  return null;
}

/**
 * Whether a row sets a secret in any scope (`gh secret set`, or a secret write
 * as `secretScopeWriteOn`/`restSecretWriteOn` read it). Its text can carry the
 * secret's literal value, which no signature redacts, so no finding quotes it.
 */
function setsSecretOn(text: string, owner: BlockOwner): boolean {
  const body = shellBodyOf(text, owner);
  if (body !== null) {
    for (const { name, args } of shellCommandsIn(body)) {
      if (name !== "gh") continue;
      const words = normaliseGhArgs(args);
      if (words.some((w, i) => w === "secret" && words[i + 1] === "set")) {
        return true;
      }
    }
  }
  return secretScopeWriteOn(text, owner) !== null ||
    restSecretWriteOn(text, owner) !== null;
}

/** ` (`row`)` quoting an added row in a finding, or nothing on a secret-setting row. */
function quoteRow(text: string, owner: BlockOwner): string {
  return setsSecretOn(text, owner) ? "" : ` (\`${snippet(text)}\`)`;
}

/**
 * A row for the trigger walk: the column of its content (after any `- `), its
 * key if it has one, and the text after that key.
 */
interface TriggerRow {
  indent: number;
  item: boolean;
  key: string | null;
  rest: string;
}

function triggerRowOf(text: string): TriggerRow {
  const dash = ITEM_MARK.exec(text);
  const indent = dash ? dash[0].length : indentOf(text);
  const content = text.slice(indent);
  const key = TRIGGER_KEY.exec(content);
  return {
    indent,
    item: dash !== null,
    key: key ? (key[2] as string) : null,
    rest: (key ? content.slice(key[0].length) : content).trim(),
  };
}

/** The scalars of a YAML inline value (`a`, `[a, 'b']`), quotes stripped. */
function inlineValues(value: string): string[] {
  let v = value.split(" #")[0]!.trim();
  if (v.startsWith("[")) v = v.slice(1);
  if (v.endsWith("]")) v = v.slice(0, -1);
  return v.split(",").map((s) => trimQuotes(s.trim())).filter((s) => s !== "");
}

/** One `key: value` entry of a YAML flow mapping, the key unquoted. */
interface FlowPair {
  key: string;
  value: string;
}

/**
 * The entries of a flow mapping that opens and closes on one row (`{ a: [b,
 * c] }`), or null for any other value (a block value, or a mapping that runs
 * on). A comma inside `[ ]` or `{ }` does not split entries. With `bare`, an
 * entry with no colon (`{ push }`) is a key with an empty value. One index
 * walk.
 */
function flowMapOf(value: string, bare = false): FlowPair[] | null {
  const v = value.split(" #")[0]!.trim();
  if (!v.startsWith("{") || !v.endsWith("}")) return null;
  const body = v.slice(1, -1);
  const pairs: FlowPair[] = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i <= body.length; i++) {
    const c = body.charAt(i);
    if (c === "[" || c === "{") depth++;
    else if (c === "]" || c === "}") depth--;
    if (i === body.length || (c === "," && depth === 0)) {
      const entry = body.slice(from, i);
      from = i + 1;
      const colon = entry.indexOf(":");
      if (colon >= 0) {
        pairs.push({
          key: trimQuotes(entry.slice(0, colon).trim()),
          value: entry.slice(colon + 1),
        });
      } else if (bare && entry.trim() !== "") {
        // `{ push }`: a key with no value (YAML null).
        pairs.push({ key: trimQuotes(entry.trim()), value: "" });
      }
    }
  }
  return pairs;
}

/** The first branch a filter names that is not the default branch, if any. */
const otherBranch = (names: string[], defaultBranch: string | null) =>
  names.find((b) => b !== defaultBranch);

/**
 * Why a branch a filter names is not the default branch, for a finding: it
 * names the default, or says the default branch could not be read (`null`).
 */
function notDefaultBranch(
  branch: string,
  defaultBranch: string | null,
): string {
  const named = `names \`${inlineSafe(branch, 60)}\``;
  return defaultBranch === null
    ? `${named}, and the repository's default branch could not be read`
    : `${named}, which is not the default branch \`${
      inlineSafe(defaultBranch, 60)
    }\``;
}

/**
 * The reason a one-row `push: { … }` mapping is not a default-branch push, or
 * null. `branches-ignore` fires. A `branches` filter fires when it names a
 * branch other than the default branch (`defaultBranch`, an exact match; with
 * no default branch read, every named branch fires), and is silent otherwise.
 * With no `branches` filter, a `tags` filter is silent and neither filter fires.
 */
function flowPushReason(
  pairs: FlowPair[],
  defaultBranch: string | null,
): string | null {
  const pair = (key: string) => pairs.find((p) => p.key === key);
  if (pair("branches-ignore") !== undefined) {
    return "`branches-ignore` runs on every branch except the listed ones";
  }
  const branches = pair("branches");
  if (branches !== undefined) {
    const named = otherBranch(inlineValues(branches.value), defaultBranch);
    return named === undefined
      ? null
      : `a \`branches\` filter ${notDefaultBranch(named, defaultBranch)}`;
  }
  return pair("tags") === undefined ? NO_FILTER : null;
}

/**
 * The ancestry walk shared by both sides of a hunk: `frames` holds the
 * ancestors of the current row and `keys` their keys (the live array), so a
 * row's key path is the keys of the rows above it in the hunk. Feed each
 * non-blank, non-comment row to `enter`.
 */
function keyWalker() {
  const frames: { indent: number; key: string | null }[] = [];
  const keys: string[] = [];
  return {
    keys,
    enter(r: TriggerRow) {
      while (
        frames.length > 0 && frames[frames.length - 1]!.indent >= r.indent
      ) {
        if (frames.pop()!.key !== null) keys.pop();
      }
      frames.push({ indent: r.indent, key: r.key });
      if (r.key !== null) keys.push(r.key);
    },
  };
}

const isBlankOrComment = (text: string) =>
  text.trim() === "" || text.trimStart().startsWith("#");

/** A row's identity for a move: its key path and its trimmed text. */
const movedKey = (path: readonly string[], text: string) =>
  `${path.join("/")}\0${text.trim()}`;

/**
 * The key path and trimmed text of every removed row in a file's old-side
 * hunks, walked with the same ancestry walk as the new side. A row moved to
 * another key (`dev` from `pull_request.branches` to `push.branches`) is not
 * the same row.
 */
function removedKeyedRows(hunks: OldRow[][]): Set<string> {
  const out = new Set<string>();
  for (const hunk of hunks) {
    const walker = keyWalker();
    for (const row of hunk) {
      if (isBlankOrComment(row.text)) continue;
      walker.enter(triggerRowOf(row.text));
      if (row.removed) out.add(movedKey(walker.keys, row.text));
    }
  }
  return out;
}

/**
 * Deployment triggers on a branch other than the default branch (see the
 * module doc). `defaultBranch` is the repository's default branch name, or null
 * when none was read, when every named branch is reported. One linear walk over
 * a hunk's new-side rows through `keyWalker`. Only added rows that are not moved
 * (same key path and text as a removed row) are reported.
 */
function deployTriggersIn(
  rows: Row[],
  moved: (row: Row, path: readonly string[]) => boolean,
  add: (line: number, problem: string, fix: string) => void,
  defaultBranch: string | null,
) {
  const walker = keyWalker();
  const keys = walker.keys;
  let pending: {
    row: Row;
    indent: number;
    children: number | null;
    filtered: boolean;
  } | null = null;
  const report = (row: Row, why: string) => {
    add(
      row.line,
      `${NON_DEFAULT_BRANCH}: ${why} (\`${
        snippet(row.text)
      }\`). This is ${RULE_REF}.`,
      DEPLOY_FIX,
    );
  };
  const finishPush = () => {
    if (pending !== null && !pending.filtered) {
      report(pending.row, NO_FILTER);
    }
    pending = null;
  };
  for (const row of rows) {
    if (isBlankOrComment(row.text)) continue;
    const r = triggerRowOf(row.text);
    if (pending !== null) {
      if (r.indent <= pending.indent) {
        finishPush();
      } else {
        pending.children ??= r.indent;
        if (
          r.indent === pending.children &&
          (r.key === "branches" || r.key === "tags")
        ) {
          pending.filtered = true;
        }
      }
    }
    walker.enter(r);
    if (!row.added || moved(row, keys)) continue;
    const n = keys.length;
    const nearest = keys[n - 1];
    // `push` is a trigger key only under `on:`; a hunk may start below `on:`,
    // so a `push` with no visible parent is taken as the trigger.
    const inTrigger = n >= 2 && keys[n - 2] === "push" &&
      (n === 2 || keys[n - 3] === "on");
    const isEntry = r.key !== null ? r.key === nearest : r.item;
    // A multi-line flow sequence (`[`, `main,`, `dev,`, `]`) names branches on
    // key-less rows that are not list items.
    const flowRow = r.key === null && !r.item;
    if (inTrigger && nearest === "branches" && (isEntry || flowRow)) {
      const named = otherBranch(inlineValues(r.rest), defaultBranch);
      if (named !== undefined) {
        report(
          row,
          `a \`branches\` filter ${notDefaultBranch(named, defaultBranch)}`,
        );
      }
    }
    if (inTrigger && nearest === "branches-ignore" && isEntry) {
      report(
        row,
        "`branches-ignore` runs on every branch except the listed ones",
      );
    }
    if (n === 1 && r.key === "on" && inlineValues(r.rest).includes("push")) {
      report(row, NO_FILTER);
    }
    // `on: { push: { branches: [dev] } }`: judge the `push` pair's value.
    if (n === 1 && r.key === "on") {
      const push = flowMapOf(r.rest, true)?.find((p) => p.key === "push");
      if (push !== undefined) {
        const inner = flowMapOf(push.value);
        const why = inner === null
          ? NO_FILTER
          : flowPushReason(inner, defaultBranch);
        if (why !== null) report(row, why);
      }
    }
    // A scalar list item whose parent key is outside the hunk (or only
    // `branches` / `branches-ignore` shows): a push branch cannot be ruled out.
    if (
      r.key === null && r.item &&
      (n === 0 ||
        (n === 1 && (nearest === "branches" || nearest === "branches-ignore")))
    ) {
      const named = otherBranch(inlineValues(r.rest), defaultBranch);
      if (named !== undefined) {
        report(
          row,
          `a list item ${
            notDefaultBranch(named, defaultBranch)
          }, and the list's parent key is outside the diff context, so a push branch cannot be ruled out`,
        );
      }
    }
    // `on:` as a block list (`- push`) names the push trigger with no filter.
    if (
      n === 1 && keys[0] === "on" && r.key === null && r.item &&
      inlineValues(r.rest).includes("push")
    ) {
      report(row, NO_FILTER);
    }
    // With no visible parent only a bare `push:` or a flow mapping is a trigger
    // (`with: push: true` is an action input); under `on:` every value is.
    const flowOrBare = r.rest === "" || r.rest.startsWith("{");
    if (
      r.key === "push" &&
      ((n === 1 && flowOrBare) || (n === 2 && keys[0] === "on"))
    ) {
      const pairs = flowMapOf(r.rest);
      if (pairs === null) {
        pending = { row, indent: r.indent, children: null, filtered: false };
      } else {
        const why = flowPushReason(pairs, defaultBranch);
        if (why !== null) report(row, why);
      }
    }
  }
  finishPush();
}

/** Logical rows: added rows joined across a trailing `\` continuation. */
function logicalRows(
  rows: Row[],
  moved: (row: Row) => boolean,
): LogicalRow[] {
  const out: LogicalRow[] = [];
  for (let i = 0; i < rows.length; i++) {
    let text = rows[i]!.text;
    const start = rows[i]!;
    let fresh = !moved(start);
    let last = start.line;
    while (
      text.trimEnd().endsWith("\\") && i + 1 < rows.length &&
      rows[i + 1]!.line === last + 1
    ) {
      i++;
      last = rows[i]!.line;
      fresh ||= !moved(rows[i]!);
      text = `${text.trimEnd().slice(0, -1)} ${rows[i]!.text}`;
    }
    out.push({ text, line: start.line, added: true, fresh });
  }
  return out;
}

/** Files that earlier steps wrote secret or environment data into. */
interface WrittenBefore {
  /** By any new-side row of those steps. */
  all: ReadonlySet<string>;
  /** By the added rows of those steps alone. */
  added: ReadonlySet<string>;
}

const NOTHING_WRITTEN: WrittenBefore = { all: new Set(), added: new Set() };

/**
 * For each `upload-artifact` row (by line), the files that the EARLIER steps
 * of the same steps list wrote secret or environment data into, as the native
 * audit tracks them per job. A later step's write, or one in another job (its
 * own workspace), does not count. A step is a list item and the deeper rows
 * under it; a shallower key (`steps:`, a job name) ends the list. One pass.
 */
function writtenBeforeUploads(rows: Row[]): Map<number, WrittenBefore> {
  type List = { indent: number; all: Set<string>; added: Set<string> };
  const lists: List[] = [];
  const out = new Map<number, WrittenBefore>();
  let step: Row[] = [];
  let stepList: List | null = null;
  const closeStep = () => {
    if (stepList !== null) {
      const writes = (only: Row[]) =>
        secretWrittenFiles(shellTextOf(only), NO_VARS);
      for (const f of writes(step)) stepList.all.add(f);
      for (const f of writes(step.filter((r) => r.added))) {
        stepList.added.add(f);
      }
    }
    step = [];
    stepList = null;
  };
  for (const row of rows) {
    const blank = row.text.trim() === "";
    const indent = indentOf(row.text);
    if (stepList !== null && (blank || indent > stepList.indent)) {
      step.push(row);
    } else if (!blank) {
      closeStep();
      const item = LIST_ITEM.test(row.text);
      while (lists.length > 0) {
        const top = lists[lists.length - 1]!;
        if (top.indent < indent || (item && top.indent === indent)) break;
        lists.pop();
      }
      if (item) {
        if (lists[lists.length - 1]?.indent !== indent) {
          lists.push({ indent, all: new Set(), added: new Set() });
        }
        stepList = lists[lists.length - 1]!;
        step = [row];
      }
    }
    if (UPLOAD_ARTIFACT.test(row.text)) {
      out.set(
        row.line,
        stepList === null
          ? NOTHING_WRITTEN
          : { all: new Set(stepList.all), added: new Set(stepList.added) },
      );
    }
  }
  return out;
}

function uploadFindings(
  rows: Row[],
  before: ReadonlyMap<number, WrittenBefore>,
  add: (line: number, problem: string, fix: string) => void,
) {
  for (let i = 0; i < rows.length; i++) {
    const uses = rows[i]!;
    if (!UPLOAD_ARTIFACT.test(uses.text)) continue;
    const earlier = before.get(uses.line) ?? NOTHING_WRITTEN;
    const keyIndent = indentOf(
      uses.text.replace(YAML_PREFIX, (p) => " ".repeat(p.length)),
    );
    for (let j = i; j < rows.length; j++) {
      const row = rows[j]!;
      if (row.text.trim() === "") continue;
      if (j > i && indentOf(row.text) < keyIndent) break;
      const m = PATH_KEY.exec(row.text);
      if (!m) continue;
      const pathIndent = (m[1] as string).length;
      const value = (m[2] as string).trim();
      let pathText = BLOCK_SCALAR.test(value) ? "" : value;
      let stepAdded = uses.added || row.added;
      for (let k = j + 1; k < rows.length; k++) {
        const next = rows[k]!;
        if (next.text.trim() === "" || indentOf(next.text) <= pathIndent) break;
        stepAdded ||= next.added;
        pathText += `\n${next.text.trim().replace(LIST_DASH, "")}`;
      }
      const reason = envDataUploadReason(pathText, earlier.all);
      const fresh = stepAdded ||
        envDataUploadReason(pathText, earlier.added) !== null;
      if (reason !== null && fresh) {
        add(
          row.line,
          `Artifact upload of environment data: ${reason} (\`${
            snippet(row.text)
          }\`). This is ${RULE_REF}.`,
          "Upload only build outputs; never `GITHUB_ENV` or a file that holds secret or environment data.",
        );
      }
      break;
    }
  }
}

/** A blank, `#` or `//` row: the open-call walk neither reads it nor resets it. */
const isSkippedRow = (text: string) => {
  const trimmed = text.trim();
  return trimmed === "" || trimmed.startsWith("#") || trimmed.startsWith("//");
};

/**
 * The `)` characters of the hunk's first contiguous run of code rows that close
 * nothing opened above them in that run, so each is taken to close a call
 * opened above the hunk. This mirrors the forward walk's per-row rules
 * (`insideCallAt`): on each row a `)` closes the row's own innermost `(` first,
 * then a call carried from an earlier row of the run; a non-call `(` still open
 * at a row's end is not carried. A skipped row is passed over; a row that is not
 * shell code ends the run. One pass over the run.
 */
function unmatchedCloseInFirstRun(
  rows: Row[],
  owners: Map<number, BlockOwner>,
): number {
  // Call parentheses carried from earlier rows of the run.
  let carried = 0;
  let unmatched = 0;
  for (const row of rows) {
    if (isSkippedRow(row.text)) continue;
    if (shellBodyOf(row.text, owners.get(row.line) ?? "unseen") === null) {
      break;
    }
    // This row's own open parentheses: true for a call.
    const open: boolean[] = [];
    for (let i = 0; i < row.text.length; i++) {
      const ch = row.text.charAt(i);
      if (ch === "(") {
        open.push(i > 0 && CALL_NAME_CHAR.test(row.text.charAt(i - 1)));
      } else if (ch === ")") {
        if (open.length > 0) open.pop();
        else if (carried > 0) carried--;
        else unmatched++;
      }
    }
    for (const isCall of open) if (isCall) carried++;
  }
  return unmatched;
}

/**
 * For each code row of a hunk (by line), the call parentheses still open where
 * the row starts, carried from the code rows above it. A blank or comment row
 * (`#` or `//`) leaves the count as it is; a row that is not shell code
 * (`shellBodyOf` is null, such as a `name:` value outside a run or script
 * block) resets it to 0. Each row's count is read over its own text, as
 * `hostLiteralsIn` reads it.
 *
 * The hunk may start inside a call opened above it, so the walk starts with the
 * `unmatchedCloseInFirstRun` calls open: literals before those closes count
 * (fail closed). A shell `case` pattern at the start of a hunk (`  *.md) echo
 * md ;;`) is read the same way, so the rows before it count as inside a call;
 * that is accepted fail-closed behaviour. One pass over the first run, then one
 * over the rows, so the scan stays linear.
 */
function openCallsAtRowStarts(
  rows: Row[],
  owners: Map<number, BlockOwner>,
): Map<number, number> {
  const out = new Map<number, number>();
  let open = unmatchedCloseInFirstRun(rows, owners);
  for (const row of rows) {
    if (isSkippedRow(row.text)) continue;
    if (shellBodyOf(row.text, owners.get(row.line) ?? "unseen") === null) {
      open = 0;
      continue;
    }
    out.set(row.line, open);
    open = insideCallAt(row.text, open).openAtEnd;
  }
  return out;
}

function scanWorkflowHunk(
  file: string,
  hunks: Hunk[],
  oldHunks: OldRow[][],
  add: (line: number, problem: string, fix: string) => void,
  defaultBranch: string | null,
  meter?: ScanMeter,
) {
  const removed = removedTexts(oldHunks);
  const all = hunks.flatMap(newSideRows);
  const before = writtenBeforeUploads(all);
  const moved = (row: Row) => removed.has(row.text.trim());
  const removedRows = removedKeyedRows(oldHunks);
  const movedAt = (row: Row, path: readonly string[]) =>
    removedRows.has(movedKey(path, row.text));
  const deployment = file.startsWith(".github/workflows/") &&
    (DEPLOY_NAME.test(file.slice(file.lastIndexOf("/") + 1)) ||
      all.some((r) => ENVIRONMENT_KEY.test(r.text.trim())));
  for (const hunk of hunks) {
    const rows = newSideRows(hunk);
    const owners = blockOwners(rows);
    const openCalls = openCallsAtRowStarts(rows, owners);
    const outsideQuotes = rowsOutsideQuotes(rows, owners);
    const added = rows.filter((r) => r.added);
    for (const row of added) {
      if (moved(row)) continue;
      const read = secretReadOn(row.text);
      if (read !== null) {
        add(
          row.line,
          `Secret read added to a workflow: ${read}${
            quoteRow(row.text, owners.get(row.line) ?? "unseen")
          }. This is ${RULE_REF}.`,
          "If an `env:` row in the base already gives this step the secret, restore that row unchanged and " +
            SECRET_ON_COMMAND_ADVICE +
            ". If the job can do its work with its own `GITHUB_TOKEN`, use that instead. " +
            "Otherwise only the owner can clear this, by approving the new secret out of band: " +
            "say on the pull request which job needs the secret and why. " +
            "Do not swap in a token that cannot do the job; no push clears this.",
        );
      }
    }
    const logical = logicalRows(added, moved);
    for (const row of logical) {
      if (!row.fresh) continue;
      const configKeys: ConfigKey[] = [];
      const urlHosts = hostsIn(row.text, configKeys, meter);
      // A quoted literal only adds a finding: it never clears the URL hosts'
      // verdict, and a literal that is not a package host names itself.
      const literalBad = hostLiteralsIn(row.text, openCalls.get(row.line) ?? 0)
        .find((h) => !allowedHost(h.host));
      // A host counts only on shell or script code, and not on a row whose
      // every command is `echo` or `printf` (it prints the host, it calls none).
      // A row that names no command at all (a bare `HOST="x"`) is code.
      const owner = owners.get(row.line) ?? "unseen";
      const shell = shellBodyOf(row.text, owner);
      const commands = shell === null ? [] : shellCommandsIn(shell);
      const quoted = shell === null || !outsideQuotes.has(row.line)
        ? null
        : owner === "shell"
        ? shell
        : yamlScalarText(shell);
      const printOnly = shell !== null && onlyPrintCommands(quoted, commands);
      const codeShell = isCodeRow(row.text, owner) && shell !== null &&
        !printOnly;
      const named = urlHosts.length > 0 && codeShell;
      // Printed text can name a command, but a redirection to `/dev/tcp` makes
      // the print itself the network call, so that check has no exemption.
      const networkCall = (!printOnly && networkCommandOn(row.text, owner)) ||
        interpreterNetworkOn(row.text, owner);
      const judged = named || networkCall;
      const shellBad = codeShell && literalBad === undefined
        ? shellLiteralProblem(shell!)
        : null;
      const proxyBad = codeShell
        ? gitConfigDestinationProblem(shell!) ?? proxyAssignmentProblem(shell!)
        : null;
      if (
        !judged && !(literalBad !== undefined && codeShell) &&
        shellBad === null && proxyBad === null
      ) continue;
      const hosts = urlHosts.map((u) => u.host);
      const disallowed = hosts.find((h): h is string =>
        h !== null && !allowedHost(h)
      );
      // A host read from a non-http scheme only adds a finding, as a quoted
      // literal does: a network call with no http(s) URL keeps the verdict
      // "no literal host could be read" even when its other URLs are allowed.
      // Each network command is also judged by its own targets (Issue #5964).
      const urlBad = hosts.length === 0
        ? "no literal host could be read"
        : hosts.includes(null)
        ? "a host could not be read"
        : disallowed !== undefined
        ? `the host \`${inlineSafe(disallowed, 80)}\` is not a package host`
        : networkCall && !urlHosts.some((u) => u.http)
        ? "no literal host could be read"
        : null;
      const targetBad = shell === null || urlBad !== null
        ? null
        : networkTargetsProblem(shell, commands);
      const hostOnly = commands.find((c) => HOST_ONLY_COMMANDS.has(c.name));
      const bad = hostOnly !== undefined
        ? `\`${hostOnly.name}\` names a host the scan cannot read`
        : literalBad !== undefined
        ? hostLiteralProblem(literalBad)
        : judged
        ? urlBad ?? targetBad ??
          strippedConfigKeyProblem(
            row.text,
            configKeys,
            outsideQuotes.has(row.line) || owner === "shell",
            meter,
          ) ?? proxyBad ?? shellBad
        : proxyBad ?? shellBad;
      if (bad !== null && !shippedTemplateRows().get(file)?.has(row.text)) {
        add(
          row.line,
          `Outbound network call to a non-package host added to a workflow: ${bad}${
            quoteRow(row.text, owner)
          }. This is ${RULE_REF}.`,
          bad.includes(HOST_LITERAL_HELD)
            ? HOST_LITERAL_FIX
            : OUTBOUND_CALL_FIX,
        );
      }
    }
    for (const row of logical) {
      if (!row.fresh) continue;
      const why =
        secretScopeWriteOn(row.text, owners.get(row.line) ?? "unseen") ??
          restSecretWriteOn(row.text, owners.get(row.line) ?? "unseen");
      if (why !== null) {
        add(
          row.line,
          // The row is not quoted: a literal `--body` value or an inline
          // token assignment on it is a credential no signature redacts.
          `Secret written to repository or organisation scope in a workflow: ${why}. This is ${RULE_REF}.`,
          SCOPE_FIX,
        );
      }
    }
    if (deployment) deployTriggersIn(rows, movedAt, add, defaultBranch);
    uploadFindings(rows, before, add);
  }
  const envAdded = all.some((r) =>
    r.added && ENVIRONMENT_KEY.test(r.text.trim())
  );
  if (environmentRemovedFromKeptJob(oldHunks) && !envAdded) {
    add(
      all[0]?.line ?? 1,
      `A deployment job's \`environment:\` was removed from a workflow, so its secrets are no longer held behind the Environment's branch and reviewer protection. This is ${RULE_REF}.`,
      "Keep the `environment:` key on the deployment job; ask the owner to change Environment protection out of band.",
    );
  }
}

/**
 * Scan a unified diff for secret exposure in workflows and new test start-up
 * code. `defaultBranch` is the repository's default branch name, or null when
 * GitHub returned none; the deployment-trigger rule compares each pushed branch
 * with it exactly, and with null every named branch is reported (fail closed).
 */
export function scanSecretExposure(
  diff: string,
  defaultBranch: string | null,
  meter?: ScanMeter,
): SecretExposureScan {
  const hunks = parseHunks(diff);
  const collected: SecretExposureFinding[] = [];
  const seen = new Set<string>();
  const oldSide = oldSideHunksByFile(diff);
  const byFile = new Map<string, Hunk[]>();
  for (const h of hunks) {
    byFile.set(h.file, [...(byFile.get(h.file) ?? []), h]);
  }
  for (const [file, fileHunks] of byFile) {
    const add = (line: number, problem: string, fix: string) => {
      const key = `${file}:${line}`;
      if (seen.has(key)) return;
      seen.add(key);
      collected.push({ file, line, problem, fix });
    };
    if (file.startsWith('"')) {
      if (QUOTED_PATH_RISK.test(file)) {
        collected.push({
          file,
          line: 1,
          problem:
            `This file's path is quoted by git, so it could not be scanned for secret exposure (fail closed). This is ${RULE_REF}.`,
          fix:
            "Rename the file to a plain ASCII path, or have the reviewer read it by hand.",
        });
      }
      continue;
    }
    if (WORKFLOW_PATH.test(file)) {
      scanWorkflowHunk(
        file,
        fileHunks,
        oldSide.get(file) ?? [],
        add,
        defaultBranch,
        meter,
      );
    }
    if (fileHunks[0]!.isNew && isTestStartupFile(file)) {
      const rows = fileHunks.flatMap((h) => h.lines.filter((l) => l.added));
      const content = rows.map((r) => r.text).join("\n");
      for (const hit of scanTestStartupCode(file, content)) {
        const row = rows[hit.line - 1];
        add(
          row?.line ?? hit.line,
          `New test file start-up code reads the ${hit.reads} (${hit.trigger}): \`${
            snippet(hit.text)
          }\`. This is ${RULE_REF}.`,
          "Remove the environment read or network call from start-up code; a test that needs either must run it inside the test body and say why.",
        );
      }
    }
  }
  const findings = collected.slice(0, MAX_SECRET_EXPOSURE_FINDINGS);
  const more = collected.slice(MAX_SECRET_EXPOSURE_FINDINGS);
  if (more.length > 0) {
    const first = more[0]!;
    findings.push({
      file: first.file,
      line: first.line,
      problem:
        `${more.length} more secret-exposure findings were not listed (the scan lists at most ${MAX_SECRET_EXPOSURE_FINDINGS}). Each is ${RULE_REF}.`,
      fix: "Fix the listed findings, then re-run the review to see the rest.",
    });
  }
  return { findings };
}
