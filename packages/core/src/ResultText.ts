/** Human-readable output for chat integrations; structured results remain unchanged in the session. */
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const label = (key: string): string => {
  const known: Record<string, string> = {
    testsRun: "Tests run", followUps: "Follow-ups", openQuestions: "Open questions",
    steps: "Steps", findings: "Findings", verdict: "Verdict", status: "Status",
  };
  const words = key.replace(/([a-z])([A-Z])/g, "$1 $2").replaceAll("_", " ");
  return known[key] ?? words.charAt(0).toUpperCase() + words.slice(1);
};

const render = (value: unknown): string => {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value.map(render).filter(Boolean).map((item) => `- ${item.replaceAll("\n", "\n  ")}`).join("\n");
  }
  if (record(value)) {
    return Object.entries(value).map(([key, item]) => {
      const text = render(item);
      return text ? `${label(key)}: ${text}` : "";
    }).filter(Boolean).join("\n");
  }
  return String(value);
};

/** Only serialized results need formatting: ordinary Markdown from the agent is preserved. */
export const resultMarkdown = (text: string, structured: unknown): string => {
  // The session engine may append this delivery link after the agent's serialized result.
  const link = text.match(/\n\nPull request: https?:\/\/[^\s]+$/)?.[0] ?? "";
  const agentText = link ? text.slice(0, -link.length) : text;
  let parsed: unknown;
  try {
    parsed = agentText.trim() === "" ? structured : JSON.parse(agentText);
  } catch {
    return text;
  }
  if (!record(parsed)) return text;
  const result = record(structured) ? structured : parsed;
  const sections: string[] = [];
  if (typeof result.summary === "string" && result.summary.trim()) sections.push(result.summary);
  for (const [key, value] of Object.entries(result)) {
    if (key === "summary" || (key === "status" && value === "done")) continue;
    const rendered = render(value);
    if (rendered) sections.push(`### ${label(key)}\n\n${rendered}`);
  }
  const markdown = sections.join("\n\n");
  return markdown ? markdown + link : text;
};
