/** Stateful GitHub issue service fake shared by tally and production recovery tests. */

interface FakeComment {
  author: string;
  body: string;
  createdAt: string;
}

interface FakeIssue {
  number: number;
  body: string;
  author: string;
  comments: FakeComment[];
  labels: string[];
}

function arg(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

export function createRepoFastFailureGhStub(
  start = 500,
  repo = "acme/widgets",
  author = "vibe-bot",
) {
  let next = start;
  const issues = new Map<number, FakeIssue>();
  const calls: string[][] = [];
  let failComment: string | undefined;
  let failEdit: string | undefined;
  let failLabel: string | undefined;
  let commentAuthor = author;

  const ghFn = (args: string[]): Promise<string> => {
    calls.push(args);
    const [cmd, sub] = args;
    if (cmd === "api") {
      // `createGhEscalationClient`'s REST attempts — always rejected here so
      // every test exercises its documented CLI fallback (Issue #2958).
      if (sub === "-X" && args[2] === "POST") {
        return Promise.reject(new Error("REST API not available in stub"));
      }
      // GET repos/{repo}/issues/{n}/comments?per_page=100&page={page}
      const m = /issues\/(\d+)\/comments\?per_page=\d+&page=(\d+)/.exec(
        args[1] ?? "",
      );
      if (m) {
        const number = parseInt(m[1]!, 10);
        const page = parseInt(m[2]!, 10);
        const issue = issues.get(number);
        if (!issue) {
          return Promise.reject(new Error(`no such issue #${number}`));
        }
        const perPage = Number(
          new URLSearchParams(args[1]!.split("?")[1]).get("per_page"),
        );
        return Promise.resolve(JSON.stringify(
          issue.comments.slice((page - 1) * perPage, page * perPage).map((
            c,
            i,
          ) => ({
            id: i + 1,
            body: c.body,
            created_at: c.createdAt,
            user: { login: c.author },
          })),
        ));
      }
      return Promise.reject(
        new Error(`unexpected gh api args: ${args.join(" ")}`),
      );
    }
    if (cmd === "issue" && sub === "list") {
      const rows = [...issues.values()].map((i) => ({
        number: i.number,
        body: i.body,
        author: { login: i.author },
      }));
      return Promise.resolve(JSON.stringify(rows));
    }
    if (cmd === "issue" && sub === "create") {
      if (args.includes("--label")) {
        return Promise.reject(
          new Error("could not add label: 'bug' not found"),
        );
      }
      const body = arg(args, "--body") ?? "";
      const number = next++;
      issues.set(number, {
        number,
        body,
        author,
        comments: [],
        labels: [],
      });
      return Promise.resolve(
        `https://github.com/${repo}/issues/${number}\n`,
      );
    }
    if (cmd === "issue" && sub === "comment") {
      if (failComment) return Promise.reject(new Error(failComment));
      const number = parseInt(args[2]!, 10);
      const body = arg(args, "--body") ?? "";
      const issue = issues.get(number);
      if (!issue) {
        return Promise.reject(new Error(`no such issue #${number}`));
      }
      issue.comments.push({
        author: commentAuthor,
        body,
        createdAt: new Date().toISOString(),
      });
      return Promise.resolve("");
    }
    if (cmd === "issue" && sub === "view") {
      const number = parseInt(args[2]!, 10);
      const issue = issues.get(number);
      if (!issue) {
        return Promise.reject(new Error(`no such issue #${number}`));
      }
      return Promise.resolve(JSON.stringify({
        body: issue.body,
        comments: issue.comments.map((c) => ({
          author: c.author,
          body: c.body,
        })),
      }));
    }
    if (cmd === "issue" && sub === "edit") {
      if (args.includes("--add-label")) {
        if (failLabel) return Promise.reject(new Error(failLabel));
        const number = parseInt(args[2]!, 10);
        const label = arg(args, "--add-label") ?? "";
        const issue = issues.get(number);
        if (!issue) {
          return Promise.reject(new Error(`no such issue #${number}`));
        }
        issue.labels.push(label);
        return Promise.resolve("");
      }
      if (failEdit) return Promise.reject(new Error(failEdit));
      const number = parseInt(args[2]!, 10);
      const body = arg(args, "--body") ?? "";
      const issue = issues.get(number);
      if (!issue) {
        return Promise.reject(new Error(`no such issue #${number}`));
      }
      issue.body = body;
      return Promise.resolve("");
    }
    return Promise.reject(new Error(`unexpected gh args: ${args.join(" ")}`));
  };

  return {
    ghFn,
    issues,
    calls,
    seedIssue(number: number, body: string, author = commentAuthor) {
      issues.set(number, { number, body, author, comments: [], labels: [] });
      next = Math.max(next, number + 1);
    },
    setCommentAuthor(author: string) {
      commentAuthor = author;
    },
    failNextComment(message: string) {
      failComment = message;
    },
    failNextEdit(message: string) {
      failEdit = message;
    },
    failNextLabel(message: string) {
      failLabel = message;
    },
  };
}
