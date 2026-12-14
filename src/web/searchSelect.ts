/** The Alpine magics a search select uses: the x-ref elements of its own subtree. */
interface SearchSelectMagics {
  $nextTick(callback?: () => void): Promise<void>;
  $refs: Record<string, HTMLElement | undefined>;
}

type SearchSelectMembers = ReturnType<typeof searchSelectMembers>;

/** The x-data object of one searchable dropdown (`x-data="searchSelect"`). */
export interface SearchSelect extends SearchSelectMembers, SearchSelectMagics {}

/**
 * A searchable dropdown of the rule editor: its open state and search text. The Alpine CSP build evaluates one
 * expression per handler, so the steps an inline `x-data` object used to chain with `;` are methods here. The
 * choices themselves stay with the dashboard object: `choose(selectJiraProject, p)` calls that method, then closes.
 */
export function searchSelect(): SearchSelect {
  return searchSelectMembers() as SearchSelect;
}

function searchSelectMembers() {
  return {
    open: false,
    search: '',

    /** Opens or closes the list. Opening clears the search and focuses the element named `ref` (x-ref), if any. */
    toggle(this: SearchSelect, ref?: string) {
      this.open = !this.open;
      if (!this.open) return;
      this.search = '';
      if (ref) void this.$nextTick(() => this.$refs[ref]?.focus());
    },

    /** Applies a choice through a dashboard method (`choose(selectJiraIssueType, t)`) and closes the list. */
    choose<T>(this: SearchSelect, apply: (value: T) => void, value: T) {
      apply(value);
      this.open = false;
    },

    /** Stores a choice in a property of a form row (`assign(row, 'jiraField', f.id)`) and closes the list. */
    assign<K extends string>(this: SearchSelect, target: Record<K, unknown>, key: K, value: unknown) {
      target[key] = value;
      this.open = false;
    },
  };
}
