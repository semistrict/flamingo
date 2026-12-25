/** Log levels and sources, kept free of schema code so browser bundles can import them cheaply. */

export const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export const LOG_SOURCES = ["site", "request", "api", "code"] as const;
export type LogSource = (typeof LOG_SOURCES)[number];

/** Whether `level` is at least `minLevel` (`debug` < `info` < `warn` < `error`). */
export function logLevelAtLeast(level: LogLevel, minLevel: LogLevel): boolean {
  return LOG_LEVELS.indexOf(level) >= LOG_LEVELS.indexOf(minLevel);
}
