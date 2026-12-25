/** Days as text, `2026-03-01`: as forms send them, and without a time zone that could make them another day. */

export function parseIsoDay(text: string | null | undefined): Date | undefined {
  const [, year, month, day] = /^(\d{4})-(\d\d)-(\d\d)/.exec(text ?? "") ?? [];
  if (!day) return undefined;
  const date = new Date(Number(year), Number(month) - 1, Number(day));
  // The 31st of June would be the 1st of July.
  return date.getDate() === Number(day) ? date : undefined;
}

export function toIsoDay(date: Date): string {
  const two = (number: number) => String(number).padStart(2, "0");
  return `${String(date.getFullYear()).padStart(4, "0")}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}
