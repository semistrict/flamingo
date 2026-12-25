/** How numbers are written: a function, or the options of `Intl.NumberFormat`, such as `{ style: "percent" }`. */
export type NumberFormat = Intl.NumberFormatOptions | ((value: number) => string);

export interface NumberFormats {
  /** Short, for an axis: `12K`. */
  axis: (value: number) => string;
  /** In full, for the tooltip and the table. */
  full: (value: number) => string;
}

export function numberFormats(format: NumberFormat | undefined, language: string | undefined): NumberFormats {
  if (typeof format === "function") return { axis: format, full: format };
  const axis = new Intl.NumberFormat(language, { notation: "compact", maximumFractionDigits: 1, ...withoutPadding(format) });
  const full = new Intl.NumberFormat(language, { maximumFractionDigits: 2, ...format });
  return { axis: (value) => axis.format(value), full: (value) => full.format(value) };
}

/** Money on an axis is `$12K`, not `$12.00K`. */
function withoutPadding(format: Intl.NumberFormatOptions | undefined): Intl.NumberFormatOptions {
  return { ...format, minimumFractionDigits: 0, maximumFractionDigits: format?.maximumFractionDigits ?? 1 };
}

export const percentFormat = (language: string | undefined) => new Intl.NumberFormat(language, { style: "percent", maximumFractionDigits: 0 }).format;

export const pageLanguage = (): string | undefined => document.documentElement.lang || undefined;
