/**
 * Recognising a Kiln share link in text, with no dependencies, so the renderer can route a pasted link away from Capture without
 * loading the share protocol (protocol/shares.ts re-exports these). Recognising is not parsing: the main process parses and checks.
 */
/** `<origin>/share/#k1.<capability>.<key>`, anywhere in a text. */
export const SHARE_LINK_PATTERN = /https?:\/\/[^\s/#?]+\/share\/?#k1\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}/;
export const containsShareLink = (text: unknown) => typeof text === 'string' && SHARE_LINK_PATTERN.test(text);
/** The first share link in a text, or null. */
export const findShareLink = (text: unknown) => typeof text === 'string' ? SHARE_LINK_PATTERN.exec(text)?.[0] ?? null : null;

/**
 * A link's secrets on their own (`k1.<capability>.<key>`), with or without the address around them: what makes any copy of a
 * link private, however it was written down. Used to keep links out of what is shared, saved or shown.
 */
export const SHARE_SECRET_PATTERN = /(?<![A-Za-z0-9_-])k1\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/;
export const holdsShareSecret = (text: unknown) => typeof text === 'string' && text.includes('k1.') && SHARE_SECRET_PATTERN.test(text);
const ANY_LINK = new RegExp(`(?:https?:\\/\\/[^\\s/#?]+\\/share\\/?#)?${SHARE_SECRET_PATTERN.source}`, 'g');
/** The text with every share link (or bare link secret) replaced by `mark`, for showing material that must never pass one on. */
export const withoutShareLinks = (text: string, mark = '[private Kiln share link removed]') => text.includes('k1.') ? text.replace(ANY_LINK, mark) : text;
