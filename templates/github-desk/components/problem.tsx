import { Alert, AlertDescription, AlertTitle } from "flamingo/react";

export function Problem({ title = "Something went wrong", error }: { title?: string; error: Error }) {
  return (
    <Alert variant="destructive">
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription>{error.message}</AlertDescription>
    </Alert>
  );
}
