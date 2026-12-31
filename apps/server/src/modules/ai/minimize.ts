/**
 * Quita lo que la IA no necesita para entender una conversación: correos,
 * teléfonos, documentos y tarjetas. Es una reducción, no una garantía: un dato
 * escrito de forma rara puede pasar.
 */
export function minimize(text: string): string {
  return text
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '[correo]')
    .replace(/\b((?:c\.?\s?c\.?|c[ée]dula|documento|nit|pasaporte|identificaci[óo]n)[^\d\n]{0,25})\d[\d.\s-]{4,}\d/gi, '$1[documento]')
    .replace(/\b\d(?:[ -]?\d){12,18}\b/g, '[tarjeta o cuenta]')
    .replace(/(?:\+?57[ -]?)?\b3\d{2}[ .-]?\d{3}[ .-]?\d{2}[ .-]?\d{2}\b/g, '[teléfono]')
    .replace(/\+\d(?:[ .-]?\d){8,13}\b/g, '[teléfono]');
}

/** Para la evaluación, además, fuera el nombre de la persona. */
export function anonymize(text: string, names: Array<string | null>): string {
  const words = names.flatMap((n) => (n ?? '').split(/\s+/)).filter((w) => /^\p{L}{3,}$/u.test(w));
  return words.reduce((t, w) => t.replace(new RegExp(`(?<!\\p{L})${w}(?!\\p{L})`, 'giu'), '[nombre]'), minimize(text));
}
