/**
 * The site's logo, drawn once in src/assets/logo.svg for every place it
 * appears: the header and the docs layout (Logo.astro), the social cards
 * (src/pages/og/_card.ts) and the favicon. Edit the SVG to rebrand them all.
 */
import icon from "../assets/logo.svg?raw";

export const logo = `data:image/svg+xml;base64,${Buffer.from(icon).toString("base64")}`;
