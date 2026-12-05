export function foldLibraryText(value: string): string {
  return value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

/** Prefix digit runs with their significant length so Chapter 2 sorts before Chapter 10. */
export function libraryNaturalKey(value: string): string {
  return foldLibraryText(value).replace(/[0-9]+/g, run => {
    const digits = run.replace(/^0+(?=\d)/, '');
    return String(digits.length).padStart(4, '0') + digits;
  });
}
