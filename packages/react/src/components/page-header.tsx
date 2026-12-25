import { part } from "./part.tsx";

/** The top of a page: a `PageTitle`, with badges in it or none, a `PageDescription`, and a `PageAction` at the right. */
export const PageHeader = part("PageHeader", "header", "fl-page-header");
export const PageTitle = part("PageTitle", "h1", "fl-page-title");
export const PageDescription = part("PageDescription", "p", "fl-page-description");
/** At the right of the title, and below it on a phone: buttons, a `<Select>`. */
export const PageAction = part("PageAction", "div", "fl-page-action");
