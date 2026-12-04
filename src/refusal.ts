/** A refused command: the CLI prints its message and exits 1. */
export class Refusal extends Error {}

/** `done` on a lane whose pane is mid-turn: not a fault, a wait until the turn ends (`ready-close` retries next pass). */
export class PaneBusy extends Refusal {}
