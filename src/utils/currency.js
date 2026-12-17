/**
 * Polish name of the currency next to a number: "1 Złoto", any other number "Złota"
 * (2 Złota, 5 Złota, 150 Złota). Without a number, pick the case by the sentence:
 * "za Złoto", "Nie masz tyle Złota", "Złoto zostało zwrócone".
 */
export function zlotoWord(n) {
  return n === 1 ? 'Złoto' : 'Złota';
}

/** e.g. zlotoAmount(1) → "1 Złoto", zlotoAmount(150) → "150 Złota" */
export function zlotoAmount(n) {
  return `${n} ${zlotoWord(n)}`;
}
