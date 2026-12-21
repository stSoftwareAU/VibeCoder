/** Untrusted child protocol: call the project's public handler with JSON inputs. */
const { handle } = await import("./candidate/app.ts");
if (typeof handle !== "function") throw new Error("app.ts must export handle");
const requests: Record<string, unknown>[] = JSON.parse(Deno.args[0]!);
const responses: unknown[] = [];
for (const request of requests) responses.push(await handle(request));
console.log(JSON.stringify(responses));
