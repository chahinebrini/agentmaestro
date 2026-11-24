/** The coding CLIs AgentMaestro can set up. */
export const CLI_INFO: Record<string, { label: string; binary: string; guide: string }> = {
  claude: { label: 'Claude Code', binary: 'claude', guide: 'CLAUDE.md' },
  codex: { label: 'Codex CLI', binary: 'codex', guide: 'CODEX.md' },
  kimi: { label: 'Kimi Code CLI', binary: 'kimi', guide: 'KIMI.md' },
};

export function displayCli(cli: string): string {
  return CLI_INFO[cli]?.label ?? cli;
}
