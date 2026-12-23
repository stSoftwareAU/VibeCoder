/**
 * What a worker running as a GitHub App needs from `gh` that an installation
 * token cannot give it (Issue #5861).
 *
 * - `GET /user` refuses an installation token, so the App's own login answers.
 * - GitHub does not accept an App as an issue assignee, and the assignee is the
 *   claim lock every host checks. `github_app_claim_assignee` names the user
 *   account that holds it. The App makes the assignment; the account needs no
 *   credential on any host.
 * - `gh` spells an App `app/<slug>` as an author and `<slug>` in a comment,
 *   where the REST API and the rest of the worker use `<slug>[bot]`.
 *
 * Nothing here applies until {@link setAppWorkerIdentity} is called, which
 * worker startup does only with `github_app_required`.
 *
 * Uses Australian English spelling (behaviour, colour, organisation, etc.)
 */

/** The App this worker runs as. */
export interface AppWorkerIdentity {
  /** The user account that holds claims; blank when not configured. */
  claimAssignee: string;
  /** Resolves the App's login, `<slug>[bot]`. */
  login: () => Promise<string>;
}

let identity: AppWorkerIdentity | undefined;

/** Set the App this process runs as, or clear it with `undefined`. */
export function setAppWorkerIdentity(app: AppWorkerIdentity | undefined): void {
  if (!app) {
    identity = undefined;
    return;
  }
  let known: string | undefined;
  identity = {
    claimAssignee: app.claimAssignee,
    login: async () => known ??= await app.login(),
  };
}

/** The App this process runs as, when it runs as one. */
export function appWorkerIdentity(): AppWorkerIdentity | undefined {
  return identity;
}

/**
 * The login to look for among an issue's assignees when asking whether
 * `workerLogin` holds it. The same login unless the worker is an App.
 */
export function claimAssigneeFor(workerLogin: string): string {
  return identity?.claimAssignee && workerLogin.endsWith("[bot]")
    ? identity.claimAssignee
    : workerLogin;
}

/**
 * The answer to `gh api user`, or undefined for any other call. Only the two
 * forms the worker uses are answered; GitHub refuses the rest.
 */
export async function answerAppUser(
  args: readonly string[],
  app: AppWorkerIdentity,
): Promise<string | undefined> {
  switch (args.join(" ")) {
    case "api user":
      return JSON.stringify({ login: await app.login(), type: "Bot" });
    case "api user --jq .login":
      return `${await app.login()}\n`;
  }
  return undefined;
}

const ASSIGNEE_FLAGS = new Set([
  "--add-assignee",
  "--remove-assignee",
  "--assignee",
]);
const ASSIGNEE_VALUE = /^(assignees\[\]=|--(?:add-|remove-)?assignee=)(.*)$/s;

/**
 * Replace the App's login with the account that holds its claims wherever
 * `args` names an assignee.
 *
 * @throws Error when the operator configured no such account.
 */
export async function withClaimAssignee(
  args: readonly string[],
  app: AppWorkerIdentity,
): Promise<readonly string[]> {
  const rewritten: string[] = [];
  for (const [index, arg] of args.entries()) {
    const inline = ASSIGNEE_VALUE.exec(arg);
    const names = inline?.[2] ??
      (ASSIGNEE_FLAGS.has(args[index - 1] ?? "") ? arg : "");
    if (!names.includes("[bot]")) {
      rewritten.push(arg);
      continue;
    }
    const own = await app.login();
    const holders = names.split(",").map((name) => {
      if (name !== own) return name;
      if (app.claimAssignee) return app.claimAssignee;
      throw new Error(
        "github_app_claim_assignee is not set, and GitHub does not accept " +
          `${own} as an assignee`,
      );
    });
    rewritten.push((inline?.[1] ?? "") + holders.join(","));
  }
  return rewritten;
}

/** Re-spell this App, and only this App, as `<slug>[bot]` in `gh` output. */
export async function withAppLogin(
  stdout: string,
  app: AppWorkerIdentity,
): Promise<string> {
  const asAuthor = stdout.includes("app/");
  const asCommenter = stdout.includes('"viewerDidAuthor":true');
  if (!asAuthor && !asCommenter) return stdout;
  const own = await app.login();
  const slug = own.slice(0, -"[bot]".length);
  if (stdout.trim() === `app/${slug}`) return `${own}\n`;
  // Inside a JSON string these quotes would be escaped, so only a real field
  // matches.
  const text = stdout.replaceAll(
    `"login":"app/${slug}"`,
    () => `"login":"${own}"`,
  );
  if (!asCommenter) return text;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return text;
  }
  // A user may share the App's slug, so the name alone is not enough: GitHub
  // must also say that this credential wrote the comment.
  return JSON.stringify(
    parsed,
    (_key, value) =>
      value?.viewerDidAuthor === true && value.author?.login === slug
        ? { ...value, author: { ...value.author, login: own } }
        : value,
  );
}
