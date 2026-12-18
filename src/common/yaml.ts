import { CORE_SCHEMA, dump, load } from "js-yaml";

/** Parse YAML with CORE_SCHEMA so ISO timestamps remain strings instead of Date objects. */
export function parseYaml(content: string): unknown {
  return load(content, { schema: CORE_SCHEMA });
}

/** Serialize plain data to readable multi-line YAML using literal block scalars for multi-line text. */
export function formatYaml(value: unknown): string {
  return dump(value, {
    schema: CORE_SCHEMA,
    lineWidth: -1,
    noRefs: true,
    quotingType: '"',
  });
}
