import { startGallery } from "./server.ts";
import { THEMES, type ThemeName } from "./themes.ts";

const { url } = await startGallery(4173);
for (const theme of Object.keys(THEMES)) console.log(url(theme as ThemeName), url(theme as ThemeName, "3d"), url(theme as ThemeName, "sidebar"));
