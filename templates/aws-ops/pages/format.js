export const number = (value) => (Number.isFinite(value) ? value.toLocaleString() : "—");

export const usd = (value) => (Number.isFinite(value) ? value.toLocaleString("en-US", { style: "currency", currency: "USD" }) : "—");

export const sum = (records, field) => records.reduce((total, { data }) => total + (data[field] ?? 0), 0);
