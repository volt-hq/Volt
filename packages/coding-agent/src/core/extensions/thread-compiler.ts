/** Parse and transform trusted local files in a disposable isolate. Never import or run them here. */
import { parentPort } from "node:worker_threads";
import { createJiti } from "jiti/static";
import { THREAD_BUILTINS, THREAD_EVENTS, type ThreadCode } from "./thread-port.ts";

// The subset of Babel's visitor API used by the pinned Jiti transform. Unknown shapes fail admission.
interface Syntax {
	type: string;
	name?: string;
	value?: unknown;
	computed?: boolean;
	generator?: boolean;
	importKind?: string;
	kind?: string;
}
interface Path {
	node: Syntax;
	parentPath: Path;
	get(key: string): Path;
	scope: {
		getBinding(name: string): { constant: boolean; path: Path; referencePaths: Path[] } | undefined;
	};
	getFunctionParent(): Path | null;
	isReferencedIdentifier(): boolean;
	skip(): void;
	traverse(visitor: { enter(path: Path): void }): void;
}

function children(path: Path, key: string): Path[] {
	const list: unknown = path.get(key);
	if (!Array.isArray(list)) throw new Error("Expected syntax list");
	return list;
}

function check(condition: unknown): asserts condition {
	if (!condition) throw new Error("Requires the process loader");
}

function member(object: Path): string {
	const path = object.parentPath;
	check(path.node.type === "MemberExpression" && !path.node.computed && path.get("object").node === object.node);
	const name = path.get("property").node.name;
	check(name);
	return name;
}

function callOf(callee: Path): Path {
	const call = callee.parentPath;
	check(call.node.type === "CallExpression" && call.get("callee").node === callee.node);
	return call;
}

function references(parameter: Path): Path[] {
	check(parameter.node.type === "Identifier" && parameter.node.name);
	const binding = parameter.scope.getBinding(parameter.node.name);
	check(binding?.constant && binding.path.node === parameter.node);
	return binding.referencePaths;
}

function checkCallback(callback: Path, kind: "event" | "command" | "tool"): void {
	check(
		["ArrowFunctionExpression", "FunctionExpression", "ObjectMethod"].includes(callback.node.type) &&
			!callback.node.generator,
	);
	const params = children(callback, "params");
	check(params.every((p) => p.node.type === "Identifier") && params.length <= (kind === "tool" ? 6 : 2));
	const context = params[kind === "tool" ? 4 : 1];
	if (!context) return;
	for (const ref of references(context)) {
		const key = member(ref);
		if (key === "ui") {
			check(["notify", "setPanel", "setStatus", "setTitle"].includes(member(ref.parentPath)));
			// UI updates only live until the handler returns. Do not capture them in another callback.
			check(callOf(ref.parentPath.parentPath).getFunctionParent()?.node === callback.node);
		} else {
			check(["mode", "signal", "cwd", "hasUI"].includes(key) || (kind === "command" && key === "invokedBy"));
		}
	}
}

function field(item: Path): string {
	check(
		!item.node.computed &&
			(item.node.type === "ObjectProperty" || (item.node.type === "ObjectMethod" && item.node.kind === "method")),
	);
	const name = item.get("key").node.name ?? item.get("key").node.value;
	check(typeof name === "string" && name !== "__proto__");
	return name;
}

function data(path: Path, schema = false): void {
	switch (path.node.type) {
		case "StringLiteral":
		case "NumericLiteral":
		case "BooleanLiteral":
		case "NullLiteral":
			return;
		case "ArrayExpression":
			for (const element of children(path, "elements")) data(element, schema);
			return;
		case "ObjectExpression":
			for (const prop of children(path, "properties")) {
				field(prop);
				check(prop.node.type === "ObjectProperty");
				data(prop.get("value"), schema);
			}
			return;
		case "CallExpression": {
			const callee = path.get("callee");
			check(schema && callee.node.type === "MemberExpression" && callee.get("object").node.name === "Type");
			check(
				[
					"String",
					"Number",
					"Integer",
					"Boolean",
					"Object",
					"Array",
					"Literal",
					"Optional",
					"Union",
					"Null",
				].includes(member(callee.get("object"))),
			);
			for (const argument of children(path, "arguments")) data(argument, true);
			return;
		}
		default:
			throw new Error("Expected literal metadata");
	}
}

function checkRegistration(method: string, args: Path[]): void {
	const tool = method === "registerTool";
	check(args.length === (tool ? 1 : 2));
	if (!tool) check(args[0].node.type === "StringLiteral");
	if (method === "on") {
		check(THREAD_EVENTS.has(String(args[0].node.value)));
		checkCallback(args[1], "event");
		return;
	}
	check(tool || method === "registerCommand");
	let options = args[tool ? 0 : 1];
	if (tool && options.node.type === "Identifier" && options.node.name) {
		const binding = options.scope.getBinding(options.node.name);
		check(
			binding?.constant && binding.path.node.type === "VariableDeclarator" && binding.referencePaths.length === 1,
		);
		options = binding.path.get("init");
	}
	if (tool && options.node.type === "CallExpression") {
		check(options.get("callee").node.name === "defineTool");
		options = children(options, "arguments")[0];
	}
	check(options.node.type === "ObjectExpression");
	let handler = false;
	for (const prop of children(options, "properties")) {
		const name = field(prop);
		const value = prop.node.type === "ObjectMethod" ? prop : prop.get("value");
		if (name === (tool ? "execute" : "handler")) {
			check(!handler);
			handler = true;
			checkCallback(value, tool ? "tool" : "command");
		} else {
			check(
				(tool
					? ["name", "description", "label", "promptSnippet", "promptGuidelines", "parameters", "executionMode"]
					: ["description", "remoteSafe"]
				).includes(name),
			);
			data(value, tool && name === "parameters");
		}
	}
	check(handler);
}

