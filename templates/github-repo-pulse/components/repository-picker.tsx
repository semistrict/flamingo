import { useState } from "react";
import { Combobox, ComboboxContent, ComboboxEmpty, ComboboxInput, ComboboxItem, ComboboxList } from "flamingo/combobox";
import type { Pulse } from "@/lib/use-pulse";

/** One of the viewer's repositories, or any other by its name or address. */
export function RepositoryPicker({ pulse: { name, names, load } }: { pulse: Pulse }) {
  const [typed, setTyped] = useState("");
  const other = /^(?:https:\/\/github\.com\/)?([\w.-]+\/[\w.-]+)\/?$/.exec(typed.trim())?.[1];
  const items = other && !names.includes(other) ? [...names, other] : names;

  return (
    <div className="w-[min(280px,60vw)]">
      <Combobox items={items} value={name} onValueChange={(next) => next && load(next)} onInputValueChange={setTyped}>
        <ComboboxInput aria-label="GitHub repository" placeholder="owner/repository" spellCheck={false} />
        <ComboboxContent>
          <ComboboxEmpty>Write it as owner/repository</ComboboxEmpty>
          <ComboboxList>
            {(repository: string) => (
              <ComboboxItem key={repository} value={repository}>
                {repository}
              </ComboboxItem>
            )}
          </ComboboxList>
        </ComboboxContent>
      </Combobox>
    </div>
  );
}
