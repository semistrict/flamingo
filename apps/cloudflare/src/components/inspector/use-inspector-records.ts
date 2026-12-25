import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import {
  listCollectionRecords,
  type InspectorOverviewDto,
  type InspectorQueryExplain,
  type InspectorRecordsPage,
} from "@/server/inspector-fns.ts";
import type { InspectorRecordItem } from "@/lib/inspector-records.ts";
import { buildCollectionIndex, documentLeadingTo } from "@/lib/collection-tree.ts";
import { toastManager } from "@/components/ui/toast";
import type { InspectorTab } from "@flamingo/protocol";

export interface UseInspectorRecordsOptions {
  databaseId: string;
  collections: InspectorOverviewDto["collections"];
  initialCollection: string | null;
  initialRecords: InspectorRecordsPage;
  initialRecordsError: string | null;
  activeTab: InspectorTab;
  isExplicitTabRoute: boolean;
  urlCollection?: string;
}

/**
 * Owns collection navigation, URL Back/Forward synchronization, debounced
 * server-side search, cursor pagination, and derived selection state.
 */
export function useInspectorRecords({
  databaseId,
  collections,
  initialCollection,
  initialRecords,
  initialRecordsError,
  activeTab,
  isExplicitTabRoute,
  urlCollection,
}: UseInspectorRecordsOptions) {
  const navigate = useNavigate();
  const listRecordsFn = useServerFn(listCollectionRecords);

  const [selectedCollection, setSelectedCollection] = useState<string | null>(initialCollection);
  const [records, setRecords] = useState<InspectorRecordItem[]>(initialRecords.records);
  const [recordsTruncated, setRecordsTruncated] = useState(initialRecords.truncated);
  const [nextCursor, setNextCursor] = useState<string | null>(initialRecords.nextCursor);
  const [queryExplain, setQueryExplain] = useState<InspectorQueryExplain | null>(
    initialRecords.explain,
  );
  const [loadingMore, setLoadingMore] = useState(false);
  const [recordsError, setRecordsError] = useState<string | null>(initialRecordsError);
  // The selected document: a listed record, or a document that only holds subcollections.
  const [selectedPath, setSelectedPath] = useState<string | null>(
    initialRecords.records[0]?.path ?? null,
  );
  const [loadingRecords, setLoadingRecords] = useState(false);
  const [searchingServer, setSearchingServer] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [activeServerSearch, setActiveServerSearch] = useState("");
  const recordsReqSeqRef = useRef(0);
  const hydratedQueryParamRef = useRef(false);

  // Hydrate initial search filter from ?q= so shared saved-query links open directly to that view.
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (!hydratedQueryParamRef.current) {
      hydratedQueryParamRef.current = true;
      const initialQ = new URLSearchParams(window.location.search).get("q")?.trim();
      if (initialQ) {
        setSearchQuery(initialQ);
      }
    }
    const handlePopState = () => {
      const nextQ = new URLSearchParams(window.location.search).get("q")?.trim() ?? "";
      setSearchQuery(nextQ);
    };
    window.addEventListener("popstate", handlePopState);
    return () => window.removeEventListener("popstate", handlePopState);
  }, []);

  const collectionIndex = useMemo(() => buildCollectionIndex(collections), [collections]);

  // Documents in the selected collection that hold subcollections but are not among the listed
  // records: they have no data of their own (or lie beyond the listed page when truncated).
  const dataLessDocumentIds = useMemo(() => {
    if (!selectedCollection) return [];
    const listed = new Set(records.map((r) => r.id));
    return collectionIndex
      .documentsWithSubcollections(selectedCollection)
      .filter((id) => !listed.has(id));
  }, [collectionIndex, selectedCollection, records]);

  const subcollectionCounts = useMemo(() => {
    const counts = new Map<string, number>();
    if (!selectedCollection) return counts;
    for (const id of collectionIndex.documentsWithSubcollections(selectedCollection)) {
      counts.set(id, collectionIndex.subcollections(`${selectedCollection}/${id}`).length);
    }
    return counts;
  }, [collectionIndex, selectedCollection]);

  const trimmedSearch = searchQuery.trim();
  const normalizedSearch = trimmedSearch.toLowerCase();
  // Once the debounced server search matches `trimmedSearch`, `records` already reflects that query.
  // While mid-keystroke (before debounce settles), apply instant local filtering on plain text.
  const filteredRecords = useMemo(() => {
    if (!normalizedSearch || trimmedSearch === activeServerSearch || trimmedSearch.includes("==")) {
      return records;
    }
    return records.filter(
      (r) =>
        r.id.toLowerCase().includes(normalizedSearch) ||
        r.path.toLowerCase().includes(normalizedSearch) ||
        r.preview.toLowerCase().includes(normalizedSearch) ||
        r.dataJson.toLowerCase().includes(normalizedSearch),
    );
  }, [records, normalizedSearch, trimmedSearch, activeServerSearch]);

  const filteredDataLessIds = useMemo(
    () =>
      normalizedSearch
        ? dataLessDocumentIds.filter((id) => id.toLowerCase().includes(normalizedSearch))
        : dataLessDocumentIds,
    [dataLessDocumentIds, normalizedSearch],
  );

  // Keep an explicit selection while it still names a document here; otherwise select the first.
  const selectedDocumentPath = useMemo(() => {
    const isDataLess = (path: string) =>
      selectedCollection !== null &&
      dataLessDocumentIds.some((id) => `${selectedCollection}/${id}` === path);
    if (selectedPath && (records.some((r) => r.path === selectedPath) || isDataLess(selectedPath))) {
      return selectedPath;
    }
    if (filteredRecords[0]) return filteredRecords[0].path;
    return selectedCollection && filteredDataLessIds[0]
      ? `${selectedCollection}/${filteredDataLessIds[0]}`
      : null;
  }, [
    selectedPath,
    selectedCollection,
    records,
    dataLessDocumentIds,
    filteredRecords,
    filteredDataLessIds,
  ]);

  const selectedRecord = useMemo(
    () => records.find((r) => r.path === selectedDocumentPath) ?? null,
    [records, selectedDocumentPath],
  );

  const selectedSubcollections = useMemo(
    () => (selectedDocumentPath ? collectionIndex.subcollections(selectedDocumentPath) : []),
    [collectionIndex, selectedDocumentPath],
  );

  async function loadCollection(colPath: string, preferPath?: string, initialSearch?: string) {
    const seq = ++recordsReqSeqRef.current;
    const nextSearch = initialSearch !== undefined ? initialSearch.trim() : "";
    setSelectedCollection(colPath);
    setSearchQuery(nextSearch);
    setActiveServerSearch(nextSearch);
    setSearchingServer(false);
    setLoadingRecords(true);
    try {
      const res = await listRecordsFn({
        data: {
          databaseId,
          collection: colPath,
          search: nextSearch || undefined,
        },
      });
      if (seq !== recordsReqSeqRef.current) return;
      if (!res.ok) {
        setRecordsError(res.error);
        setRecords([]);
        setRecordsTruncated(false);
        setNextCursor(null);
        setQueryExplain(null);
        setSelectedPath(null);
        return;
      }
      setRecordsError(null);
      setRecords(res.records);
      setRecordsTruncated(res.truncated);
      setNextCursor(res.nextCursor);
      setQueryExplain(res.explain);
      // An unknown preferred path falls back to the first document (see selectedDocumentPath).
      setSelectedPath(preferPath ?? null);
    } finally {
      if (seq === recordsReqSeqRef.current) setLoadingRecords(false);
    }
  }

  // Debounced server-side search so records past the first page and unindexed fields stay searchable.
  useEffect(() => {
    if (!selectedCollection) return;
    if (trimmedSearch === activeServerSearch) return;
    const colPath = selectedCollection;
    const query = trimmedSearch;
    const timer = setTimeout(() => {
      const seq = ++recordsReqSeqRef.current;
      setSearchingServer(true);
      void (async () => {
        try {
          const res = await listRecordsFn({
            data: {
              databaseId,
              collection: colPath,
              search: query || undefined,
            },
          });
          if (seq !== recordsReqSeqRef.current) return;
          setActiveServerSearch(query);
          if (!res.ok) {
            setRecordsError(res.error);
            setRecords([]);
            setRecordsTruncated(false);
            setNextCursor(null);
            setQueryExplain(null);
            return;
          }
          setRecordsError(null);
          setRecords(res.records);
          setRecordsTruncated(res.truncated);
          setNextCursor(res.nextCursor);
          setQueryExplain(res.explain);
        } finally {
          if (seq === recordsReqSeqRef.current) setSearchingServer(false);
        }
      })();
    }, 250);
    return () => clearTimeout(timer);
  }, [trimmedSearch, activeServerSearch, selectedCollection, databaseId, listRecordsFn]);

  async function handleLoadMore() {
    if (!selectedCollection || !nextCursor || loadingMore) return;
    const seq = recordsReqSeqRef.current;
    setLoadingMore(true);
    try {
      const res = await listRecordsFn({
        data: {
          databaseId,
          collection: selectedCollection,
          cursor: nextCursor,
          search: activeServerSearch || undefined,
        },
      });
      if (seq !== recordsReqSeqRef.current) return;
      if (!res.ok) {
        toastManager.add({
          title: "Could not load more records",
          description: res.error,
          type: "error",
        });
        return;
      }
      setRecords((prev) => {
        const seen = new Set(prev.map((r) => r.path));
        const appended = res.records.filter((r) => !seen.has(r.path));
        return appended.length > 0 ? [...prev, ...appended] : prev;
      });
      setNextCursor(res.nextCursor);
      setRecordsTruncated(res.truncated);
      if (res.explain) setQueryExplain(res.explain);
    } finally {
      setLoadingMore(false);
    }
  }

  async function selectCollection(colPath: string, preferPath?: string, initialSearch?: string) {
    if (urlCollection !== colPath) {
      if (isExplicitTabRoute || activeTab !== "records") {
        void navigate({
          to: "/console/sites/$siteId/$tab",
          params: { siteId: databaseId, tab: activeTab },
          search: { collection: colPath },
          replace: false,
        });
      } else {
        void navigate({
          to: "/console/sites/$siteId",
          params: { siteId: databaseId },
          search: { collection: colPath },
          replace: false,
        });
      }
    }
    await loadCollection(colPath, preferPath, initialSearch);
  }

  // Keep selected collection in sync with browser Back/Forward navigation. Going back up from a
  // subcollection reselects the document it belongs to, and any ?q= filter in the URL is preserved.
  useEffect(() => {
    const urlCol = urlCollection;
    if (urlCol && urlCol !== selectedCollection) {
      const urlQ =
        typeof window !== "undefined"
          ? new URLSearchParams(window.location.search).get("q")?.trim() || undefined
          : undefined;
      void loadCollection(
        urlCol,
        (selectedCollection && documentLeadingTo(urlCol, selectedCollection)) ?? undefined,
        urlQ,
      );
    }
  }, [urlCollection]);

  async function reloadActiveCollection(beforeFetch?: () => Promise<void>) {
    const seq = ++recordsReqSeqRef.current;
    if (beforeFetch) {
      await beforeFetch();
    }
    if (!selectedCollection) return;
    const res = await listRecordsFn({
      data: {
        databaseId,
        collection: selectedCollection,
        search: activeServerSearch || undefined,
      },
    });
    if (seq !== recordsReqSeqRef.current) return;
    setRecordsError(res.ok ? null : res.error);
    if (res.ok) {
      setRecords(res.records);
      setRecordsTruncated(res.truncated);
      setNextCursor(res.nextCursor);
      setQueryExplain(res.explain);
    }
  }

  function upsertRecord(item: InspectorRecordItem) {
    setRecords((prev) => {
      const exists = prev.some((r) => r.path === item.path);
      return exists ? prev.map((r) => (r.path === item.path ? item : r)) : [item, ...prev];
    });
  }

  function replaceRecord(updated: InspectorRecordItem) {
    setRecords((prev) => prev.map((r) => (r.path === updated.path ? updated : r)));
  }

  function removeRecord(path: string) {
    setRecords((prev) => prev.filter((r) => r.path !== path));
  }

  return {
    selectedCollection,
    records,
    recordsTruncated,
    nextCursor,
    queryExplain,
    loadingMore,
    recordsError,
    loadingRecords,
    searchingServer,
    searchQuery,
    activeServerSearch,
    collectionIndex,
    dataLessDocumentIds,
    subcollectionCounts,
    filteredRecords,
    filteredDataLessIds,
    selectedDocumentPath,
    selectedRecord,
    selectedSubcollections,
    setSearchQuery,
    setSelectedPath,
    selectCollection,
    handleLoadMore,
    reloadActiveCollection,
    upsertRecord,
    replaceRecord,
    removeRecord,
  };
}
