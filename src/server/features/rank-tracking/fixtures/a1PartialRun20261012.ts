/**
 * JOB-command-165 fixture: the shape of A1 Closets' 12 Oct 2026 rank run.
 * 33 tracked keywords on a mobile tracker; 29 were checked (some ranked, some
 * checked but not in the top results) and 4 failed at DataForSEO with
 * "Internal SE Server Error." (task status 40101). Fixtures only, no network.
 */
export const A1_RUN_ID = "run_a1_20261012";
export const A1_PREVIOUS_RUN_ID = "run_a1_20261005";
export const A1_RUN_CHECKED_AT = "2026-10-12 14:03:11";
export const A1_PREVIOUS_CHECKED_AT = "2026-10-05 14:02:40";
export const A1_FAILURE_MESSAGE = "Internal SE Server Error.";

export const A1_KEYWORDS = Array.from({ length: 33 }, (_, index) => ({
  id: `kw_${String(index).padStart(2, "0")}`,
  keyword: `a1 closets keyword ${String(index).padStart(2, "0")}`,
}));

/** Indexes that failed at the provider; one lands in each live batch of 10. */
export const A1_FAILED_INDEXES = new Set([7, 15, 22, 30]);
export const A1_FAILED_KEYWORDS = A1_KEYWORDS.filter((_, index) =>
  A1_FAILED_INDEXES.has(index),
);
export const A1_CHECKED_KEYWORDS = A1_KEYWORDS.filter(
  (_, index) => !A1_FAILED_INDEXES.has(index),
);

/** Checked keywords: every fourth one was checked but not found (null). */
export function a1CheckedPosition(index: number): number | null {
  return index % 4 === 0 ? null : (index % 20) + 1;
}
