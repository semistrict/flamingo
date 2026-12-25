/** A Workers RPC result as plain data, the result itself disposed. */
export function plain<T>(result: T & Partial<Disposable>): T {
  try {
    return structuredClone(result);
  } finally {
    result[Symbol.dispose]?.();
  }
}

/** Whether an isolate failed because it used up its CPU time, and not in some other way. */
export function isCpuLimitError(message: string): boolean {
  return /cpu/i.test(message) && /(limit|exceeded)/i.test(message);
}
