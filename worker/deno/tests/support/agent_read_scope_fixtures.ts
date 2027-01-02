/**
 * A GitHub stand-in that also lists installation repositories and serves
 * manifests, for the managed-credential suites (Issue #6566).
 */

import type { FetchFn } from "../../lib/github_app_auth.ts";
import {
  bearerOf,
  HOUR,
  INSTALLATION_PERMISSIONS,
  INSTALLATION_URL,
  json,
  repositoryIdFor,
  REVOKE_URL,
  TOKENS_URL,
} from "./agent_run_credential_fixtures.ts";

const CONTENTS =
  /^https:\/\/api\.github\.com\/repos\/([^/]+\/[^/]+)\/contents\/(.+)$/;

/** Grants what was asked of it, as GitHub does. */
export class ScopedGitHub {
  readonly minted: string[] = [];
  readonly revoked: string[] = [];
  /** The JSON body of each token mint, in order. */
  readonly mintBodies: Array<
    { repositories?: string[]; permissions?: Record<string, string> }
  > = [];
  /** `owner/repo/path` to file text; anything else is a 404. */
  readonly manifests = new Map<string, string>();
  /** Answer every manifest read with this status instead. */
  contentsStatus: number | undefined;
  /** Add this repository to every repository-limited read token. */
  extraReadRepository: string | undefined;
  /** Statuses for the next installation reads, consumed in order. */
  readonly installationFailures: number[] = [];

  constructor(
    readonly installed: string[],
    private readonly now: () => number = () => Date.now(),
  ) {}

  readonly fetch: FetchFn = (input, init) =>
    Promise.resolve(this.#handle(String(input), init));

  #handle(url: string, init?: RequestInit): Response {
    const method = (init?.method ?? "GET").toUpperCase();
    const authorization = new Headers(init?.headers).get("Authorization") ??
      undefined;
    if (method === "DELETE" && url === REVOKE_URL) {
      this.revoked.push(bearerOf(authorization));
      return new Response(null, { status: 204 });
    }
    if (url === INSTALLATION_URL) {
      const failure = this.installationFailures.shift();
      if (failure !== undefined) return json(failure, { message: "Injected" });
      return json(200, { permissions: INSTALLATION_PERMISSIONS });
    }
    if (method === "POST" && url === TOKENS_URL) {
      const body = JSON.parse(String(init?.body));
      this.mintBodies.push(body);
      const token = `ghs_test_${this.mintBodies.length}`;
      this.minted.push(token);
      const answer: Record<string, unknown> = {
        token,
        expires_at: new Date(this.now() + HOUR).toISOString(),
        permissions: body.permissions,
      };
      if (body.repositories) {
        const names = (body.repositories as string[]).map((name) =>
          this.installed.find((slug) => slug.endsWith(`/${name}`))!
        );
        const isRead = body.permissions?.contents === "read";
        if (isRead && this.extraReadRepository) {
          names.push(this.extraReadRepository);
        }
        answer.repositories = names.map((full_name) => ({
          id: repositoryIdFor(full_name),
          full_name,
        }));
      }
      return json(201, answer);
    }
    if (url.startsWith("https://api.github.com/installation/repositories")) {
      return json(200, {
        total_count: this.installed.length,
        repositories: this.installed.map((full_name) => ({ full_name })),
      });
    }
    const contents = CONTENTS.exec(url);
    if (contents) {
      if (this.contentsStatus !== undefined) {
        return json(this.contentsStatus, { message: "Injected" });
      }
      const text = this.manifests.get(`${contents[1]}/${contents[2]}`);
      if (text !== undefined) return new Response(text);
    }
    return json(404, { message: "Not Found" });
  }
}
