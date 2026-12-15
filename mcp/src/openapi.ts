// The OpenAPI document bundled at build time from openapi/openapi.yaml (API-1), and the
// error catalog in its `x-error-codes` extension. Bundling keeps the docs tools offline and
// pinned to the API version this server was built against. Redocly also writes a
// dereferenced copy, so one operation can be served with its schemas inline. Both are
// parsed with zod at startup, so a spec change this server cannot read fails loudly (TS-10).
import { z } from "zod";
import dereferenced from "./gen/openapi.dereferenced.json" with { type: "json" };
import spec from "./gen/openapi.json" with { type: "json" };

const DOC_BASE = "https://pingspan.dev/docs/errors/";
const METHODS = ["get", "put", "post", "delete", "patch"] as const;

const ErrorCatalogSchema = z.record(
  z.string(),
  z.object({
    statuses: z.array(z.number().int()).min(1),
    retryable: z.boolean(),
    cause: z.string(),
    fix: z.string(),
  }),
);

const OperationSchema = z.looseObject({
  operationId: z.string(),
  summary: z.string().default(""),
  parameters: z.array(z.unknown()).default([]),
});
const PathItemSchema = z.looseObject({
  parameters: z.array(z.unknown()).default([]),
  get: OperationSchema.optional(),
  put: OperationSchema.optional(),
  post: OperationSchema.optional(),
  delete: OperationSchema.optional(),
  patch: OperationSchema.optional(),
});
const PathsSchema = z.record(z.string(), PathItemSchema);

export type ErrorEntry = z.infer<typeof ErrorCatalogSchema>[string] & {
  code: string;
  doc_url: string;
};

export interface Operation {
  operation_id: string;
  method: string;
  path: string;
  summary: string;
  /** The operation with every $ref resolved and its path's parameters included. */
  operation: Record<string, unknown>;
}

export const openApiDocument: Record<string, unknown> = spec;

// One node of the spec's schemas: an object of keywords and, for an object schema,
// `properties`. Read with zod, not a hand-made guard (TS-10).
const SchemaNode = z.record(z.string(), z.unknown());
const schemas = SchemaNode.parse(dereferenced.components.schemas);
const parameters = SchemaNode.parse(dereferenced.components.parameters);

/**
 * A value from the spec's schemas, by its path from a schema name through property names
 * (or `items`) to a keyword, such as `["CreateTokenRequest", "ttl_seconds", "maximum"]`.
 * Tool inputs take their limits from here, so no limit is written in this server by hand.
 * Throws at startup when the spec has no such value, so a renamed field fails loudly.
 */
function specValue(path: readonly [string, ...string[]]): unknown {
  return path.reduce<unknown>((at, key, i) => {
    const s = SchemaNode.safeParse(i === 0 ? schemas : at);
    const props = s.success ? SchemaNode.safeParse(s.data.properties) : undefined;
    const next =
      props?.success && key in props.data ? props.data[key] : s.success ? s.data[key] : undefined;
    if (next === undefined) throw new Error(`The spec has no ${path.slice(0, i + 1).join(".")}`);
    return next;
  }, undefined);
}

/** A number from the spec's schemas, by the path `specValue` takes. */
export const specNumber = (...path: [string, ...string[]]): number =>
  z.number().parse(specValue(path));

/** A pattern from the spec's schemas, by the path `specValue` takes, ending at the field. */
export const specPattern = (...path: [string, ...string[]]): RegExp =>
  new RegExp(z.string().parse(specValue([...path, "pattern"] as [string, ...string[]])));

/**
 * A keyword of a shared parameter's schema, such as `specParameter("AttachmentId",
 * "maxLength")`, so path ids are checked as the API checks them. Throws at startup when
 * the spec has no such parameter or keyword.
 */
function specParameter(name: string, keyword: string): unknown {
  const parameter = SchemaNode.parse(parameters[name] ?? {});
  const value = SchemaNode.parse(parameter.schema ?? {})[keyword];
  if (value === undefined) throw new Error(`The spec has no parameter ${name}.${keyword}`);
  return value;
}

/** A number from a shared parameter's schema, such as `["AttachmentId", "maxLength"]`. */
export const specParameterNumber = (name: string, keyword: string): number =>
  z.number().parse(specParameter(name, keyword));

/** The pattern of a shared parameter's schema, such as `"AttachmentId"`. */
export const specParameterPattern = (name: string): RegExp =>
  new RegExp(z.string().parse(specParameter(name, "pattern")));

export const errorCatalog: ReadonlyMap<string, ErrorEntry> = new Map(
  Object.entries(ErrorCatalogSchema.parse(spec["x-error-codes"])).map(([code, e]) => [
    code,
    { code, ...e, doc_url: DOC_BASE + code },
  ]),
);

/** Every operation in the document, in document order. */
export const operations: readonly Operation[] = Object.entries(
  PathsSchema.parse(dereferenced.paths),
).flatMap(([path, item]) =>
  METHODS.flatMap((method) => {
    const found = item[method];
    if (!found) return [];
    const parameters = [...item.parameters, ...found.parameters];
    const { summary, ...operation } = found;
    return [
      {
        operation_id: found.operationId,
        method,
        path,
        summary,
        operation: { ...operation, summary, parameters },
      },
    ];
  }),
);

const QueryParameter = z.looseObject({ name: z.string(), in: z.string(), schema: SchemaNode });

/**
 * A keyword of an operation's own query parameter, such as `specQuery("getLinkPreview",
 * "url", "maxLength")`, for a parameter the spec writes inline. Throws at startup when the
 * spec has no such operation, parameter or keyword.
 */
function specQuery(operationId: string, name: string, keyword: string): unknown {
  const op = operations.find((o) => o.operation_id === operationId);
  const param = z
    .array(z.unknown())
    .parse(op?.operation.parameters ?? [])
    .map((p) => QueryParameter.safeParse(p))
    .find((p) => p.success && p.data.in === "query" && p.data.name === name);
  const value = param?.success ? param.data.schema[keyword] : undefined;
  if (value === undefined)
    throw new Error(`The spec has no query parameter ${operationId}.${name}.${keyword}`);
  return value;
}

/** A number from an operation's query parameter, by the names `specQuery` takes. */
export const specQueryNumber = (operationId: string, name: string, keyword: string): number =>
  z.number().parse(specQuery(operationId, name, keyword));

/** The pattern of an operation's query parameter. */
export const specQueryPattern = (operationId: string, name: string): RegExp =>
  new RegExp(z.string().parse(specQuery(operationId, name, "pattern")));
