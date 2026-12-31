// Stands in for pi: a "picture" here is JSON with its size.
type Size = { width: number; height: number };
export async function resizeImage(bytes: Uint8Array, mimeType: string, options: { maxWidth?: number; maxHeight?: number } = {}) {
  let size: Size;
  try {
    size = JSON.parse(Buffer.from(bytes).toString());
  } catch {
    return null; // not a picture
  }
  const scale = Math.min(1, (options.maxWidth ?? 2000) / size.width, (options.maxHeight ?? 2000) / size.height);
  const to = { width: Math.round(size.width * scale), height: Math.round(size.height * scale) };
  return { data: Buffer.from(JSON.stringify(to)).toString("base64"), mimeType, ...to };
}
