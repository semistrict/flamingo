import { useState } from "react";
import { Combobox, ComboboxContent, ComboboxEmpty, ComboboxInput, ComboboxItem, ComboboxList } from "flamingo/combobox";

/** One of the viewer's repositories, or any other by its name or address. */
export function RepositoryPicker({ pulse: { name, names, load } }) {
  const [typed, setTyped] = useState("");
  const other = /^(?:https:\/\/github\.com\/)?([\w.-]+\/[\w.-]+)\/?$/.exec(typed.trim())?.[1];
  const items = other && !names.includes(other) ? [...names, other] : names;

  return (
    <div className="repository">
      <Combobox items={items} value={name} onValueChange={(next) => next && load(next)} onInputValueChange={setTyped}>
        <ComboboxInput aria-label="GitHub repository" placeholder="owner/repository" spellCheck={false} />
        <ComboboxContent>
          <ComboboxEmpty>Write it as owner/repository</ComboboxEmpty>
          <ComboboxList>
            {(repository) => (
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
