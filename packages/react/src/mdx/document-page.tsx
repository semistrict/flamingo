import type { ComponentType } from "react";
import { Page } from "../components/page.tsx";

/** The app of a site whose page is a document, `app.mdx`. */
export function documentPage(Document: ComponentType): ComponentType {
  return function DocumentPage() {
    return (
      <Page className="fl-document">
        <Document />
      </Page>
    );
  };
}
