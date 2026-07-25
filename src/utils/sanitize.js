/**
 * Sanitize user input to prevent XSS attacks
 * Escapes HTML special characters
 */
export const sanitizeInput = (input) => {
  // Previously this returned `undefined`/`null` unchanged when the input wasn't a string.
  // React silently renders undefined/null as nothing, so any place that forgot to guard
  // against a missing field (e.g. a question whose target player couldn't be resolved)
  // would just render a blank gap with no error -- which is what made some of these bugs
  // so hard to spot. Coercing to '' here makes a missing value visibly "nothing" rather
  // than invisibly "nothing", and callers that need a fallback string can still do
  // `sanitizeInput(x) || 'Unknown'` on the result.
  if (input === null || input === undefined) return '';
  if (typeof input !== 'string') return input;

  const div = document.createElement('div');
  div.textContent = input;
  return div.innerHTML;
};

/**
 * Sanitize text for display (removes HTML tags and escapes special characters)
 */
export const sanitizeForDisplay = (text) => {
  // Same reasoning as sanitizeInput above: coerce null/undefined to '' instead of passing
  // them through, so a missing field never silently renders as blank space.
  if (text === null || text === undefined) return '';
  if (typeof text !== 'string') return text;

  // Use a DOM text node to normalize text for safe display.
  // Setting textContent ensures any HTML in the string is not interpreted,
  // and returning textContent gives the original characters (quotes/apostrophes)
  // while preventing HTML injection when rendered as text by React.
  const div = document.createElement('div');
  div.textContent = text;
  return div.textContent;
};
