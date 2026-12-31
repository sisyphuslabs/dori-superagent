import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";

import { AnswerRightError } from "./messenger/http.ts";

/** A name for this machine that a copied home folder does not carry along. */
export const machineName = (id: string): string => {
  if (!/^[0-9a-f-]{32,36}$/i.test(id.trim()))
    throw new AnswerRightError(
      "this machine has no id of its own, so it cannot hold the answer right: set DORI_MACHINE_ID to 32 random hex digits that no other machine has",
    );
  return createHash("sha256").update(id.trim().toLowerCase()).digest("hex").slice(0, 12);
};

/** The id the machine itself has, or the one a container was given. */
export const machineId = (platform: string = process.platform): string => {
  if (platform !== "linux" && platform !== "darwin")
    throw new AnswerRightError(`the answer right needs Linux or macOS, not ${platform}`);
  const given = process.env["DORI_MACHINE_ID"];
  if (given) return given;
  const file = "/etc/machine-id"; // a container often has none
  if (platform === "linux") return existsSync(file) ? readFileSync(file, "utf8") : "";
  const out = Bun.spawnSync(["/usr/sbin/ioreg", "-rd1", "-c", "IOPlatformExpertDevice"]).stdout.toString();
  return /"IOPlatformUUID" = "([^"]+)"/.exec(out)?.[1] ?? "";
};
