import { Page, PageDescription, PageHeader, PageTitle } from "flamingo/react";
import { createFileRoute } from "flamingo/router";

export const Route = createFileRoute("/")({ component: Document });

function Document() {
  return (
    <Page className="flex max-w-176 flex-col gap-5">
      <title>Untitled page</title>
      <PageHeader>
        <PageTitle>Untitled page</PageTitle>
        <PageDescription>Say in a sentence or two what this page tells its reader.</PageDescription>
      </PageHeader>
      <div className="fl-prose">
        <h2>First section</h2>
        <p>Write here. The page takes its background, colors and fonts from your organization's theme.</p>
      </div>
    </Page>
  );
}
