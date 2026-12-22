import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

/** Asks for the code shown in the terminal. */
export function DeviceCodeForm({ typedCode }: { typedCode: string }) {
  return (
    <form method="GET" action="/device" className="space-y-3">
      {typedCode ? (
        <p role="alert" className="text-sm text-destructive">
          No sign-in is waiting under {typedCode}. The code may be mistyped, expired or already used.
        </p>
      ) : null}
      <label htmlFor="user_code" className="block text-sm text-muted-foreground">
        Enter the code shown in your terminal.
      </label>
      <Input
        id="user_code"
        name="user_code"
        defaultValue={typedCode}
        placeholder="XXXX-XXXX"
        autoComplete="off"
        autoCapitalize="characters"
        spellCheck={false}
        required
        className="font-mono uppercase"
      />
      <Button type="submit" className="w-full">
        Continue
      </Button>
    </form>
  );
}
