import { Button } from "../components/button.tsx";
import { Icon } from "../components/icon.tsx";
import { pageLanguage } from "../formats/numbers.ts";

export interface PagerProps {
  /** From 0. */
  page: number;
  pages: number;
  pageSize: number;
  found: number;
  all: number;
  onPage(page: number): void;
}

/** Which of the rows are shown, and the way to the others. */
export function Pager({ page, pages, pageSize, found, all, onPage }: PagerProps) {
  const count = (number: number) => number.toLocaleString(pageLanguage());
  const range = pages > 1 ? `${count(page * pageSize + 1)}–${count(Math.min(found, (page + 1) * pageSize))} of ${count(found)}` : count(found);
  return (
    <div className="fl-data-table-pager">
      <span role="status">
        {range}
        {found < all ? ` (${count(all)} in all)` : ""}
      </span>
      {pages > 1 ? (
        <span className="fl-data-table-turn">
          <Button size="icon-sm" variant="outline" aria-label="Previous page" disabled={page === 0} onClick={() => onPage(page - 1)}>
            <Icon name="previous" />
          </Button>
          <Button size="icon-sm" variant="outline" aria-label="Next page" disabled={page === pages - 1} onClick={() => onPage(page + 1)}>
            <Icon name="next" />
          </Button>
        </span>
      ) : null}
    </div>
  );
}
