import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/** Language-neutral schema graph shared by the Kotlin and future Swift emitters. */
export function loadCore(packageRoot) {
  const directory = join(packageRoot, 'schema/core');
  const schemas = new Map(readdirSync(directory).filter((f) => f.endsWith('.json') && f !== 'core.schema.json')
    .sort().map((file) => [file.slice(0, -5), JSON.parse(readFileSync(join(directory, file), 'utf8'))]));
  const definitions = new Map();
  const normalize = (schema, context) => {
    const allowed = new Set(['$schema', '$id', 'title', 'description', '$ref', 'type', 'properties',
      'required', 'additionalProperties', 'propertyNames', 'items', 'prefixItems', 'minItems',
      'maxItems', 'anyOf', 'oneOf', 'enum', 'const', 'pattern', 'format', 'contentEncoding',
      'minimum', 'maximum', 'minLength']);
    for (const key of Object.keys(schema)) {
      if (!allowed.has(key)) throw new Error(`${context}: unsupported keyword ${key}`);
    }
    const constraints = Object.fromEntries(['pattern', 'minimum', 'maximum', 'minLength', 'minItems', 'maxItems',
      'format', 'contentEncoding'].filter((k) => k in schema).map((k) => [k, schema[k]]));
    if (Array.isArray(schema.type)) return { kind: 'union', exclusive: false,
      variants: schema.type.map((type) => normalize({ ...schema, type }, context)) };
    if (schema.$ref) {
      const name = schema.$ref.replace(/\.json$/, '');
      if (!schemas.has(name)) throw new Error(`${context}: unresolved reference ${schema.$ref}`);
      return { kind: 'ref', name };
    }
    const alternatives = schema.oneOf ?? schema.anyOf;
    if (alternatives) return { kind: 'union', exclusive: Boolean(schema.oneOf),
      variants: alternatives.map((s, i) => normalize(s, `${context}[${i}]`)) };
    if (schema.type === 'object') {
      if (!schema.properties) return { kind: 'map', value: normalize(schema.additionalProperties ?? {}, `${context}.*`) };
      const required = new Set(schema.required ?? []);
      for (const key of required) if (!(key in schema.properties)) throw new Error(`${context}: unknown required field ${key}`);
      return { kind: 'object', fields: Object.entries(schema.properties).map(([name, value]) => ({ name,
        required: required.has(name), type: normalize(value, `${context}.${name}`) })) };
    }
    if (schema.type === 'array') {
      if (schema.prefixItems) return { kind: 'tuple', items: schema.prefixItems.map((s, i) => normalize(s, `${context}[${i}]`)), ...constraints };
      return { kind: 'array', item: normalize(schema.items ?? {}, `${context}[]`), ...constraints };
    }
    if (schema.enum) return { kind: 'enum', values: schema.enum };
    if ('const' in schema) return { kind: 'literal', value: schema.const };
    if (schema.type) {
      if (!['string', 'integer', 'boolean', 'null'].includes(schema.type)) throw new Error(`${context}: unsupported type ${schema.type}`);
      return { kind: schema.type, ...constraints };
    }
    if (Object.keys(schema).length) throw new Error(`${context}: untyped schema`);
    return { kind: 'json' };
  };
  for (const [name, schema] of schemas) definitions.set(name, normalize(schema, name));
  const fixtures = Object.entries(JSON.parse(readFileSync(join(packageRoot, 'fixtures/core/index.json'), 'utf8')))
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([file, shape]) => {
      if (!/^[a-z][a-z0-9-]*\.json$/.test(file)) throw new Error(`Unsafe fixture path ${file}`);
      const name = shape.replace(/\[\]$/, '');
      if (!definitions.has(name)) throw new Error(`Unknown fixture schema ${shape}`);
      return { file, name, many: shape.endsWith('[]'), shape };
    });
  return { definitions, fixtures, schemas };
}
