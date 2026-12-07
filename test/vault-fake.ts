import type { Ran, Security } from "../src/vault.ts";

/** A recorder standing in for `security`: values by service, every line it was given. */
export const fakeSecurity = (
  stored: Record<string, string> = {},
): Security & { readonly lines: string[]; readonly calls: string[] } => {
  const lines: string[] = [];
  const calls: string[] = [];
  return {
    lines,
    calls,
    call: (args) => {
      calls.push(args.join(" "));
      if (args[0] === "find-generic-password") {
        const service = args[args.indexOf("-s") + 1] ?? "";
        const value = stored[service];
        if (value === undefined) return { code: 44, out: "", err: "The specified item could not be found" } as Ran;
        const quoted = /^[\x20-\x7e]*$/.test(value)
          ? `"${value}"`
          : `0x${Buffer.from(value).toString("hex").toUpperCase()}  "x"`;
        return { code: 0, out: args.includes("-g") ? "" : `${value}\n`, err: `password: ${quoted}\n` } as Ran;
      }
      const dump = Object.entries(stored)
        .map(
          ([service]) => `keychain: "/x/login.keychain-db"\n    "svce"<blob>="${service}"\n    "acct"<blob>="dori"\n`,
        )
        .join("");
      return { code: 0, out: dump, err: "" } as Ran;
    },
    script: (text) => {
      lines.push(text);
      const add = text.match(/add-generic-password -U -a dori -s (\S+) -T \/usr\/bin\/security -X ([0-9a-f]*)/);
      if (!add) return { code: 1, out: "", err: "bad line" } as Ran;
      stored[add[1] ?? ""] = Buffer.from(add[2] ?? "", "hex").toString("utf8");
      return { code: 0, out: "", err: "" } as Ran;
    },
  };
};
