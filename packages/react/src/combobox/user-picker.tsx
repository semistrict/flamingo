import type { ReactElement } from "react";
import type { UserMarker } from "@flamingo/client";
import { useViewer } from "../hooks/use-site.ts";
import { usePeople } from "../people/use-people.ts";
import { User, UserAvatar } from "../people/user.tsx";
import {
  Combobox,
  ComboboxChip,
  ComboboxChips,
  ComboboxChipsInput,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxValue,
  useComboboxAnchor,
} from "./combobox.tsx";

export interface UserPickerProps<Multiple extends boolean | undefined = false> {
  /** The field of the record: a `{ $user }`, or a list of them with `multiple`. A name that is only text shows as the placeholder. */
  value?: (Multiple extends true ? readonly UserMarker[] : UserMarker | string) | null;
  /** Called with what to write to the field: a `{ $user }`, or `null` for nobody. With `multiple`, a list. */
  onValueChange?(value: Multiple extends true ? UserMarker[] : UserMarker | null): void;
  multiple?: Multiple;
  /** Shown while nobody is chosen. */
  placeholder?: string;
  /** Needed where no `<Field>` names it. */
  "aria-label"?: string;
  disabled?: boolean;
  /** `sm` is as high as a small button. For one person only. */
  size?: "default" | "sm";
  className?: string;
  /** Submits the chosen user IDs in a form. */
  name?: string;
}

const same = (a: UserMarker, b: UserMarker) => a.$user === b.$user;
const idOf = ({ $user }: UserMarker) => $user;
const nameOf = ({ $user, name }: UserMarker) => name ?? $user;

/**
 * Choose one of the organization's people, or several with `multiple`, by typing their name:
 * `<UserPicker value={data.assignee} onValueChange={(assignee) => update({ assignee })} />`.
 */
export function UserPicker<Multiple extends boolean | undefined = false>({ value, onValueChange, multiple, ...looks }: UserPickerProps<Multiple>): ReactElement {
  const chosen = (Array.isArray(value) ? value : value && typeof value !== "string" ? [value] : []) as readonly UserMarker[];
  const items = useChoices(chosen);
  const shared = { items, itemToStringLabel: nameOf, itemToStringValue: idOf, isItemEqualToValue: same, name: looks.name, disabled: looks.disabled };
  if (multiple) {
    return (
      <Combobox<UserMarker, true> {...shared} multiple value={[...chosen]} onValueChange={onValueChange as (value: UserMarker[]) => void}>
        <Several {...looks} />
      </Combobox>
    );
  }
  const one = chosen[0] ?? null;
  const placeholder = typeof value === "string" && value ? value : looks.placeholder;
  return (
    <Combobox<UserMarker> {...shared} value={one} onValueChange={onValueChange as (value: UserMarker | null) => void}>
      <ComboboxInput aria-label={looks["aria-label"]} className={looks.className} size={looks.size} placeholder={placeholder ?? "Choose someone…"} disabled={looks.disabled} showClear={one !== null}>
        {one ? <UserAvatar of={one} size="sm" aria-hidden="true" /> : null}
      </ComboboxInput>
      <ComboboxContent>
        <Choices />
      </ComboboxContent>
    </Combobox>
  );
}

/** Everyone, the viewer first. Those already chosen are among them even if they have left since. */
function useChoices(chosen: readonly UserMarker[]): UserMarker[] {
  const viewer = useViewer();
  const { people, byId } = usePeople();
  const known = people.map(({ id, name }): UserMarker => ({ $user: id, name }));
  const isViewer = ({ $user }: UserMarker) => $user === viewer.uid;
  return [...known.filter(isViewer), ...known.filter((user) => !isViewer(user)), ...chosen.filter(({ $user }) => !byId.has($user))];
}

function Several({ placeholder = "Add someone…", className, disabled, "aria-label": label }: UserPickerProps) {
  const anchor = useComboboxAnchor();
  return (
    <>
      <ComboboxChips ref={anchor} className={className}>
        <ComboboxValue>
          {(users: UserMarker[]) =>
            users.map((user) => (
              <ComboboxChip key={user.$user} aria-label={nameOf(user)}>
                <User of={user} />
              </ComboboxChip>
            ))
          }
        </ComboboxValue>
        <ComboboxChipsInput aria-label={label} placeholder={placeholder} disabled={disabled} />
      </ComboboxChips>
      <ComboboxContent anchor={anchor}>
        <Choices />
      </ComboboxContent>
    </>
  );
}

function Choices() {
  const { loading, error } = usePeople();
  return (
    <>
      <ComboboxEmpty>{error ? error.message : loading ? "Loading…" : "Nobody of that name has signed in here"}</ComboboxEmpty>
      <ComboboxList>
        {(user: UserMarker) => (
          <ComboboxItem key={user.$user} value={user}>
            <User of={user} />
          </ComboboxItem>
        )}
      </ComboboxList>
    </>
  );
}
