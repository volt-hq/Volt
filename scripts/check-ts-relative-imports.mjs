import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as ts from "typescript/ast";
import { API } from "typescript/sync";

const ignoredDirectories = new Set([".git", "coverage", "dist", "node_modules"]);
const files = [];

function collectTypescriptFiles(directory) {
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		if (entry.isDirectory()) {
			if (!ignoredDirectories.has(entry.name)) {
				collectTypescriptFiles(join(directory, entry.name));
			}
			continue;
		}

		if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
			files.push(join(directory, entry.name));
		}
	}
}

// Cheap superset of the AST check: a quoted literal starting with ./ or ../ and ending in .js.
// Only files that match are parsed, so comments and strings that merely look like imports
// still pass.
const candidateSpecifierPattern = /['"`]\.\.?\/[^'"`]*\.js(?:[?#][^'"`]*)?['"`]/;

function isRelativeJavaScriptSpecifier(specifier) {
	return /^\.\.?\//.test(specifier) && /\.js(?:[?#].*)?$/.test(specifier);
}

function getImportTypeSpecifier(node) {
	if (!ts.isLiteralTypeNode(node.argument)) return undefined;
	if (!ts.isStringLiteralLikeNode(node.argument.literal)) return undefined;
	return node.argument.literal;
}

const failures = [];

function checkFile(file, sourceFile) {
	function checkSpecifier(node) {
		if (!isRelativeJavaScriptSpecifier(node.text)) return;
		const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
		failures.push(`${file}:${line + 1}:${character + 1}: ${node.text}`);
	}

	function visit(node) {
		if (ts.isImportDeclaration(node) && ts.isStringLiteralLikeNode(node.moduleSpecifier)) {
			checkSpecifier(node.moduleSpecifier);
		} else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteralLikeNode(node.moduleSpecifier)) {
			checkSpecifier(node.moduleSpecifier);
		} else if (
			ts.isCallExpression(node) &&
			node.expression.kind === ts.SyntaxKind.ImportKeyword &&
			node.arguments[0] &&
			ts.isStringLiteralLikeNode(node.arguments[0])
		) {
			checkSpecifier(node.arguments[0]);
		} else if (ts.isImportTypeNode(node)) {
			const specifier = getImportTypeSpecifier(node);
			if (specifier) checkSpecifier(specifier);
		}

		node.forEachChild(visit);
	}

	visit(sourceFile);
}

collectTypescriptFiles(".");
const api = new API();
try {
	for (const file of files.sort()) {
		const sourceText = readFileSync(file, "utf8");
		if (!candidateSpecifierPattern.test(sourceText)) continue;
		const lease = api.createSourceFile(file, sourceText);
		checkFile(file, lease.sourceFile);
		lease.dispose();
	}
} finally {
	api.close();
}

if (failures.length > 0) {
	console.error("Relative .js imports are not allowed in non-declaration .ts files:");
	for (const failure of failures) console.error(`  ${failure}`);
	process.exit(1);
}
