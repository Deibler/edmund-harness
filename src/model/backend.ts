export type ModelBackend = "claude" | "codex";

/**
 * Pick the local agent CLI from the configured model name.
 *
 * Unknown names deliberately stay on Claude for backward compatibility:
 * deployments may use Anthropic aliases or provider-specific model names
 * that do not start with `claude-`. OpenAI's GPT/o-series and Codex aliases
 * are distinctive enough to route without another config knob.
 */
export function backendForModel(model: string): ModelBackend {
  const name = model.trim().toLowerCase();
  return /^(?:gpt(?:-|$)|chatgpt(?:-|$)|o[1-9](?:-|$)|codex(?:-|$))/.test(name)
    ? "codex"
    : "claude";
}
