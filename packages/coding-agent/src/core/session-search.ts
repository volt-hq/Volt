/** The text of one session that a search looks in, and its date. */
export interface SessionSearchText {
	readonly id: string;
	readonly name: string;
	readonly messages: string;
	/** The session's working directory; empty when unknown. */
	readonly cwd: string;
	readonly modified: Date;
}

/** A session a search found. */
export interface SessionSearchHit<T> {
	readonly session: T;
	/** How early the quoted texts, the pattern or the scattered letters stand in its text: lower is better. */
	readonly score: number;
}

interface SessionQuery {
	/** The pattern of `re:<pattern>`, which is the whole query then. */
	readonly regex?: RegExp;
	/** The texts in quotes, normalized as the text they are looked for in. */
	readonly phrases: readonly string[];
	/** The other words, in lower case. */
	readonly words: readonly string[];
}

interface RankedHit<T> extends SessionSearchHit<T> {
	/** How many of the words it holds nowhere. */
	readonly missing: number;
	/** Whether its name holds all words in their order. */
	readonly inName: boolean;
	/** The places its words were found at (name 0, messages 1, folder 2), added up. */
	readonly place: number;
	/** How well they fit there (`wordFit`), added up. */
	readonly fit: number;
	readonly modified: number;
}

/** Fewer characters of an ID are no search for it: the IDs of one day begin alike. */
const MIN_ID_LENGTH = 8;

function normalizeWhitespaceLower(text: string): string {
	return text.toLowerCase().replace(/\s+/g, " ").trim();
}

/** Undefined for a pattern that is none. */
function parseSessionQuery(query: string): SessionQuery | undefined {
	const trimmed = query.trim();
	if (trimmed.startsWith("re:")) {
		const pattern = trimmed.slice(3).trim();
		if (!pattern) return undefined;
		try {
			return { regex: new RegExp(pattern, "i"), phrases: [], words: [] };
		} catch {
			return undefined;
		}
	}
	// Every second part stood in quotes. With a quote left open, none does.
	const parts = trimmed.split('"');
	const quoted = parts.length % 2 === 1;
	const unquoted = quoted ? parts.filter((_, index) => index % 2 === 0).join(" ") : trimmed;
	return {
		phrases: quoted
			? parts
					.filter((_, index) => index % 2 === 1)
					.map(normalizeWhitespaceLower)
					.filter(Boolean)
			: [],
		words: unquoted.toLowerCase().split(/\s+/).filter(Boolean),
	};
}

/** Whether one word of `text` goes on across `index`. */
function isInsideWord(text: string, index: number): boolean {
	return (
		/[\p{L}\p{M}\p{N}]$/u.test(text.slice(Math.max(0, index - 2), index)) &&
		/^[\p{L}\p{M}\p{N}]/u.test(text.slice(index, index + 2))
	);
}

/** The best way `text` holds `word`: as a whole word (0), the start of one (1) or inside one (2), if it does. */
function wordFit(word: string, text: string): number | undefined {
	let best: number | undefined;
	for (let index = text.indexOf(word); index !== -1; index = text.indexOf(word, index + 1)) {
		if (isInsideWord(text, index)) best ??= 2;
		else if (isInsideWord(text, index + word.length)) best = 1;
		else return 0;
	}
	return best;
}

/** The first of a session's `fields` that holds `word`, and how well it fits there. */
function findWord(word: string, fields: readonly string[]): { place: number; fit: number } | undefined {
	for (const [place, field] of fields.entries()) {
		const fit = wordFit(word, field);
		if (fit !== undefined) return { place, fit };
	}
	return undefined;
}

/** How early a session's text has what the pattern and the quotes ask for; undefined when it lacks any of it. */
function scoreExact(session: SessionSearchText, { regex, phrases }: SessionQuery): number | undefined {
	if (!regex && phrases.length === 0) return 0;
	const text = `${session.id} ${session.name} ${session.messages} ${session.cwd}`;
	if (regex) {
		const index = text.search(regex);
		return index < 0 ? undefined : index * 0.1;
	}
	const normalizedText = normalizeWhitespaceLower(text);
	let score = 0;
	for (const phrase of phrases) {
		const index = normalizedText.indexOf(phrase);
		if (index < 0) return undefined;
		score += index * 0.1;
	}
	return score;
}

/**
 * The sessions `query` finds, best first; none for an invalid `re:` pattern,
 * and all by date for an empty query. When at least one session holds every
 * word, only such sessions are found. When none does, a word counts as well
 * where its letters stand scattered, in order, over a session's text.
 *
 * Holds the text of one session at a time. Latency scales with the searchable
 * bytes and the query; a regular expression has no general time bound.
 */
