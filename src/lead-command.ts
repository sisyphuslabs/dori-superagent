/** A per-lead command override; blank or whitespace-only values stay the shared command. */
export const leadAgentCommand = (fallback: string): string => {
  const value = process.env["DORI_LEAD_AGENT_CMD"];
  return value !== undefined && value.trim() !== "" ? value : fallback;
};
