/** A border of omo's input box. The top one can carry the running status, and either one how many rows it scrolled away. */
const BORDER = /^──/;

/**
 * Whether text nobody sent yet stands in omo's input box at the bottom of the screen. A message typed there goes out
 * together with that text. omo puts `❯` before the first row and two spaces before the others, so no row of the text
 * reads as a border; a box scrolled down has no `❯`. A screen without the box (a dialog, another agent) has no such text.
 */
export const hasUnsentText = (screen: string): boolean => {
  const rows = Bun.stripANSI(screen)
    .split("\n")
    .map((row) => row.trimEnd());
  const bottom = rows.findLastIndex((row) => BORDER.test(row));
  const top = rows.findLastIndex((row, at) => at < bottom && BORDER.test(row));
  if (top < 0) return false;
  const box = rows.slice(top + 1, bottom);
  return / ↑ \d+ more /.test(rows[top] ?? "") || (box[0]?.startsWith("❯") === true && box.join("") !== "❯");
};
