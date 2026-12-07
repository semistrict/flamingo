/**
 * The nested collection hierarchy behind the database inspector's navigation.
 *
 * The database reports a flat list of collection paths that hold records (`users`,
 * `users/usr_1/posts`, `users/usr_1/posts/p_1/comments`). This index rebuilds the tree those paths
 * imply, so the inspector can show top-level collections, the subcollections of one document,
 * and documents that hold subcollections but no data of their own.
 */

export interface CollectionSummary {
  path: string;
  count: number;
}

/** A collection in the hierarchy. `count` is its own records; 0 when only descendants hold records. */
export interface CollectionNode {
  path: string;
  /** Last path segment, e.g. `posts` for `users/usr_1/posts`. */
  name: string;
  count: number;
}

export interface CollectionIndex {
  /** Top-level collections, including ones that exist only as the parent of nested records. */
  readonly roots: readonly CollectionNode[];
  /** Direct subcollections of the document at `documentPath`. */
  subcollections(documentPath: string): CollectionNode[];
  /** IDs of the documents directly in `collectionPath` that have subcollections. */
  documentsWithSubcollections(collectionPath: string): string[];
}

function lastSegment(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

function byName(a: CollectionNode, b: CollectionNode): number {
  return a.name.localeCompare(b.name);
}

export function buildCollectionIndex(collections: readonly CollectionSummary[]): CollectionIndex {
  const roots = new Map<string, number>();
  // Document path -> (subcollection path -> record count).
  const children = new Map<string, Map<string, number>>();

  const addCollection = (path: string, count: number) => {
    const slash = path.lastIndexOf("/");
    if (slash < 0) {
      roots.set(path, (roots.get(path) ?? 0) + count);
      return;
    }
    const documentPath = path.slice(0, slash);
    let subs = children.get(documentPath);
    if (!subs) children.set(documentPath, (subs = new Map()));
    subs.set(path, (subs.get(path) ?? 0) + count);
  };

  for (const { path, count } of collections) {
    const segments = path.split("/");
    // Every ancestor collection (`a`, `a/1/b`, ...) exists in the hierarchy, even with no records.
    for (let end = 1; end < segments.length; end += 2) {
      addCollection(segments.slice(0, end).join("/"), 0);
    }
    addCollection(path, count);
  }

  const toNodes = (entries: Iterable<[string, number]>) =>
    [...entries].map(([path, count]) => ({ path, name: lastSegment(path), count })).sort(byName);

  return {
    roots: toNodes(roots),
    subcollections: (documentPath) => toNodes(children.get(documentPath) ?? []),
    documentsWithSubcollections: (collectionPath) => {
      const prefix = `${collectionPath}/`;
      const ids: string[] = [];
      for (const documentPath of children.keys()) {
        if (documentPath.startsWith(prefix) && !documentPath.includes("/", prefix.length)) {
          ids.push(documentPath.slice(prefix.length));
        }
      }
      return ids.sort();
    },
  };
}

/** The top-level collection a collection path sits under: `users` for `users/usr_1/posts`. */
export function rootCollectionOf(collectionPath: string): string {
  const slash = collectionPath.indexOf("/");
  return slash < 0 ? collectionPath : collectionPath.slice(0, slash);
}

/**
 * The document directly in `collectionPath` that leads to `descendantPath`
 * (`users/usr_1` for `users` and `users/usr_1/posts/p_1`), or null when it is not below it.
 */
export function documentLeadingTo(collectionPath: string, descendantPath: string): string | null {
  const prefix = `${collectionPath}/`;
  if (!descendantPath.startsWith(prefix)) return null;
  const end = descendantPath.indexOf("/", prefix.length);
  return end < 0 ? descendantPath : descendantPath.slice(0, end);
}

/** One step of a collection path's breadcrumb trail. */
export interface CollectionCrumb {
  label: string;
  /** The collection to open when this crumb is chosen. */
  collection: string;
  /** For a document crumb, the document to select in that collection. */
  document?: string;
}

/** Breadcrumbs for `users/usr_1/posts`: `users` › `usr_1` (selected in `users`) › `posts`. */
export function collectionBreadcrumbs(collectionPath: string): CollectionCrumb[] {
  const segments = collectionPath.split("/");
  return segments.map((label, i) => {
    if (i % 2 === 0) return { label, collection: segments.slice(0, i + 1).join("/") };
    return {
      label,
      collection: segments.slice(0, i).join("/"),
      document: segments.slice(0, i + 1).join("/"),
    };
  });
}
