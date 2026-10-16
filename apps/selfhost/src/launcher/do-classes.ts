// Verbatim DO class exports of `apps/api/src/index.ts` (Session, DriverConnection,
// Sandbox + Sandbox{Claude,OpenAI,OpenCode,Pi}). Kept here as the single source
// of truth for workerd config rendering and any other launcher wiring.
export const API_DURABLE_OBJECT_CLASSES: string[] = [
  "DriverConnection",
  "Session",
  "Sandbox",
  "SandboxClaude",
  "SandboxOpenAI",
  "SandboxOpenCode",
  "SandboxPi",
];
