/** Original files are retained; vision previews have a separate transport budget. */
export const MAX_IMAGE_BYTES=32*1024*1024;
export const MAX_IMAGE_REFERENCES=5;
export const MAX_REFERENCE_BYTES=MAX_IMAGE_REFERENCES*MAX_IMAGE_BYTES;
export const MAX_VISION_ORIGINAL_BYTES=4*1024*1024;
