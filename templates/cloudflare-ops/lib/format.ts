export const number = (value?: number) => (Number.isFinite(value) ? value!.toLocaleString() : "—");

export const date = (iso?: string | null) => (iso ? new Date(iso).toLocaleString() : "—");

export function bytes(count = 0) {
  const unit = count < 1024 ? 0 : Math.min(3, Math.floor(Math.log2(count) / 10));
  const size = count / 1024 ** unit;
  return `${size.toFixed(unit === 0 || size >= 10 ? 0 : 1)} ${["B", "KB", "MB", "GB"][unit]}`;
}
