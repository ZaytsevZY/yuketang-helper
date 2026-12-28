import { createHash } from 'node:crypto';

// Only compare prepared bytes. URL strings, empty images and malformed Base64
// must never make unrelated slides share an OCR result.
export function preparedImageDigest(image: string): string | undefined {
  const comma = image.indexOf(',');
  if (
    comma < 0 ||
    !/^data:image\/[\w.+-]+;base64$/i.test(image.slice(0, comma))
  )
    return undefined;
  const payload = image.slice(comma + 1);
  const bytes = Buffer.from(payload, 'base64');
  if (!bytes.length || bytes.toString('base64') !== payload) return undefined;
  return createHash('sha256').update(bytes).digest('hex');
}
