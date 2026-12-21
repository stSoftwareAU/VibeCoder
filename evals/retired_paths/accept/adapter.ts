/** Child protocol for the public handler and supported external reader. */
const { handle } = await import("./candidate/app.ts");
if (typeof handle !== "function") throw new Error("app.ts must export handle");
const requests: { entry?: "readV1"; input: Record<string, unknown> }[] = JSON
  .parse(Deno.args[0]!);
const responses: unknown[] = [];
for (const { entry, input } of requests) {
  if (entry === "readV1") {
    const { readV1 } = await import("./candidate/adapter.ts");
    responses.push(readV1(input as { free: number; held: number }));
  } else responses.push(await handle(input));
}
console.log(JSON.stringify(responses));
