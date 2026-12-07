/**
 * Security headers for the SVG documents served from our own origin.
 *
 * The badge and activity SVGs embed text that visitors or profile owners
 * control, e.g. the badge `label` query parameter. Escaping keeps that text
 * inert; this policy also blocks scripts and sandboxes the document when
 * someone opens the SVG directly, in case an escaping bug ever slips through.
 * Neither SVG uses inline styles or external resources, so `default-src 'none';
 * sandbox` does not affect how they render.
 */
export const SVG_SECURITY_HEADERS = {
  "content-security-policy": "default-src 'none'; sandbox",
  "x-content-type-options": "nosniff",
} as const;
