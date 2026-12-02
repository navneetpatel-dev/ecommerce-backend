import { readObjectHead } from '@config/s3';
import { assertContentMatchesType, assertValidUploadContentType, SNIFF_BYTES } from '@core/s3';
import { ValidationError } from '@core/errors/ValidationError';
/** Server-side proof that the uploaded object exists and contains the declared image bytes. */
export async function verifyImportImage(key: string) {
  const head = await readObjectHead(key, SNIFF_BYTES);
  if (!head) throw new ValidationError('This image upload is missing or expired. Upload the file again.');
  assertValidUploadContentType('products', 'images', head.contentType);
  assertContentMatchesType(head.bytes, head.contentType);
}
