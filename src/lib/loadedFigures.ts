// Counts and sums are worked out from lists that start empty, so before the first load (or after it failed) they
// come to 0, which reads as a real answer. Until the figures are known, show a dash and leave counts out of tabs.

/** A card's figure, or a dash until it is known. */
export const figureOnceLoaded = (loaded: boolean, figure: string) => (loaded ? figure : '–');

/** A tab's label with its count, or the label alone until the count is known. */
export const labelWithCount = (loaded: boolean, label: string, count: number) => (loaded ? `${label} (${count})` : label);
