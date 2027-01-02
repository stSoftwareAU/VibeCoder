/** A GitHub stand-in for the managed readiness check (Issue #6566). */
import type { FetchFn } from "../../lib/github_app_auth.ts";
import {
  APP_ID,
  HOUR,
  INSTALLATION_ID,
  INSTALLATION_PERMISSIONS,
  INSTALLATION_URL,
  json,
  REVOKE_URL,
  TOKENS_URL,
} from "./agent_run_credential_fixtures.ts";

export const BOT_LOGIN = "synthetic-worker[bot]";

export interface ReadinessFake {
  fetchFn: FetchFn;
  /** `METHOD url` of every request. */
  calls: string[];
  minted: { token: string; body: unknown }[];
  revoked: string[];
  permissions: Record<string, string>;
  repositories: string[];
  /** Status answered by each endpoint; 200 unless overridden. */
  installationStatus: number;
  listStatus: number;
  appStatus: number;
  revokeStatus: number;
}

export function readinessFake(): ReadinessFake {
  const fake: ReadinessFake = {
    calls: [],
    minted: [],
    revoked: [],
    // `administration: write` is the excess case; tests add it when wanted.
    permissions: {
      ...INSTALLATION_PERMISSIONS,
      actions: "write",
      administration: "read",
    },
    repositories: ["acme/one", "acme/two"],
    installationStatus: 200,
    listStatus: 200,
    appStatus: 200,
    revokeStatus: 204,
    fetchFn: (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      fake.calls.push(`${method} ${url}`);
      const answer = (status: number, body: unknown) =>
        Promise.resolve(
          json(status, status < 300 ? body : { message: "Injected" }),
        );
      if (url === INSTALLATION_URL) {
        return answer(fake.installationStatus, {
          id: Number(INSTALLATION_ID),
          permissions: fake.permissions,
          account: { login: "acme" },
        });
      }
      if (url === TOKENS_URL) {
        const body = JSON.parse(String(init?.body ?? "{}"));
        const token = `ghs_readiness_${fake.minted.length + 1}`;
        fake.minted.push({ token, body });
        return Promise.resolve(json(201, {
          token,
          expires_at: new Date(Date.now() + HOUR).toISOString(),
          permissions: body.permissions,
        }));
      }
      if (url.includes("/installation/repositories")) {
        return answer(fake.listStatus, {
          total_count: fake.repositories.length,
          repositories: fake.repositories.map((full_name) => ({ full_name })),
        });
      }
      if (url === REVOKE_URL && method === "DELETE") {
        fake.revoked.push(
          (new Headers(init?.headers).get("Authorization") ?? "")
            .replace(/^Bearer /, ""),
        );
        return Promise.resolve(
          new Response(null, { status: fake.revokeStatus }),
        );
      }
      if (url === "https://api.github.com/app") {
        return answer(fake.appStatus, {
          id: Number(APP_ID),
          slug: "synthetic-worker",
        });
      }
      return answer(404, {});
    },
  };
  return fake;
}
