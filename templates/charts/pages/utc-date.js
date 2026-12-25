export const utcDate = (time, options) => new Date(time).toLocaleDateString("en-US", { ...options, timeZone: "UTC" });
