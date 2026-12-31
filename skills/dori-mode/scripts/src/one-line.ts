/**
 * One event, one line. The lead acts on lines, and the owner's come in by the same way: nothing a lane, a tool or a message
 * says may start a line of its own, for a reader that splits at any of the characters some program takes for a line end.
 */
export const oneLine = (text: string): string =>
  Bun.stripANSI(text)
    .replace(/\s*[\n\v\f\r\u0085\u2028\u2029]\s*/g, " ")
    // eslint-disable-next-line no-control-regex -- the pattern deliberately matches control characters to strip them
    .replace(/[\u0000-\u0008\u000e-\u001f\u007f-\u009f]/g, "");

/** A message's text in quotes, exact: JSON leaves some of the characters oneLine folds as they are. */
export const quoted = (text: string): string =>
  JSON.stringify(text).replace(
    /[\u007f-\u009f\u2028\u2029]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );

/**
 * From here on whatever this process prints is one line: its own events, a runtime's error, a refused setting, a crash. Once,
 * before anything else, and not at each print: one that was forgotten would be the way in.
 */
export const foldOutput = (): void => {
  for (const to of ["log", "info", "warn", "error"] as const) {
    const show = console[to].bind(console);
    console[to] = (...parts: unknown[]) =>
      show(oneLine(parts.map((part) => (typeof part === "string" ? part : Bun.inspect(part))).join(" ")));
  }
  // The runtimes write to the stream itself.
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write.bind(stream) as (text: string, done?: () => void) => boolean;
    stream.write = (part: string | Uint8Array, ...rest: unknown[]): boolean => {
      const text = typeof part === "string" ? part : Buffer.from(part).toString("utf8");
      const done = rest.find((x): x is () => void => typeof x === "function");
      return write(text.endsWith("\n") ? `${oneLine(text.slice(0, -1))}\n` : oneLine(text), done);
    };
  }
  process.on("uncaughtException", crash);
  process.on("unhandledRejection", crash);
};

/** Bun prints an error nobody caught by itself, over several lines. */
export const crash = (e: unknown): never => {
  console.error(e instanceof Error ? (e.stack ?? e.message) : String(e));
  process.exit(1);
};
