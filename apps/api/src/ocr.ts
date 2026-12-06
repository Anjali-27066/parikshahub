const imageExtensions: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/tiff": "tif",
  "image/webp": "webp"
};

export function ocrImageExtension(contentType: string) {
  return imageExtensions[contentType];
}
