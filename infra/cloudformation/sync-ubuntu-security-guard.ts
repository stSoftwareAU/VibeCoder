/** Refresh the bootstrap's embedded guard from the canonical CI asset. */
import { ubuntuSecurityGuardSource } from "../../worker/deno/lib/ubuntu_security_workflow.ts";

const templatePath = new URL("./linux-verification-host.yaml", import.meta.url);
const begin = "            # BEGIN GENERATED UBUNTU SECURITY GUARD\n";
const end = "            # END GENERATED UBUNTU SECURITY GUARD\n";

export function embedUbuntuSecurityGuard(
  template: string,
  guard: string,
): string {
  const start = template.indexOf(begin);
  const stop = template.indexOf(end, start + begin.length);
  if (start < 0 || stop < 0) {
    throw new Error(
      "Cannot locate the Ubuntu guard block in the host template",
    );
  }
  // Fn::Sub must emit literal shell expansions, not resolve them as stack names.
  const embedded = guard.replaceAll("${", "${!")
    .trimEnd().split("\n").map((line) => line ? `            ${line}` : "")
    .join("\n");
  return template.slice(0, start + begin.length) + embedded + "\n" +
    template.slice(stop);
}

if (import.meta.main) {
  await Deno.writeTextFile(
    templatePath,
    embedUbuntuSecurityGuard(
      await Deno.readTextFile(templatePath),
      ubuntuSecurityGuardSource(),
    ),
  );
}
