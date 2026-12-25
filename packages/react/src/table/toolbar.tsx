import { Input } from "../components/input.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../components/select.tsx";

export function Search({ value, onChange, placeholder }: { value: string; onChange(value: string): void; placeholder: string }) {
  return (
    <Input type="search" className="fl-data-table-search" aria-label={placeholder} placeholder={placeholder} value={value} onChange={(event) => onChange(event.target.value)} />
  );
}

export interface ValueFilterProps {
  name: string;
  choices: readonly string[];
  value: string | undefined;
  onChange(value: string | null): void;
}

/** One of a column's values, or any. */
export function ValueFilter({ name, choices, value, onChange }: ValueFilterProps) {
  // The last row with the chosen value may be gone.
  const all = value !== undefined && !choices.includes(value) ? [...choices, value] : choices;
  return (
    <Select<string | null> value={value} onValueChange={onChange}>
      <SelectTrigger aria-label={name} className="fl-data-table-filter">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={null}>{`${name}: all`}</SelectItem>
        {all.map((choice) => (
          <SelectItem key={choice} value={choice}>
            {choice}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
