import { isNode, parse, parseDocument } from "yaml";

type ParsedFrontmatter<T extends Record<string, unknown>> = {
	frontmatter: T;
	body: string;
};

const normalizeNewlines = (value: string): string => value.replace(/\r\n/g, "\n").replace(/\r/g, "\n");

const extractFrontmatter = (content: string): { yamlString: string | null; body: string } => {
	const normalized = normalizeNewlines(content);

	if (!normalized.startsWith("---")) {
		return { yamlString: null, body: normalized };
	}

	const endIndex = normalized.indexOf("\n---", 3);
	if (endIndex === -1) {
		return { yamlString: null, body: normalized };
	}

	return {
		yamlString: normalized.slice(4, endIndex),
		body: normalized.slice(endIndex + 4).trim(),
	};
};

export const parseFrontmatter = <T extends Record<string, unknown> = Record<string, unknown>>(
	content: string,
): ParsedFrontmatter<T> => {
	const { yamlString, body } = extractFrontmatter(content);
	if (!yamlString) {
		return { frontmatter: {} as T, body };
	}
	const parsed = parse(yamlString);
	return { frontmatter: (parsed ?? {}) as T, body };
};

/**
 * Read the frontmatter fields `keys` as text: a value YAML takes for something else, such as `[file]` or `5`, comes as
 * it is written. A field that is missing or null is left out. Unlike those of `parseFrontmatter`, the errors of invalid
 * YAML name the line in the file.
 */
export const parseFrontmatterText = <K extends string>(
	content: string,
	keys: readonly K[],
): { fields: Partial<Record<K, string>>; body: string } => {
	const { yamlString, body } = extractFrontmatter(content);
	const fields: Partial<Record<K, string>> = {};
	if (!yamlString) {
		return { fields, body };
	}
	// A blank line stands for the opening `---`, which `yamlString` lacks unless something follows the dashes.
	const source = /^---[\r\n]/.test(content) ? `\n${yamlString}` : yamlString;
	const document = parseDocument(source);
	if (document.errors[0]) {
		throw document.errors[0];
	}
	const values: Record<string, unknown> = document.toJS() ?? {};
	for (const key of keys) {
		const value = values[key];
		const node: unknown = document.get(key, true);
		if (typeof value === "string") {
			fields[key] = value;
		} else if (value !== null && isNode(node) && node.range) {
			fields[key] = source.slice(node.range[0], node.range[1]).trim();
		}
	}
	return { fields, body };
};

export const stripFrontmatter = (content: string): string => parseFrontmatter(content).body;
