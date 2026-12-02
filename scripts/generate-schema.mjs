// Writes src/schema.ts from the OpenAPI document: node scripts/generate-schema.mjs <spec> <output>.
// openapi-typescript's Node API rather than its CLI, because only the API takes a transform, and the
// CLI types a `format: binary` string as `string`, a type the multipart upload cannot be sent as.
// It becomes a File rather than a Blob: a part goes up under its file's name, which the upload
// endpoint checks by extension, and a nameless Blob would go up as "blob", which it refuses.
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import openapiTS, { COMMENT_HEADER, astToString } from "openapi-typescript";
import ts from "typescript";

const [spec, output] = process.argv.slice(2);
if (!spec || !output || process.argv.length !== 4) {
  console.error("usage: node scripts/generate-schema.mjs <spec> <output>");
  process.exit(2);
}

const FILE = ts.factory.createTypeReferenceNode(ts.factory.createIdentifier("File"));
const NULL = ts.factory.createLiteralTypeNode(ts.factory.createNull());

const ast = await openapiTS(pathToFileURL(resolve(spec)), {
  // A request property with a default stays optional: the API applies it, and openapi-typescript
  // otherwise types every property with a default as one the caller must send.
  defaultNonNullable: false,
  transform(schemaObject) {
    if (schemaObject.format === "binary") {
      return schemaObject.nullable ? ts.factory.createUnionTypeNode([FILE, NULL]) : FILE;
    }
    return undefined;
  },
});
await writeFile(output, `${COMMENT_HEADER}${astToString(ast)}`, "utf8");
