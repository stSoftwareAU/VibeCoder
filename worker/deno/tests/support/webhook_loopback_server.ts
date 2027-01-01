/**
 * A loopback webhook for the crash channel's tests (Issue #6591).
 *
 * `deno task test:unit` grants no `--allow-net`, and the program now sends
 * the crash webhook with curl, so no `fetch` seam can stand in for it.
 * worker/deno/tests/crash_notification_test.ts runs this script in a child
 * process granted `--allow-net=127.0.0.1` and `--allow-write` for one file.
 *
 * Usage:
 *   <this file> record <file>  Listen on 127.0.0.1, print `{"port":N}` on
 *                              stdout, and append each request to <file> as
 *                              one JSON line before answering 200. Runs until
 *                              killed, and at most a minute.
 *   <this file> closed         Bind a port, print `{"port":N}`, close it and
 *                              exit, so the port has no listener.
 *
 * Imports nothing.
 */

const [mode, file] = Deno.args;

function announce(port: number): void {
  console.log(JSON.stringify({ port }));
}

if (mode === "closed") {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const port = (listener.addr as Deno.NetAddr).port;
  listener.close();
  announce(port);
} else if (mode === "record" && file) {
  setTimeout(() => Deno.exit(2), 60_000);
  Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen: ({ port }) => announce(port) },
    async (request) => {
      const line = JSON.stringify({
        method: request.method,
        path: new URL(request.url).pathname,
        contentType: request.headers.get("content-type"),
        body: await request.text(),
      });
      Deno.writeTextFileSync(file, line + "\n", { append: true });
      return new Response(null, { status: 200 });
    },
  );
} else {
  console.error("usage: webhook_loopback_server.ts record <file> | closed");
  Deno.exit(64);
}