export function rankSessions<T>(
	sessions: readonly T[],
	query: string,
	textOf: (session: T) => SessionSearchText,
): SessionSearchHit<T>[] {
	const parsed = parseSessionQuery(query);
	if (!parsed) return [];
	const { words } = parsed;
	const hits: RankedHit<T>[] = [];
	let fullMatch = false;

	for (const session of sessions) {
		const text = textOf(session);
		let score = scoreExact(text, parsed);
		if (score === undefined) continue;

		const id = text.id.toLowerCase();
		const fields = [text.name, text.messages, text.cwd].map((field) => field.toLowerCase());
		const name = fields[0]!;
		const missing: string[] = [];
		let nameEnd = 0;
		let inName = true;
		let place = 0;
		let fit = 0;
		for (const word of words) {
			// A word the ID begins with ranks like a whole word in the name.
			if (word.length >= MIN_ID_LENGTH && id.startsWith(word)) continue;
			const index = name.indexOf(word, nameEnd);
			if (index === -1) inName = false;
			else nameEnd = index + word.length;

			const found = findWord(word, fields);
			if (found) {
				place += found.place;
				fit += found.fit;
			} else missing.push(word);
		}

		if (missing.length === 0) fullMatch = true;
		else if (fullMatch) continue;
		else {
			// The ID is left out: a short word is easily scattered over its digits and letters.
			const searched = fields.join(" ");
			const scattered = missing.map((word) => fuzzyMatchSessionText(word, searched));
			if (!scattered.every((match) => match.matches)) continue;
			for (const match of scattered) score += match.score;
		}
		hits.push({ session, score, missing: missing.length, inName, place, fit, modified: text.modified.getTime() });
	}

	return (fullMatch ? hits.filter((hit) => hit.missing === 0) : hits)
		.sort(
			(a, b) =>
				a.missing - b.missing ||
				Number(b.inName) - Number(a.inName) ||
				a.place - b.place ||
				a.fit - b.fit ||
				a.score - b.score ||
				b.modified - a.modified,
		)
		.map(({ session, score }) => ({ session, score }));
}

interface SessionFuzzyMatch {
	readonly matches: boolean;
	readonly score: number;
}

function fuzzyMatchSessionText(query: string, text: string): SessionFuzzyMatch {
	const queryLower = query.toLowerCase();
	const textLower = text.toLowerCase();

	const matchQuery = (normalizedQuery: string): SessionFuzzyMatch => {
		if (normalizedQuery.length === 0) return { matches: true, score: 0 };
		if (normalizedQuery.length > textLower.length) return { matches: false, score: 0 };

		let queryIndex = 0;
		let score = 0;
		let lastMatchIndex = -1;
		let consecutiveMatches = 0;

		for (let index = 0; index < textLower.length && queryIndex < normalizedQuery.length; index += 1) {
			if (textLower[index] !== normalizedQuery[queryIndex]) continue;

			const isWordBoundary = index === 0 || /[\s\-_./:]/.test(textLower[index - 1]!);
			if (lastMatchIndex === index - 1) {
				consecutiveMatches += 1;
				score -= consecutiveMatches * 5;
			} else {
				consecutiveMatches = 0;
				if (lastMatchIndex >= 0) score += (index - lastMatchIndex - 1) * 2;
			}
			if (isWordBoundary) score -= 10;
			score += index * 0.1;
			lastMatchIndex = index;
			queryIndex += 1;
		}

		if (queryIndex < normalizedQuery.length) return { matches: false, score: 0 };
		if (normalizedQuery === textLower) score -= 100;
		return { matches: true, score };
	};

	const primaryMatch = matchQuery(queryLower);
	if (primaryMatch.matches) return primaryMatch;

	const alphaNumericMatch = queryLower.match(/^(?<letters>[a-z]+)(?<digits>[0-9]+)$/);
	const numericAlphaMatch = queryLower.match(/^(?<digits>[0-9]+)(?<letters>[a-z]+)$/);
	let swappedQuery = "";
	if (alphaNumericMatch?.groups) {
		swappedQuery = `${alphaNumericMatch.groups.digits ?? ""}${alphaNumericMatch.groups.letters ?? ""}`;
	} else if (numericAlphaMatch?.groups) {
		swappedQuery = `${numericAlphaMatch.groups.letters ?? ""}${numericAlphaMatch.groups.digits ?? ""}`;
	}
	if (!swappedQuery) return primaryMatch;

	const swappedMatch = matchQuery(swappedQuery);
	return swappedMatch.matches ? { matches: true, score: swappedMatch.score + 5 } : primaryMatch;
}
