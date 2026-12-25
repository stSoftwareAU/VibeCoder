// Shared fake of the OSV API for the advisory tracking tests (Issue #5717).

/** An OSV npm advisory record; without `fixed`, no patched release exists. */
export function osvVuln(id: string, name: string, fixed?: string) {
  return {
    id,
    aliases: [],
    database_specific: { severity: "HIGH" },
    affected: [{
      package: { ecosystem: "npm", name },
      ranges: [{
        type: "SEMVER",
        events: [{ introduced: "0" }, ...(fixed ? [{ fixed }] : [])],
      }],
    }],
  };
}

/**
 * A `fetch` that answers `querybatch` from `hits` (advisory ids by
 * `name@version`) and serves each record by its id; any status but 200 is an
 * outage.
 */
export function fakeOsv(
  hits: Record<string, string[]>,
  record: unknown,
  status = 200,
): typeof fetch {
  const records = [record].flat() as { id?: string }[];
  return ((input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (status !== 200) {
      return Promise.resolve(new Response("down", { status }));
    }
    if (url.endsWith("/querybatch")) {
      const body = JSON.parse(String(init?.body)) as {
        queries: { package: { name: string }; version: string }[];
      };
      return Promise.resolve(Response.json({
        results: body.queries.map((q) => {
          const ids = hits[`${q.package.name}@${q.version}`];
          return ids ? { vulns: ids.map((id) => ({ id })) } : {};
        }),
      }));
    }
    const found = records.find((r) => url.endsWith(`/vulns/${r.id}`));
    if (found) return Promise.resolve(Response.json(found));
    return Promise.reject(new Error(`unexpected URL ${url}`));
  }) as typeof fetch;
}
