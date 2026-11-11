/**
 * Open History rename Phase 4 (docs/plans/open-history-rename-2026-10-24/04-env-and-header-shim.md): every runtime env
 * var reads `OH_<name>` first and falls back to the legacy `SL_<name>`, warning once per name per process. The fallback
 * goes in Phase 10. Shell scripts use the same order: `${OH_X:-${SL_X:-<default>}}`.
 */
const warned = new Set<string>();

export function envVar(name: string, env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env): string | undefined {
  const oh = env[`OH_${name}`];
  if (oh !== undefined && oh !== "") return oh; // empty falls through, as the shell form `${OH_X:-…}` does
  const sl = env[`SL_${name}`];
  if (sl !== undefined && !warned.has(name)) {
    warned.add(name);
    // stderr, not the logger's stdout: in the stdio MCP, stdout is the JSON-RPC channel. journald captures both.
    const line = { timestamp: new Date().toISOString(), level: "warn", component: "env", message: `legacy env var SL_${name} read — set OH_${name}` };
    process.stderr.write(JSON.stringify(line) + "\n");
  }
  return sl;
}