function checkFactory(factory: Path): void {
	check(
		["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"].includes(factory.node.type) &&
			!factory.node.generator,
	);
	const params = children(factory, "params");
	check(params.length <= 1);
	if (!params.length) return;
	for (const ref of references(params[0])) {
		const method = member(ref);
		if (method === "settings") continue;
		const call = callOf(ref.parentPath);
		if (method === "exec") continue;
		// Registration returns a live handle in the SDK. Only support unused return values.
		check(
			call.parentPath.node.type === "ExpressionStatement" &&
				call.parentPath.parentPath.node === factory.get("body").node,
		);
		checkRegistration(method, children(call, "arguments"));
	}
}

const globals = new Set([
	"undefined",
	"Math",
	"Date",
	"JSON",
	"Number",
	"String",
	"Boolean",
	"Array",
	"Object",
	"Set",
	"Map",
	"RegExp",
	"Promise",
	"Error",
	"TypeError",
	"URL",
	"Buffer",
	"AbortSignal",
	"parseInt",
	"parseFloat",
	"setTimeout",
	"clearTimeout",
	"console",
]);

function inspect(program: Path, packaged: boolean): boolean {
	let types = false,
		factory = false,
		manifest = false;
	for (const stmt of children(program, "body")) {
		switch (stmt.node.type) {
			case "ImportDeclaration": {
				if (stmt.node.importKind === "type") break;
				const source = stmt.get("source").node.value;
				check(typeof source === "string");
				const imports = children(stmt, "specifiers");
				check(imports.length);
				for (const spec of imports) {
					if (spec.node.importKind === "type" || THREAD_BUILTINS.has(source)) continue;
					check(spec.node.type === "ImportSpecifier");
					const name = spec.get("imported").node.name;
					check(name && spec.get("local").node.name === name);
					if (source === "@hansjm10/volt-coding-agent") check(["defineManifest", "defineTool"].includes(name));
					else {
						check((source === "typebox" || source === "@hansjm10/volt-ai") && name === "Type");
						types = true;
					}
				}
				break;
			}
			case "ExportNamedDeclaration": {
				const decl = stmt.get("declaration");
				check(decl.node?.type === "VariableDeclaration" && decl.node.kind === "const");
				const entries = children(decl, "declarations");
				check(entries.length === 1 && entries[0].get("id").node.name === "manifest");
				let value = entries[0].get("init");
				if (value.node.type === "CallExpression") {
					check(value.get("callee").node.name === "defineManifest");
					value = children(value, "arguments")[0];
				}
				data(value);
				manifest = true;
				break;
			}
			case "ExportDefaultDeclaration":
				checkFactory(stmt.get("declaration"));
				factory = true;
				break;
			case "FunctionDeclaration":
			case "VariableDeclaration":
			case "TSInterfaceDeclaration":
			case "TSTypeAliasDeclaration":
				break;
			default:
				throw new Error("Unsupported module statement");
		}
	}
	check(factory && (manifest || packaged));
	program.traverse({
		enter(path) {
			const { type, name } = path.node;
			if (
				[
					"TSTypeAnnotation",
					"TSInterfaceDeclaration",
					"TSTypeAliasDeclaration",
					"TSTypeParameterInstantiation",
				].includes(type)
			) {
				path.skip();
				return;
			}
			check(
				![
					"Import",
					"ImportExpression",
					"MetaProperty",
					"ThisExpression",
					"Decorator",
					"ClassExpression",
					"ClassDeclaration",
					"WithStatement",
				].includes(type),
			);
			if (type === "AwaitExpression") check(path.getFunctionParent());
			if (type !== "Identifier" || !name || !path.isReferencedIdentifier() || path.scope.getBinding(name)) return;
			if (name === "process") {
				const key = member(path);
				if (key === "env") {
					const env = member(path.parentPath);
					check(/^[A-Z_][A-Z0-9_]*$/.test(env));
					check(
						!["AssignmentExpression", "UpdateExpression", "UnaryExpression"].includes(
							path.parentPath.parentPath.parentPath.node.type,
						),
					);
				} else check(["execPath", "platform", "cwd", "pid"].includes(key));
			} else check(globals.has(name));
		},
	});
	return types;
}

const compiler = createJiti(process.execPath, { fsCache: false, moduleCache: false, tryNative: false });
parentPort?.on(
	"message",
	({ id, filename, source, packaged }: { id: string; filename: string; source: string; packaged: boolean }) => {
		let result: ThreadCode | undefined;
		try {
			let types: boolean | undefined;
			const code = compiler.transform({
				filename,
				source,
				ts: true,
				async: false,
				babel: {
					// Inspect the original bindings before Jiti erases types or rewrites ESM imports.
					plugins: [
						() => ({
							pre(file: { path: Path }) {
								types = inspect(file.path, packaged);
							},
						}),
					],
				},
			});
			if (types !== undefined && code && code.length < 512 * 1024 && !code.includes("__JITI_ERROR__"))
				result = { code, types };
		} catch {
			// Syntax or analysis failures stay on the ordinary loader, which owns diagnostics.
		}
		parentPort?.postMessage({ id, result });
	},
);
