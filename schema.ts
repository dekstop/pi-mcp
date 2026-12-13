/**
 * JSON Schema helpers for bridging MCP tool input schemas into pi tool
 * definitions.
 *
 * pi validates tool arguments with TypeBox (`Compile` + `Value.Convert` +
 * `Check`, see @mariozechner/pi-ai utils/validation.js) and explicitly
 * supports plain JSON Schema objects that carry no TypeBox metadata. MCP
 * servers hand us JSON Schema `inputSchema` documents, so we mostly pass
 * them through, with light sanitisation:
 *
 *  - strip `$schema` / `$id` (edition metadata irrelevant to validation)
 *  - guarantee a top-level `type: "object"` (tool arguments are always an
 *    object; some servers omit the keyword or wrap it in `anyOf`)
 *  - hoist `properties`/`required` out of top-level `allOf`/`anyOf`/`oneOf`
 *    wrappers so pi's validation and provider schema extraction see a flat
 *    object schema (the Anthropic provider only reads top-level
 *    `properties`/`required`)
 *
 * Schemas that still fail to compile fall back to a permissive
 * "any object" schema; the original schema is appended to the tool
 * description so the model can still see the intended shape.
 */

export type JsonSchemaObject = Record<string, unknown>;

type CompileFn = (schema: unknown) => { Check: (value: unknown) => boolean };
let cachedCompile: CompileFn | null | undefined;

function loadTypeboxCompile(): CompileFn | null {
	if (cachedCompile !== undefined) return cachedCompile;
	try {
		// Inside pi, extensions are loaded through jiti (or a Bun bundle with
		// virtual modules); `typebox/compile` resolves there via the loader's
		// alias table. Outside pi (e.g. the standalone smoke test under bare
		// Node) it may not resolve, in which case schema pre-validation is
		// skipped gracefully.
		const mod =
			typeof require !== "undefined"
				? (require("typebox/compile") as { Compile?: CompileFn })
				: undefined;
		cachedCompile = mod?.Compile ?? null;
	} catch {
		cachedCompile = null;
	}
	return cachedCompile;
}

/** True when TypeBox is resolvable and schema pre-validation can run. */
export function typeboxAvailable(): boolean {
	return loadTypeboxCompile() !== null;
}

function isPlainObject(value: unknown): value is JsonSchemaObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepClone<T>(value: T): T {
	if (typeof structuredClone === "function") {
		try {
			return structuredClone(value);
		} catch {
			/* fall through to JSON clone */
		}
	}
	return JSON.parse(JSON.stringify(value)) as T;
}

/** Merge one schema branch's object members into the top level. */
function mergeObjectBranch(target: JsonSchemaObject, branch: JsonSchemaObject): void {
	if (isPlainObject(branch.properties)) {
		const merged = isPlainObject(target.properties) ? (target.properties as JsonSchemaObject) : {};
		for (const [key, value] of Object.entries(branch.properties)) {
			if (!(key in merged)) merged[key] = value;
		}
		target.properties = merged;
	}
	if (Array.isArray(branch.required)) {
		const merged = new Set<string>(Array.isArray(target.required) ? (target.required as string[]) : []);
		for (const key of branch.required) {
			if (typeof key === "string") merged.add(key);
		}
		target.required = [...merged];
	}
	if (branch.description && !target.description) target.description = branch.description;
	if (branch.additionalProperties !== undefined && target.additionalProperties === undefined) {
		target.additionalProperties = branch.additionalProperties;
	}
}

/**
 * Normalise an MCP `inputSchema` into a JSON Schema object suitable for pi's
 * `parameters`. Returns `undefined` when the input is unusable.
 */
export function sanitizeInputSchema(raw: unknown): JsonSchemaObject | undefined {
	if (!isPlainObject(raw)) return { type: "object" };
	const schema = deepClone(raw) as JsonSchemaObject;

	delete schema.$schema;
	delete schema.$id;

	// Hoist top-level combinators into a flat object schema.
	for (const combinator of ["allOf", "anyOf", "oneOf"] as const) {
		const branches = schema[combinator];
		if (!Array.isArray(branches)) continue;
		const objectBranches = branches.filter(isPlainObject);
		if (objectBranches.length > 0) {
			for (const branch of objectBranches) mergeObjectBranch(schema, branch);
		}
		delete schema[combinator];
	}

	// Tool arguments are always an object; make sure pi and providers agree.
	if (schema.type !== "object") schema.type = "object";
	if (!isPlainObject(schema.properties)) delete schema.properties;

	return schema;
}

/**
 * Cheap compile check mirroring pi's validation path. Returns true when the
 * schema can be compiled by TypeBox (i.e. argument validation will work).
 */
export function schemaCompiles(schema: unknown): boolean {
	const Compile = loadTypeboxCompile();
	if (!Compile) return true; // cannot pre-validate; let pi validate at call time
	try {
		const validator = Compile(schema);
		// Smoke-test with an empty object; a schema that cannot even be
		// compiled/checked here would fail every tool call later.
		validator.Check({});
		return true;
	} catch {
		return false;
	}
}

/** Permissive fallback schema: accept any object. */
export function permissiveObjectSchema(): JsonSchemaObject {
	return { type: "object", additionalProperties: true };
}

/** Render a schema compactly for embedding in a tool description. */
export function schemaToDescriptionSnippet(schema: unknown): string {
	try {
		const json = JSON.stringify(schema);
		return json.length > 4000 ? `${json.slice(0, 4000)}…(truncated)` : json;
	} catch {
		return "(schema unavailable)";
	}
}

const NAME_MAX_LENGTH = 64; // safe across Anthropic (128) and Google (64) limits

function sanitizeNamePart(part: string): string {
	return part
		.replace(/[^A-Za-z0-9_]+/g, "_")
		.replace(/^_+/, "")
		.replace(/_+$/, "");
}

/**
 * Build a pi-safe tool name `<server>_<tool>` from the MCP server name and
 * tool name. Invalid characters become underscores; the result is capped at
 * 64 characters.
 */
export function buildToolName(serverName: string, toolName: string): string {
	const base = `${sanitizeNamePart(serverName)}_${sanitizeNamePart(toolName)}`;
	return base.length <= NAME_MAX_LENGTH ? base : base.slice(0, NAME_MAX_LENGTH);
}

/**
 * Resolve collisions by appending a numeric suffix while staying within the
 * name length limit.
 */
export function uniqueToolName(base: string, taken: Set<string>): string {
	if (!taken.has(base)) return base;
	for (let i = 2; i < 10000; i++) {
		const suffix = `_${i}`;
		const candidate = base.slice(0, Math.max(1, NAME_MAX_LENGTH - suffix.length)) + suffix;
		if (!taken.has(candidate)) return candidate;
	}
	return `${base.slice(0, NAME_MAX_LENGTH - 8)}_${Date.now() % 100000000}`;
}