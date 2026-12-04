/**
 * The site's logo, drawn once for every place it appears: the header and the
 * docs layout (Logo.astro) and the social cards (src/pages/og/_card.ts).
 * Replace the drawing here to rebrand them all. Keep it a single-colour
 * mark; each place fills it with its own text colour, with the even-odd rule
 * (the open state is a ring).
 *
 * An open state, a transition, and the filled state it lands in and keeps.
 */
export const logo = {
  /** The drawing's box; callers size it by height and keep the ratio. */
  width: 64,
  height: 40,
  paths: [
    "M8 8h8a8 8 0 0 1 8 8v8a8 8 0 0 1-8 8H8a8 8 0 0 1-8-8v-8a8 8 0 0 1 8-8Zm1 4.5h6a4.5 4.5 0 0 1 4.5 4.5v6a4.5 4.5 0 0 1-4.5 4.5H9A4.5 4.5 0 0 1 4.5 23v-6A4.5 4.5 0 0 1 9 12.5Z",
    "M24 17.75h7v4.5h-7Z",
    "M30 12l9 8-9 8Z",
    "M48 8h8a8 8 0 0 1 8 8v8a8 8 0 0 1-8 8h-8a8 8 0 0 1-8-8v-8a8 8 0 0 1 8-8Z",
  ],
};
