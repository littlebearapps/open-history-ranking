// Console stand-in for Open History's structured logger, which also ships telemetry. Same interface.
export type LogLevel = "debug" | "info" | "warn" | "error";

export interface Logger {
  debug(message: string, data?: Record<string, unknown>): void;
  info(message: string, data?: Record<string, unknown>): void;
  warn(message: string, data?: Record<string, unknown>): void;
  error(message: string, data?: Record<string, unknown>): void;
}

export function createLogger(component: string): Logger {
  const at = (level: LogLevel) => (message: string, data?: Record<string, unknown>) =>
    console[level === "debug" ? "log" : level](JSON.stringify({ level, component, message, ...(data ? { data } : {}) }));
  return { debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") };
}

export function errorData(err: unknown): Record<string, unknown> {
  if (err instanceof Error) return { error: err.message, errorName: err.name, stack: err.stack };
  return { error: String(err) };
}
